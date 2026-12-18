import assert from 'node:assert/strict';

import {
  createController,
  createPhantomSession,
  nextControllerKey,
  state,
  type ProjectSummary,
  type SessionController,
} from '../src/composables/state';

import { captureDrafts, restoreDrafts, type Draft } from './drafts';

function reset(): ProjectSummary {
  state.controllers = [];
  state.ephemeralSessions = [];
  state.extensionDialogs = [];
  state.activeControllerKey = '';
  state.activeSessionId = '';
  state.activeSessionPath = '';
  state.activeProjectPath = '';
  const project: ProjectSummary = {
    path: '/synthetic/project',
    name: 'Synthetic',
    workingDirectory: '/synthetic/project',
    collapsed: false,
    selected: true,
    sessions: ['saved', 'archived'].map((id) => ({
      id,
      path: `/synthetic/${id}.jsonl`,
      title: 'Synthetic',
      lastActive: 'now',
      lastUserMessageAt: 0,
      sortAt: 0,
      archived: id === 'archived',
      selected: false,
    })),
  };
  state.workspace = {
    activeProjectPath: project.path,
    piPath: null,
    projects: [project],
  };
  return state.workspace.projects[0]!;
}

function saved(project: ProjectSummary, index = 0): SessionController {
  return createController(
    project,
    project.sessions[index]!,
    nextControllerKey(),
  );
}

function record(overrides: Partial<Draft> = {}): Draft {
  return {
    owner: 'previous-host-owner',
    project: '/synthetic/project',
    session: 'saved',
    path: '/synthetic/saved.jsonl',
    phantom: false,
    active: true,
    draft: 'synthetic draft',
    failed: [],
    uncertain: [],
    ...overrides,
  };
}

// Empty active owners must be checkpointed so native edits have an association.
let project = reset();
let controller = saved(project);
state.activeControllerKey = controller.key;
assert.equal(captureDrafts().length, 1);
assert.equal(captureDrafts()[0]!.draft, '');
const background = saved(project, 1);
background.draft = 'background late edit';
controller.draft = 'newer synthetic draft';
controller.streaming = true;
controller.submittedPrompt = {
  requestId: 'synthetic-request',
  generation: 1,
  message: 'synthetic submission',
  draft: 'synthetic submission',
  accepted: true,
};
controller.queue.steering = ['synthetic steering'];
controller.queue.followUp = ['same synthetic queue', 'same synthetic queue'];
controller.queueSubmissions = [
  {
    id: 'synthetic-queue',
    text: 'synthetic optimistic',
    draft: 'synthetic optimistic',
    kind: 'followUp',
    version: 0,
    baselineCount: 0,
  },
];
controller.queueFailedDrafts = ['synthetic rejection'];
const checkpoint = captureDrafts();
assert.equal(checkpoint.length, 2);
assert.equal(checkpoint[0]!.uncertain.length, 5);
reset();
restoreDrafts(checkpoint);
assert.equal(state.controllers.length, 2);
controller = state.controllers.find((item) => item.sessionId === 'saved')!;
assert.notEqual(controller.key, checkpoint[0]!.owner);
assert.equal(controller.draft, 'newer synthetic draft');
assert.equal(controller.queueFailedDrafts.length, 6);
assert.match(controller.queueFeedback, /uncertain/);
assert.equal(controller.submittedPrompt, undefined);
assert.equal(
  JSON.stringify(controller.queue),
  JSON.stringify({ steering: [], followUp: [] }),
);
assert.equal(state.activeControllerKey, controller.key);
assert.equal(
  state.controllers.find((item) => item.sessionId === 'archived')!.draft,
  'background late edit',
);
const recovered = captureDrafts();
reset();
restoreDrafts(recovered);
assert.equal(
  state.controllers.find((item) => item.sessionId === 'saved')!
    .queueFailedDrafts.length,
  6,
);

// Initialization may already have made an otherwise idle controller ready.
project = reset();
controller = saved(project);
controller.ready = true;
controller.generation = 1;
restoreDrafts([record()]);
assert.equal(state.controllers.length, 1);
assert.equal(controller.draft, 'synthetic draft');

// Phantom ownership always comes from this host, not the persisted key/id.
project = reset();
const key = nextControllerKey();
const phantom = createPhantomSession(project.path, key);
state.ephemeralSessions.push(phantom);
controller = createController(project, phantom, key);
controller.draft = 'synthetic phantom';
state.activeControllerKey = controller.key;
const phantomRecord = captureDrafts();
reset();
restoreDrafts(phantomRecord);
assert.notEqual(state.controllers[0]!.key, key);
assert.notEqual(state.controllers[0]!.sessionId, phantom.id);
assert.equal(state.controllers[0]!.phantom, true);
assert.equal(state.controllers[0]!.draft, 'synthetic phantom');
for (let launch = 0; launch < 3; launch++) {
  const liveId = state.controllers[0]!.sessionId;
  const durable = captureDrafts();
  assert.equal(durable[0]!.session, phantom.id);
  assert.notEqual(durable[0]!.owner, phantomRecord[0]!.owner);
  reset();
  restoreDrafts(durable);
  assert.notEqual(state.controllers[0]!.sessionId, liveId);
  assert.equal(state.controllers[0]!.draft, 'synthetic phantom');
}
// Materialization ends the alias; saved sessions use their exact live identity.
controller = state.controllers[0]!;
controller.phantom = false;
controller.sessionId = 'materialized';
controller.sessionPath = '/synthetic/materialized.jsonl';
assert.equal(captureDrafts()[0]!.session, 'materialized');
assert.equal(captureDrafts()[0]!.phantom, false);

// Equal text never establishes identity between unrelated recovered phantoms.
reset();
restoreDrafts([
  record({ session: 'one', path: '', phantom: true, active: true }),
  record({
    owner: 'second-owner',
    session: 'two',
    path: '',
    phantom: true,
    active: false,
  }),
]);
assert.equal(state.controllers.length, 2);
assert.deepEqual(
  captureDrafts().map((item) => item.session),
  ['one', 'two'],
);

// Pending admission and disposed late edits remain recoverable, never replayed.
project = reset();
controller = saved(project);
controller.disposed = true;
controller.draft = 'synthetic delayed edit';
controller.pendingPrompt = {
  message: 'synthetic pending',
  draft: 'synthetic pending',
  optimisticId: 'synthetic-optimistic',
  command: false,
  stateRequestId: 'synthetic-state',
  messagesRequestId: 'synthetic-messages',
  selectedModelProvider: '',
  selectedModelId: '',
  selectedModelName: '',
  selectedEffort: 'off',
  settingsRequestId: '',
  settingsStep: '',
};
const delayed = captureDrafts();
assert.equal(delayed[0]!.draft, 'synthetic delayed edit');
assert.equal(delayed[0]!.uncertain[0], 'synthetic pending');
reset();
restoreDrafts(delayed);
assert.equal(state.controllers[0]!.draft, 'synthetic delayed edit');
assert.equal(state.controllers[0]!.pendingPrompt, undefined);

// Unregistered materialization must not attach to any saved session.
reset();
restoreDrafts([
  record({
    session: 'unregistered',
    path: '/synthetic/new.jsonl',
    uncertain: ['synthetic in-flight'],
  }),
]);
assert.equal(state.controllers[0]!.phantom, true);
assert.equal(state.controllers[0]!.draft, '');
assert.equal(
  JSON.stringify(state.controllers[0]!.queueFailedDrafts),
  JSON.stringify(['synthetic draft', 'synthetic in-flight']),
);

// Missing saved identities keep their original recovery scope across restarts,
// never adopting another saved session.
let missingCheckpoint = captureDrafts();
for (let launch = 0; launch < 3; launch++) {
  project = reset();
  const unrelated = saved(project);
  restoreDrafts(missingCheckpoint);
  assert.equal(unrelated.draft, '');
  assert.equal(unrelated.queueFailedDrafts.length, 0);
  const review = state.controllers.find((item) => item.phantom)!;
  assert.equal(review.draft, '');
  assert.deepEqual(
    [...review.queueFailedDrafts],
    ['synthetic draft', 'synthetic in-flight'],
  );
  missingCheckpoint = captureDrafts();
  assert.equal(missingCheckpoint[0]!.session, 'unregistered');
  assert.equal(missingCheckpoint[0]!.path, '/synthetic/new.jsonl');
  assert.equal(missingCheckpoint[0]!.phantom, false);
}

// Fail closed before *any* mutation; host must retain the checkpoint on error.
for (const invalid of [
  record({ project: '/synthetic/missing' }),
  record({ path: '/synthetic/wrong.jsonl' }),
  record({ session: 'different', path: '/synthetic/saved.jsonl' }),
  record({ session: '' }),
  record({ phantom: true }),
  record({ owner: '\u0000invalid' }),
  record({ failed: [42] as unknown as string[] }),
]) {
  reset();
  const before = JSON.stringify(state);
  assert.throws(() =>
    restoreDrafts([
      record({
        session: 'archived',
        path: '/synthetic/archived.jsonl',
        active: false,
      }),
      invalid,
    ]),
  );
  assert.equal(JSON.stringify(state), before);
}
reset();
assert.throws(() => restoreDrafts([record(), record()]));
project = reset();
project.sessions.push({ ...project.sessions[0]! });
assert.throws(() => restoreDrafts([record()]));
project = reset();
controller = saved(project);
controller.draft = 'existing synthetic work';
assert.throws(() => restoreDrafts([record()]));
assert.equal(controller.draft, 'existing synthetic work');
project = reset();
saved(project);
saved(project);
assert.throws(() => restoreDrafts([record()]));
state.workspace = null;
assert.throws(() => restoreDrafts([record()]));

// An empty native association may outlive intentional project removal. Any
// pending work, or an inactive orphan, still blocks the whole batch.
reset();
const removed = record({ project: '/synthetic/removed', draft: '' });
restoreDrafts([removed]);
assert.equal(state.controllers.length, 0);
for (const invalid of [
  { ...removed, active: false },
  { ...removed, uncertain: [''] },
  { ...removed, failed: ['review'] },
  { ...removed, draft: ' ' },
])
  assert.throws(() => restoreDrafts([invalid]));
assert.equal(state.controllers.length, 0);

// A submit checkpoint racing editor clearing is ambiguous, never a sendable draft.
project = reset();
controller = saved(project);
controller.draft = 'synthetic stale submission';
controller.submittedPrompt = {
  requestId: 'stale',
  generation: 1,
  accepted: false,
  message: controller.draft,
  draft: controller.draft,
};
const stale = captureDrafts();
assert.equal(stale[0]!.draft, '');
reset();
restoreDrafts([
  record({
    draft: 'synthetic stale submission',
    uncertain: ['synthetic stale submission'],
  }),
]);
assert.equal(state.controllers[0]!.draft, '');
assert.equal(state.controllers[0]!.queueFailedDrafts.length, 1);

// Only text is harvested from attachment submissions, never attachment data.
project = reset();
controller = saved(project);
controller.submittedPrompt = {
  requestId: 'attachment',
  generation: 1,
  accepted: false,
  attachmentId: 'synthetic-attachment',
  message: 'excluded wire payload',
  draft: 'synthetic text only',
};
controller.draft = 'independent text';
assert.deepEqual(captureDrafts()[0]!.uncertain, ['synthetic text only']);

// Attachment-only owners remain represented even off screen. Queue snapshots
// preserve identical prior messages, but never duplicate the optimistic send.
project = reset();
controller = saved(project);
controller.attachments = [{ id: 'file', name: 'synthetic.txt', size: 0 }];
assert.equal(captureDrafts().length, 1);
controller.attachmentSend = {
  id: 'pending',
  draft: 'hello',
  files: controller.attachments,
  queue: 'steer',
};
controller.attachments = [];
assert.deepEqual(captureDrafts()[0]!.uncertain, ['hello']);
controller.queue.steering = ['hello'];
controller.queue.followUp = ['hello'];
controller.queueSubmissions = [
  {
    id: 'request',
    attachmentId: 'pending',
    kind: 'steer',
    text: 'hello',
    draft: 'hello',
    version: 0,
    baselineCount: 1,
  },
];
assert.deepEqual(captureDrafts()[0]!.uncertain, ['hello', 'hello', 'hello']);
controller.queueSubmissions[0]!.text = 'synthetic wire';
controller.queueSubmissions[0]!.baselineCount = 0;
controller.queue.steering.push('synthetic wire');
assert.deepEqual(captureDrafts()[0]!.uncertain, ['hello', 'hello', 'hello']);

console.log('Draft checks passed (synthetic, no transport).');
