import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

import type { Draft } from './drafts';
import type { Driver } from './driver';
import { withIsolatedPi } from './isolated-pi';

// Run from gpui/ with the same isolated Pi prerequisites as recovery-check.ts.
const turn = 'Hold the release checklist stream';
const queue = ['Check rollback readiness', 'Check migration readiness'];
const draft = 'New release notes remain local';
const probe = 'Confirm recovery is usable';
const answer = 'Recovery confirmed';
const seen: string[] = [];
let stage = 'setup';

function processes(): {
  pid: number;
  parent: number;
  live: boolean;
  host: boolean;
}[] {
  const output = execFileSync(
    '/bin/ps',
    ['-ax', '-o', 'pid=,ppid=,stat=,comm='],
    {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  );
  return output.split('\n').flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s*$/.exec(line);
    return match
      ? [
          {
            pid: Number(match[1]),
            parent: Number(match[2]),
            live: !match[3]!.startsWith('Z'),
            host: basename(match[4]!) === 'bun',
          },
        ]
      : [];
  });
}

function host(driver: Driver): number {
  const matches = processes().filter(
    (row) => row.live && row.host && row.parent === driver.pid,
  );
  assert.equal(matches.length, 1, 'Expected one owned host');
  return matches[0]!.pid;
}

async function cleaned(pids: number[]): Promise<void> {
  const pending = (): boolean =>
    processes().some((row) => row.live && pids.includes(row.pid));
  const deadline = performance.now() + 10000;
  while (pending() && performance.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 25));
  assert(!pending(), 'Fixture child survived cleanup');
}

async function replace(driver: Driver, text: string): Promise<void> {
  await driver.run('click id:composer');
  await driver.run('key secondary-a');
  await driver.run('key backspace');
  if (text) await driver.run(`type ${text}`);
  await driver.expect('id:composer', { value: text });
}

async function main(): Promise<void> {
  const { withDriver } = await import('./driver');
  await withIsolatedPi(
    async (prompt, write, signal) => {
      assert(
        prompt === turn || prompt === probe,
        'Unexpected model submission',
      );
      assert(!seen.includes(prompt), 'Duplicate model submission');
      seen.push(prompt);
      write(prompt === turn ? 'Checklist stream started' : answer);
      if (prompt === turn)
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true });
          if (signal.aborted) resolve();
        });
    },
    async ({ env, launches }) => {
      const hosts: number[] = [];
      let workspace: string | undefined;
      let initial = '';
      const savedWorkspace = async (): Promise<string> => {
        const paths = new Set(
          (await launches()).flatMap(({ session }) =>
            session ? [session] : [],
          ),
        );
        assert.equal(paths.size, 1, 'Expected one owned saved session');
        const [path] = paths;
        assert(path, 'Missing owned saved session');
        return path;
      };
      const ownedHost = (driver: Driver): number => {
        const pid = host(driver);
        if (!hosts.includes(pid)) hosts.push(pid);
        return pid;
      };
      const children = async (): Promise<number[]> => [
        ...hosts,
        ...(await launches()).map((item) => item.pid),
      ];
      const checkpoint = async (): Promise<Draft[]> => {
        const data = JSON.parse(
          await readFile(
            join(env.TAU_GPUI_TEST_ROOT!, 'workspace/tau/gpui-drafts.json'),
            'utf8',
          ),
        ) as { records: Draft[] };
        return data.records;
      };
      await withDriver(
        env,
        async (driver) => {
          const { expect, run, until } = driver;
          await expect('id:session-title', { label: 'Workspace overview' });
          ownedHost(driver);
          stage = 'snapshot seeded history';
          await until(
            async () => (await launches()).some((item) => !!item.session),
            'Saved session ready',
          );
          workspace = await savedWorkspace();
          initial = await readFile(workspace, 'utf8');
          assert(initial && initial.endsWith('\n'));
          stage = 'held stream and mixed queue';
          await replace(driver, turn);
          await run('key enter');
          await expect('role:paragraph label:"Checklist stream started"');
          for (const [index, text] of queue.entries()) {
            await replace(driver, text);
            await run(index === 0 ? 'key enter' : 'key secondary-enter');
            await expect('id:composer', { value: '' });
          }
          await expect(`role:button label:"Steering: ${queue[0]!}"`);
          await replace(driver, draft);
          await until(
            async () =>
              (await checkpoint()).some(
                (record) =>
                  record.draft === draft &&
                  queue.every((text) => record.uncertain.includes(text)),
              ),
            'committed mixed queue',
          );
          for (let cycle = 0; cycle < 2; cycle++) {
            stage =
              cycle === 0 ? 'first restart' : 'second restart without review';
            const victim = ownedHost(driver);
            const saved = await savedWorkspace();
            assert(workspace === saved, 'Saved session changed');
            const oldPi = (await launches()).map((item) => item.pid);
            assert(oldPi.length > 0, 'Missing genuine Pi runtime');
            // Reidentify the direct native child immediately before signaling it.
            assert.equal(host(driver), victim, 'Host ownership changed');
            process.kill(victim, 'SIGKILL');
            await expect('id:feedback-dialog', {
              label: 'Session Host Stopped',
            });
            // The dialog appears while the old host is still being cleaned up.
            await expect('id:restart-host', { disabled: null });
            await run('click id:restart-host');
            await expect('id:feedback-dialog', null);
            await expect('role:button label:"Workspace overview"');
            await run('click role:button label:"Workspace overview"');
            await expect('id:composer', { value: draft });
            const next = ownedHost(driver);
            assert.notEqual(next, victim, 'Stopped host was reused');
            await cleaned([victim, ...oldPi]);
            await expect('id:review-queue');
            await run('click id:review-queue');
            await expect('id:queue-details');
            const buttons = await run('find role:button label:"Restore Draft"');
            assert(
              buttons.length >= queue.length &&
                buttons.every((item) => item.disabled === true),
              'Queue lost or newer draft unprotected',
            );
            await run('key escape');
            await until(
              async () =>
                (await checkpoint()).some(
                  (record) =>
                    record.draft === draft &&
                    queue.every((text) => record.failed.includes(text)),
                ),
              'recovered queue checkpoint',
            );
            assert.equal(seen.length, 1, 'Restart replayed work');
          }
          stage = 'deliberate restore then discard';
          await replace(driver, '');
          const discarded: string[] = [];
          // Text review has no discard button: restore each item, then explicitly clear it.
          for (let count = 0; count < 3; count++) {
            if (!(await run('find id:review-queue')).length) break;
            await run('click id:review-queue');
            await expect('id:queue-details');
            const [button] = await run(
              'find role:button label:"Restore Draft"',
            );
            assert(button && button.disabled === null, 'Review unavailable');
            await run(
              `click ${button.bounds.x + button.bounds.width / 2} ${button.bounds.y + button.bounds.height / 2}`,
            );
            await until(
              async () => Boolean((await run('find id:composer'))[0]?.value),
              'restored item',
            );
            const text = (await run('find id:composer'))[0]!.value!;
            assert(
              [turn, ...queue].includes(text) && !discarded.includes(text),
              'Unexpected or duplicate review item',
            );
            discarded.push(text);
            await run('key escape');
            await replace(driver, '');
          }
          assert(
            queue.every((text) => discarded.includes(text)),
            'Queued work lost before discard',
          );
          await expect('id:review-queue', null);
          await replace(driver, probe);
          await run('key enter');
          await expect(`role:paragraph label:"${answer}"`);
          await expect('id:send', { label: 'Send Message' });
          await replace(driver, draft);
        },
        120000,
      );
      stage = 'first window cleanup';
      await cleaned(await children());
      stage = 'cold reopen after discard';
      await withDriver(
        { ...env, TAU_GPUI_RESUME: '1' },
        async (driver) => {
          await driver.expect('id:session-title');
          ownedHost(driver);
          await driver.run('click role:button label:"Workspace overview"');
          await driver.expect('id:composer', { value: draft });
          await driver.expect('id:review-queue', null);
          assert(
            seen.length === 2 && seen[0] === turn && seen[1] === probe,
            'Cold reopen replayed work',
          );
          assert(
            (await checkpoint()).every(
              (record) =>
                record.failed.length === 0 && record.uncertain.length === 0,
            ),
            'Discarded work resurrected',
          );
        },
        45000,
      );
      stage = 'final process cleanup';
      await cleaned(await children());
      assert(seen.length === 2, 'Teardown submitted work');
      stage = 'persisted history without replay';
      assert(workspace, 'Missing saved Workspace session');
      assert(
        (await savedWorkspace()) === workspace,
        'Reopen changed saved session',
      );
      const jsonl = await readFile(workspace, 'utf8');
      assert(jsonl.endsWith('\n'), 'Incomplete session record');
      assert(jsonl.startsWith(initial), 'Seed history changed');
      const lines = jsonl.slice(initial.length, -1).split('\n');
      assert(
        lines.every((line) => line.trim().length > 0),
        'Empty session record',
      );
      const messages = lines.flatMap((line) => {
        const entry = JSON.parse(line) as {
          type: string;
          message?: {
            role: string;
            content: string | { type: string; text?: string }[];
          };
        };
        if (entry.type !== 'message') return [];
        const message = entry.message;
        assert(message, 'Missing persisted message');
        const text =
          typeof message.content === 'string'
            ? message.content
            : message.content
                .filter((part) => part.type === 'text')
                .map((part) => part.text ?? '')
                .join('');
        return [{ role: message.role, text }];
      });
      const users = messages.filter((message) => message.role === 'user');
      assert(
        users.every(({ text }) => text === turn || text === probe),
        'Unexpected persisted submission',
      );
      for (const text of [...queue, draft])
        assert(
          !messages.some((message) => message.text.includes(text)),
          'Unsubmitted work entered history',
        );
      assert(
        users.filter(({ text }) => text === turn).length <= 1,
        'Interrupted turn duplicated',
      );
      assert.equal(
        users.filter(({ text }) => text === probe).length,
        1,
        'Recovery probe missing or duplicated',
      );
      assert(
        users.at(-1)?.text === probe,
        'Persisted submission order changed',
      );
      const probeIndex = messages.findIndex(
        (message) => message.role === 'user' && message.text === probe,
      );
      assert.equal(
        messages.filter(
          (message) => message.role === 'assistant' && message.text === answer,
        ).length,
        1,
        'Recovery reply missing or duplicated',
      );
      const afterProbe = messages.slice(probeIndex + 1);
      assert(
        afterProbe.length === 1 &&
          afterProbe[0]?.role === 'assistant' &&
          afterProbe[0]?.text === answer,
        'Persisted recovery reply or order changed',
      );
    },
  );
}

try {
  await main();
  console.log(
    'ok isolated recovery cycle: repeated restart, protected draft, discard, cold reopen and cleanup',
  );
} catch (error) {
  const line =
    error instanceof Error
      ? error.stack?.match(/recovery-cycle-check\.ts:(\d+)/)?.[1]
      : undefined;
  console.error(`Recovery cycle canary failed: ${stage} (${line ?? 0})`);
  process.exitCode = 1;
}
