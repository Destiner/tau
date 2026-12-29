import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

import type { SessionController } from '../../../composables/state';
import type { AttachmentDraft } from '../../attachments';
import { TAU_ATTACHMENTS_COMMAND } from '../extension-command';

import { handleAttachmentFrame, stageAttachments } from './attachment-transfer';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('../../native-transport', () => ({ invoke }));
vi.mock('../ownership', () => ({
  piOwnerArgs: (): { ownerId: string } => ({ ownerId: 'owner' }),
}));

function controller(phantom = false): SessionController {
  return {
    runtimeId: 'runtime',
    generation: 3,
    sessionId: 'session',
    sessionPath: '/session',
    phantom,
    attachmentSend: { id: 'submission' },
  } as SessionController;
}
function submission(blobs = [new Blob(['hello'])]): AttachmentDraft {
  return {
    id: 'submission',
    draft: 'Read this',
    files: blobs.map((blob, index) => ({
      id: String(index),
      name: 'same name.txt',
      size: blob.size,
      blob,
    })),
  };
}
function requests(): Record<string, unknown>[] {
  return invoke.mock.calls.map((call) => call[1].request);
}
async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}
async function until(predicate: () => boolean): Promise<void> {
  for (let index = 0; index < 100 && !predicate(); index++) await flush();
  expect(predicate()).toBe(true);
}
function response(
  c: SessionController,
  request: Record<string, unknown>,
  data?: unknown,
  success = true,
): void {
  expect(
    handleAttachmentFrame(c, {
      type: 'response',
      command: request.type,
      id: request.id,
      success,
      data,
    }),
  ).toBe(true);
}
async function discover(
  c: SessionController,
  commands?: unknown[],
): Promise<string> {
  await until(() => requests().length > 0);
  const request = requests()[0]!;
  expect(request.type).toBe('get_commands');
  expect(request.id).toMatch(/^tau-attachments-discover-/);
  response(c, request, {
    commands: commands ?? [
      {
        name: TAU_ATTACHMENTS_COMMAND,
        description: 'Private Tau attachment bridge',
        source: 'extension',
        sourceInfo: {
          path: `/tmp/pi-helpers/reload-v1-${'a'.repeat(64)}/tau-reload.ts`,
        },
      },
    ],
  });
  await flush();
  return String(requests()[1]?.message).split(' ')[1]!;
}
function input(
  c: SessionController,
  batchId: string,
  index: number,
  offset = 0,
  sessionId = 'session',
  id = `${index}-${offset}`,
): void {
  expect(
    handleAttachmentFrame(c, {
      type: 'extension_ui_request',
      method: 'input',
      id,
      title: `${TAU_ATTACHMENTS_COMMAND}:${JSON.stringify({ batchId, sessionId, index, offset })}`,
    }),
  ).toBe(true);
}
async function manifest(
  c: SessionController,
  batchId: string,
  sessionId = 'session',
): Promise<{ name: string; size: number; sha256: string }[]> {
  input(c, batchId, -1, 0, sessionId);
  await until(() =>
    requests().some((request) => request.type === 'extension_ui_response'),
  );
  return JSON.parse(String(requests().at(-1)!.value)).files;
}
function status(
  c: SessionController,
  batchId: string,
  files: { name: string; size: number; sha256: string }[],
  sessionId = 'session',
  patch = {},
): string {
  const staged = files.map((file, index) => ({
    ...file,
    name: `${index + 1}-same_name.txt`,
    path: `/tmp/tau-attachments-42-fixture/${batchId}/${index + 1}-same_name.txt`,
  }));
  const suffix = `Attached files:\n${staged.map((file) => file.path).join('\n')}`;
  handleAttachmentFrame(c, {
    type: 'extension_ui_request',
    method: 'setStatus',
    statusKey: TAU_ATTACHMENTS_COMMAND,
    statusText: JSON.stringify({
      batchId,
      sessionId,
      files: staged,
      suffix,
      ...patch,
    }),
  });
  return suffix;
}

beforeEach(() => {
  invoke.mockReset();
  invoke.mockResolvedValue(undefined);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('private attachment transfer', () => {
  it('discovers fresh, transfers raw chunks in order, checks actual hashes and requires both acknowledgements', async () => {
    const c = controller();
    const bytes = new Uint8Array(262147).map((_, index) => index % 256);
    const done = stageAttachments(
      c,
      submission([new Blob([bytes]), new Blob([])]),
      new AbortController().signal,
    );
    const batch = await discover(c);
    const files = await manifest(c, batch);
    expect(files[0]!.name).toBe('same name.txt');
    expect(files[0]!.sha256).toBe(
      Array.from(
        new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
        (byte) => byte.toString(16).padStart(2, '0'),
      ).join(''),
    );
    input(c, batch, 0);
    await until(() => requests().length === 4);
    expect(atob(String(requests()[3]!.value)).length).toBe(262144);
    let finishWrite!: () => void;
    invoke.mockImplementationOnce(
      () => new Promise<void>((resolve) => (finishWrite = resolve)),
    );
    input(c, batch, 0, 262144);
    await until(() => requests().length === 5);
    expect(atob(String(requests()[4]!.value))).toBe(
      String.fromCharCode(...bytes.slice(262144)),
    );
    const suffix = status(c, batch, files);
    let resolved = false;
    void done.then(() => {
      resolved = true;
    });
    await flush();
    expect(resolved).toBe(false);
    response(c, requests()[1]!);
    await flush();
    expect(resolved).toBe(false);
    finishWrite();
    await expect(done).resolves.toBe(suffix);
    expect(
      requests().filter((request) => request.type === 'prompt'),
    ).toHaveLength(1);
    expect(
      invoke.mock.calls.every(
        (call) => call[1].generation === 3 && call[1].ownerId === 'owner',
      ),
    ).toBe(true);
  });

  it.each([
    'missing',
    'duplicate',
    'wrong description',
    'wrong source',
    'wrong provenance',
  ])('fails closed for %s helper', async (reason) => {
    const c = controller();
    const done = stageAttachments(
      c,
      submission(),
      new AbortController().signal,
    );
    const rejected = expect(done).rejects.toThrow(
      'Could not prepare attachments.',
    );
    const command = {
      name: TAU_ATTACHMENTS_COMMAND,
      source: reason === 'wrong source' ? 'prompt' : 'extension',
      description:
        reason === 'wrong description'
          ? 'unexpected'
          : 'Private Tau attachment bridge',
      ...(reason === 'wrong provenance'
        ? { sourceInfo: { path: '/tmp/tau-reload.ts' } }
        : {}),
    };
    await discover(
      c,
      reason === 'missing'
        ? []
        : reason === 'duplicate'
          ? [command, command]
          : [command],
    );
    await rejected;
    expect(requests()).toHaveLength(1);
  });

  it.each([
    'wrong batch',
    'wrong session',
    'wrong offset',
    'duplicate manifest',
    'bad digest',
    'bad suffix',
    'traversal',
    'prompt failure',
  ])('rejects %s without admitting a user message', async (reason) => {
    const c = controller();
    const done = stageAttachments(
      c,
      submission(),
      new AbortController().signal,
    );
    const rejected = expect(done).rejects.toThrow(
      'Could not prepare attachments.',
    );
    const batch = await discover(c);
    const files = await manifest(c, batch);
    if (reason === 'wrong batch') input(c, crypto.randomUUID(), 0);
    else if (reason === 'wrong session') input(c, batch, 0, 0, 'other');
    else if (reason === 'wrong offset') input(c, batch, 0, 1);
    else if (reason === 'duplicate manifest') input(c, batch, -1);
    else if (reason === 'prompt failure')
      response(c, requests()[1]!, undefined, false);
    else {
      input(c, batch, 0);
      await until(() => requests().length === 4);
      const patch =
        reason === 'bad suffix'
          ? { suffix: 'not exact' }
          : {
              files: [
                {
                  name: '1-test.txt',
                  size: 5,
                  sha256:
                    reason === 'bad digest' ? '0'.repeat(64) : files[0]!.sha256,
                  path: `/tmp/../${batch}/1-test.txt`,
                },
              ],
            };
      status(c, batch, files, 'session', patch);
    }
    await rejected;
  });

  it.each([
    'abort',
    'generation',
    'submission',
    'session',
    'disposed',
    'owner timeout',
  ])('stops on %s and absorbs late private frames', async (reason) => {
    const c = controller();
    const abort = new AbortController();
    const done = stageAttachments(c, submission(), abort.signal);
    const rejected = expect(done).rejects.toThrow(
      'Could not prepare attachments.',
    );
    const batch = await discover(c);
    if (reason === 'abort') abort.abort();
    else if (reason === 'generation') c.generation++;
    else if (reason === 'submission') c.attachmentSend = undefined;
    else if (reason === 'session') c.sessionId = 'replaced';
    else if (reason === 'disposed') c.disposed = true;
    else {
      vi.useFakeTimers();
      // Reset inactivity through a valid discovery-independent input.
      input(c, batch, -1);
      await vi.advanceTimersByTimeAsync(15001);
    }
    if (reason !== 'owner timeout') input(c, batch, -1);
    await rejected;
    const count = requests().length;
    input(c, batch, 0);
    response(c, requests()[1]!);
    expect(requests()).toHaveLength(count);
  });

  it('cancels an outstanding chunk request without sending more bytes or breaking retry', async () => {
    const c = controller();
    const abort = new AbortController();
    const done = stageAttachments(c, submission(), abort.signal);
    const batch = await discover(c);
    await manifest(c, batch);
    input(c, batch, 0);
    abort.abort();
    await expect(done).rejects.toThrow('Could not prepare attachments.');
    expect(requests().at(-1)).toEqual({
      type: 'extension_ui_response',
      id: '0-0',
      cancelled: true,
    });
    invoke.mockClear();
    const retry = stageAttachments(
      c,
      submission(),
      new AbortController().signal,
    );
    const next = await discover(c);
    handleAttachmentFrame(c, {
      type: 'extension_ui_request',
      method: 'setStatus',
      statusKey: TAU_ATTACHMENTS_COMMAND,
      statusText: JSON.stringify({
        batchId: batch,
        sessionId: 'session',
        error: true,
      }),
    });
    const files = await manifest(c, next);
    input(c, next, 0);
    await until(() => requests().length === 4);
    const suffix = status(c, next, files);
    response(c, requests()[1]!);
    await expect(retry).resolves.toBe(suffix);
  });

  it('binds a phantom to the helper Pi identity, and supports empty files without chunk requests', async () => {
    const c = controller(true);
    const done = stageAttachments(
      c,
      submission([new Blob([])]),
      new AbortController().signal,
    );
    const batch = await discover(c);
    const files = await manifest(c, batch, 'actual-pi-session');
    response(c, requests()[1]!);
    const suffix = status(c, batch, files, 'actual-pi-session');
    await expect(done).resolves.toBe(suffix);
    expect(requests()).toHaveLength(3);
  });

  it('does not consume ordinary dialogs or responses, but hides unsolicited private frames', () => {
    const c = controller();
    expect(
      handleAttachmentFrame(c, {
        type: 'extension_ui_request',
        method: 'input',
        title: 'Normal',
      }),
    ).toBe(false);
    expect(handleAttachmentFrame(c, { type: 'response', id: 'normal-1' })).toBe(
      false,
    );
    input(c, crypto.randomUUID(), 0);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('bounds a blocked native write and suppresses its late completion', async () => {
    const c = controller();
    let release!: () => void;
    invoke.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const done = stageAttachments(
      c,
      submission(),
      new AbortController().signal,
    );
    const rejected = expect(done).rejects.toThrow(
      'Could not prepare attachments.',
    );
    await until(() => requests().length === 1);
    vi.useFakeTimers();
    // Reset the deadline after installing the fake clock.
    response(c, requests()[0]!, {
      commands: [
        {
          name: TAU_ATTACHMENTS_COMMAND,
          source: 'extension',
          description: 'Private Tau attachment bridge',
        },
      ],
    });
    await vi.advanceTimersByTimeAsync(15001);
    await rejected;
    release();
    await vi.advanceTimersByTimeAsync(1);
    expect(requests()).toHaveLength(2);
  });

  it('isolates two concurrent controllers and prevents duplicate operations', async () => {
    const left = controller();
    const right = controller();
    right.runtimeId = 'other-runtime';
    const leftAbort = new AbortController();
    const rightAbort = new AbortController();
    const a = stageAttachments(left, submission(), leftAbort.signal);
    const b = stageAttachments(right, submission(), rightAbort.signal);
    const rejectedA = expect(a).rejects.toThrow(
      'Could not prepare attachments.',
    );
    const rejectedB = expect(b).rejects.toThrow(
      'Could not prepare attachments.',
    );
    await expect(
      stageAttachments(left, submission(), leftAbort.signal),
    ).rejects.toThrow('Could not prepare attachments.');
    await until(() => requests().length === 2);
    leftAbort.abort();
    await rejectedA;
    expect(invoke.mock.calls.map((call) => call[1].runtimeId).sort()).toEqual([
      'other-runtime',
      'runtime',
    ]);
    rightAbort.abort();
    await rejectedB;
  });

  it('bounds input before discovery and returns only generic errors', async () => {
    const c = controller();
    await expect(
      stageAttachments(
        c,
        submission(Array.from({ length: 9 }, () => new Blob(['private']))),
        new AbortController().signal,
      ),
    ).rejects.toThrow('Could not prepare attachments.');
    expect(invoke).not.toHaveBeenCalled();
  });
});
