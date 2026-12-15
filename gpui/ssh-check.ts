import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';

import { withDriver, type Driver } from './driver';
import { withIsolatedPi } from './isolated-pi';
import { withLoopback } from './loopback';

const first = 'Remote creation';
const steering = 'Remote steering';
const followup = 'Remote followup';
const interrupted = 'Remote disconnect';
const recovered = 'Remote recovery';
const continued = 'Remote continuation';
const local = 'Local availability';
const newerDraft = 'Newer unsent remote draft';
const expected = [
  first,
  steering,
  followup,
  interrupted,
  local,
  recovered,
  continued,
];
const seen: string[] = [];
const gates = new Map<string, () => void>();
const reply = (prompt: string): string => `Reply for ${prompt}.`;
let stage = 'setup';

async function model(
  prompt: string,
  write: (content: string) => void,
  signal: AbortSignal,
): Promise<void> {
  assert(expected.includes(prompt), 'Unexpected synthetic submission');
  assert(!seen.includes(prompt), 'Duplicate model submission');
  seen.push(prompt);
  write('Reply for ');
  if (prompt === first || prompt === interrupted) {
    await new Promise<void>((resolve) => {
      gates.set(prompt, resolve);
      signal.addEventListener('abort', () => resolve(), { once: true });
      if (signal.aborted) resolve();
    });
    gates.delete(prompt);
  }
  if (!signal.aborted) write(`${prompt}.`);
}

function release(prompt: string): void {
  const gate = gates.get(prompt);
  assert(gate, 'Expected a held real stream');
  gate();
}

function alive(pid: number): boolean {
  assert(Number.isSafeInteger(pid) && pid > 1, 'Invalid fixture PID');
  try {
    // A reparented zombie has exited even if kill(pid, 0) still succeeds.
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
      throw new Error('Could not verify fixture process cleanup', {
        cause: error,
      });
    }
  }
}

interface Message {
  role: string;
  content: string | { type: string; text?: string }[];
  stopReason?: string;
}

function content(message: Message): string {
  return typeof message.content === 'string'
    ? message.content
    : message.content
        .filter((part) => part.type === 'text')
        .map((part) => part.text ?? '')
        .join('');
}

async function remoteHistory(root: string): Promise<{
  path: string;
  messages: Message[];
}> {
  const directory = join(root, 'remote/agent/sessions');
  const paths: string[] = [];
  async function walk(path: string): Promise<void> {
    assert.equal(await realpath(path), path, 'Noncanonical fixture path');
    const rel = relative(directory, path);
    assert(
      !rel.startsWith('..') && !isAbsolute(rel),
      'History escaped fixture',
    );
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      assert(!entry.isSymbolicLink(), 'Unexpected fixture symlink');
      if (entry.isDirectory()) await walk(child);
      else if (entry.isFile() && entry.name.endsWith('.jsonl'))
        paths.push(child);
    }
  }
  await walk(directory);
  assert.equal(
    paths.length,
    1,
    'Remote recovery must reuse one Pi session file',
  );
  const path = paths[0]!;
  assert.equal(await realpath(path), path);
  const entries = (await readFile(path, 'utf8'))
    .trim()
    .split('\n')
    .map(
      (line) =>
        JSON.parse(line) as {
          type: string;
          cwd?: string;
          message?: Message;
        },
    );
  assert.equal(
    entries.find((entry) => entry.type === 'session')?.cwd,
    join(root, 'remote/project'),
    'Pi must own the remote working directory',
  );
  return {
    path,
    messages: entries.flatMap((entry) =>
      entry.type === 'message' && entry.message ? [entry.message] : [],
    ),
  };
}

function ui({ run, until, expect }: Driver): {
  paragraph: (text: string) => Promise<void>;
  select: (title: string) => Promise<void>;
  send: (prompt: string, follow?: boolean) => Promise<void>;
} {
  return {
    async paragraph(text): Promise<void> {
      await until(
        async () =>
          (await run('find role:paragraph')).filter(
            (item) => item.label.trim() === text,
          ).length === 1,
        'unique synthetic paragraph',
      );
    },
    async select(title): Promise<void> {
      await run(`click role:button label:"${title}"`);
      await expect('id:session-title', { label: title });
    },
    async send(prompt, follow = false): Promise<void> {
      await expect('id:composer', { value: '', focused: true });
      await run(`type ${prompt}`);
      await expect('id:send', { disabled: null });
      await run(follow ? 'key secondary-enter' : 'key enter');
      await expect('id:composer', { value: '' });
    },
  };
}

async function main(): Promise<void> {
  await withIsolatedPi(model, async (profile) => {
    await withLoopback(profile, async (ssh) => {
      const root = ssh.env.TAU_GPUI_TEST_ROOT;
      assert(root && isAbsolute(root));
      assert.equal(await realpath(root), root);
      assert.equal(root, profile.env.TAU_GPUI_TEST_ROOT);
      assert.equal(ssh.env.TAU_GPUI_LOOPBACK, '1');
      assert.equal(ssh.env.TAU_SSH_PATH, join(root, 'ssh/ssh'));
      assert.equal(await realpath(ssh.env.TAU_SSH_PATH!), ssh.env.TAU_SSH_PATH);
      let savedPath = '';

      stage = 'remote create, stream and queue';
      await withDriver(
        ssh.env,
        async (driver) => {
          const { run, until, expect } = driver;
          const { paragraph, select, send } = ui(driver);
          await expect('id:session-title', { label: 'New Session' });
          await send(first);
          await paragraph('Reply for');
          await expect('id:stop', { disabled: null });
          await send(steering);
          await send(followup, true);
          await expect(`role:button label:"Steering: ${steering}"`);
          await expect(`role:button label:"Follow Up 1: ${followup}"`);
          assert.deepEqual(seen, [first]);
          release(first);
          for (const prompt of [first, steering, followup]) {
            await paragraph(reply(prompt));
          }
          await expect('id:session-title', { label: first });
          await expect('id:clear', null);
          await expect('id:send', { label: 'Send Message' });
          const initial = await remoteHistory(root);
          savedPath = initial.path;
          assert.deepEqual(
            initial.messages
              .filter((message) => message.role === 'user')
              .map(content),
            [first, steering, followup],
          );

          stage = 'transport disconnect and local availability';
          await send(interrupted);
          await paragraph('Reply for');
          await run(`type ${newerDraft}`);
          await expect('id:composer', { value: newerDraft });
          await ssh.disconnect();
          await expect('id:retry', { disabled: null });
          // The model gate is independent of SSH; never let it hold server cleanup.
          gates.get(interrupted)?.();
          await select('Workspace overview');
          await expect('id:retry', null);
          await paragraph(
            'Atlas is a small product dashboard. The current work focuses on navigation, search, and release readiness.',
          );
          await send(local);
          await paragraph(reply(local));
          await expect('id:send', { label: 'Send Message' });
          await select(first);
          await expect('id:retry', { disabled: null });
          await expect('id:composer', null);

          stage = 'remote reconnect and draft preservation';
          await run('click id:retry');
          await expect('id:retry', null);
          await expect('id:composer', { value: newerDraft, focused: true });
          for (const prompt of [first, steering, followup]) {
            await paragraph(reply(prompt));
          }
          assert.deepEqual(seen, [
            first,
            steering,
            followup,
            interrupted,
            local,
          ]);
          await run('key secondary-a');
          await run('key backspace');
          await send(recovered);
          await paragraph(reply(recovered));
          await expect('id:send', { label: 'Send Message' });
          await select('Workspace overview');
          await paragraph(reply(local));
          await select(first);
          await paragraph(reply(recovered));
          await until(
            async () => (await ssh.launches()).length >= 2,
            'remote reconnect launch',
          );
        },
        120000,
      );

      async function cleaned(): Promise<void> {
        const pids = [
          ...(await profile.launches()).map((launch) => launch.pid),
          ...(await ssh.launches()),
        ];
        const deadline = performance.now() + 10000;
        while (pids.some(alive) && performance.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        assert(
          !pids.some(alive),
          'Fixture Pi or SSH transport outlived window',
        );
      }
      stage = 'first-launch cleanup';
      await cleaned();

      stage = 'cold remote reopen';
      await withDriver(
        { ...ssh.env, TAU_GPUI_RESUME: '1' },
        async (driver) => {
          const { expect } = driver;
          const { paragraph, select, send } = ui(driver);
          await expect('id:session-title', { label: first });
          for (const prompt of [first, steering, followup, recovered]) {
            await paragraph(reply(prompt));
          }
          await expect('id:composer', { value: '', focused: true });
          await send(continued);
          await paragraph(reply(continued));
          await expect('id:send', { label: 'Send Message' });
          await select('Workspace overview');
          await paragraph(reply(local));
          await select('Navigation review');
          await paragraph(
            'The selected, hover, and collapsed states are consistent. I would verify keyboard focus before shipping.',
          );
          await select(first);
          await paragraph(reply(continued));
        },
        120000,
      );

      stage = 'durable remote order and cleanup';
      await cleaned();
      assert.deepEqual(seen, expected);
      const saved = await remoteHistory(root);
      assert.equal(saved.path, savedPath);
      const prompts = saved.messages
        .filter((message) => message.role === 'user')
        .map(content);
      const ordered = [
        first,
        steering,
        followup,
        interrupted,
        recovered,
        continued,
      ];
      // Pi may omit the interrupted turn, but must never replay or reorder it.
      assert.deepEqual(
        prompts,
        prompts.includes(interrupted)
          ? ordered
          : ordered.filter((prompt) => prompt !== interrupted),
      );
      assert.deepEqual(
        saved.messages
          .filter(
            (message) =>
              message.role === 'assistant' && message.stopReason === 'stop',
          )
          .map(content),
        [first, steering, followup, recovered, continued].map(reply),
      );
    });
  });
}

try {
  await main();
  console.log(
    'ok loopback SSH: streaming, queue, recovery, durable history, local sessions and cleanup',
  );
} catch {
  // Never print backend errors, environment, SSH output or session contents.
  console.error(`Loopback SSH canary failed: ${stage}`);
  process.exitCode = 1;
}
