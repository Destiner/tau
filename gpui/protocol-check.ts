import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const deadlineMs = 5_000;
const outputLimit = 8 * 1024 * 1024;
const directory = dirname(fileURLToPath(import.meta.url));
type Frame = Record<string, unknown>;

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

// Deliberately do not inherit Tau/Pi selectors, credentials, loader options or
// caller profiles. This host must only install the in-memory browser sandbox.
interface Host {
  raw: (text: string) => void;
  frame: (value: Frame) => void;
  ready: () => Promise<Frame>;
  edit: (text: string) => Promise<void>;
  rejected: () => Promise<void>;
  readonly view?: Frame;
  ping: () => Promise<void>;
  eof: () => Promise<void>;
  end: () => void;
  dispose: () => Promise<void>;
}

async function launch(): Promise<Host> {
  check(!!process.versions.bun, 'Run this standalone check with Bun');
  const root = await mkdtemp(join(tmpdir(), 'tau-gpui-protocol-'));
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['LANG', 'LC_ALL', 'TERM']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  Object.assign(env, {
    PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
    HOME: root,
    USERPROFILE: root,
    TMPDIR: root,
    TMP: root,
    TEMP: root,
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_DATA_HOME: join(root, 'data'),
    XDG_CACHE_HOME: join(root, 'cache'),
    PI_CODING_AGENT_DIR: join(root, 'pi'),
    PI_OFFLINE: '1',
    PI_TELEMETRY: '0',
  });
  const child = spawn(
    process.execPath,
    ['--no-env-file', '--no-install', join(directory, 'host.ts')],
    { cwd: directory, env, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  let failure: string | undefined;
  let ended = false;
  let exitCode: number | null = null;
  let buffer = '';
  let bytes = 0;
  let outputSeq = 0;
  let inputSeq = 0;
  let actionId = 0;
  let ack = 0;
  let pong = 0;
  let view: Frame | undefined;
  const invokes = new Set<number>();
  const waiters = new Set<() => void>();
  const notify = (): void => {
    for (const wake of waiters) wake();
  };
  const fail = (message: string): void => {
    failure ??= message;
    child.kill('SIGKILL');
    notify();
  };
  child.on('error', () => fail('Host could not start'));
  child.stdin.on('error', () => {
    // A rejecting host may close its pipe before the parent finishes writing.
  });
  child.stderr.on('data', () => {
    // Drain, but never print or retain raw process diagnostics.
  });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    bytes += Buffer.byteLength(chunk);
    if (bytes > outputLimit)
      return fail('Host output exceeded the check budget');
    buffer += chunk;
    let newline: number;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      try {
        const frame: unknown = JSON.parse(line);
        check(
          !!frame && typeof frame === 'object' && !Array.isArray(frame),
          'Invalid output frame',
        );
        const item = frame as Frame;
        check(item.seq === ++outputSeq, 'Output sequence is not contiguous');
        if (item.kind === 'pong') pong++;
        else if (item.kind === 'view') {
          check(
            !!item.value && typeof item.value === 'object',
            'Invalid view frame',
          );
          const next = item.value as Frame;
          check(
            Number.isSafeInteger(next.ack) &&
              (next.ack as number) >= ack &&
              (next.ack as number) <= actionId,
            'Invalid action acknowledgement',
          );
          ack = next.ack as number;
          view = next;
        } else if (item.kind === 'invoke') {
          check(
            Number.isSafeInteger(item.id) &&
              (item.id as number) > 0 &&
              !invokes.has(item.id as number) &&
              typeof item.command === 'string',
            'Invalid invoke frame',
          );
          invokes.add(item.id as number);
          // Native invokes mean the fixture isolation guarantee was broken.
          throw new Error('Sandbox host unexpectedly invoked native transport');
        } else throw new Error('Unexpected output kind');
      } catch {
        fail('Host emitted invalid or unexpected protocol output');
        return;
      }
    }
    notify();
  });
  child.on('close', (code) => {
    ended = true;
    exitCode = code;
    if (buffer.length) failure ??= 'Host emitted an incomplete output frame';
    notify();
  });
  async function until(test: () => boolean, label: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`${label}: deadline exceeded`));
      }, deadlineMs);
      function cleanup(): void {
        clearTimeout(timer);
        waiters.delete(wake);
      }
      function wake(): void {
        if (failure || test() || ended) {
          cleanup();
          if (failure) reject(new Error(failure));
          else if (test()) resolve();
          else reject(new Error(`${label}: host exited early`));
        }
      }
      waiters.add(wake);
      wake();
    });
  }
  const raw = (text: string): void => {
    child.stdin.write(text);
  };
  const frame = (value: Frame): void => {
    raw(JSON.stringify({ seq: ++inputSeq, ...value }) + '\n');
  };
  async function ready(): Promise<Frame> {
    frame({ restore: [] });
    await until(() => !!view?.ready && !!view?.owner, 'Sandbox bootstrap');
    check(ack === 0, 'Bootstrap acknowledged an action');
    return view!;
  }
  async function edit(text: string): Promise<void> {
    check(view, 'Missing fixture view');
    frame({
      action: { type: 'edit', owner: view.owner, text },
      id: ++actionId,
    });
    await until(
      () => ack === actionId && view?.draft === text,
      'Edit dispatch',
    );
  }
  async function rejected(): Promise<void> {
    await until(() => ended, 'Protocol rejection');
    check(
      exitCode !== null && exitCode !== 0,
      'Invalid input did not fail closed',
    );
  }
  async function dispose(): Promise<void> {
    if (!ended) {
      child.kill('SIGKILL');
      await until(() => ended, 'Host cleanup').catch(() => {});
    }
    await rm(root, { recursive: true, force: true });
  }
  return {
    raw,
    frame,
    ready,
    edit,
    rejected,
    get view(): Frame | undefined {
      return view;
    },
    async ping(): Promise<void> {
      const before = pong;
      frame({ ping: true });
      await until(() => pong === before + 1, 'Heartbeat');
    },
    async eof(): Promise<void> {
      child.stdin.end();
      await until(() => ended, 'Input EOF');
      check(exitCode === 0, 'Clean EOF failed');
    },
    end(): void {
      child.stdin.end();
    },
    dispose,
  };
}

let completed = 0;
async function scenario(
  name: string,
  run: (host: Host) => Promise<void>,
): Promise<void> {
  const host = await launch();
  try {
    await run(host);
    completed++;
  } catch {
    // Only the fixed case label is safe to print, never assertions or frames.
    console.error(`Protocol check failed: ${name}`);
    throw new Error('Synthetic protocol check failed');
  } finally {
    await host.dispose();
  }
}

async function main(): Promise<void> {
  await scenario('ordered actions, heartbeat and clean EOF', async (host) => {
    await host.ready();
    await host.ping();
    await host.edit('Synthetic first draft');
    await host.ping();
    await host.edit('Synthetic second draft');
    await host.eof();
  });
  await scenario('EOF during bootstrap', async (host) => {
    host.frame({ restore: [] });
    await host.eof();
  });
  await scenario('early action during bootstrap', async (host) => {
    host.raw(
      JSON.stringify({ seq: 1, restore: [] }) +
        '\n' +
        JSON.stringify({
          seq: 2,
          action: { type: 'showArchive', show: true },
          id: 1,
        }) +
        '\n',
    );
    await host.rejected();
  });
  for (const [name, value] of [
    [
      'action before restore',
      { action: { type: 'showArchive', show: true }, id: 1 },
    ],
    ['ping before restore', { ping: true }],
    ['reply before restore', { reply: 1, ok: true, value: null }],
  ] as const) {
    await scenario(name, async (host) => {
      host.frame(value);
      await host.rejected();
    });
  }
  for (const [name, seq] of [
    ['duplicate input sequence', 1],
    ['skipped input sequence', 3],
    ['negative input sequence', -1],
    ['fractional input sequence', 2.5],
    ['string input sequence', '2'],
    ['unsafe input sequence', Number.MAX_SAFE_INTEGER + 1],
    ['null input sequence', null],
  ] as const) {
    await scenario(name, async (host) => {
      await host.ready();
      host.frame({ seq, ping: true });
      await host.rejected();
    });
  }
  for (const [name, id] of [
    ['duplicate action id', 1],
    ['skipped action id', 3],
    ['zero action id', 0],
    ['negative action id', -1],
    ['fractional action id', 1.5],
    ['string action id', '2'],
    ['unsafe action id', Number.MAX_SAFE_INTEGER + 1],
    ['null action id', null],
  ] as const) {
    await scenario(name, async (host) => {
      await host.ready();
      await host.edit('Synthetic accepted draft');
      host.frame({
        action: { type: 'edit', owner: host.view!.owner, text: 'Rejected' },
        id,
      });
      await host.rejected();
      check(
        host.view?.draft === 'Synthetic accepted draft',
        'Rejected action changed draft',
      );
    });
  }
  await scenario('regressed action id after two actions', async (host) => {
    await host.ready();
    await host.edit('Synthetic first draft');
    await host.edit('Synthetic second draft');
    host.frame({
      action: { type: 'edit', owner: host.view!.owner, text: 'Rejected' },
      id: 1,
    });
    await host.rejected();
    check(
      host.view?.draft === 'Synthetic second draft',
      'Old action changed draft',
    );
  });
  // Sandbox transport has no pending native calls. Replies, including repeats,
  // must therefore reject; successful native reply correlation belongs to the
  // isolated-native checks, not a fixture check that could start real Pi.
  await scenario('duplicate unsolicited replies', async (host) => {
    await host.ready();
    host.raw(
      '{"seq":2,"reply":1,"ok":true,"value":null}\n' +
        '{"seq":3,"reply":1,"ok":true,"value":null}\n',
    );
    await host.rejected();
  });
  for (const [name, value] of [
    ['repeated restore', { restore: [] }],
    ['drain outside isolated mode', { drain: 0 }],
    ['ambiguous drainage', { drain: 1, ping: true }],
    ['unknown reply', { reply: 1, ok: true, value: null }],
    ['out-of-order unsolicited reply', { reply: 2, ok: true, value: null }],
    ['invalid reply id', { reply: 0, ok: true, value: null }],
    ['invalid reply status', { reply: 1, ok: 'yes', value: null }],
    [
      'ambiguous frame',
      { ping: true, action: { type: 'showArchive', show: true }, id: 1 },
    ],
  ] as const) {
    await scenario(name, async (host) => {
      await host.ready();
      host.frame(value);
      await host.rejected();
    });
  }
  for (const [name, raw] of [
    ['missing input sequence', '{"ping":true}\n'],
    ['malformed JSON', '{\n'],
    ['non-object input', 'null\n'],
    ['truncated input at EOF', '{"seq":2,"ping":'],
  ] as const) {
    await scenario(name, async (host) => {
      await host.ready();
      host.raw(raw);
      host.end();
      await host.rejected();
    });
  }
  console.log(`Protocol checks passed (${completed} synthetic host cases).`);
}

await main().catch(() => {
  console.error(
    'GPUI protocol checks failed (synthetic host; diagnostics suppressed).',
  );
  process.exitCode = 1;
});
