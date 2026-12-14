import { beforeEach, expect, it, vi } from 'vitest';

import sessionControllerFixture from '../../tests/support/session-controller';

beforeEach(() => vi.resetModules());

const catalogue = [
  { provider: 'fixture', id: 'alpha', name: 'Alpha', reasoning: false },
  { provider: 'fixture', id: 'beta', name: 'Beta', reasoning: true },
];

it('applies confirmed scope to every local picker without changing live models or SSH scope', async () => {
  const { state, models, applyLocalModelScope, createController } =
    await import('./state');
  const local = sessionControllerFixture({
    key: 'local',
    models: catalogue,
    currentModelId: 'alpha',
    draft: 'Keep me',
    ready: true,
    generation: 3,
  });
  const background = sessionControllerFixture({
    key: 'background',
    models: catalogue,
  });
  const remote = sessionControllerFixture({
    key: 'remote',
    projectPath: '/remote',
    models: catalogue,
    modelScope: ['fixture/alpha'],
  });
  const project = {
    path: local.projectPath,
    name: 'Local',
    workingDirectory: local.projectPath,
    selected: true,
    collapsed: false,
    sessions: [],
  };
  state.workspace = {
    activeProjectPath: project.path,
    piPath: null,
    projects: [
      project,
      { ...project, path: remote.projectPath, connectionString: 'ssh fixture' },
    ],
  };
  state.controllers = [local, background, remote];
  state.activeControllerKey = local.key;
  const scope = ['fixture/beta', 'legacy/*:high'];
  applyLocalModelScope(scope);
  scope.push('fixture/alpha');
  expect(models.value.map((model) => model.id)).toEqual(['beta']);
  expect(background.modelScope).toEqual(['fixture/beta', 'legacy/*:high']);
  expect(remote.modelScope).toEqual(['fixture/alpha']);
  expect(local).toMatchObject({
    currentModelId: 'alpha',
    draft: 'Keep me',
    ready: true,
    generation: 3,
  });
  const fresh = createController(
    project,
    {
      id: 'new',
      path: '',
      title: 'New Session',
      lastActive: '',
      lastUserMessageAt: 0,
      sortAt: 0,
      archived: false,
      selected: false,
    },
    'fresh',
  );
  expect(fresh.modelScope).toEqual(['fixture/beta', 'legacy/*:high']);
  applyLocalModelScope([]);
  expect(models.value).toEqual(catalogue);
});

it('invalidates inheritance, not warm runtimes, drafts, setup recovery or existing commands', async () => {
  const { state, inheritControllerSettings, invalidateLocalSettingsResources } =
    await import('./state');
  const { projectTrustRevision } =
    await import('../lib/pi/runtime/project-trust');
  const { localSettingsResourceRevision } =
    await import('../lib/pi/settings-invalidation');
  const source = sessionControllerFixture({
    key: 'old',
    models: catalogue,
    currentModelId: 'alpha',
    commandsLoaded: true,
    commandCatalogueTrustRevision: projectTrustRevision(),
    commands: [{ name: 'fixture', source: 'extension' }],
    ready: true,
    generation: 3,
    draft: 'Retained',
  });
  state.controllers = [source];
  const before = sessionControllerFixture({ key: 'before' });
  inheritControllerSettings(before, source);
  expect(before.models).toEqual(catalogue);
  expect(before.commandsLoaded).toBe(true);
  invalidateLocalSettingsResources();
  const after = sessionControllerFixture({ key: 'after', draft: 'New draft' });
  inheritControllerSettings(after, source);
  expect(after.models).toEqual([]);
  expect(after.commandsLoaded).toBe(false);
  expect(after.currentModelId).toBe('');
  expect(after.draft).toBe('New draft');
  expect(source).toMatchObject({
    models: catalogue,
    commandsLoaded: true,
    ready: true,
    generation: 3,
    draft: 'Retained',
    currentModelId: 'alpha',
  });
  // Even a later response from the old Pi cannot make it a fresh source.
  source.models = [...catalogue];
  inheritControllerSettings(after, source);
  expect(after.models).toEqual([]);
  const current = sessionControllerFixture({
    key: 'current',
    models: catalogue,
    localSettingsResourceRevision: localSettingsResourceRevision(),
  });
  state.controllers.push(current);
  inheritControllerSettings(after, current);
  expect(after.models).toEqual(catalogue);
});

it('keeps SSH inheritance independent from local resource changes and never copies it to local sessions', async () => {
  const { state, inheritControllerSettings, invalidateLocalSettingsResources } =
    await import('./state');
  const project = {
    path: '/remote',
    name: 'Remote',
    workingDirectory: '/work',
    connectionString: 'ssh fixture',
    selected: true,
    collapsed: false,
    sessions: [],
  };
  state.workspace = {
    activeProjectPath: project.path,
    piPath: null,
    projects: [project],
  };
  const source = sessionControllerFixture({
    key: 'remote-source',
    projectPath: project.path,
    models: catalogue,
    modelScope: ['fixture/beta'],
  });
  state.controllers = [source];
  invalidateLocalSettingsResources();
  const remote = sessionControllerFixture({
    key: 'remote-fresh',
    projectPath: project.path,
  });
  inheritControllerSettings(remote, source);
  expect(remote.models).toEqual(catalogue);
  expect(remote.modelScope).toEqual(source.modelScope);
  const local = sessionControllerFixture({ key: 'local-fresh' });
  inheritControllerSettings(local, source);
  expect(local.models).toEqual([]);
});
