import assert from 'node:assert/strict';

import { ref } from 'vue';

import {
  createController,
  nextControllerKey,
  state,
  type ProjectSummary,
} from '../src/composables/state';
import useTau from '../src/composables/useTau';

import { createWorkspace, type WorkspaceAction } from './workspace';

// Synthetic native-adapter regression: no transport, process, or file access.
const project: ProjectSummary = {
  path: '/synthetic/project',
  name: 'Synthetic',
  workingDirectory: '/synthetic/project',
  collapsed: false,
  selected: true,
  sessions: [
    {
      id: 'hidden',
      path: '/synthetic/hidden.jsonl',
      title: 'Hidden',
      lastActive: '',
      lastUserMessageAt: 0,
      sortAt: 0,
      archived: true,
      selected: false,
    },
  ],
};
state.controllers = [];
state.extensionDialogs = [];
state.ephemeralSessions = [];
state.removingProjectPaths = [];
state.initializing = false;
state.ownershipFailure = null;
state.workspace = {
  activeProjectPath: project.path,
  piPath: null,
  projects: [project],
};
const current = state.workspace.projects[0]!;
const controller = createController(
  current,
  current.sessions[0]!,
  nextControllerKey(),
);
let calls = 0;
const tau = {
  ...useTau(),
  async confirmProjectRemoval(): Promise<void> {
    calls++;
  },
};
const reading = ref(false);
const ready = ref(true);
const workspace = createWorkspace(tau, true, {
  ready: () => ready.value,
  pendingAttachmentReads: (path) => path === current.path && reading.value,
});
function open(): void {
  state.projectRemoval = { project: { ...current }, busy: false, error: '' };
  void workspace.view.value;
}
async function denied(): Promise<void> {
  const view = workspace.view.value;
  assert.equal(view.disabled, true);
  const action: WorkspaceAction = {
    type: 'workspace',
    target: '',
    operation: 'confirm',
    token: view.token,
    path: view.path,
    value: '',
  };
  await workspace.dispatch(action);
  assert.equal(calls, 0);
  assert.equal(state.workspace?.projects[0]?.path, current.path);
  assert.equal(controller.disposed, false);
}
controller.ready = true;
open();
assert.equal(workspace.view.value.disabled, false);
controller.draft = 'Hidden synthetic draft';
await denied();
assert.equal(controller.draft, 'Hidden synthetic draft');
controller.draft = '';
reading.value = true;
await denied();
reading.value = false;
ready.value = false;
await denied();
ready.value = true;
controller.attachmentReviews.push({
  id: 'uncertain',
  draft: 'Possibly delivered',
  files: [],
  uncertain: true,
});
await denied();
controller.attachmentReviews = [];
controller.working = true;
await denied();
controller.working = false;
// A restored workspace with identical paths must not inherit old consent.
state.workspace = { ...state.workspace!, projects: [{ ...current }] };
await denied();
workspace.dispose();
state.projectRemoval = null;
const unwired = createWorkspace(tau, true);
state.projectRemoval = { project: { ...current }, busy: false, error: '' };
assert.equal(unwired.view.value.disabled, true);
unwired.dispose();
state.projectRemoval = null;
