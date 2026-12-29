import assert from 'node:assert/strict';

import { computed } from '@vue/reactivity';

import { state, type SshDestination } from '../src/composables/state';

import { createRemote, type RemoteAction } from './remote';

// In-memory controller fakes only: no backend, SSH, profiles, or services.
const original = {
  runtime: process.env.TAU_GPUI_RUNTIME,
  loopback: process.env.TAU_GPUI_LOOPBACK,
  root: process.env.TAU_GPUI_TEST_ROOT,
};
const calls: unknown[][] = [];
const saved: SshDestination = { host: 'fixture-host', user: 'dev', port: 2222 };
const tau = {
  state,
  activeController: computed(() => undefined),
  projectActionsDisabled: computed(() => false),
  openRemoteProjectDialog(): void {
    state.remoteDialogMode = 'add';
    state.remoteDialogStep = 'connection';
    state.remoteDialogOpen = true;
  },
  closeRemoteProjectDialog(): void {
    state.remoteDialogOpen = false;
  },
  async submitRemoteConnection(): Promise<void> {
    calls.push(['submit', state.remoteConnectionString]);
    state.remoteDialogStep = 'directory';
    state.remoteWorkingDirectory = '/fixture/home';
  },
  async selectRecentSshDestination(destination: SshDestination): Promise<void> {
    calls.push(['recent', { ...destination }]);
  },
  async forgetRecentSshDestination(destination: SshDestination): Promise<void> {
    calls.push(['forget', { ...destination }]);
  },
  async chooseRemoteDirectory(path: string, kind: string): Promise<boolean> {
    calls.push(['choose', path, kind]);
    return true;
  },
};
function reset(): void {
  calls.length = 0;
  state.remoteDialogOpen = false;
  state.remoteConnecting = false;
  state.remoteForgetPending = false;
  state.remoteWorkingDirectory = '';
  state.remoteDirectoryFilter = '';
  state.remoteDirectoryRoot = '/fixture/home';
  state.remoteDirectoryHistory = [];
  state.remoteDirectories = [
    { name: 'Project', path: '/fixture/home/Project' },
    { name: '.hidden', path: '/fixture/home/.hidden' },
  ];
  state.workspace = {
    activeProjectPath: '',
    projects: [],
    piPath: null,
    recentSshDestinations: [saved, { host: 'tau-loopback' }],
  };
}
function action(
  remote: ReturnType<typeof createRemote>,
  verb: RemoteAction['verb'],
  extra: Partial<RemoteAction> = {},
): Promise<void> {
  return remote.dispatch({
    type: 'remote',
    target: '',
    token: remote.view.value.token,
    verb,
    value: '',
    path: '',
    kind: '',
    ...extra,
  });
}
try {
  process.env.TAU_GPUI_RUNTIME = 'app';
  process.env.TAU_GPUI_LOOPBACK = '0';
  delete process.env.TAU_GPUI_TEST_ROOT;
  reset();
  const app = createRemote(tau, true);
  try {
    assert.equal(app.view.value.enabled, true);
    assert.deepEqual(app.view.value.recent, [
      'dev@fixture-host -p 2222',
      'tau-loopback',
    ]);
    await action(app, 'open');
    await action(app, 'recent', { value: 'dev@fixture-host -p 2222' });
    await action(app, 'forget', { value: 'dev@fixture-host -p 2222' });
    assert.deepEqual(calls, [
      ['recent', saved],
      ['forget', saved],
    ]);
    await action(app, 'submit', { value: 'ssh dev@fixture-host -p 2222' });
    assert.equal(app.view.value.path, '/fixture/home');
    assert.deepEqual(
      app.view.value.options.map((item) => item.kind),
      ['select', 'forward'],
    );
    await action(app, 'choose', {
      path: '/fixture/home/Project',
      kind: 'forward',
    });
    assert.deepEqual(calls.at(-1), [
      'choose',
      '/fixture/home/Project',
      'forward',
    ]);
    state.remoteWorkingDirectory = '/fixture/home/Project';
    state.remoteDirectoryHistory = ['/fixture/home'];
    await action(app, 'choose', { path: '/fixture/home', kind: 'back' });
    assert.deepEqual(calls.at(-1), ['choose', '/fixture/home', 'back']);
    await action(app, 'choose', {
      path: '/fixture/home/Project',
      kind: 'select',
    });
    assert.deepEqual(calls.at(-1), [
      'choose',
      '/fixture/home/Project',
      'select',
    ]);
    const before = calls.length;
    await action(app, 'choose', { path: '/unlisted', kind: 'forward' });
    await action(app, 'submit', { token: 'stale' });
    await action(app, 'close', { target: 'stale' });
    assert.equal(calls.length, before);
    assert.equal(app.view.value.open, true);
    await action(app, 'filter', { value: '.hidden' });
    assert.deepEqual(
      app.view.value.options.map((item) => item.name),
      ['.hidden'],
    );
    await action(app, 'close');
    assert.equal(app.view.value.open, false);
  } finally {
    app.dispose();
  }

  process.env.TAU_GPUI_RUNTIME = 'isolated';
  reset();
  const disabled = createRemote(tau, true);
  assert.equal(disabled.view.value.enabled, false);
  await action(disabled, 'open');
  assert.equal(state.remoteDialogOpen, false);
  disabled.dispose();

  process.env.TAU_GPUI_LOOPBACK = '1';
  process.env.TAU_GPUI_TEST_ROOT = '/fixture';
  reset();
  const isolated = createRemote(tau, true);
  try {
    assert.deepEqual(isolated.view.value.recent, ['tau-loopback']);
    await action(isolated, 'open');
    await action(isolated, 'submit', { value: 'fixture-host' });
    assert.equal(calls.length, 0);
    await action(isolated, 'submit', { value: 'tau-loopback' });
    assert.equal(state.remoteDialogStep, 'connection');
    assert.equal(isolated.view.value.options.length, 0);
    state.remoteDialogStep = 'directory';
    state.remoteWorkingDirectory = '/fixture/remote/project';
    assert.deepEqual(
      isolated.view.value.options.map((item) => item.kind),
      ['select'],
    );
    await action(isolated, 'choose', {
      path: '/fixture/home/Project',
      kind: 'forward',
    });
    assert.equal(calls.length, 1);
    await action(isolated, 'choose', {
      path: '/fixture/remote/project',
      kind: 'select',
    });
    assert.deepEqual(calls.at(-1), [
      'choose',
      '/fixture/remote/project',
      'select',
    ]);
    await action(isolated, 'close');
    isolated.dispose();
    await action(isolated, 'open');
    assert.equal(state.remoteDialogOpen, false);
  } finally {
    isolated.dispose();
  }
} finally {
  for (const [key, value] of Object.entries({
    TAU_GPUI_RUNTIME: original.runtime,
    TAU_GPUI_LOOPBACK: original.loopback,
    TAU_GPUI_TEST_ROOT: original.root,
  })) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}
console.log('GPUI remote controller checks passed');
