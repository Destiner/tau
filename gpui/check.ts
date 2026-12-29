import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { watch } from '../src/lib/observation';
import {
  extensionSuccessCases,
  composerDraft,
} from '../tests/support/pi-scenario/extension-success';
import {
  initialPrompt,
  steeringMessage,
  followUpMessage,
  stopMessage,
} from '../tests/support/pi-scenario/saved-session-message-queue';

import createSession from './session';

const cases = [
  'sandbox',
  'archive',
  'saved-session-queue-rejection',
  'saved-session-conversation',
  'saved-session-stale-generation',
  'saved-session-message-queue',
  'saved-session-extension-select-while-typing',
  'extension-success',
  'saved-session-prompt-process-exit',
  'plan-implement-replacement',
];

async function replay(name: string): Promise<void> {
  const session = createSession(
    ['sandbox', 'archive'].includes(name) ? undefined : name,
  );
  const { view, dispatch } = session;
  const tape = session.scenario;
  const snapshot = (): typeof view.value => view.value;
  const text = (): string[] => snapshot().messages.map((m) => m.text);
  const until = async (test: () => boolean): Promise<void> => {
    if (test()) return;
    await new Promise<void>((resolve) => {
      const stop = watch(view, () => {
        if (!test()) return;
        stop();
        resolve();
      });
    });
  };
  const ready = async (): Promise<void> => until(() => snapshot().canSend);
  const edit = async (text: string): Promise<void> =>
    dispatch({ type: 'edit', owner: snapshot().owner, text });
  const select = async (title: string): Promise<void> => {
    const project = snapshot().projects[0]!;
    const rows = project.sessions.filter((s) => s.title === title);
    assert.equal(rows.length, 1, title);
    await dispatch({
      type: 'select',
      project: project.id,
      session: rows[0]!.id,
    });
    await until(() => snapshot().title === title);
  };
  const send = async (text: string, followUp = false): Promise<void> => {
    await ready();
    await edit(text);
    await dispatch({
      type: 'send',
      target: snapshot().target,
      text,
      followUp,
    });
  };
  const release = async (gate: string): Promise<void> => {
    await tape!.waitForGate(gate);
    await tape!.releaseGate(gate);
  };
  await session.initialize();
  await ready();
  switch (name) {
    case 'sandbox': {
      const { target, owner } = snapshot();
      const [current, earlier] = snapshot().projects[0]!.sessions;
      assert.equal(current!.age, '3m');
      assert.equal(earlier!.age, '5h');
      assert.equal(earlier!.elapsed, '5 hours ago');
      await edit('first');
      await select('Navigation review');
      await ready();
      await edit('second');
      await dispatch({ type: 'edit', owner, text: 'first (late edit)' });
      await dispatch({ type: 'send', target, text: 'second', followUp: false });
      assert.equal(snapshot().draft, 'second');
      assert(!text().includes('second'));
      await select('Workspace overview');
      assert.equal(snapshot().draft, 'first (late edit)');
      await dispatch({ type: 'new', project: snapshot().project });
      assert.equal(snapshot().draft, '');
      const sending = send('A new conversation');
      await until(() => snapshot().streaming);
      await edit('newer draft');
      await select('Navigation review');
      await sending;
      assert.equal(snapshot().draft, 'second');
      assert(!text().includes('A new conversation'));
      await select('New Session');
      await ready();
      assert.equal(text()[0], 'A new conversation');
      assert.equal(snapshot().draft, 'newer draft');
      break;
    }
    case 'archive': {
      const { project, title, owner } = snapshot();
      const rows = (): string[] =>
        snapshot().projects[0]!.sessions.map((s) => s.id);
      const [first, second] = snapshot().projects[0]!.sessions;
      assert(first?.canArchive && second?.canArchive);
      await edit('Keep this draft');
      await dispatch({ type: 'archive', project, session: second.id });
      assert(!rows().includes(second.id));
      assert.equal(snapshot().owner, owner);
      await dispatch({ type: 'showArchive', show: true });
      const archived = (): string[] =>
        snapshot().archived!.flatMap((g) => g.items.map((s) => s.id));
      assert.deepEqual(archived(), [second.id]);
      await dispatch({ type: 'selectArchived', project, session: second.id });
      assert.equal(snapshot().title, second.title);
      assert.deepEqual(archived(), [second.id]);
      await dispatch({ type: 'unarchive', project, session: second.id });
      assert.deepEqual(archived(), []);
      await dispatch({ type: 'showArchive', show: false });
      assert(rows().includes(second.id));
      await select(title);
      assert.equal(snapshot().draft, 'Keep this draft');
      await dispatch({ type: 'archive', project, session: first.id });
      assert.notEqual(snapshot().owner, owner);
      assert(!rows().includes(first.id));
      await dispatch({ type: 'unarchive', project, session: first.id });
      await select(title);
      assert.equal(snapshot().draft, 'Keep this draft');
      await dispatch({ type: 'holdSessions', hold: true });
      const held = rows();
      await dispatch({ type: 'new', project });
      assert.deepEqual(rows(), held);
      await dispatch({ type: 'holdSessions', hold: false });
      assert.equal(rows().length, held.length + 1);
      assert(
        !snapshot().projects[0]!.sessions.find((s) => s.selected)?.canArchive,
      );
      break;
    }
    case 'saved-session-conversation':
      await send('Explain the fixture');
      await until(
        () =>
          text().includes('Deterministic reply.') &&
          snapshot().canSend &&
          !snapshot().streaming,
      );
      assert.deepEqual(text(), ['Explain the fixture', 'Deterministic reply.']);
      break;
    case 'saved-session-stale-generation':
      await send('Explain the fixture');
      await release('before-stale-generation-output');
      assert.deepEqual(text(), ['Explain the fixture', 'Deterministic reply.']);
      assert(snapshot().streaming);
      assert.equal(snapshot().activity, null);
      break;
    case 'saved-session-message-queue': {
      const { target } = snapshot();
      await send(initialPrompt);
      await release('streaming-ready');
      assert.equal(snapshot().activity, 'Working');
      const busy = snapshot().projects[0]!.sessions[0]!;
      assert(!busy.canArchive);
      await dispatch({
        type: 'archive',
        project: snapshot().project,
        session: busy.id,
      });
      assert.equal(snapshot().target, target);
      await send(steeringMessage);
      await until(() => snapshot().queue.steering[0] === steeringMessage);
      await send(followUpMessage, true);
      await release('queue-rendered');
      assert.deepEqual(snapshot().queue, {
        steering: [steeringMessage],
        followUp: [followUpMessage],
      });
      const clearing = dispatch({ type: 'clearQueue', target });
      await tape!.waitForGate('clear-requested');
      assert(snapshot().queueBusy);
      await dispatch({ type: 'clearQueue', target });
      await tape!.releaseGate('clear-requested');
      await clearing;
      assert.deepEqual(snapshot().queue, { steering: [], followUp: [] });
      await send(stopMessage);
      await release('stop-ready');
      await dispatch({ type: 'stop', target });
      await tape!.waitForGate('stop-requested');
      assert.equal(snapshot().activity, 'Stopping');
      assert.deepEqual(snapshot().queue.steering, [stopMessage]);
      await release('stop-requested');
      break;
    }
    case 'saved-session-queue-rejection': {
      const { target } = snapshot();
      await send('Start held work');
      await release('streaming-ready');
      const text = 'Restore me later';
      const sending = send(text);
      await tape!.waitForGate('submission-requested');
      await edit('New draft stays');
      await release('submission-requested');
      await sending;
      await until(() => snapshot().failedDrafts.length === 1);
      assert.deepEqual(snapshot().failedDrafts, [text]);
      assert(!snapshot().canRestoreDraft);
      const restore = {
        type: 'restoreQueueDraft',
        target,
        index: 0,
        text,
      } as const;
      await dispatch(restore);
      assert.equal(snapshot().draft, 'New draft stays');
      await dispatch({ type: 'dismissQueue', target });
      assert.equal(snapshot().queueFeedback, '');
      await edit('');
      await dispatch({ ...restore, target: 'stale' });
      await dispatch({ ...restore, text: 'wrong' });
      assert.equal(snapshot().draft, '');
      await dispatch(restore);
      assert.equal(snapshot().draft, text);
      assert.deepEqual(snapshot().failedDrafts, []);
      await release('submission-rejected');
      break;
    }
    case 'extension-success': {
      await edit(composerDraft);
      for (const { key, title, method, answer } of extensionSuccessCases) {
        await release('before-' + key);
        const prompt = snapshot().prompt!;
        assert.equal(prompt.title, title);
        await release('stale-' + key);
        await until(() => snapshot().title === 'Ready ' + key);
        assert.equal(snapshot().prompt?.id, prompt.id);
        const owner = { target: snapshot().target, dialog: prompt.id };
        if (
          answer.variant === 'cancelled' ||
          (method === 'select' && answer.variant === 'value')
        ) {
          await dispatch({
            type: 'answer',
            ...owner,
            value: answer.variant === 'cancelled' ? null : answer.value,
          });
        } else {
          await dispatch({
            type: 'extension',
            ...owner,
            edit: false,
            value:
              answer.variant === 'confirmed' ? answer.confirmed : answer.value,
          });
        }
        await until(() => snapshot().title === 'Answered ' + key);
        assert.equal(snapshot().prompt, undefined);
        assert.equal(snapshot().draft, composerDraft);
      }
      break;
    }
    case 'saved-session-extension-select-while-typing': {
      await edit('Can you include');
      await release('before-extension-select');
      const dialog = snapshot().prompt!.id;
      const target = snapshot().target;
      await dispatch({
        type: 'answer',
        target,
        dialog: 'stale',
        value: 'patch',
      });
      assert.equal(snapshot().prompt?.id, dialog);
      await dispatch({ type: 'answer', target, dialog, value: 'minor' });
      assert(!snapshot().prompt);
      assert.equal(snapshot().draft, 'Can you include');
      break;
    }
    case 'saved-session-prompt-process-exit': {
      await select('Backup');
      await ready();
      await edit('Sibling draft');
      await select('Main');
      const previous = snapshot().target;
      await send('Fail this fixture');
      await tape!.waitForGate('before-prompt-process-failure');
      await edit('Keep this newer draft');
      await release('before-prompt-process-failure');
      await tape!.waitForGate('after-prompt-bridge-error');
      assert(!snapshot().feedbackState.canRetry);
      await release('after-prompt-bridge-error');
      await release('after-prompt-process-exit');
      await until(() => snapshot().feedbackState.canRetry);
      assert(!JSON.stringify(snapshot()).includes('SECRET_SENTINEL'));
      await select('Backup');
      assert.equal(snapshot().draft, 'Sibling draft');
      assert(!snapshot().disconnected);
      await select('Main');
      assert(snapshot().feedbackState.canRetry);
      await dispatch({ type: 'retry', target: snapshot().target });
      await release('before-recovery-history');
      await ready();
      assert.notEqual(snapshot().target, previous);
      assert.equal(snapshot().draft, 'Keep this newer draft');
      assert(text().includes('Partial answer before failure.'));
      break;
    }
    case 'plan-implement-replacement': {
      const plan = 'docs · RHI-6267 · Plan';
      const implementation = 'docs · RHI-6267 · Implement';
      await select('Backup');
      await ready();
      await select('Main');
      await send('/mock-workflow');
      await release('plan-hydration-lagged');
      await tape!.waitForGate('before-implement-identity');
      assert.equal(snapshot().title, plan);
      await release('before-implement-identity');
      await release('implement-active');
      assert.equal(snapshot().title, implementation);
      const phases = snapshot().projects[0]!.sessions.filter((s) =>
        s.title.includes('RHI-6267'),
      );
      assert.deepEqual(
        phases.map((s) => s.title),
        [implementation, plan],
      );
      assert(phases[0]!.selected && !phases[1]!.selected);
      assert.equal(phases[0]!.indicator, 'working');
      assert.equal(phases[0]!.age, '');
      await select('Backup');
      const background = snapshot().projects[0]!.sessions.find(
        (s) => s.id === phases[0]!.id,
      );
      assert(background && !background.selected);
      assert.equal(background.indicator, 'working');
      assert.equal(background.status, 'Working');
      assert.equal(background.age, '');
      // The picker retains a relative time even when the sidebar hides it.
      assert.match(
        background.elapsed,
        /^(just now|\d+ (minute|hour|day|week|year)s? ago)$/,
      );
      const idle = snapshot().projects[0]!.sessions.find((s) => s.selected);
      assert(idle);
      assert.equal(idle.title, 'Backup');
      assert.equal(idle.status, 'Idle');
      assert.match(idle.age, /^(now|\d+[mhdwy])$/);
      assert.match(
        idle.elapsed,
        /^(just now|\d+ (minute|hour|day|week|year)s? ago)$/,
      );
      await select(plan);
      await until(() => text().includes('Approved implementation plan.'));
      await select(implementation);
      break;
    }
  }
  if (tape) {
    const result = tape.verify();
    assert(result.ok, result.error ?? 'Incomplete scenario');
  }
  session.dispose();
}

// One fixture per process: lifecycle, timers and the mocked IPC registry are
// application globals. A failed run cannot contaminate its successor.
const name = process.argv[2];
if (name) {
  assert(cases.includes(name));
  const timer = setTimeout(() => {
    console.error(`${name}: timed out waiting for the expected state`);
    process.exit(1);
  }, 8000);
  await replay(name);
  clearTimeout(timer);
  console.log(`ok ${name}`);
  process.exit(0);
}
for (const scenario of cases) {
  execFileSync(
    process.execPath,
    ['--no-env-file', fileURLToPath(import.meta.url), scenario],
    { stdio: 'inherit', timeout: 12000 },
  );
}
