import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';

import { afterAll, describe, expect, it, vi, type Mock } from 'vitest';

import { parseAttachmentReferences } from '../src/lib/attachment-references';
import register from '../src-tauri/pi-extensions/tau-reload';

type API = Parameters<typeof register>[0];
type Command = Parameters<API['registerCommand']>[1];
type Context = Parameters<Command['handler']>[1];
type Result = {
  batchId: string;
  sessionId: string;
  error?: boolean;
  suffix: string;
  files: { name: string; path: string; size: number; sha256: string }[];
};
const roots = new Set<string>();
const NAME = 'tau-internal-attachments-v1';
function digest(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}
function setup(
  bytes: Buffer[] = [Buffer.from('fixture')],
  names = bytes.map(() => '../test name.txt'),
): {
  command: Command;
  ctx: Context;
  input: Mock<(title: string) => Promise<string>>;
  statuses: Result[];
  emit: ReturnType<typeof vi.fn>;
  requests: { index: number; offset: number }[];
} {
  let command: Command | undefined;
  const statuses: Result[] = [];
  const requests: { index: number; offset: number }[] = [];
  const emit = vi.fn();
  register({
    on: vi.fn(),
    events: { emit },
    registerCommand: (name, value) => {
      if (name === NAME) {
        expect(value.description).toBe('Private Tau attachment bridge');
        command = value;
      }
    },
  });
  const input = vi.fn(async (title: string) => {
    expect(title.startsWith(`${NAME}:`)).toBe(true);
    const request = JSON.parse(title.slice(NAME.length + 1));
    expect(request.sessionId).toBe('pi-session');
    requests.push(request);
    if (request.index === -1)
      return JSON.stringify({
        files: bytes.map((data, index) => ({
          name: names[index],
          size: data.length,
          sha256: digest(data),
        })),
      });
    return bytes[request.index]!.subarray(
      request.offset,
      request.offset + 262144,
    ).toString('base64');
  });
  const ctx: Context = {
    isIdle: () => false,
    sessionManager: { getSessionId: () => 'pi-session' },
    ui: {
      input,
      setStatus: (key, value) => {
        expect(key).toBe(NAME);
        const result: Result = JSON.parse(value);
        statuses.push(result);
        if (!result.error) roots.add(dirname(dirname(result.files[0]!.path)));
      },
    },
  };
  return { command: command!, ctx, input, statuses, emit, requests };
}
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

describe('private attachment helper', () => {
  it('reaps only marked abandoned staging roots inside its private namespace', async () => {
    const temp = realpathSync.native(
      mkdtempSync(join(os.tmpdir(), 'tau-helper-cleanup-test-')),
    );
    const key = Symbol.for('tau.attachments.v1');
    const globals = globalThis as typeof globalThis & {
      [key]?: { root?: string };
    };
    const previous = globals[key];
    const exitListeners = process.listeners('exit');
    const old = new Date(Date.now() - 2 * 86400000);
    const marker = '.tau-attachment-helper-v1';
    vi.stubEnv('TMPDIR', temp);
    const kill = vi.spyOn(process, 'kill').mockImplementation((pid) => {
      if (pid === 123456) return true;
      throw Object.assign(new Error('fixture'), {
        code: pid === 123457 ? 'EPERM' : 'ESRCH',
      });
    });
    delete globals[key];
    try {
      const first = setup();
      await first.command.handler(randomUUID(), first.ctx);
      expect(first.statuses[0]?.error).toBeUndefined();
      expect(
        parseAttachmentReferences(first.statuses[0]!.suffix)?.files,
      ).toHaveLength(1);
      const abandoned = dirname(dirname(first.statuses[0]!.files[0]!.path));
      const namespace = dirname(abandoned);
      expect(dirname(namespace)).toBe(temp);
      expect(readFileSync(join(abandoned, marker), 'utf8')).toBe(
        `tau-attachment-helper-v1\n${process.pid}\n`,
      );
      const survivors: string[] = [];
      let index = 0;
      const clone = (pid = process.pid): string => {
        const path = join(
          namespace,
          `tau-attachments-${pid}-${String(++index).padStart(6, '0')}`,
        );
        cpSync(abandoned, path, { recursive: true });
        writeFileSync(join(path, marker), `tau-attachment-helper-v1\n${pid}\n`);
        survivors.push(path);
        return path;
      };
      const missing = clone();
      rmSync(join(missing, marker));
      const wrong = clone();
      writeFileSync(join(wrong, marker), 'unrelated application');
      const wrongPid = clone();
      writeFileSync(join(wrongPid, marker), 'tau-attachment-helper-v1\n1\n');
      const markerLink = clone();
      rmSync(join(markerLink, marker));
      symlinkSync(join(abandoned, marker), join(markerLink, marker));
      const extra = clone();
      writeFileSync(join(extra, 'user-notes.txt'), 'keep');
      const unexpectedFile = clone();
      const batch = readdirSync(unexpectedFile).find(
        (name) => name !== marker,
      )!;
      writeFileSync(join(unexpectedFile, batch, 'notes.txt'), 'keep');
      const linkedBatch = clone();
      rmSync(join(linkedBatch, batch), { recursive: true });
      symlinkSync(join(abandoned, batch), join(linkedBatch, batch));
      const linkedFile = clone();
      const file = readdirSync(join(linkedFile, batch))[0]!;
      rmSync(join(linkedFile, batch, file));
      symlinkSync(join(abandoned, batch, file), join(linkedFile, batch, file));
      const publicMarker = clone();
      chmodSync(join(publicMarker, marker), 0o644);
      const publicFile = clone();
      chmodSync(join(publicFile, batch, file), 0o644);
      const publicRoot = clone();
      chmodSync(publicRoot, 0o755);
      const linkedRoot = join(
        namespace,
        `tau-attachments-${process.pid}-linked`,
      );
      symlinkSync(abandoned, linkedRoot);
      survivors.push(linkedRoot);
      clone(123456); // A live process still owns this root.
      clone(123457); // Permission denial does not prove abandonment.
      const malformed = join(namespace, 'tau-attachments-0-abcdef');
      cpSync(abandoned, malformed, { recursive: true });
      survivors.push(malformed);
      // Even a matching marker and layout outside the namespace confer no ownership.
      for (const name of [
        `tau-attachments-${process.pid}-abcdef`,
        `runtime-${process.pid}-abcdef`,
        'unrelated',
      ]) {
        const path = join(temp, name);
        cpSync(abandoned, path, { recursive: true });
        survivors.push(path);
      }
      for (const path of [...survivors, abandoned]) utimesSync(path, old, old);
      const recent = clone();
      const partial = join(abandoned, `${randomUUID()}.partial`);
      mkdirSync(partial, { mode: 0o700 });
      writeFileSync(join(partial, '1-incomplete.txt'), 'partial', {
        mode: 0o600,
      });
      utimesSync(abandoned, old, old);
      globals[key]!.root = undefined;
      const next = setup();
      await next.command.handler(randomUUID(), next.ctx);
      expect(next.statuses[0]?.error).toBeUndefined();
      expect(existsSync(abandoned)).toBe(false);
      for (const path of survivors) expect(lstatSync(path)).toBeDefined();
      expect(existsSync(recent)).toBe(true);
      expect(kill).toHaveBeenCalledWith(process.pid, 0);
      roots.delete(abandoned);
      roots.delete(dirname(dirname(next.statuses[0]!.files[0]!.path)));
    } finally {
      globals[key] = previous;
      for (const listener of process.listeners('exit')) {
        if (!exitListeners.includes(listener))
          process.removeListener('exit', listener);
      }
      kill.mockRestore();
      vi.unstubAllEnvs();
      rmSync(temp, { recursive: true, force: true });
    }
  });
  it('streams ordered binary/remainder/empty files, sanitizes names and publishes once even while busy', async () => {
    const binary = Buffer.alloc(262147, 0xff);
    const zero = Buffer.alloc(0);
    const run = setup(
      [binary, zero, Buffer.from('x')],
      ['../a\\photo !.png', '../a\\photo !.png', '\u0000' + '界'.repeat(200)],
    );
    const batchId = randomUUID();
    await run.command.handler(batchId, run.ctx);
    expect(run.statuses).toHaveLength(1);
    const result = run.statuses[0]!;
    expect(run.emit).toHaveBeenCalledExactlyOnceWith(
      'tau:attachments:staged:v1',
      result,
    );
    expect(result.batchId).toBe(batchId);
    expect(result.files.map((f) => f.name).slice(0, 2)).toEqual([
      '1-photo__.png',
      '2-photo__.png',
    ]);
    for (const [index, file] of result.files.entries()) {
      expect(file.name).toMatch(new RegExp(`^${index + 1}-[a-zA-Z0-9._-]+$`));
      expect(file.name.length).toBeLessThanOrEqual(128);
      expect(isAbsolute(file.path)).toBe(true);
      expect(file.path.endsWith(`/${batchId}/${file.name}`)).toBe(true);
      expect(lstatSync(file.path).isFile()).toBe(true);
      expect(lstatSync(file.path).mode & 0o777).toBe(0o600);
      expect(readFileSync(file.path)).toEqual(
        [binary, zero, Buffer.from('x')][index],
      );
    }
    expect(lstatSync(dirname(result.files[0]!.path)).mode & 0o777).toBe(0o700);
    expect(result.suffix).toBe(
      'Attached files:\n' + result.files.map((f) => f.path).join('\n'),
    );
    expect(run.requests.map(({ index, offset }) => [index, offset])).toEqual([
      [-1, 0],
      [0, 0],
      [0, 262144],
      [2, 0],
    ]);
  });
  it('retains delivered files across replacement and resource re-registration; rejects replay', async () => {
    const run = setup();
    const id = randomUUID();
    await run.command.handler(id, run.ctx);
    run.ctx.sessionManager!.getSessionId = (): string => 'replacement';
    const reloaded = setup();
    expect(readFileSync(run.statuses[0]!.files[0]!.path).toString()).toBe(
      'fixture',
    );
    await reloaded.command.handler(id, reloaded.ctx);
    expect(reloaded.statuses[0]?.error).toBe(true);
    expect(reloaded.input).not.toHaveBeenCalled();
  });
  it.each([
    '{}',
    '{"files":[]}',
    '{"files":[null]}',
    JSON.stringify({
      files: [{ name: 'x', size: -1, sha256: '0'.repeat(64) }],
    }),
    JSON.stringify({
      files: [{ name: 'x', size: 16777217, sha256: '0'.repeat(64) }],
    }),
    JSON.stringify({ files: [{ name: 'x', size: 1, sha256: 'A'.repeat(64) }] }),
    JSON.stringify({
      files: Array.from({ length: 9 }, () => ({
        name: 'x',
        size: 0,
        sha256: digest(Buffer.alloc(0)),
      })),
    }),
    JSON.stringify({
      files: Array.from({ length: 3 }, () => ({
        name: 'x',
        size: 16777216,
        sha256: '0'.repeat(64),
      })),
    }),
  ])('rejects invalid manifest without requesting bytes', async (manifest) => {
    const run = setup();
    run.input.mockResolvedValue(manifest);
    await run.command.handler(randomUUID(), run.ctx);
    expect(run.statuses[0]?.error).toBe(true);
    expect(run.input).toHaveBeenCalledTimes(1);
    expect(run.statuses).toEqual([expect.objectContaining({ error: true })]);
    expect(run.emit).not.toHaveBeenCalled();
  });
  it.each(['YQ==', '!!!!', 'Zml4dHVyZQ==\n', 'Zml4dHVyZR=='])(
    'rejects invalid, short and noncanonical chunks and cleans partial files',
    async (chunk) => {
      const run = setup();
      run.input
        .mockImplementationOnce(async () =>
          JSON.stringify({
            files: [
              { name: 'x', size: 7, sha256: digest(Buffer.from('fixture')) },
            ],
          }),
        )
        .mockResolvedValue(chunk);
      await run.command.handler(randomUUID(), run.ctx);
      expect(run.statuses[0]?.error).toBe(true);
      expect(run.statuses).toHaveLength(1);
      expect(run.statuses[0]!.error).toBe(true);
      for (const root of roots)
        expect(
          readdirSync(root).some((name) => name.endsWith('.partial')),
        ).toBe(false);
    },
  );
  it('rejects matching-size wrong digest and cleans partial files', async () => {
    const run = setup();
    run.input.mockImplementationOnce(async () =>
      JSON.stringify({
        files: [{ name: 'x', size: 7, sha256: '0'.repeat(64) }],
      }),
    );
    await run.command.handler(randomUUID(), run.ctx);
    expect(run.statuses[0]?.error).toBe(true);
    expect(run.emit).not.toHaveBeenCalled();
    for (const root of roots)
      expect(readdirSync(root).some((name) => name.endsWith('.partial'))).toBe(
        false,
      );
  });
  it('rejects replacement during chunk request without publishing', async () => {
    const run = setup();
    const original = run.input.getMockImplementation()!;
    run.input.mockImplementation(async (title) => {
      const value = await original(title);
      if (run.requests.length === 2)
        run.ctx.sessionManager!.getSessionId = (): string => 'new';
      return value;
    });
    await run.command.handler(randomUUID(), run.ctx);
    expect(run.statuses[0]?.error).toBe(true);
    expect(run.emit).not.toHaveBeenCalled();
  });
  it('fails a cancelled input without publishing', async () => {
    const run = setup();
    run.ctx.ui!.input = async (): Promise<undefined> => undefined;
    await run.command.handler(randomUUID(), run.ctx);
    expect(run.statuses[0]?.error).toBe(true);
    expect(run.emit).not.toHaveBeenCalled();
  });
  it('bounds stalled input and ignores late completion', async () => {
    vi.useFakeTimers();
    try {
      const run = setup();
      let finish!: (v: string) => void;
      run.ctx.ui!.input = (): Promise<string> =>
        new Promise((resolve) => {
          finish = resolve;
        });
      const transfer = run.command.handler(randomUUID(), run.ctx);
      await vi.advanceTimersByTimeAsync(15001);
      await transfer;
      expect(run.statuses[0]?.error).toBe(true);
      finish('{"files":[]}');
      await Promise.resolve();
      expect(run.statuses).toHaveLength(1);
      expect(run.emit).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
  it('does not let concurrent commands release another transfer lock', async () => {
    const first = setup();
    let finish!: (v: string | undefined) => void;
    first.ctx.ui!.input = (): Promise<string | undefined> =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const pending = first.command.handler(randomUUID(), first.ctx);
    const second = setup();
    await second.command.handler(randomUUID(), second.ctx);
    await second.command.handler(randomUUID(), second.ctx);
    expect(second.statuses.map((status) => status.error)).toEqual([true, true]);
    expect(second.input).not.toHaveBeenCalled();
    finish(undefined);
    await pending;
    expect(first.statuses[0]?.error).toBe(true);
  });
  it('supports no event listener and rejects non-v4 command arguments', async () => {
    const run = setup();
    run.emit.mockImplementation(() => {});
    await run.command.handler(randomUUID(), run.ctx);
    await expect(run.command.handler('bad', run.ctx)).rejects.toThrow(
      'unavailable',
    );
  });
});
