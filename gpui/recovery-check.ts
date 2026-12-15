import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';

import type { Driver } from './driver';
import { withIsolatedPi, type Profile } from './isolated-pi';

const workspace = 'Workspace overview';
const navigation = 'Navigation review';
const draftA = 'Background workspace draft';
const draftB = 'Background navigation draft';
const unacknowledged = ' plus an unacknowledged edit';
const interrupted = 'Hold this recovery stream';
const steering = 'Manually review this steering message';
const newer = 'Newer draft during the interrupted stream';
const seen: string[] = [];
let stage = 'setup';
let release: (() => void) | undefined;

async function model(
  prompt: string,
  write: (text: string) => void,
  signal: AbortSignal,
): Promise<void> {
  assert([interrupted, steering].includes(prompt), 'Unexpected submission');
  assert(!seen.includes(prompt), 'Duplicate submission');
  seen.push(prompt);
  write('Recovery reply ');
  if (prompt === interrupted) {
    await new Promise<void>((resolve) => {
      release = resolve;
      signal.addEventListener('abort', () => resolve(), { once: true });
      if (signal.aborted) resolve();
    });
    release = undefined;
  }
  if (!signal.aborted) write(`for ${prompt}.`);
}

interface ProcessRow {
  pid: number;
  parent: number;
  command: string;
  args: string;
}

function processes(pid?: number): ProcessRow[] {
  try {
    const output = execFileSync(
      '/bin/ps',
      [
        ...(pid === undefined ? ['-ax'] : ['-p', String(pid)]),
        '-o',
        'pid=',
        '-o',
        'ppid=',
        '-o',
        'comm=',
        '-o',
        'args=',
      ],
      { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    return output.split('\n').flatMap((line) => {
      const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
      return match
        ? [
            {
              pid: Number(match[1]),
              parent: Number(match[2]),
              command: match[3]!,
              args: match[4]!,
            },
          ]
        : [];
    });
  } catch {
    if (pid !== undefined && !alive(pid)) return [];
    throw new Error('Could not inspect fixture processes');
  }
}

function alive(pid: number): boolean {
  assert(Number.isSafeInteger(pid) && pid > 1, 'Invalid fixture PID');
  try {
    const state = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'stat='], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return state !== '' && !state.startsWith('Z');
  } catch {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
      throw new Error('Could not verify fixture cleanup', { cause: error });
    }
  }
}

function isHost(row: ProcessRow, nativePid: number): boolean {
  return (
    row.parent === nativePid &&
    basename(row.command) === 'bun' &&
    /(?:^|\s)(?:\S*\/)?host\.ts(?:\s|$)/.test(row.args)
  );
}

function host(nativePid: number): number {
  const matches = processes().filter((row) => isHost(row, nativePid));
  assert.equal(matches.length, 1, 'Expected exactly one direct Bun host child');
  return matches[0]!.pid;
}

function fault(
  nativePid: number,
  victim: number,
  signal: 'SIGKILL' | 'SIGSTOP',
): void {
  // Recheck ownership and command immediately before each signal. Never signal
  // a process group, a name match elsewhere, or a recorded Pi launch PID.
  const rows = processes(victim);
  assert(
    rows.length === 1 && isHost(rows[0]!, nativePid),
    'Host ownership changed',
  );
  process.kill(victim, signal);
}

async function cleaned(pids: number[]): Promise<void> {
  const deadline = performance.now() + 10000;
  while (pids.some(alive) && performance.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 25));
  assert(!pids.some(alive), 'A fixture child survived teardown');
}

function ui(driver: Driver): {
  select: (name: string) => Promise<void>;
  replace: (text: string) => Promise<void>;
  paragraph: (text: string) => Promise<void>;
} {
  const { run, expect, until } = driver;
  return {
    async select(name: string): Promise<void> {
      await expect(`role:button label:"${name}"`);
      await run(`click role:button label:"${name}"`);
      await expect('id:session-title', { label: name });
    },
    async replace(text: string): Promise<void> {
      await run('click id:composer');
      await run('key secondary-a');
      await run('key backspace');
      if (text) await run(`type ${text}`);
      await expect('id:composer', { value: text });
    },
    async paragraph(text: string): Promise<void> {
      await until(
        async () =>
          (await run('find role:paragraph')).filter(
            (item) => item.label.trim() === text,
          ).length === 1,
        'synthetic model paragraph',
      );
    },
  };
}

async function stopped(driver: Driver, since?: number): Promise<void> {
  // Do not use Driver.until's 15-second allowance for the ack watchdog.
  if (since !== undefined) {
    let found = false;
    while (performance.now() - since <= 10000) {
      const dialogs = await driver.run('find id:feedback-dialog');
      if (
        dialogs.length === 1 &&
        dialogs[0]!.visible &&
        dialogs[0]!.label === 'Session Host Stopped'
      ) {
        found = true;
        break;
      }
      await driver.run('wait 24');
    }
    assert(
      found && performance.now() - since <= 10000,
      'Host watchdog exceeded ten seconds',
    );
  }
  await driver.expect('id:feedback-dialog', { label: 'Session Host Stopped' });
  await driver.expect('id:restart-host', { disabled: null });
}

async function main(): Promise<void> {
  // Import inside the guarded entry point: driver startup failures must not
  // print Cargo output, environment, backend errors or temporary profile paths.
  const { withDriver } = await import('./driver');
  await withIsolatedPi(model, async ({ env, launches }: Profile) => {
    const hosts: number[] = [];
    const allChildren = async (): Promise<number[]> => [
      ...hosts,
      ...(await launches()).map((launch) => launch.pid),
    ];
    await withDriver(
      env,
      async (driver) => {
        const { run, expect } = driver;
        const { select, replace, paragraph } = ui(driver);
        const restart = async (
          victim: number,
          oldPi: number[],
          keyboard: boolean,
        ): Promise<void> => {
          await stopped(driver);
          await run(keyboard ? 'key enter' : 'click id:restart-host');
          await expect('id:feedback-dialog', null);
          // Restored selection is not assumed; explicitly open the saved owner.
          await select(workspace);
          const next = host(driver.pid);
          assert.notEqual(next, victim, 'Restart reused the stopped host');
          hosts.push(next);
          await cleaned([victim, ...oldPi]);
        };

        stage = 'background drafts and killed host';
        await expect('id:session-title', { label: workspace });
        await replace(draftA);
        await select(navigation);
        await replace(draftB);
        await select(workspace);
        await expect('id:composer', { value: draftA });
        await select(navigation);
        await expect('id:composer', { value: draftB });
        let victim = host(driver.pid);
        hosts.push(victim);
        let oldPi = (await launches()).map((launch) => launch.pid);
        assert(oldPi.length > 0, 'No genuine Pi runtime launched');
        fault(driver.pid, victim, 'SIGKILL');
        await restart(victim, oldPi, false);
        await expect('id:composer', { value: draftA });
        await select(navigation);
        await expect('id:composer', { value: draftB });
        assert.deepEqual(seen, [], 'Drafts were implicitly submitted');

        stage = 'stopped host and unacknowledged typing watchdog';
        victim = host(driver.pid);
        oldPi = (await launches()).map((launch) => launch.pid);
        await run('click id:composer');
        await run('key end');
        fault(driver.pid, victim, 'SIGSTOP');
        const since = performance.now();
        await run(`type ${JSON.stringify(unacknowledged)}`);
        await expect('id:composer', { value: draftB + unacknowledged });
        await stopped(driver, since);
        await restart(victim, oldPi, true);
        await expect('id:composer', { value: draftA });
        await select(navigation);
        await expect('id:composer', { value: draftB + unacknowledged });
        assert.deepEqual(seen, [], 'Unacknowledged typing was submitted');

        stage = 'host death during real Pi streaming and steering';
        await select(workspace);
        await replace(interrupted);
        await run('key enter');
        await expect('id:composer', { value: '' });
        await paragraph('Recovery reply');
        assert(release, 'Real model stream was not held');
        await run(`type ${steering}`);
        await run('key enter');
        await expect('id:composer', { value: '' });
        await expect(`role:button label:"Steering: ${steering}"`);
        await run(`type ${newer}`);
        await expect('id:composer', { value: newer });
        // Round-trip selection checks both background ownership and the newer edit.
        await select(navigation);
        await expect('id:composer', { value: draftB + unacknowledged });
        await select(workspace);
        await expect('id:composer', { value: newer });
        assert.deepEqual(seen, [interrupted]);
        victim = host(driver.pid);
        oldPi = (await launches()).map((launch) => launch.pid);
        fault(driver.pid, victim, 'SIGKILL');
        await restart(victim, oldPi, false);
        release?.();
        await expect('id:composer', { value: newer });
        await expect('id:review-queue');
        await run('click id:review-queue');
        await expect('id:queue-details');
        const disabled = await run('find role:button label:"Restore Draft"');
        assert(
          disabled.length > 0 &&
            disabled.every((item) => item.disabled === true),
          'Review must not overwrite a newer draft',
        );
        await run('key escape');
        await select(navigation);
        await expect('id:composer', { value: draftB + unacknowledged });
        await select(workspace);
        await expect('id:composer', { value: newer });
        assert.deepEqual(
          seen,
          [interrupted],
          'Restart replayed interrupted work',
        );

        stage = 'explicit review and manual retry';
        await replace('');
        const recovered: string[] = [];
        // The interrupted prompt may or may not remain pending. Review everything
        // without assuming Pi persisted that prompt, and never resend it.
        for (let count = 0; count < 3; count++) {
          const reviews = await run('find id:review-queue');
          if (!reviews.length) break;
          await run('click id:review-queue');
          await expect('id:queue-details');
          const buttons = await run('find role:button label:"Restore Draft"');
          assert(buttons.length > 0, 'Recovered queue has no review actions');
          const button = buttons[0]!;
          assert.equal(button.disabled, null);
          await run(
            `click ${button.bounds.x + button.bounds.width / 2} ${button.bounds.y + button.bounds.height / 2}`,
          );
          await driver.until(async () => {
            const [composer] = await run('find id:composer');
            return Boolean(composer?.value);
          }, 'explicitly restored draft');
          const [composer] = await run('find id:composer');
          const text = composer!.value!;
          assert(
            [interrupted, steering].includes(text),
            'Unexpected recovered draft',
          );
          assert(!recovered.includes(text), 'Duplicate recovered draft');
          recovered.push(text);
          await run('key escape');
          await replace('');
        }
        assert(recovered.includes(steering), 'Queued steering was lost');
        await expect('id:review-queue', null);
        assert.deepEqual(seen, [interrupted]);
        await replace(steering);
        await expect('id:send', { label: 'Send Message', disabled: null });
        await run('key enter');
        await paragraph(`Recovery reply for ${steering}.`);
        await expect('id:send', { label: 'Send Message' });
        assert.deepEqual(seen, [interrupted, steering]);
        await replace(newer);
        await select(navigation);
        await expect('id:composer', { value: draftB + unacknowledged });
      },
      120000,
    );

    stage = 'first window child cleanup';
    await cleaned(await allChildren());
    stage = 'normal cold reopening of saved drafts';
    await withDriver(
      { ...env, TAU_GPUI_RESUME: '1' },
      async (driver) => {
        const { select } = ui(driver);
        await driver.expect('id:session-title');
        hosts.push(host(driver.pid));
        await select(workspace);
        await driver.expect('id:composer', { value: newer });
        await select(navigation);
        await driver.expect('id:composer', { value: draftB + unacknowledged });
        await select(workspace);
        await driver.expect('id:composer', { value: newer });
        assert.deepEqual(
          seen,
          [interrupted, steering],
          'Cold reopen submitted a draft',
        );
      },
      60000,
    );
    stage = 'cold window cleanup and persisted submissions';
    await cleaned(await allChildren());
    const paths = new Set(
      (await launches()).flatMap(({ session }) => (session ? [session] : [])),
    );
    const submitted: string[] = [];
    for (const path of paths) {
      const entries = (await readFile(path, 'utf8'))
        .trim()
        .split('\n')
        .map(
          (line) =>
            JSON.parse(line) as {
              type: string;
              message?: {
                role: string;
                content: string | { type: string; text?: string }[];
              };
            },
        );
      for (const { type, message } of entries) {
        if (type !== 'message' || message?.role !== 'user') continue;
        submitted.push(
          typeof message.content === 'string'
            ? message.content
            : message.content
                .filter((part) => part.type === 'text')
                .map((part) => part.text ?? '')
                .join(''),
        );
      }
    }
    assert.equal(submitted.filter((text) => text === steering).length, 1);
    assert(submitted.filter((text) => text === interrupted).length <= 1);
    for (const draft of [draftA, draftB, draftB + unacknowledged, newer])
      assert(!submitted.includes(draft), 'A draft entered Pi history');
  });
}

try {
  await main();
  console.log(
    'ok isolated recovery: host faults, draft ownership, watchdog, manual review, cold reopen and cleanup',
  );
} catch {
  // Never print process commands, backend errors, environment or profile data.
  console.error(`Isolated recovery canary failed: ${stage}`);
  process.exitCode = 1;
} finally {
  release?.();
}
