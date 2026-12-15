import assert from 'node:assert/strict';
import {
  execFileSync,
  spawn,
  type ChildProcessByStdio,
} from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';

interface Element {
  label: string;
  value: string | null;
  focused: boolean | null;
  disabled: boolean | null;
  visible: boolean;
  bounds: { x: number; y: number; width: number; height: number };
}

interface Driver {
  pid: number;
  until: (check: () => Promise<boolean>, description: string) => Promise<void>;
  run: (command: string) => Promise<Element[]>;
  expect: (
    selector: string,
    expected?: Partial<Element> | null,
  ) => Promise<void>;
}

const { target_directory: target } = JSON.parse(
  execFileSync(
    'cargo',
    ['metadata', '--locked', '--no-deps', '--format-version', '1'],
    { encoding: 'utf8' },
  ),
) as { target_directory: string };

function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    return false;
  }
}

function createDriver(
  app: ChildProcessByStdio<Writable, Readable, null>,
  pid: number,
): Driver {
  const input = app.stdin;
  const lines = createInterface({ input: app.stdout })[Symbol.asyncIterator]();
  const run = async (command: string): Promise<Element[]> => {
    input.write(`${command}\n`);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const next = await Promise.race([
        lines.next(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`Driver timeout: ${command}`)),
            10000,
          );
        }),
      ]);
      assert(!next.done, `Window closed during ${command}`);
      const reply = JSON.parse(next.value) as {
        ok: boolean;
        error?: string;
        elements?: Element[];
      };
      assert(reply.ok, `${command}: ${reply.error}`);
      return reply.elements ?? [];
    } finally {
      clearTimeout(timer);
    }
  };
  const until = async (
    check: () => Promise<boolean>,
    description: string | (() => string),
  ): Promise<void> => {
    const deadline = performance.now() + 15000;
    do {
      if (await check()) return;
      await run('wait 24');
    } while (performance.now() < deadline);
    const detail =
      typeof description === 'string' ? description : description();
    assert.fail(`Timed out: ${detail}`);
  };
  const expect = async (
    selector: string,
    expected: Partial<Element> | null = {},
  ): Promise<void> => {
    let elements: Element[] = [];
    await until(
      async () => {
        elements = await run(`find ${selector}`);
        return expected === null
          ? elements.length === 0
          : elements.length === 1 &&
              elements[0]!.visible &&
              Object.entries(expected).every(
                ([key, value]) => elements[0]![key as keyof Element] === value,
              );
      },
      () => {
        const states = elements.map(({ visible, focused, disabled }) => ({
          visible,
          focused,
          disabled,
        }));
        return `${selector}: ${JSON.stringify(expected)}; observed ${JSON.stringify(states)}`;
      },
    );
  };

  return { pid, run, until, expect };
}

async function openWindow(
  env: NodeJS.ProcessEnv,
  check?: (driver: Driver) => Promise<void>,
  timeout = 30000,
  exit: boolean | 'shortcut' | 'quit-anyway' = false,
): Promise<void> {
  if (exit === 'quit-anyway') assert.equal(env.TAU_GPUI_RUNTIME, 'isolated');
  const app = spawn(join(target, 'debug', 'tau-gpui-spike'), [], {
    env,
    detached: true,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const closed = once(app, 'close');
  void closed.catch(() => undefined);
  const pid = app.pid;
  assert(pid && pid > 1, 'Could not start the native window');
  const terminate = (): void => {
    if (groupAlive(pid)) process.kill(-pid, 'SIGKILL');
  };

  const watchdog = check ? setTimeout(terminate, timeout) : undefined;
  process.once('SIGINT', terminate);
  process.once('SIGTERM', terminate);
  try {
    if (check) {
      const driver = createDriver(app, pid);
      await check(driver);
      if (exit === true) {
        assert.equal(env.TAU_GPUI_RUNTIME, 'isolated');
        assert(app.kill('SIGKILL'));
        const [, signal] = await closed;
        assert.equal(signal, 'SIGKILL');
        // PID 1 in containers may not immediately reap exited children.
        const deadline = performance.now() + 5000;
        while (groupAlive(pid)) {
          const live = execFileSync('/bin/ps', ['-eo', 'pgid=,stat='], {
            encoding: 'utf8',
            timeout: 2000,
          })
            .trim()
            .split('\n')
            .some((row) => {
              const [group, state] = row.trim().split(/\s+/);
              return Number(group) === pid && !state?.startsWith('Z');
            });
          if (!live) break;
          assert(
            performance.now() < deadline,
            'Live child survived abrupt native exit',
          );
          await new Promise((resolve) => setTimeout(resolve, 40));
        }
        return;
      }
      // A successful quit may close stdout before acknowledging the key.
      if (exit === 'quit-anyway') {
        // Only the blocked-save canary opts in, with its confirmation reopened.
        await driver.expect('id:feedback-dialog', {
          label: 'Session Host Stopped',
        });
        await driver.expect('id:restart-host', null);
        await driver.expect('id:quit-confirmation', { label: 'Quit Tau?' });
        await driver.expect('id:quit-cancel', { focused: true });
        await driver.expect('id:quit-confirm', {
          label: 'Quit Anyway',
          disabled: null,
        });
        await driver.run('key tab');
        await driver.expect('id:quit-confirm', { focused: true });
        app.stdin.write('key enter\n');
      } else if (exit === 'shortcut') app.stdin.write('key secondary-q\n');
      else await driver.run('quit');
    }
    const [code] = await closed;
    assert.equal(code, 0);
    assert(!groupAlive(pid), 'Pi or Bun outlived the native window');
  } finally {
    clearTimeout(watchdog);
    process.off('SIGINT', terminate);
    process.off('SIGTERM', terminate);
    terminate();
    await closed.catch(() => undefined);
  }
}

async function withDriver(
  env: NodeJS.ProcessEnv,
  check: (driver: Driver) => Promise<void>,
  timeout?: number,
  exit: boolean | 'shortcut' | 'quit-anyway' = false,
): Promise<void> {
  await openWindow(
    { ...env, GPUI_KIT_DRIVER: 'stdin', GPUI_KIT_DRIVER_SIZE: '1100x740' },
    check,
    timeout,
    exit,
  );
}

export type { Driver, Element };
export { openWindow, withDriver };
