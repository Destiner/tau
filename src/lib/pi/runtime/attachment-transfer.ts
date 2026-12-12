import { invoke } from '@tauri-apps/api/core';

import type { SessionController } from '../../../composables/state';
import { parseAttachmentReferences } from '../../attachment-references';
import type { AttachmentDraft } from '../../attachments';
import { TAU_ATTACHMENTS_COMMAND } from '../extension-command';
import { piOwnerArgs } from '../ownership';

const PREFIX = `${TAU_ATTACHMENTS_COMMAND}:`;
const CHUNK = 262144;
const FAILURE =
  'Could not prepare attachments. Check the connection and try again.';
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
type ManifestFile = { name: string; size: number; sha256: string };
type Operation = {
  valid: () => boolean;
  fail: () => void;
  touch: () => void;
  send: (request: Record<string, unknown>) => Promise<void>;
  discoverId: string;
  promptId: string;
  batchId: string;
  phase: 'prepare' | 'discovery' | 'transfer';
  files: ManifestFile[];
  blobs: Blob[];
  sessionId: string;
  index: number;
  offset: number;
  manifestSent: boolean;
  busy: boolean;
  frames: Promise<void>;
  queued: number;
  writes: number;
  requestIds: Set<string>;
  pendingInput?: string;
  promptSuccess: boolean;
  suffix?: string;
  complete: () => void;
};
const operations = new WeakMap<SessionController, Operation>();
// Cancellation can race the next request from Pi. Reply only to that batch,
// never with bytes, so the helper can remove partial files without timing out.
const cancelled = new WeakMap<
  SessionController,
  { batchId: string; generation: number; ownerId: string; replied: boolean }
>();

function cancelInput(controller: SessionController, id: unknown): void {
  const batch = cancelled.get(controller);
  if (
    !batch ||
    batch.replied ||
    controller.disposed ||
    controller.generation !== batch.generation ||
    piOwnerArgs().ownerId !== batch.ownerId ||
    typeof id !== 'string' ||
    !id ||
    id.length > 256
  )
    return;
  batch.replied = true;
  void invoke('send_pi', {
    ownerId: batch.ownerId,
    generation: batch.generation,
    runtimeId: controller.runtimeId,
    request: { type: 'extension_ui_response', id, cancelled: true },
  }).catch(() => undefined);
}

function hasControls(value: string): boolean {
  return Array.from(value).some((character) => {
    const code = character.charCodeAt(0);
    return code < 32 || code === 127;
  });
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
function parse(
  value: unknown,
  max: number,
): Record<string, unknown> | undefined {
  if (typeof value !== 'string' || value.length > max) return;
  try {
    return record(JSON.parse(value));
  } catch {
    return;
  }
}
function verifiedCommands(data: unknown): boolean {
  const commands = record(data)?.commands;
  if (!Array.isArray(commands) || commands.length > 10000) return false;
  const matches = commands.filter(
    (command) => record(command)?.name === TAU_ATTACHMENTS_COMMAND,
  );
  if (matches.length !== 1) return false;
  const command = record(matches[0])!;
  if (
    command.source !== 'extension' ||
    command.description !== 'Private Tau attachment bridge'
  )
    return false;
  const info = command.sourceInfo;
  if (info === undefined) return true;
  const source = record(info);
  if (!source) return false;
  if (source.path === undefined) return true;
  return (
    typeof source.path === 'string' &&
    !hasControls(source.path) &&
    /^\/(?:[^/]+\/)*pi-helpers\/reload-v1-[0-9a-f]{64}\/tau-reload\.ts$/.test(
      source.path,
    )
  );
}

function stageAttachments(
  controller: SessionController,
  submission: AttachmentDraft,
  signal: AbortSignal,
): Promise<string> {
  if (operations.has(controller)) return Promise.reject(new Error(FAILURE));
  return new Promise<string>((resolve, reject) => {
    const selected = submission.files.map((file) => ({ ...file }));
    const generation = controller.generation;
    const runtimeId = controller.runtimeId;
    const sessionId = controller.sessionId;
    const sessionPath = controller.sessionPath;
    const owner = piOwnerArgs();
    let settled = false;
    let idle: ReturnType<typeof setTimeout>;
    const cleanup = (): void => {
      settled = true;
      clearTimeout(idle);
      clearTimeout(total);
      clearInterval(watch);
      signal.removeEventListener('abort', fail);
      if (operations.get(controller) === operation)
        operations.delete(controller);
    };
    const fail = (): void => {
      if (settled) return;
      if (
        signal.aborted &&
        operation.phase === 'transfer' &&
        !operation.suffix
      ) {
        cancelled.set(controller, {
          batchId: operation.batchId,
          generation,
          ownerId: owner.ownerId,
          replied: false,
        });
        cancelInput(controller, operation.pendingInput);
      }
      cleanup();
      reject(new Error(FAILURE));
    };
    const valid = (): boolean =>
      !settled &&
      !signal.aborted &&
      !controller.disposed &&
      !controller.runtimeDisconnected &&
      controller.generation === generation &&
      controller.runtimeId === runtimeId &&
      controller.sessionId === sessionId &&
      controller.sessionPath === sessionPath &&
      controller.attachmentSend?.id === submission.id &&
      piOwnerArgs().ownerId === owner.ownerId &&
      generation > 0;
    const operation: Operation = {
      valid,
      fail,
      touch: () => {
        clearTimeout(idle);
        idle = setTimeout(fail, 15000);
      },
      send: async (request) => {
        if (!valid()) throw new Error(FAILURE);
        operation.writes++;
        try {
          await invoke('send_pi', { ...owner, runtimeId, generation, request });
          if (!valid()) throw new Error(FAILURE);
        } catch {
          fail();
          throw new Error(FAILURE);
        } finally {
          operation.writes--;
        }
        operation.complete();
      },
      batchId: crypto.randomUUID(),
      discoverId: `tau-attachments-discover-${crypto.randomUUID()}`,
      promptId: `tau-attachments-${crypto.randomUUID()}`,
      phase: 'prepare',
      files: [],
      blobs: [],
      sessionId: controller.phantom ? '' : sessionId,
      index: 0,
      offset: 0,
      manifestSent: false,
      busy: false,
      frames: Promise.resolve(),
      queued: 0,
      writes: 0,
      requestIds: new Set(),
      promptSuccess: false,
      complete: () => {
        if (!valid()) {
          fail();
          return;
        }
        if (
          operation.suffix === undefined ||
          !operation.promptSuccess ||
          operation.busy ||
          operation.writes > 0 ||
          operation.queued > 0
        )
          return;
        cleanup();
        resolve(operation.suffix);
      },
    };
    const total = setTimeout(fail, 120000);
    const watch = setInterval(() => {
      if (!valid()) fail();
    }, 100);
    operations.set(controller, operation);
    signal.addEventListener('abort', fail, { once: true });
    operation.touch();
    void (async (): Promise<void> => {
      if (
        !valid() ||
        !UUID.test(operation.batchId) ||
        selected.length < 1 ||
        selected.length > 8
      )
        throw new Error(FAILURE);
      let size = 0;
      for (const file of selected) {
        if (
          !valid() ||
          !file.blob ||
          file.pending ||
          file.error ||
          !Number.isSafeInteger(file.size) ||
          file.size < 0 ||
          file.size > 16 * 1024 * 1024 ||
          file.blob.size !== file.size ||
          typeof file.name !== 'string' ||
          !file.name ||
          file.name.length > 4096
        )
          throw new Error(FAILURE);
        size += file.size;
        if (size > 32 * 1024 * 1024) throw new Error(FAILURE);
        const bytes = await file.blob.arrayBuffer();
        if (bytes.byteLength !== file.size || !valid())
          throw new Error(FAILURE);
        const digest = await crypto.subtle.digest('SHA-256', bytes);
        if (!valid()) throw new Error(FAILURE);
        operation.files.push({
          name: file.name,
          size: file.size,
          sha256: Array.from(new Uint8Array(digest), (byte) =>
            byte.toString(16).padStart(2, '0'),
          ).join(''),
        });
        operation.blobs.push(file.blob);
      }
      if (JSON.stringify({ files: operation.files }).length > 32768)
        throw new Error(FAILURE);
      operation.phase = 'discovery';
      operation.touch();
      await operation.send({ id: operation.discoverId, type: 'get_commands' });
    })().catch(fail);
  });
}

function advanceEmpty(operation: Operation): void {
  while (
    operation.index < operation.files.length &&
    operation.files[operation.index]!.size === 0
  )
    operation.index++;
}
async function reply(
  operation: Operation,
  event: Record<string, unknown>,
): Promise<void> {
  const request =
    typeof event.title === 'string'
      ? parse(event.title.slice(PREFIX.length), 1024)
      : undefined;
  if (
    !request ||
    operation.phase !== 'transfer' ||
    operation.busy ||
    operation.suffix !== undefined ||
    event.method !== 'input' ||
    typeof event.id !== 'string' ||
    !event.id ||
    event.id.length > 256 ||
    operation.requestIds.has(event.id) ||
    request.batchId !== operation.batchId ||
    typeof request.sessionId !== 'string' ||
    !request.sessionId ||
    request.sessionId.length > 256 ||
    hasControls(request.sessionId) ||
    (operation.sessionId && operation.sessionId !== request.sessionId)
  )
    throw new Error(FAILURE);
  operation.sessionId = request.sessionId;
  operation.requestIds.add(event.id);
  operation.busy = true;
  let value: string;
  if (!operation.manifestSent) {
    if (request.index !== -1 || request.offset !== 0) throw new Error(FAILURE);
    value = JSON.stringify({ files: operation.files });
    operation.manifestSent = true;
    advanceEmpty(operation);
  } else {
    if (
      request.index !== operation.index ||
      request.offset !== operation.offset ||
      operation.index >= operation.files.length
    )
      throw new Error(FAILURE);
    const blob = operation.blobs[operation.index]!;
    const bytes = new Uint8Array(
      await blob
        .slice(operation.offset, operation.offset + CHUNK)
        .arrayBuffer(),
    );
    if (bytes.length !== Math.min(CHUNK, blob.size - operation.offset))
      throw new Error(FAILURE);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 8192)
      binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    value = btoa(binary);
    operation.offset += bytes.length;
    if (operation.offset === blob.size) {
      operation.index++;
      operation.offset = 0;
      advanceEmpty(operation);
    }
  }
  operation.pendingInput = undefined;
  await operation.send({ type: 'extension_ui_response', id: event.id, value });
  operation.busy = false;
  operation.touch();
  operation.complete();
}

function acceptStatus(
  operation: Operation,
  event: Record<string, unknown>,
): void {
  const status = parse(event.statusText, 65536);
  if (
    !status ||
    operation.phase !== 'transfer' ||
    !operation.manifestSent ||
    operation.index !== operation.files.length ||
    operation.suffix !== undefined ||
    status.batchId !== operation.batchId ||
    status.sessionId !== operation.sessionId ||
    Object.keys(status).sort().join(',') !== 'batchId,files,sessionId,suffix' ||
    !Array.isArray(status.files) ||
    status.files.length !== operation.files.length
  )
    throw new Error(FAILURE);
  const paths: string[] = [];
  for (let index = 0; index < status.files.length; index++) {
    const file = record(status.files[index]);
    const original = operation.files[index]!;
    if (
      !file ||
      Object.keys(file).sort().join(',') !== 'name,path,sha256,size' ||
      typeof file.name !== 'string' ||
      file.name.length > 128 ||
      !new RegExp(`^${index + 1}-[a-zA-Z0-9._-]+$`).test(file.name) ||
      file.size !== original.size ||
      file.sha256 !== original.sha256 ||
      typeof file.path !== 'string' ||
      file.path.length > 4096 ||
      !file.path.startsWith('/') ||
      hasControls(file.path) ||
      file.path
        .slice(1)
        .split('/')
        .some((part) => !part || part === '.' || part === '..') ||
      !file.path.endsWith(`/${operation.batchId}/${file.name}`)
    )
      throw new Error(FAILURE);
    paths.push(file.path);
  }
  const suffix = `Attached files:\n${paths.join('\n')}`;
  if (status.suffix !== suffix || !parseAttachmentReferences(suffix))
    throw new Error(FAILURE);
  operation.suffix = suffix;
  operation.touch();
  operation.complete();
}

// Reserved frames never enter normal dialogs, RPC telemetry, or prompt admission,
// even after the authorizing operation has expired.
function handleAttachmentFrame(
  controller: SessionController,
  event: Record<string, unknown>,
): boolean {
  const response =
    event.type === 'response' &&
    typeof event.id === 'string' &&
    event.id.startsWith('tau-attachments-');
  const ui =
    event.type === 'extension_ui_request' &&
    ((typeof event.title === 'string' &&
      event.title.startsWith(TAU_ATTACHMENTS_COMMAND)) ||
      event.statusKey === TAU_ATTACHMENTS_COMMAND);
  if (!response && !ui) return false;
  const aborted = cancelled.get(controller);
  if (ui && aborted) {
    const batch =
      event.method === 'input' && typeof event.title === 'string'
        ? parse(event.title.slice(PREFIX.length), 1024)
        : parse(event.statusText, 65536);
    if (batch?.batchId === aborted.batchId) {
      if (event.method === 'input') cancelInput(controller, event.id);
      return true;
    }
  }
  const operation = operations.get(controller);
  if (!operation) return true;
  if (!operation.valid()) {
    operation.fail();
    return true;
  }
  try {
    if (response) {
      if (event.id === operation.discoverId) {
        if (
          operation.phase !== 'discovery' ||
          event.command !== 'get_commands' ||
          event.success !== true ||
          !verifiedCommands(event.data)
        )
          throw new Error(FAILURE);
        operation.phase = 'transfer';
        operation.touch();
        void operation
          .send({
            id: operation.promptId,
            type: 'prompt',
            message: `/${TAU_ATTACHMENTS_COMMAND} ${operation.batchId}`,
          })
          .catch(operation.fail);
      } else if (event.id === operation.promptId) {
        if (
          operation.phase !== 'transfer' ||
          event.command !== 'prompt' ||
          event.success !== true ||
          operation.promptSuccess ||
          record(event.data)?.disposition === 'rejected'
        )
          throw new Error(FAILURE);
        operation.promptSuccess = true;
        operation.touch();
        operation.complete();
      }
    } else {
      if (++operation.queued > 2) throw new Error(FAILURE);
      if (
        event.method === 'input' &&
        typeof event.title === 'string' &&
        typeof event.id === 'string' &&
        parse(event.title.slice(PREFIX.length), 1024)?.batchId ===
          operation.batchId
      )
        operation.pendingInput = event.id;
      operation.frames = operation.frames
        .then(async () => {
          if (!operation.valid()) throw new Error(FAILURE);
          if (event.statusKey === TAU_ATTACHMENTS_COMMAND) {
            if (event.method !== 'setStatus') throw new Error(FAILURE);
            acceptStatus(operation, event);
          } else {
            await reply(operation, event);
          }
          operation.queued--;
          operation.complete();
        })
        .catch(operation.fail);
    }
  } catch {
    operation.fail();
  }
  return true;
}

export { stageAttachments, handleAttachmentFrame };
