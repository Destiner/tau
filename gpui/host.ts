import { computed, ref } from '@vue/reactivity';

import { state } from '../src/composables/state';
import type { NativeTransport } from '../src/lib/native-transport';
import { watch, watchEffect } from '../src/lib/observation';
import type { PiBridgeEvent } from '../src/lib/pi/bridge';

import recoverAttachments from './attachment-recovery';
import { captureDrafts, type Draft, restoreDrafts } from './drafts';
import Formatter from './format';
import createSession, { type Action } from './session';
import { sameMessage } from './transcript';

interface Reply {
  reply: number;
  ok: boolean;
  value: unknown;
}

interface Pending {
  resolve: (result: unknown) => void;
  reject: (failure: unknown) => void;
}

const pending = new Map<number, Pending>();
let nextId = 0;
let receive: ((event: PiBridgeEvent) => void) | undefined;
let blocked = false;
let closing = false;
let sealed = false;
let checkpointing = false;
const localWork = new Set<Promise<unknown>>();
const mutations = new Set([
  'import_project',
  'remove_project',
  'import_remote_project',
  'forget_ssh_destination',
  'set_active_session',
  'set_active_project',
  'set_project_collapsed',
  'register_session',
  'archive_session',
  'unarchive_session',
  'rename_project',
  'reorder_projects',
]);

function track(task: Promise<unknown>): void {
  localWork.add(task);
  const done = (): void => {
    localWork.delete(task);
  };
  void task.then(done, done);
}

const maxFrame = 32 * 1024 * 1024;
let outputSeq = 0;
function write(frame: object): void {
  const line = JSON.stringify({ seq: ++outputSeq, ...frame }) + '\n';
  if (Buffer.byteLength(line) > maxFrame) process.exit(1);
  const writable = process.stdout.write(line);
  if (!writable && !blocked) {
    blocked = true;
    process.stdout.once('drain', () => {
      blocked = false;
      flush();
    });
  }
}

const native: NativeTransport = {
  invoke<T>(command: string, args = {}): Promise<T> {
    if (sealed) return Promise.reject(new Error('Session closed'));
    if (pending.size >= 256)
      return Promise.reject(new Error('Native bridge is busy'));
    const id = ++nextId;
    const result = new Promise<unknown>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      write({ kind: 'invoke', id, command, args });
    }) as Promise<T>;
    if (mutations.has(command)) track(result);
    return result;
  },
  listen(handler) {
    receive = handler;
    return () => {
      if (receive === handler) receive = undefined;
    };
  },
};

const app = process.env.TAU_GPUI_RUNTIME === 'app';
const isolated = process.env.TAU_GPUI_RUNTIME === 'isolated';
if (app) {
  const parent = Number(process.env.TAU_GPUI_NATIVE_PARENT);
  setInterval(() => {
    if (process.ppid !== parent) process.exit(1);
  }, 1000).unref();
}
const connected = app || isolated;
const session = createSession(process.argv[2], connected ? native : undefined);
const ack = ref(0);
const records = computed(() => (connected ? captureDrafts() : []));
let ready = false;
let dirty = false;
let previous: typeof session.view.value | undefined;

let projectedSource: typeof session.view.value.messages | undefined;
const formatter = new Formatter(() => {
  projectedSource = undefined;
  schedule();
});
function schedule(): void {
  if (!dirty) setImmediate(flush);
  dirty = true;
}

// Only coalesce render frames. Native commands, RPC events and acknowledgements
// must remain ordered even when a large transcript fills the pipe.
function flush(): void {
  if (blocked || closing || !dirty) return;
  dirty = false;
  const snapshot = session.view.value;
  // Editor-only acknowledgements retain the computed, immutable transcript.
  // Worker completion invalidates it even when the source itself did not change.
  const reuse =
    previous?.target === snapshot.target &&
    projectedSource === snapshot.messages;
  const view = {
    ...snapshot,
    messages: reuse
      ? previous!.messages
      : snapshot.messages.map((m) => ({
          ...m,
          details: { ...m.details },
        })),
  };
  if (!reuse) formatter.project(view.target, view.messages);
  projectedSource = snapshot.messages;
  let keep = reuse ? view.messages.length : 0;
  if (!reuse && previous?.target === view.target) {
    while (keep < view.messages.length) {
      const a = previous.messages[keep];
      const b = view.messages[keep]!;
      if (!a || !sameMessage(a, b)) break;
      keep++;
    }
  }
  write({
    kind: 'view',
    keep,
    value: {
      ...view,
      drafts: records.value,
      ack: ack.value,
      messages: view.messages.slice(keep),
    },
  });
  previous = view;
}

let attachmentStore: Awaited<ReturnType<typeof recoverAttachments>> | undefined;
async function start(drafts: Draft[]): Promise<void> {
  await session.initialize();
  const persistFiles = app || (isolated && process.platform === 'linux');
  if (drafts.length || persistFiles) {
    if (!connected) process.exit(1);
    // initialize can resolve after process launch but before Pi's identity
    // arrives. Only attach saved work to a settled bootstrap identity.
    const loading = (): boolean =>
      state.controllers.some(
        (c) => c.starting || c.syncing || c.connectingRemote,
      );
    const settled = async (): Promise<void> => {
      if (!loading()) return;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          stop();
          reject(
            new Error(
              'Attachment recovery is waiting for the session. Relaunch to retry.',
            ),
          );
        }, 15000);
        const stop = watch(loading, (busy) => {
          if (!busy) {
            clearTimeout(timer);
            stop();
            resolve();
          }
        });
      });
    };
    if (persistFiles)
      attachmentStore = await recoverAttachments(drafts, settled);
    else {
      await settled();
      restoreDrafts(drafts);
    }
    if (drafts.length) await session.resumeActive();
  }
  ready = true;
  watchEffect(() => {
    void ack.value;
    void session.view.value;
    void records.value;
    schedule();
  });
}

type Input = { seq: number } & (
  | { restore: Draft[] }
  | { drain: number }
  | { ping: true }
  | Reply
  | { event: PiBridgeEvent }
  | { id: number; action: Action }
);
let inputSeq = 0;
function read(line: string): void {
  const item: Input = JSON.parse(line);
  const count = Object.keys(item).length;
  if (item.seq !== ++inputSeq) process.exit(1);
  if (inputSeq === 1) {
    if (count !== 2 || !('restore' in item) || !Array.isArray(item.restore))
      process.exit(1);
    void start(item.restore).catch(() => process.exit(1));
  } else if (
    'drain' in item &&
    count === 2 &&
    connected &&
    ready &&
    item.drain === ack.value
  ) {
    void finish(true).catch(() => process.exit(1));
  } else if ('ping' in item && item.ping === true && count === 2) {
    write({ kind: 'pong' });
  } else if (
    'reply' in item &&
    count === 4 &&
    typeof item.ok === 'boolean' &&
    'value' in item
  ) {
    const request = pending.get(item.reply);
    if (!request) process.exit(1);
    pending.delete(item.reply);
    if (item.ok) request.resolve(item.value);
    else request.reject(item.value);
  } else if ('event' in item && count === 2 && receive) {
    if (!checkpointing) receive(item.event);
  } else if (
    'action' in item &&
    count === 3 &&
    ready &&
    item.id === ack.value + 1 &&
    item.action &&
    typeof item.action.type === 'string'
  ) {
    const task = session.dispatch(item.action).catch(() => process.exit(1));
    // Keep local work ordered through shutdown, but never await a model turn.
    switch (item.action.type) {
      case 'attachments':
      case 'settings':
      case 'projects':
      case 'workspace':
      case 'toggle':
      case 'archive':
      case 'unarchive':
      case 'archiveActive':
        track(task);
    }
    ack.value = item.id;
  } else process.exit(1);
}

// Bound partial lines as well as complete frames, preserving split UTF-8.
const decoder = new TextDecoder('utf-8', { fatal: true });
let partial: Buffer[] = [];
let bytes = 0;
process.stdin.on('data', (chunk: Buffer) => {
  try {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const part = chunk.subarray(start, newline < 0 ? undefined : newline);
      bytes += part.length;
      if (bytes >= maxFrame) process.exit(1);
      partial.push(part);
      if (newline < 0) break;
      read(decoder.decode(Buffer.concat(partial, bytes)));
      partial = [];
      bytes = 0;
      start = newline + 1;
    }
  } catch {
    process.exit(1);
  }
});
async function finish(ordered: boolean): Promise<void> {
  closing = true;
  ready = false;
  formatter.dispose();
  let drafts: Draft[] = [];
  try {
    // A login dispatch can be waiting for input. Close its owner before
    // waiting on that dispatch, while the private reply lane is still open.
    const closingLogin = session.view.value.settings.providerForm !== null;
    if (closingLogin) await session.drainSettings();
    // Dispatch may enqueue a second registry write after its first reply.
    while (localWork.size) await Promise.all(localWork);
    // Keep the bridge open through helper close and any read-only reconciliation.
    if (ordered && !closingLogin) await session.drainSettings();
    // Freeze incoming Pi events before the final snapshot. A turn still in
    // flight is uncertain; never let a late delivery change just one store.
    checkpointing = true;
    while (localWork.size) await Promise.all(localWork);
    await attachmentStore?.stop();
    while (localWork.size) await Promise.all(localWork);
    if (ordered) drafts = captureDrafts();
  } finally {
    sealed = true;
    session.dispose();
  }
  if (ordered) {
    const line =
      JSON.stringify({
        seq: ++outputSeq,
        kind: 'drained',
        ack: ack.value,
        drafts,
      }) + '\n';
    if (Buffer.byteLength(line) > maxFrame) process.exit(1);
    await new Promise<void>((resolve, reject) =>
      process.stdout.write(line, (error) =>
        error ? reject(error) : resolve(),
      ),
    );
  }
  process.exit(bytes ? 1 : 0);
}

process.stdin.on('end', () => {
  // No pending native mutation can ever receive its reply after a lost pipe.
  if (app && !closing) process.exit(1);
  if (!closing) void finish(false).catch(() => process.exit(1));
});
