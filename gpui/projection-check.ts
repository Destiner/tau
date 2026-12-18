import assert from 'node:assert/strict';

import {
  controllerByKey,
  state,
  type ExtensionDialog,
  type FeedbackIncident,
} from '../src/composables/state';
import type { TranscriptEntry } from '../src/lib/pi/transcript';

import createSession, { type Action } from './session';
import { messageView, sameMessage, type MessageView } from './transcript';

function transcriptChecks(): void {
  const entries: TranscriptEntry[] = [
    { id: 'user', kind: 'user', text: 'Question', pending: true },
    { id: 'assistant', kind: 'assistant', text: 'Partial answer' },
    { id: 'thinking', kind: 'thinking', text: 'Considering' },
    {
      id: 'tool',
      kind: 'tool',
      text: 'Inspect file',
      toolName: 'read',
      toolRunning: true,
      toolErrored: false,
      toolArguments: '{"path":"fixture.ts"}',
      toolResult: 'First line',
    },
    {
      id: 'skill',
      kind: 'skill',
      text: 'Skill instructions',
      skillName: 'review',
      skillPrompt: 'Check this patch',
    },
    { id: 'notice', kind: 'notice', text: 'Stopped', noticeType: 'warning' },
    {
      id: 'error',
      kind: 'error',
      text: 'Try again',
      errorLabel: 'Reply Failed',
    },
    {
      id: 'history',
      kind: 'compaction',
      text: '',
      historyAvailable: true,
      historyLoading: false,
    },
  ];
  const initial = entries.map((entry) => messageView(entry));
  for (let index = 0; index < entries.length; index++) {
    assert(sameMessage(initial[index]!, messageView({ ...entries[index]! })));
  }

  const mutations: [number, Partial<TranscriptEntry>][] = [
    [0, { pending: false }],
    [1, { text: 'Partial answer grows' }],
    [2, { text: 'Considering another approach' }],
    [3, { toolName: 'bash' }],
    [3, { toolRunning: false }],
    [3, { toolErrored: true }],
    [3, { toolArguments: 'Changed arguments' }],
    [3, { toolResult: 'Second line' }],
    [4, { skillName: 'test' }],
    [4, { skillPrompt: 'Check another patch' }],
    [5, { noticeType: 'error' }],
    [6, { errorLabel: 'Reply Interrupted' }],
    [7, { historyAvailable: false }],
    [7, { historyLoading: true }],
  ];
  for (const [index, patch] of mutations) {
    const next = entries.map((entry, i) =>
      messageView(i === index ? { ...entry, ...patch } : entry),
    );
    let keep = 0;
    while (keep < next.length && sameMessage(initial[keep]!, next[keep]!))
      keep++;
    assert.equal(keep, index, `delta must include ${JSON.stringify(patch)}`);
    assert.deepEqual([...initial.slice(0, keep), ...next.slice(keep)], next);
    assert(!sameMessage(next[index]!, initial[index]!));
  }
  assert(!sameMessage(initial[0]!, messageView({ ...entries[0]!, id: 'new' })));
  assert(
    !sameMessage(
      initial[1]!,
      messageView({ ...entries[1]!, kind: 'thinking' }),
    ),
  );
  assert.deepEqual(initial[3]!.details, {
    name: 'read',
    running: true,
    failed: false,
    arguments: '{"path":"fixture.ts"}',
    result: 'First line',
  });
  assert.deepEqual(initial[4]!.details, {
    name: 'review',
    prompt: 'Check this patch',
  });
  assert.deepEqual(initial[5]!.details, { tone: 'warning' });
  assert.deepEqual(initial[6]!.details, {
    tone: 'error',
    label: 'Reply Failed',
  });
  assert.equal(
    messageView({ id: 'fallback', kind: 'error', text: 'Try again' }).details
      .label,
    'Reply Failed',
  );

  const root =
    '/tmp/tau-attachments-123-ABC/12345678-1234-4123-8123-123456789abc';
  const text = `Review this\n\nAttached files:\n${root}/1-report.txt\n${root}/2-image.png`;
  const user = messageView({ id: 'attachment', kind: 'user', text });
  assert.equal(user.details.display, 'Review this');
  assert.deepEqual(
    user.details.files?.map((file) => file.name),
    ['1-report.txt', '2-image.png'],
  );
  const filesOnly = messageView({
    id: 'files-only',
    kind: 'user',
    text: text.slice(text.indexOf('Attached files:')),
  });
  assert.equal(filesOnly.details.display, '');
  assert.deepEqual(filesOnly.details.files, user.details.files);
  assert(!JSON.stringify(filesOnly.details).includes('/tmp/'));
  // Raw transcript text is retained for identity; only the presentation is redacted.
  assert.equal(user.text, text);
  assert.equal(
    messageView({
      id: 'skill-files',
      kind: 'skill',
      text: '',
      skillPrompt: text,
    }).details.prompt,
    'Review this\n\n1-report.txt, 2-image.png',
  );
  assert.equal(
    messageView({ id: 'ordinary', kind: 'user', text: '/tmp/ordinary.txt' })
      .details.display,
    undefined,
  );

  const output = `${'a'.repeat(16_383)}😀${'b'.repeat(40_000)}😀${'z'.repeat(16_383)}`;
  const preview = messageView({
    id: 'large-tool',
    kind: 'tool',
    text: '',
    toolResult: output,
    toolArguments: output,
  }).details;
  assert(preview.result!.includes('… [truncated] …'));
  assert(preview.result!.length < 33_000);
  assert(
    preview.result!.startsWith('aaaa') && preview.result!.endsWith('zzzz'),
  );
  assert(!/[\uD800-\uDFFF]/.test(preview.result!));
  assert.equal(preview.arguments, preview.result);
  const rich: MessageView = {
    id: 'rich',
    kind: 'assistant',
    text: 'Synthetic fixture',
    details: {
      links: [{ label: 'Example', path: '/fixture/example.ts' }],
      files: [
        { id: 'file', name: 'example.ts', size: 12, pending: false, error: '' },
      ],
      blocks: [
        { kind: 'markdown', text: 'Text' },
        { kind: 'heading', text: '# Heading', level: 1 },
        {
          kind: 'table',
          text: '| A | B |',
          align: [null, null],
          rows: [['A', 'B']],
        },
        {
          kind: 'list',
          rows: [
            {
              text: 'Item',
              display: 'Item',
              checked: false,
              depth: 0,
              marker: '-',
            },
          ],
        },
        {
          kind: 'code',
          language: 'ts',
          text: 'const n = 1;',
          closed: true,
          highlights: [
            { start: 0, end: 5, light: 1, dark: 2, italic: false, bold: false },
          ],
          diagram: { light: 'light fixture', dark: 'dark fixture' },
        },
      ],
    },
  };
  const equal = structuredClone(rich);
  assert.notEqual(equal.details.links, rich.details.links);
  assert.notEqual(equal.details.files, rich.details.files);
  assert.notEqual(equal.details.blocks, rich.details.blocks);
  assert(
    sameMessage(rich, equal),
    'Fresh equivalent metadata must retain the prefix',
  );
  const edits: ((view: MessageView) => void)[] = [
    (view): void => {
      view.details.links![0]!.label = 'Renamed';
    },
    (view): void => {
      view.details.links![0]!.path = '/fixture/other.ts';
    },
    (view): void => {
      view.details.links!.push({ label: 'Second', path: '/fixture/second.ts' });
    },
    (view): void => {
      view.details.files![0]!.id = 'replacement';
    },
    (view): void => {
      view.details.files![0]!.name = 'renamed.ts';
    },
    (view): void => {
      view.details.files![0]!.size = 13;
    },
    (view): void => {
      view.details.files![0]!.pending = true;
    },
    (view): void => {
      view.details.files![0]!.error = 'Unreadable';
    },
    (view): void => {
      view.details.links = [];
    },
    (view): void => {
      view.details.files = [];
    },
    (view): void => {
      view.details.blocks = [];
    },
    (view): void => {
      view.details.blocks!.reverse();
    },
    (view): void => {
      const block = view.details.blocks![3]!;
      assert(block.kind === 'list');
      delete block.rows[0]!.checked;
    },
    (view): void => {
      const block = view.details.blocks![4]!;
      assert(block.kind === 'code');
      block.highlights![0]!.dark = 3;
    },
    (view): void => {
      const block = view.details.blocks![4]!;
      assert(block.kind === 'code');
      delete block.highlights![0]!.bold;
    },
    (view): void => {
      const block = view.details.blocks![4]!;
      assert(block.kind === 'code');
      block.diagram!.dark = 'new dark fixture';
    },
  ];
  for (const change of edits) {
    const next = structuredClone(rich);
    change(next);
    assert(
      !sameMessage(rich, next),
      'Changed nested metadata must replace the suffix',
    );
    assert(!sameMessage(next, rich), 'Comparison must be symmetric');
    const before = [initial[0]!, rich];
    const after = [messageView(entries[0]!), next];
    let keep = 0;
    while (keep < after.length && sameMessage(before[keep]!, after[keep]!))
      keep++;
    assert.equal(keep, 1);
    assert.deepEqual([...before.slice(0, keep), ...after.slice(keep)], after);
  }
  for (const key of Object.keys(
    rich.details,
  ) as (keyof MessageView['details'])[]) {
    const removed = structuredClone(rich);
    delete removed.details[key];
    assert(!sameMessage(rich, removed), `Deleted ${key} must not leak`);
    assert(!sameMessage(removed, rich), `Added ${key} must not be ignored`);
  }
  const absent = messageView(entries[1]!);
  const explicit = { ...absent, details: { pending: undefined } };
  assert(!sameMessage(absent, explicit));
  assert(!sameMessage(explicit, absent));
  assert(sameMessage(rich, equal), 'Comparison must not mutate its inputs');
  console.log(
    'ok transcript deltas, exact nested projections, attachment presentation and bounded Unicode details',
  );
}

async function controllerChecks(): Promise<void> {
  const session = createSession();
  const snapshot = (): typeof session.view.value => session.view.value;
  const until = async (
    test: () => boolean,
    description: string,
  ): Promise<void> => {
    const deadline = Date.now() + 6000;
    while (!test()) {
      assert(Date.now() < deadline, `Timed out: ${description}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  const edit = (text: string): Promise<void> =>
    session.dispatch({ type: 'edit', owner: snapshot().owner, text });
  try {
    await session.initialize();
    await until(
      () => snapshot().canSend && snapshot().header.canRename,
      'sandbox ready',
    );
    const original = snapshot();
    const controller = controllerByKey(original.owner)!;
    assert(controller);
    const project = original.projects.find(
      (item) => item.id === original.project,
    )!;
    const active = project.sessions.find((item) => item.selected)!;
    const sibling = project.sessions.find((item) => item.id !== active.id)!;
    assert(sibling);

    await edit('/rel');
    assert(
      snapshot().composer.commands.some((command) => command.name === 'reload'),
    );
    const complete: Action = {
      type: 'composer',
      target: original.target,
      operation: 'complete',
      text: '/rel',
      command: 'reload',
      followUp: false,
    };
    await session.dispatch({ ...complete, target: 'stale' });
    await session.dispatch({ ...complete, text: '/wrong' });
    await session.dispatch({ ...complete, command: 'missing' });
    assert.equal(snapshot().draft, '/rel');
    const messagesBefore = snapshot().messages;
    await session.dispatch(complete);
    assert.equal(snapshot().draft, '/reload ');
    assert.deepEqual(snapshot().messages, messagesBefore);
    assert(!snapshot().streaming);
    assert.deepEqual(snapshot().composer.commands, []);
    await edit('/rel');
    await session.dispatch({ ...complete, command: null });
    assert.equal(snapshot().draft, '/reload ');
    console.log(
      'ok command completion and stale keystrokes without command execution',
    );

    await edit('Keep this draft');
    await session.dispatch({
      type: 'header',
      target: 'stale',
      name: 'Wrong session',
    });
    assert.equal(snapshot().title, original.title);
    await session.dispatch({
      type: 'header',
      target: original.target,
      name: '   ',
    });
    assert.equal(snapshot().title, original.title);
    await session.dispatch({
      type: 'header',
      target: original.target,
      name: '  Parity renamed  ',
    });
    await until(
      () => snapshot().title === 'Parity renamed' && !snapshot().header.pending,
      'rename acknowledged',
    );
    assert.equal(snapshot().draft, 'Keep this draft');
    await session.dispatch({
      type: 'select',
      project: project.id,
      session: sibling.id,
    });
    await until(
      () => snapshot().canSend && snapshot().owner !== original.owner,
      'sibling ready',
    );
    const siblingTitle = snapshot().title;
    await session.dispatch({
      type: 'header',
      target: original.target,
      name: 'Late rename',
    });
    assert.equal(snapshot().title, siblingTitle);
    await session.dispatch({
      type: 'select',
      project: project.id,
      session: active.id,
    });
    await until(
      () => snapshot().canSend && snapshot().owner === original.owner,
      'renamed session restored',
    );
    assert.equal(snapshot().title, 'Parity renamed');
    assert.equal(snapshot().draft, 'Keep this draft');
    console.log(
      'ok sandbox session rename persistence, normalization and target isolation',
    );

    const incident = (id: number): FeedbackIncident => ({
      id,
      title: 'Operation Failed',
      message: 'Try again.',
      acknowledged: false,
      controllerKey: controller.key,
    });
    controller.feedback.push(incident(900_001));
    assert.equal(snapshot().feedbackState.incident?.id, 900_001);
    assert(snapshot().feedbackState.modal);
    const dismiss: Action = {
      type: 'feedback',
      target: snapshot().target,
      incident: 900_001,
      operation: 'dismiss',
    };
    await session.dispatch({ ...dismiss, target: 'stale' });
    await session.dispatch({ ...dismiss, incident: 0 });
    assert.equal(snapshot().feedbackState.incident?.id, 900_001);
    controller.feedback.find((item) => item.id === 900_001)!.acknowledged =
      true;
    controller.feedback.push(incident(900_002));
    await session.dispatch(dismiss);
    assert.equal(snapshot().feedbackState.incident?.id, 900_002);
    await session.dispatch({ ...dismiss, incident: 900_002 });
    assert.equal(snapshot().feedbackState.incident, null);
    assert.equal(snapshot().draft, 'Keep this draft');
    console.log(
      'ok feedback dismissal rejects stale targets and superseded incidents',
    );

    const dialog: ExtensionDialog = {
      key: 'parity-editor',
      requestId: 'parity-request',
      method: 'editor',
      title: 'Edit fixture',
      draft: 'Initial answer',
      submitting: false,
      error: '',
      controllerKey: controller.key,
      runtimeId: controller.runtimeId,
      generation: controller.generation,
      projectName: project.name,
      sessionName: snapshot().title,
    };
    state.extensionDialogs.push(dialog);
    const answer: Action = {
      type: 'extension',
      target: snapshot().target,
      dialog: dialog.key,
      edit: true,
      value: 'Updated answer',
    };
    await session.dispatch({ ...answer, target: 'stale' });
    await session.dispatch({ ...answer, dialog: 'superseded' });
    assert.equal(snapshot().prompt?.draft, 'Initial answer');
    await session.dispatch(answer);
    assert.equal(snapshot().prompt?.draft, 'Updated answer');
    state.extensionDialogs[0]!.submitting = true;
    await session.dispatch({
      ...answer,
      value: 'Do not overwrite while submitting',
    });
    assert.equal(snapshot().prompt?.draft, 'Updated answer');
    state.extensionDialogs[0]!.submitting = false;
    state.extensionDialogs[0]!.generation += 1;
    await session.dispatch({
      ...answer,
      value: 'Do not overwrite another generation',
    });
    assert.equal(snapshot().prompt?.draft, 'Updated answer');
    state.extensionDialogs.splice(0);
    state.extensionDialogs.push({
      ...dialog,
      key: 'replacement-editor',
      draft: 'Replacement answer',
    });
    await session.dispatch(answer);
    assert.equal(snapshot().prompt?.draft, 'Replacement answer');
    state.extensionDialogs.splice(0);
    assert.equal(snapshot().draft, 'Keep this draft');
    console.log(
      'ok extension edits reject stale targets, replaced dialogs, busy and superseded runtimes',
    );
  } finally {
    state.extensionDialogs.splice(0);
    session.dispose();
  }
}

const timeout = setTimeout(() => {
  console.error('projection checks timed out');
  process.exit(1);
}, 20_000);
try {
  transcriptChecks();
  await controllerChecks();
  clearTimeout(timeout);
  process.exit(0);
} catch (error) {
  clearTimeout(timeout);
  console.error(error);
  process.exit(1);
}
