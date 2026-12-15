import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';

import { withDriver, type Driver } from './driver';
import { withIsolatedPi, type Launch, type Profile } from './isolated-pi';

interface Message {
  role: string;
  content: { type: string; text?: string }[];
}

const newPrompt = 'Plan a keyboard review';
const continuePrompt = 'Confirm the plan';
const reply = (text: string): string => `Reply for ${text}.`;
const seen: string[] = [];
const gates = new Map<string, () => void>();
const held = new Set(['long-A', 'abort-B', 'fail-A']);
const allowed = new Set([
  'long-A',
  'steer-A',
  'follow-A',
  'during-B',
  'abort-B',
  'final-B',
  'fail-A',
  'restart-A',
  newPrompt,
  continuePrompt,
]);

async function model(
  prompt: string,
  write: (content: string) => void,
  signal: AbortSignal,
): Promise<void> {
  assert(prompt && allowed.has(prompt), 'Unexpected synthetic model prompt');
  assert(!seen.includes(prompt), `Duplicate model submission: ${prompt}`);
  seen.push(prompt);

  write('Reply ');
  write('for ');
  if (held.has(prompt)) {
    await new Promise<void>((done) => {
      gates.set(prompt, done);
      signal.addEventListener('abort', () => done(), { once: true });
    });
    gates.delete(prompt);
  }
  if (!signal.aborted) write(`${prompt}.`);
}

function isOwned(launch: Launch, nativePid: number): boolean {
  try {
    // Pi can replace its process title. Bind the recorded exec PID to the
    // live native parent's PID, not the mutable command line.
    const parent = execFileSync(
      '/bin/ps',
      ['-p', String(launch.pid), '-o', 'ppid='],
      {
        encoding: 'utf8',
        timeout: 2000,
      },
    );
    return Number(parent.trim()) === nativePid;
  } catch {
    return false;
  }
}

async function history(
  path: string,
): Promise<{ name: string; messages: Message[] }> {
  const entries = (await readFile(path, 'utf8'))
    .trim()
    .split('\n')
    .map(
      (line) =>
        JSON.parse(line) as {
          type: string;
          name?: string;
          message?: Message;
        },
    );
  return {
    name: entries.find((entry) => entry.type === 'session_info')?.name ?? '',
    messages: entries.flatMap((entry) =>
      entry.type === 'message' && entry.message ? [entry.message] : [],
    ),
  };
}

async function exercise(
  { pid, run, until, expect }: Driver,
  resume: boolean,
  launches: Profile['launches'],
): Promise<void> {
  const paragraph = async (text: string): Promise<void> => {
    await until(
      async () =>
        (await run('find role:paragraph')).filter(
          (item) => item.label.trim() === text,
        ).length === 1,
      `unique paragraph: ${text}`,
    );
  };
  const absent = async (text: string): Promise<void> => {
    assert(
      !(await run('find role:paragraph')).some(
        (item) => item.label.trim() === text,
      ),
      `Misrouted paragraph: ${text}`,
    );
  };
  const select = async (name: string): Promise<void> => {
    await run(`click role:button label:"${name}"`);
    await expect('id:session-title', { label: name });
  };
  const send = async (text: string, follow = false): Promise<void> => {
    await expect('id:composer', { value: '', focused: true });
    await run(`type ${text}`);
    await expect('id:send', { disabled: null });
    await run(follow ? 'key secondary-enter' : 'key enter');
    await expect('id:composer', { value: '' });
  };
  const clearDraft = async (): Promise<void> => {
    await run('click id:composer');
    await run('key secondary-a');
    await run('key backspace');
    await expect('id:composer', { value: '' });
  };

  if (resume) {
    await expect('id:session-title', { label: newPrompt });
    await paragraph(newPrompt);
    await paragraph(reply(newPrompt));
    await absent(reply('final-B'));
    await absent(reply('restart-A'));
    await expect('role:button label:"Navigation review"', null);
    await run('click id:show-archive');
    const archived = 'role:button label:"Open Navigation review"';
    await expect(archived);
    await run(`click ${archived}`);
    await paragraph(reply('final-B'));
    await run(`move ${archived}`);
    const restore = 'role:button label:"Unarchive Navigation review"';
    await expect(restore);
    await run(`click ${restore}`);
    await expect(archived, null);
    await run('click id:show-archive');
    await expect('role:button label:"Navigation review"');
    console.log(
      'ok real Pi: archived session survived restart; opened and restored its history',
    );
    await select('Workspace overview');
    await paragraph(reply('restart-A'));
    await paragraph(reply('follow-A'));
    await absent(reply('final-B'));
    await select('Navigation review');
    await paragraph(reply('during-B'));
    await paragraph(reply('final-B'));
    await absent(reply('restart-A'));
    await select(newPrompt);
    await paragraph(reply(newPrompt));
    await send(continuePrompt);
    await paragraph(reply(continuePrompt));
    await expect('id:send', { label: 'Send Message' });
    console.log(
      'ok real Pi: cold restart, reopened all three histories, continued a Pi-created session',
    );
    return;
  }
  const release = (prompt: string): void => {
    const done = gates.get(prompt);
    assert(done, `No held stream: ${prompt}`);
    done();
  };

  await expect('id:session-title', { label: 'Workspace overview' });
  await paragraph(
    'Atlas is a small product dashboard. The current work focuses on navigation, search, and release readiness.',
  );
  await send('long-A');
  await paragraph('Reply for');
  await expect('id:untrusted-project role:status', {
    label: 'Untrusted Project',
  });
  const [shield] = await run('find id:untrusted-project');
  const [title] = await run('find id:session-title');
  assert(shield && title);
  assert.equal(shield.bounds.width, 22);
  assert.equal(shield.bounds.height, 22);
  assert.equal(title.bounds.x - shield.bounds.x - shield.bounds.width, 3);
  await run('move id:untrusted-project');
  await expect('id:tooltip', { label: 'Untrusted Project' });
  await run('move id:composer');
  await expect('id:tooltip', null);
  await expect('id:composer', { focused: true });
  await expect('id:stop', { disabled: null });
  await expect('id:spinner', null);
  await expect('role:button label:"Archive Workspace overview"', null);
  await send('steer-A');
  await expect('id:clear');
  await send('follow-A', true);
  await expect('role:button label:"Steering: steer-A"');
  await expect('role:button label:"Follow Up 1: follow-A"');
  await run('type Draft for A');
  await select('Navigation review');
  await paragraph(
    'The selected, hover, and collapsed states are consistent. I would verify keyboard focus before shipping.',
  );
  await send('during-B');
  await paragraph('Reply for during-B.');
  await run('type Draft for B');
  await select('Workspace overview');
  await expect('id:composer', { value: 'Draft for A' });
  await absent('Reply for during-B.');
  release('long-A');
  for (const prompt of ['long-A', 'steer-A', 'follow-A'])
    await paragraph(`Reply for ${prompt}.`);
  assert.deepEqual(seen, ['long-A', 'during-B', 'steer-A', 'follow-A']);
  await expect('id:clear', null);
  console.log(
    'ok real Pi: concurrent sessions, streaming, steer/follow queues, isolated drafts',
  );

  await select('Navigation review');
  await expect('id:composer', { value: 'Draft for B' });
  await absent('Reply for follow-A.');
  await clearDraft();
  await send('abort-B');
  await paragraph('Reply for');
  // Typing replaces the visible Stop button with Queue. Both the command
  // palette and Mod+. must still offer an interrupt without losing this draft.
  await run('type final-B');
  await expect('id:send', { label: 'Queue Message' });
  await run('key secondary-k');
  await run('type Stop Pi');
  await expect('role:button label:"Stop Pi"');
  await run('key escape');
  await expect('id:composer', { value: 'final-B', focused: true });
  await run('key secondary-.');
  await expect('id:send', { label: 'Send Message', disabled: null });
  // Release only after the visible abort acknowledgement; no elapsed-time assumption.
  gates.get('abort-B')?.();
  await expect('id:composer', { value: 'final-B', focused: true });
  await run('key enter');
  await paragraph('Reply for final-B.');
  await absent('Reply for abort-B.');
  console.log(
    'ok real Pi: keyboard abort preserved a draft for a fresh successful turn',
  );

  await select('Workspace overview');
  await expect('id:composer', { value: 'Draft for A' });
  await clearDraft();
  await send('fail-A');
  await paragraph('Reply for');
  await run('type Newer draft for A');
  const all = await launches();
  const matching: Launch[] = [];
  for (const launch of all) {
    if (
      launch.session &&
      (await history(launch.session)).name === 'Workspace overview' &&
      isOwned(launch, pid)
    )
      matching.push(launch);
  }
  assert.equal(
    matching.length,
    1,
    'Exactly one live Pi process must own session A',
  );
  const victim = matching[0]!;
  process.kill(victim.pid, 'SIGKILL');
  await expect('id:retry', { disabled: null });
  gates.get('fail-A')?.();
  await select('Navigation review');
  await expect('id:retry', null);
  await paragraph('Reply for final-B.');
  await select('Workspace overview');
  await expect('id:composer', null);
  await run('click id:retry');
  await expect('id:retry', null);
  await expect('id:composer', { value: 'Newer draft for A' });
  await paragraph('Reply for follow-A.');
  assert.equal(seen.filter((prompt) => prompt === 'fail-A').length, 1);
  await clearDraft();
  await send('restart-A');
  await paragraph('Reply for restart-A.');
  for (const prompt of ['long-A', 'steer-A', 'follow-A'])
    await paragraph(`Reply for ${prompt}.`);
  await absent('Reply for final-B.');
  await select('Navigation review');
  await paragraph('Reply for final-B.');
  await absent('Reply for restart-A.');
  console.log(
    'ok real Pi: process death, retry/history reload, preserved newer draft, no auto-resubmission',
  );

  await run('key secondary-n');
  await expect('id:session-title', { label: 'New Session' });
  await send(newPrompt);
  await paragraph(reply(newPrompt));
  await expect('id:send', { label: 'Send Message' });
  await expect('id:session-title', { label: newPrompt });
  await select('Navigation review');
  await select(newPrompt);
  await paragraph(reply(newPrompt));
  console.log('ok real Pi: created and registered a new session');
  await run('move role:button label:"Navigation review"');
  const archive = 'role:button label:"Archive Navigation review"';
  await expect(archive);
  await run(`click ${archive}`);
  await expect('role:button label:"Navigation review"', null);
  await expect('id:session-title', { label: newPrompt });
}

await withIsolatedPi(model, async ({ env, launches }) => {
  for (const resume of [false, true]) {
    await withDriver(
      resume ? { ...env, TAU_GPUI_RESUME: '1' } : env,
      async (driver) => exercise(driver, resume, launches),
      120000,
    );
  }
  assert.deepEqual(seen, [
    'long-A',
    'during-B',
    'steer-A',
    'follow-A',
    'abort-B',
    'final-B',
    'fail-A',
    'restart-A',
    newPrompt,
    continuePrompt,
  ]);
  const records = await launches();
  assert.equal(records.filter((item) => !item.session).length, 1);
  const paths = new Set(
    records.flatMap(({ session }) => (session ? [session] : [])),
  );
  assert.equal(
    paths.size,
    3,
    'Retry and reopening must reuse the original files',
  );
  const byName = new Map<string, Message[]>();
  for (const path of paths) {
    const saved = await history(path);
    byName.set(saved.name || newPrompt, saved.messages);
  }
  for (const [name, expected] of [
    [
      'Workspace overview',
      [
        'Give me a quick overview of the Atlas workspace.',
        'long-A',
        'steer-A',
        'follow-A',
        'fail-A',
        'restart-A',
      ],
    ],
    [
      'Navigation review',
      [
        'Review the sidebar navigation states.',
        'during-B',
        'abort-B',
        'final-B',
      ],
    ],
    [newPrompt, [newPrompt, continuePrompt]],
  ] as const) {
    const messages = byName.get(name);
    assert(messages, `Missing persisted history: ${name}`);
    const prompts = messages
      .filter((message) => message.role === 'user')
      .map((message) =>
        message.content
          .filter((part) => part.type === 'text')
          .map((part) => part.text)
          .join(''),
      );
    // Pi may omit an interrupted turn from disk, but may never duplicate/reorder it.
    const interrupted = name === 'Workspace overview' ? 'fail-A' : 'abort-B';
    assert.deepEqual(
      prompts,
      prompts.includes(interrupted)
        ? [...expected]
        : expected.filter((text) => text !== interrupted),
    );
  }
  console.log(
    'ok real Pi: exact persisted synthetic prompt order, no duplicates or cross-session history',
  );
});
