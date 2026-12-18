import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { setImmediate as yieldTurn } from 'node:timers/promises';

import { withDriver, type Driver } from './driver';
import { withIsolatedPi, type Launch, type Profile } from './isolated-pi';

// Run from gpui/, like real-pi-check.ts. Only the loopback model is simulated.
const seed = Number(process.env.TAU_GPUI_STRESS_SEED ?? 20260328);
assert(
  Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff,
  'Invalid seed',
);
let state = seed >>> 0;
const random = (): number => {
  state = (state + 0x6d2b79f5) >>> 0;
  let value = Math.imul(state ^ (state >>> 15), state | 1);
  value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
  return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
};
const shuffle = <T>(items: readonly T[]): T[] => {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j]!, result[i]!];
  }
  return result;
};

type Fault = 'abort' | 'kill';
interface Turn {
  prompt: string;
  chunks: string[];
  fault?: Fault;
  phase: number;
  release?: () => void;
}
interface Session {
  name: string;
  baseline?: string;
  draft: string;
  turns: Turn[];
  runtime?: number;
  path?: string;
}
interface Message {
  role: string;
  content: string | { type: string; text?: string }[];
}

const sessions: Session[] = [
  {
    name: 'Workspace overview',
    baseline: 'Give me a quick overview of the Atlas workspace.',
    draft: '',
    turns: [],
  },
  {
    name: 'Navigation review',
    baseline: 'Review the sidebar navigation states.',
    draft: '',
    turns: [],
  },
  { name: 'stress-session-c', draft: '', turns: [] },
];
const planned = new Map<string, Turn>();
const makeTurn = (prompt: string, fault?: Fault): Turn => {
  const turn: Turn = {
    prompt,
    fault,
    phase: 0,
    chunks: Array.from({ length: 48 }, (_, i) => `${prompt}d${i} `),
  };
  planned.set(prompt, turn);
  return turn;
};
const bootstrap = makeTurn(sessions[2]!.name);
sessions[2]!.turns.push(bootstrap);
const rounds = Array.from({ length: 8 }, (_, round) => {
  const order = shuffle(sessions);
  const victim = round % 2 === 1 ? order[0] : undefined;
  for (const session of sessions) {
    const fault =
      session === victim ? (round % 4 === 1 ? 'abort' : 'kill') : undefined;
    session.turns.push(
      makeTurn(`stress-r${round}s${sessions.indexOf(session)}`, fault),
    );
  }
  return { order, finish: shuffle(sessions) };
});
const seen: string[] = [];
let active = 0;
let peak = 0;
let deltas = 0;
let interruptions = 0;
let checkpoint = 'bootstrap';
let failedActive: number | undefined;
let diagnoseFailure: ((error: unknown) => Promise<void>) | undefined;

const failures = new Map([
  ['Unknown or duplicate model submission', 'model-submission'],
  ['Truncated JSONL tail', 'jsonl-truncated'],
  ['Ambiguous selected Pi ownership', 'runtime-identity'],
  ['Ambiguous bootstrap Pi ownership', 'bootstrap-identity'],
  ['Cross-session transcript contamination', 'transcript-isolation'],
  ['Missing stream gate', 'stream-gate'],
  ['Expected three simultaneously held real Pi streams', 'concurrency'],
  ['Submission order or concurrency mismatch', 'submission-order'],
  ['Insufficient fault or delta coverage', 'coverage'],
  ['Pi child leaked after window close', 'child-leak'],
  ['Recovery changed session file identity', 'session-identity'],
  ['Missing or duplicated persisted session', 'persisted-session'],
  ['Persisted prompt order, duplication or isolation failure', 'prompt-order'],
  ['Missing persisted stress turns', 'missing-turns'],
  ['JSONL user ordering failure', 'user-order'],
  ['Invalid persisted turn grouping', 'turn-grouping'],
  ['Completed turn missing persisted assistant', 'missing-assistant'],
  ['JSONL assistant content or ordering failure', 'assistant-content'],
  ['Unexpected trailing JSONL messages', 'trailing-messages'],
  ['Recovery replayed work or leaked model requests', 'recovery-work'],
]);
function failureCode(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown-failure';
  const known = failures.get(error.message);
  if (known) return known;
  if (error.message.startsWith('Timed out:')) return 'checkpoint-timeout';
  if (error.message.startsWith('Driver timeout:')) return 'driver-timeout';
  if (error.message.startsWith('Window closed during')) return 'window-closed';
  if (error instanceof SyntaxError) return 'invalid-json';
  if (error instanceof assert.AssertionError) return 'assertion-failed';
  return 'operation-failed';
}

const text = (turn: Turn, phase = 3): string =>
  turn.chunks
    .slice(0, phase * 16)
    .join('')
    .trim();
async function model(
  prompt: string,
  write: (content: string) => void,
  signal: AbortSignal,
): Promise<void> {
  const turn = planned.get(prompt);
  assert(
    turn && !seen.includes(prompt),
    'Unknown or duplicate model submission',
  );
  seen.push(prompt);
  peak = Math.max(peak, ++active);
  try {
    for (let phase = 1; phase <= 3 && !signal.aborted; phase++) {
      for (const chunk of turn.chunks.slice((phase - 1) * 16, phase * 16)) {
        if (signal.aborted) return;
        write(chunk);
        deltas++;
        await yieldTurn();
      }
      turn.phase = phase;
      if (phase === 3 || turn === bootstrap || signal.aborted) continue;
      // UI observations advance gates; yielding deltas is not a timing oracle.
      await new Promise<void>((resolve) => {
        const done = (): void => {
          signal.removeEventListener('abort', done);
          turn.release = undefined;
          resolve();
        };
        turn.release = done;
        signal.addEventListener('abort', done, { once: true });
        if (signal.aborted) done();
      });
    }
  } finally {
    active--;
  }
}

async function history(
  path: string,
): Promise<{ name: string; messages: Message[] }> {
  const raw = await readFile(path, 'utf8');
  assert(raw.endsWith('\n'), 'Truncated JSONL tail');
  const entries = raw
    .trimEnd()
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
const content = (message: Message): string =>
  typeof message.content === 'string'
    ? message.content
    : message.content
        .filter((part) => part.type === 'text')
        .map((part) => part.text ?? '')
        .join('');
const same = (a: string[], b: string[]): boolean =>
  a.length === b.length && a.every((value, index) => value === b[index]);
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    return false;
  }
}
function owned(launch: Launch, parent: number): boolean {
  if (!alive(launch.pid)) return false;
  try {
    return (
      Number(
        execFileSync('/bin/ps', ['-p', String(launch.pid), '-o', 'ppid='], {
          encoding: 'utf8',
          timeout: 2000,
        }).trim(),
      ) === parent
    );
  } catch {
    return false;
  }
}

const identifies = (messages: Message[], session: Session): boolean =>
  messages.some(
    (message) =>
      message.role === 'user' &&
      content(message) === (session.baseline ?? bootstrap.prompt),
  );
async function runtimeFor(
  session: Session,
  profile: Profile,
  parent: number,
): Promise<Launch> {
  const candidates: Launch[] = [];
  for (const launch of await profile.launches()) {
    if (!owned(launch, parent)) continue;
    if (
      launch.session
        ? session.path
          ? launch.session === session.path
          : identifies((await history(launch.session)).messages, session)
        : launch.pid === session.runtime
    )
      candidates.push(launch);
  }
  assert(candidates.length === 1, 'Ambiguous selected Pi ownership');
  const launch = candidates[0]!;
  session.runtime = launch.pid;
  if (launch.session) session.path = launch.session;
  return launch;
}

async function exercise(driver: Driver, profile: Profile): Promise<void> {
  const { run, expect, until } = driver;
  let targetSession = sessions[2]!;
  let targetTurn = bootstrap;
  let paragraphTarget: { checkpoint: string; value: string } | undefined;
  const paragraph = async (value: string): Promise<void> => {
    paragraphTarget = { checkpoint, value };
    await until(
      async () =>
        (await run('find role:paragraph')).filter(
          (item) => item.label.trim() === value,
        ).length === 1,
      'synthetic stream checkpoint',
    );
  };
  diagnoseFailure = async (error: unknown): Promise<void> => {
    // Capture before teardown aborts connections or kills owned children.
    console.error(
      `stress checkpoint model=${JSON.stringify({
        submitted: seen.includes(targetTurn.prompt),
        phase: targetTurn.phase,
        gate: Boolean(targetTurn.release),
      })}`,
    );
    try {
      const launches = await profile.launches();
      const runtime = launches.find(
        (launch) => launch.pid === targetSession.runtime,
      );
      console.error(
        `stress checkpoint processes=${JSON.stringify({
          windowAlive: alive(driver.pid),
          targetBound: Boolean(runtime),
          targetAlive: runtime ? alive(runtime.pid) : null,
          targetOwned: runtime ? owned(runtime, driver.pid) : null,
        })}`,
      );
    } catch {
      console.error('stress checkpoint processes=unavailable');
    }
    // A timed-out driver reply may still be pending; do not desynchronize it.
    if (['driver-timeout', 'window-closed'].includes(failureCode(error)))
      return;
    try {
      const target = paragraphTarget;
      if (target?.checkpoint === checkpoint) {
        const matches = (await run('find role:paragraph')).filter(
          (item) => item.label.trim() === target.value,
        );
        console.error(
          `stress checkpoint paragraph=${JSON.stringify({
            matches: matches.length,
            visible: matches.filter((item) => item.visible).length,
          })}`,
        );
      }
      for (const selector of [
        'id:session-title',
        'id:composer',
        'id:send',
        'id:stop',
        'id:retry',
        'role:alert',
        'id:recovery-status',
        'id:feedback-dialog',
      ]) {
        const items = await run(`find ${selector}`);
        console.error(
          `stress checkpoint ${selector}=${JSON.stringify({
            count: items.length,
            visible: items.filter((item) => item.visible).length,
          })}`,
        );
      }
    } catch {
      console.error('stress checkpoint ui=unavailable');
    }
  };
  const select = async (session: Session): Promise<void> => {
    await run(`click role:button label:"${session.name}"`);
    await expect('id:session-title', { label: session.name });
    await expect('id:composer', { value: session.draft });
  };
  const isolated = async (session: Session): Promise<void> => {
    const labels = (await run('find role:paragraph')).map((item) =>
      item.label.trim(),
    );
    for (const other of sessions.filter((item) => item !== session)) {
      assert(
        !other.turns.some((turn) =>
          labels.some((label) => label.includes(turn.prompt)),
        ),
        'Cross-session transcript contamination',
      );
    }
    await expect('id:composer', { value: session.draft });
  };
  const send = async (session: Session, turn: Turn): Promise<void> => {
    targetSession = session;
    targetTurn = turn;
    const stage = `${checkpoint.split('/')[0]}/send-${sessions.indexOf(session)}`;
    checkpoint = `${stage}-select`;
    await select(session);
    await run('click id:composer');
    if (session.draft) {
      await run('key secondary-a');
      await run('key backspace');
    }
    checkpoint = `${stage}-focus`;
    await expect('id:composer', { focused: true });
    await run(`type ${turn.prompt}`);
    await expect('id:send', { disabled: null });
    checkpoint = `${stage}-clear`;
    await run('key enter');
    session.draft = '';
    await expect('id:composer', { value: '' });
    checkpoint = `${stage}-reply`;
    await paragraph(text(turn, 1));
    checkpoint = `${stage}-gate`;
    await until(async () => Boolean(turn.release), 'stream gate installed');
    checkpoint = `${stage}-draft`;
    session.draft = `draft-${turn.prompt}`;
    await run(`type ${session.draft}`);
    await expect('id:composer', { value: session.draft });
  };
  const advance = (turn: Turn): void => {
    assert(turn.release, 'Missing stream gate');
    turn.release();
  };

  checkpoint = 'bootstrap/new-session';
  await expect('id:session-title', { label: sessions[0]!.name });
  const prior = new Set((await profile.launches()).map((launch) => launch.pid));
  await run('key secondary-n');
  await expect('id:session-title', { label: 'New Session' });
  await expect('id:composer', { value: '', focused: true });
  checkpoint = 'bootstrap/send';
  await run(`type ${bootstrap.prompt}`);
  await expect('id:send', { disabled: null });
  await run('key enter');
  checkpoint = 'bootstrap/reply';
  await paragraph(text(bootstrap));
  await expect('id:session-title', { label: sessions[2]!.name });
  await expect('id:send', { label: 'Send Message' });
  const created: Launch[] = [];
  for (const launch of await profile.launches()) {
    if (
      !prior.has(launch.pid) &&
      owned(launch, driver.pid) &&
      (!launch.session ||
        identifies((await history(launch.session)).messages, sessions[2]!))
    )
      created.push(launch);
  }
  assert(created.length === 1, 'Ambiguous bootstrap Pi ownership');
  sessions[2]!.runtime = created[0]!.pid;
  sessions[2]!.path = created[0]!.session;

  for (const [round, schedule] of rounds.entries()) {
    checkpoint = `round-${round}`;
    for (const session of schedule.order) {
      const turn = session.turns[round + (session === sessions[2] ? 1 : 0)]!;
      await send(session, turn);
      await isolated(session);
    }
    assert(active === 3, 'Expected three simultaneously held real Pi streams');
    for (const session of schedule.finish) {
      checkpoint = `round-${round}/finish-${sessions.indexOf(session)}`;
      const turn = session.turns[round + (session === sessions[2] ? 1 : 0)]!;
      targetSession = session;
      targetTurn = turn;
      await select(session);
      await isolated(session);
      advance(turn);
      await paragraph(text(turn, 2));
      await until(
        async () => turn.phase === 2 && Boolean(turn.release),
        'second stream gate',
      );
      if (turn.fault === 'abort') {
        checkpoint = `round-${round}/abort`;
        await run('key secondary-.');
        await expect('id:send', { label: 'Send Message' });
        interruptions++;
      } else if (turn.fault === 'kill') {
        checkpoint = `round-${round}/kill-target`;
        const victim = await runtimeFor(session, profile, driver.pid);
        process.kill(victim.pid, 'SIGKILL');
        checkpoint = `round-${round}/kill-recovery`;
        await expect('id:retry', { disabled: null });
        const other = sessions.find((item) => item !== session)!;
        await select(other);
        await expect('id:retry', null);
        await run(`click role:button label:"${session.name}"`);
        await expect('id:session-title', { label: session.name });
        await expect('id:retry');
        await run('click id:retry');
        await expect('id:retry', null);
        await expect('id:composer', { value: session.draft });
        interruptions++;
      } else {
        advance(turn);
        await paragraph(text(turn));
        await expect('id:send', { label: 'Send Message' });
      }
      await isolated(session);
    }
    checkpoint = `round-${round}/drain`;
    await until(async () => active === 0, 'model connections drained');
  }
  const submissionOrder = [
    bootstrap.prompt,
    ...rounds.flatMap((schedule, round) =>
      schedule.order.map(
        (session) =>
          session.turns[round + (session === sessions[2] ? 1 : 0)]!.prompt,
      ),
    ),
  ];
  assert(
    same(seen, submissionOrder) && peak === 3,
    'Submission order or concurrency mismatch',
  );
  assert(
    interruptions === 4 && deltas >= 1000,
    'Insufficient fault or delta coverage',
  );
  checkpoint = 'rounds/final-isolation';
  for (const session of shuffle(sessions)) {
    await select(session);
    await isolated(session);
  }
  checkpoint = 'rounds/window-close';
}

async function verifySaved(profile: Profile): Promise<void> {
  const records = await profile.launches();
  assert(
    records.every((launch) => !alive(launch.pid)),
    'Pi child leaked after window close',
  );
  const paths = new Set(
    records.flatMap((launch) => (launch.session ? [launch.session] : [])),
  );
  assert(paths.size === 3, 'Recovery changed session file identity');
  const saved = await Promise.all(
    [...paths].map(async (path) => ({ ...(await history(path)), path })),
  );
  for (const session of sessions) {
    checkpoint = `jsonl/session-${sessions.indexOf(session)}`;
    const matches = saved.filter((item) => identifies(item.messages, session));
    assert(matches.length === 1, 'Missing or duplicated persisted session');
    assert(
      !session.path || matches[0]!.path === session.path,
      'Recovery changed session file identity',
    );
    session.path = matches[0]!.path;
    const messages = matches[0]!.messages;
    const prompts = messages
      .filter((message) => message.role === 'user')
      .map(content);
    const expected = session.turns.filter(
      (turn) => !turn.fault || prompts.includes(turn.prompt),
    );
    assert(
      same(prompts, [
        ...(session.baseline ? [session.baseline] : []),
        ...expected.map((turn) => turn.prompt),
      ]),
      'Persisted prompt order, duplication or isolation failure',
    );
    // Check every post-fixture message, not just matching synthetic replies.
    const start = messages.findIndex(
      (message) =>
        message.role === 'user' && content(message) === expected[0]!.prompt,
    );
    assert(start >= 0, 'Missing persisted stress turns');
    let index = start;
    for (const turn of expected) {
      const user = messages[index++];
      assert(
        user?.role === 'user' && content(user) === turn.prompt,
        'JSONL user ordering failure',
      );
      const group: Message[] = [];
      while (index < messages.length && messages[index]!.role !== 'user')
        group.push(messages[index++]!);
      assert(
        group.length <= 1 &&
          group.every((message) => message.role === 'assistant'),
        'Invalid persisted turn grouping',
      );
      const assistant = group[0];
      assert(
        assistant || turn.fault,
        'Completed turn missing persisted assistant',
      );
      if (assistant) {
        const actual = content(assistant).trim();
        assert(
          turn.fault ? text(turn, 2).startsWith(actual) : actual === text(turn),
          'JSONL assistant content or ordering failure',
        );
      }
    }
    assert(index === messages.length, 'Unexpected trailing JSONL messages');
  }
}

try {
  await withIsolatedPi(model, async (profile) => {
    try {
      await withDriver(
        profile.env,
        async (driver) => {
          try {
            await exercise(driver, profile);
          } catch (error) {
            failedActive = active;
            await diagnoseFailure?.(error);
            throw error;
          }
        },
        240000,
      );
      // Cold reopen binds the newly created session to its real Pi-owned file too.
      checkpoint = 'reopen';
      await withDriver(
        { ...profile.env, TAU_GPUI_RESUME: '1' },
        async ({ run, expect, until }) => {
          for (const session of sessions) {
            checkpoint = `reopen/session-${sessions.indexOf(session)}`;
            await expect(`role:button label:"${session.name}"`);
            await run(`click role:button label:"${session.name}"`);
            await expect('id:session-title', { label: session.name });
            await expect('id:composer', { value: session.draft });
            const last = [...session.turns]
              .reverse()
              .find((turn) => !turn.fault)!;
            await until(
              async () =>
                (await run('find role:paragraph')).some(
                  (item) => item.label.trim() === text(last),
                ),
              'cold-reopened persisted reply',
            );
          }
          checkpoint = 'reopen/window-close';
        },
        90000,
      );
      assert(
        active === 0 && seen.length === planned.size,
        'Recovery replayed work or leaked model requests',
      );
      checkpoint = 'jsonl-and-leaks';
      await verifySaved(profile);
    } catch (error) {
      failedActive ??= active;
      throw error;
    }
  });
  console.log(
    `ok GPUI stress seed=${seed} turns=${seen.length} deltas=${deltas} faults=${interruptions} peak=${peak}`,
  );
} catch (error) {
  const code = failureCode(error);
  // Never print driver commands, JSONL, paths, raw process errors or model input.
  console.error(
    `failed GPUI stress seed=${seed} code=${code} checkpoint=${checkpoint} active=${failedActive ?? active} turns=${seen.length} deltas=${deltas} faults=${interruptions}`,
  );
  process.exitCode = 1;
}
