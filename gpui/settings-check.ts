import assert from 'node:assert/strict';

import type { SettingsService } from '../src/lib/agent-settings/service';
import type { SettingsReply } from '../src/lib/agent-settings/types';

import { createSettingsController, type SettingsAction } from './settings';
import { createSandboxSettings, settingsFixture } from './settings/sandbox';

type Controller = ReturnType<typeof createSettingsController>;
const action = (
  controller: Controller,
  verb: SettingsAction['verb'],
  extra: Partial<SettingsAction> = {},
): Promise<void> =>
  controller.dispatch({
    type: 'settings',
    target: 'fixture-target',
    token: controller.view.value.token,
    verb,
    ...(verb === 'confirm'
      ? { value: controller.view.value.confirmation?.token }
      : {}),
    ...extra,
  });

async function sandboxChecks(): Promise<void> {
  const controller = createSettingsController(false, () => 'fixture-target');
  const confirmationKind = (): string | undefined =>
    controller.view.value.confirmation?.kind;
  await action(controller, 'open');
  assert.equal(controller.view.value.open, true);
  assert.equal(controller.view.value.shortlist.length, 2);
  assert.deepEqual(
    controller.view.value.providers.map(({ id }) => id),
    ['external', 'sample'],
  );
  const oldToken = controller.view.value.token;
  const before = controller.view.value.shortlist.map((item) => item.id);
  await action(controller, 'model-toggle', {
    id: 'sample/model-2',
    token: 'stale',
  });
  await action(controller, 'model-toggle', {
    id: 'sample/model-2',
    target: 'another-target',
  });
  await action(controller, 'model-toggle', { id: 'arbitrary/model' });
  assert.deepEqual(
    controller.view.value.shortlist.map((item) => item.id),
    before,
  );
  await action(controller, 'fixture-write-failure');
  await action(controller, 'model-toggle', { id: 'sample/model-2' });
  assert.equal(controller.view.value.dirty, true);
  assert(controller.view.value.operations.models?.error);
  await action(controller, 'close');
  assert.equal(confirmationKind(), 'close');
  await action(controller, 'escape');
  assert.equal(controller.view.value.confirmation, null);
  assert.equal(controller.view.value.open, true);
  await action(controller, 'models-save');
  assert.equal(controller.view.value.dirty, false);
  await action(controller, 'model-up', { id: 'sample/model-2' });
  assert.equal(controller.view.value.shortlist[1]?.id, 'sample/model-2');
  await action(controller, 'page', { page: 'models' });
  await action(controller, 'provider-filter', { value: 'sample' });
  await action(controller, 'search', { value: 'Model 03' });
  assert.deepEqual(
    controller.view.value.models.map((item) => item.id),
    ['sample/model-2'],
  );
  await action(controller, 'search', { value: '' });
  await action(controller, 'fixture-opaque');
  assert.equal(controller.view.value.modelsLocked, false);
  const order = (): string[] =>
    controller.view.value.shortlist.map(({ id }) => id);
  const original = order();
  assert(original.includes('sample/*:high'));
  await action(controller, 'model-toggle', { id: 'sample/*:high' });
  assert.deepEqual(order(), original);
  await action(controller, 'model-toggle', { id: 'sample/model-2' });
  assert.deepEqual(order(), [...original, 'sample/model-2']);
  await action(controller, 'model-down', { id: 'sample/*:high' });
  assert.equal(order()[1], 'sample/*:high');
  await action(controller, 'model-toggle', { id: 'sample/model-2' });
  await action(controller, 'model-up', { id: 'sample/*:high' });
  assert.deepEqual(order(), original);
  await action(controller, 'refresh');
  assert.deepEqual(order(), original);
  await action(controller, 'provider-login', { id: 'sample' });
  assert.equal(
    controller.view.value.providers.find((item) => item.id === 'sample')
      ?.status,
    'oauth',
  );
  await action(controller, 'provider-logout', {
    id: 'sample',
    value: 'confirmed',
  });
  assert.equal(confirmationKind(), 'provider-logout');
  await action(controller, 'confirm', { value: 'stale-confirmation' });
  assert.equal(confirmationKind(), 'provider-logout');
  await action(controller, 'confirm');
  assert.equal(
    controller.view.value.providers.find((item) => item.id === 'sample')
      ?.status,
    'none',
  );
  await action(controller, 'mcp-toggle', { id: 'tools', enabled: false });
  assert.equal(
    controller.view.value.servers.find((item) => item.id === 'tools')?.enabled,
    false,
  );
  await action(controller, 'page', { page: 'packages' });
  const rows = (): string[] =>
    controller.view.value.packages.map(({ name }) => name);
  const extension = (id: string): boolean | undefined =>
    controller.view.value.packages.find((row) => row.extension?.id === id)
      ?.extension?.enabled;
  await action(controller, 'extension-toggle', {
    id: 'sample',
    value: 'review',
    enabled: false,
  });
  assert.equal(extension('review'), false);
  assert.equal(extension('tasks'), true);
  await action(controller, 'package-update', { id: 'pinned' });
  assert.equal(controller.view.value.confirmation, null);
  await action(controller, 'package-remove', { id: 'global' });
  assert.equal(controller.view.value.confirmation, null);
  assert(rows().includes('Pinned Extensions'));
  await action(controller, 'search', { value: 'tasks' });
  assert.deepEqual(rows(), ['tasks']);
  await action(controller, 'package-update', { id: 'sample' });
  assert.equal(confirmationKind(), 'package-update');
  const prompt = (): Controller['view']['value']['confirmation'] =>
    controller.view.value.confirmation;
  const affected = [
    { source: 'npm:sample-extensions', extensions: ['Review', 'tasks'] },
  ];
  assert.deepEqual(prompt()?.sources, affected);
  assert.match(prompt()?.warning ?? '', /third-party code/);
  await action(controller, 'confirm');
  assert.match(controller.view.value.packages[0]!.summary, /1\.0\.1/);
  await action(controller, 'package-remove', { id: 'sample' });
  assert.deepEqual(prompt()?.sources, affected);
  assert.match(prompt()?.warning ?? '', /Local source files are never deleted/);
  await action(controller, 'confirm');
  assert.deepEqual(rows(), []);
  await action(controller, 'search', { value: '' });
  assert(!rows().includes('Review'));
  assert(!rows().includes('tasks'));
  await action(controller, 'fixture-read-failure');
  assert(controller.view.value.error);
  assert.equal(controller.view.value.modelsLocked, true);
  await action(controller, 'refresh');
  assert.equal(controller.view.value.error, '');
  await action(controller, 'close');
  await action(controller, 'open');
  assert.notEqual(controller.view.value.token, oldToken);
  await action(controller, 'close', { token: oldToken });
  assert.equal(controller.view.value.open, true);
  controller.dispose();
  await action(controller, 'open');
  assert.equal(controller.view.value.open, false);
}

async function nativeChecks(): Promise<void> {
  const sandbox = createSandboxSettings();
  const writes: string[] = [];
  const service: SettingsService = {
    ...sandbox.service,
    async request(owner, request) {
      if (request.kind !== 'read') writes.push(request.kind);
      return sandbox.service.request(owner, request);
    },
  };
  const controller = createSettingsController(
    true,
    () => 'fixture-target',
    service,
  );
  await action(controller, 'open');
  assert.equal(controller.view.value.sandboxControls, false);
  assert(
    controller.view.value.providers.every(
      (item) => !item.canLogin && !item.canLogout,
    ),
  );
  await action(controller, 'provider-login', { id: 'sample' });
  await action(controller, 'mcp-toggle', { id: 'tools', enabled: false });
  await action(controller, 'extension-toggle', {
    id: 'sample',
    value: 'review',
    enabled: false,
  });
  await action(controller, 'package-remove', { id: 'sample' });
  await action(controller, 'package-update-all');
  assert.equal(controller.view.value.confirmation, null);
  await action(controller, 'fixture-opaque');
  assert.deepEqual(writes, []);
  await action(controller, 'model-toggle', { id: 'sample/model-3' });
  assert.deepEqual(writes, ['setModels']);
  controller.dispose();
}

async function sharedPiChecks(): Promise<void> {
  const previousRuntime = process.env.TAU_GPUI_RUNTIME;
  const previousShared = process.env.TAU_GPUI_SHARED_PI;
  try {
    for (const [native, runtime, marker, shared] of [
      [true, 'candidate', '1', true],
      [true, 'candidate', '', false],
      [true, 'isolated', '1', false],
      [true, '', '1', false],
      [true, 'candidate', 'true', false],
      [false, 'candidate', '1', false],
    ] as const) {
      process.env.TAU_GPUI_RUNTIME = runtime;
      process.env.TAU_GPUI_SHARED_PI = marker;
      const sandbox = createSandboxSettings();
      const writes: string[] = [];
      let scopeSaves = 0;
      const controller = createSettingsController(
        native,
        () => 'fixture-target',
        {
          ...sandbox.service,
          async request(owner, request) {
            if (request.kind !== 'read') writes.push(request.kind);
            return sandbox.service.request(owner, request);
          },
        },
        {
          scopeSaved: () => {
            scopeSaves++;
          },
        },
      );
      try {
        await action(controller, 'open');
        assert.equal(controller.view.value.sharedPi, shared);
        assert.equal(controller.view.value.modelsLocked, shared);
        const before = controller.view.value.shortlist.map(({ id }) => id);
        await action(controller, 'page', { page: 'models' });
        await action(controller, 'models-tab', { value: 'available' });
        await action(controller, 'provider-filter', { value: 'sample' });
        await action(controller, 'search', { value: 'Model 03' });
        assert.deepEqual(
          controller.view.value.models.map(({ id }) => id),
          ['sample/model-2'],
        );
        if (!shared) {
          await action(controller, 'model-toggle', { id: 'sample/model-2' });
          assert.deepEqual(writes, ['setModels']);
          assert.equal(scopeSaves, 1);
          assert.equal(controller.view.value.dirty, false);
          continue;
        }
        assert.equal(controller.view.value.canSave, false);
        assert.equal(controller.view.value.sandboxControls, false);
        assert.equal(controller.view.value.canUpdateAll, false);
        assert.deepEqual(controller.view.value.packages, []);
        assert(
          controller.view.value.providers.every(
            (p) => !p.canLogin && !p.canLogout,
          ),
        );
        assert(
          controller.view.value.servers.every(
            (s) => !s.canToggle && !s.canLogin && !s.canLogout,
          ),
        );
        assert(
          controller.view.value.shortlist.every(
            (m) => !m.canMoveUp && !m.canMoveDown,
          ),
        );
        for (const verb of [
          'model-toggle',
          'model-up',
          'model-down',
          'models-save',
        ] as const)
          await action(controller, verb, { id: 'sample/model-2' });
        for (const verb of ['model-toggle', 'model-up', 'model-down'] as const)
          await action(controller, verb, { id: before[0] ?? '' });
        for (const verb of [
          'provider-login',
          'provider-logout',
          'mcp-toggle',
          'mcp-login',
          'mcp-logout',
          'extension-toggle',
          'package-update',
          'package-remove',
          'package-update-all',
          'retry',
          'confirm',
        ] as const)
          await action(controller, verb, {
            id: 'sample',
            value: 'review',
            enabled: false,
          });
        await action(controller, 'mcp-toggle', { id: 'tools', enabled: false });
        await action(controller, 'refresh');
        await action(controller, 'models-tab', { value: 'shortlist' });
        assert.equal(controller.view.value.modelsTab, 'shortlist');
        assert.deepEqual(
          controller.view.value.shortlist.map(({ id }) => id),
          before,
        );
        assert.equal(controller.view.value.dirty, false);
        assert.equal(controller.view.value.confirmation, null);
        assert.deepEqual(writes, []);
        assert.equal(scopeSaves, 0);
        await action(controller, 'close');
        assert.equal(controller.view.value.open, false);
      } finally {
        await controller.dispose();
      }
    }
  } finally {
    if (previousRuntime === undefined) delete process.env.TAU_GPUI_RUNTIME;
    else process.env.TAU_GPUI_RUNTIME = previousRuntime;
    if (previousShared === undefined) delete process.env.TAU_GPUI_SHARED_PI;
    else process.env.TAU_GPUI_SHARED_PI = previousShared;
  }
}

async function lifecycleChecks(): Promise<void> {
  const sandbox = createSandboxSettings();
  let release!: (reply: SettingsReply) => void;
  let reads = 0;
  const service: SettingsService = {
    ...sandbox.service,
    request(owner, request) {
      if (request.kind === 'read' && ++reads === 1)
        return new Promise((resolve) => {
          release = resolve;
        });
      return sandbox.service.request(owner, request);
    },
  };
  const controller = createSettingsController(
    false,
    () => 'fixture-target',
    service,
  );
  const opening = action(controller, 'open');
  await Promise.resolve();
  assert.equal(controller.view.value.loading, true);
  await action(controller, 'close');
  const reopening = action(controller, 'open');
  const stale = settingsFixture();
  stale.providers[0]!.name = 'Stale';
  release({ kind: 'snapshot', snapshot: stale });
  await opening;
  await reopening;
  assert.equal(controller.view.value.open, true);
  assert.notEqual(controller.view.value.providers[0]?.name, 'Stale');
  assert.equal(controller.view.value.loading, false);
  controller.dispose();
}

async function sessionChangeChecks(): Promise<void> {
  let target = 'fixture-target';
  const controller = createSettingsController(false, () => target);
  await action(controller, 'open');
  const opening = controller.view.value.token;
  await action(controller, 'fixture-write-failure');
  await action(controller, 'model-toggle', { id: 'sample/model-2' });
  assert(controller.view.value.dirty);
  const ids = controller.view.value.shortlist.map((item) => item.id);
  target = 'next-generation';
  await action(controller, 'models-save');
  await action(controller, 'close');
  assert.equal(controller.view.value.confirmation, null);
  assert(controller.view.value.dirty);
  assert.equal(controller.view.value.token, opening);
  assert.deepEqual(
    controller.view.value.shortlist.map((item) => item.id),
    ids,
  );
  await action(controller, 'models-save', { target });
  assert.equal(controller.view.value.dirty, false);
  await action(controller, 'close', { target });
  assert.equal(controller.view.value.open, false);
  await action(controller, 'open');
  assert.equal(controller.view.value.open, false);
  await action(controller, 'open', { target });
  assert.notEqual(controller.view.value.token, opening);
  assert.deepEqual(
    controller.view.value.shortlist.map((item) => item.id),
    ids,
  );
  controller.dispose();
}

async function modelWriteChecks(): Promise<void> {
  const sandbox = createSandboxSettings();
  const writes: string[][] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const service: SettingsService = {
    ...sandbox.service,
    async request(owner, request) {
      if (request.kind === 'setModels') {
        writes.push(request.models);
        if (writes.length === 1) await gate;
      }
      return sandbox.service.request(owner, request);
    },
  };
  const controller = createSettingsController(
    true,
    () => 'fixture-target',
    service,
  );
  await action(controller, 'open');
  const first = action(controller, 'model-toggle', { id: 'sample/model-2' });
  await Promise.resolve();
  assert.equal(controller.view.value.pending, true);
  await action(controller, 'model-up', { id: 'sample/model-2' });
  await action(controller, 'model-toggle', { id: 'sample/model-0' });
  assert.equal(writes.length, 1);
  const final = ['sample/model-2', 'sample/model-1'];
  assert.deepEqual(
    controller.view.value.shortlist.map(({ id }) => id),
    final,
  );
  release();
  await first;
  assert.deepEqual(writes, [
    ['sample/model-0', 'sample/model-1', 'sample/model-2'],
    final,
  ]);
  assert(!controller.view.value.dirty);
  controller.dispose();
  const duplicate = createSettingsController(true, () => 'fixture-target', {
    ...service,
    async request(_, request) {
      assert.equal(request.kind, 'read');
      const snapshot = settingsFixture();
      snapshot.enabledModels = ['missing/*', 'missing/*'];
      return { kind: 'snapshot', snapshot };
    },
  });
  await action(duplicate, 'open');
  assert(duplicate.view.value.duplicates);
  assert(duplicate.view.value.modelsLocked);
  await action(duplicate, 'model-toggle', { id: 'sample/model-2' });
  await action(duplicate, 'model-down', { id: 'missing/*' });
  assert(!duplicate.view.value.dirty);
  duplicate.dispose();
}

async function providerChecks(): Promise<void> {
  const snapshot = settingsFixture();
  const statuses = ['none', 'oauth', 'unknown', 'external', 'apiKey'] as const;
  snapshot.providers = statuses.map((status) => ({
    id: status,
    name: status,
    status,
    methods: snapshot.providers[0]!.methods,
  }));
  const controller = createSettingsController(false, () => 'fixture-target', {
    ...createSandboxSettings().service,
    async request(_, request) {
      assert.equal(request.kind, 'read');
      return { kind: 'snapshot', snapshot };
    },
  });
  await action(controller, 'open');
  const { providers, servers } = controller.view.value;
  assert.deepEqual(
    providers.map((p) => p.id),
    ['oauth', 'external', 'apiKey', 'none', 'unknown'],
  );
  assert.deepEqual(
    snapshot.providers.map((p) => p.id),
    statuses,
  );
  assert.deepEqual(
    providers.filter((p) => p.offersApiKey).map((p) => p.id),
    ['external', 'none', 'unknown'],
  );
  assert.deepEqual(
    providers.filter((p) => p.canLogin).map((p) => p.id),
    ['none', 'unknown'],
  );
  assert.deepEqual(
    providers.filter((p) => p.canLogout).map((p) => p.id),
    ['oauth', 'apiKey'],
  );
  assert.equal(servers.find((s) => s.id === 'local')?.detail, 'stdio');
  controller.dispose();
}

async function recoveryChecks(): Promise<void> {
  const sandbox = createSandboxSettings();
  const attempts: string[][] = [];
  const controller = createSettingsController(true, () => 'fixture-target', {
    ...sandbox.service,
    async request(owner, request) {
      if (request.kind === 'setModels') {
        attempts.push(request.models);
        if (attempts.length === 1)
          return { kind: 'error', error: { code: 'unconfirmed' } };
      }
      return sandbox.service.request(owner, request);
    },
  });
  await action(controller, 'open');
  await action(controller, 'model-toggle', { id: 'sample/model-0' });
  assert(controller.view.value.modelsLocked);
  assert(controller.view.value.operations.models?.uncertain);
  sandbox.failRead();
  await action(controller, 'refresh');
  await action(controller, 'models-save');
  assert(controller.view.value.modelsLocked);
  assert.equal(attempts.length, 1);
  await action(controller, 'refresh');
  assert(!controller.view.value.modelsLocked);
  assert(controller.view.value.dirty);
  assert.deepEqual(
    controller.view.value.shortlist.map((model) => model.id),
    ['sample/model-1'],
  );
  assert.equal(attempts.length, 1);
  await action(controller, 'models-save');
  assert.deepEqual(attempts, [['sample/model-1'], ['sample/model-1']]);
  assert(!controller.view.value.dirty);
  controller.dispose();
}

async function packageRetryChecks(): Promise<void> {
  const sandbox = createSandboxSettings();
  const updates: string[] = [];
  const controller = createSettingsController(false, () => 'fixture-target', {
    ...sandbox.service,
    async request(owner, request) {
      if (request.kind === 'updatePackages') {
        updates.push(...request.packages);
        if (updates.length === 2)
          return { kind: 'error', error: { code: 'failed' } };
      }
      return sandbox.service.request(owner, request);
    },
  });
  await action(controller, 'open');
  await action(controller, 'page', { page: 'packages' });
  await action(controller, 'search', { value: 'tasks' });
  await action(controller, 'package-update-all');
  const affected = (): string[] =>
    controller.view.value.confirmation?.sources?.map(({ source }) => source) ??
    [];
  assert.deepEqual(affected(), [
    'npm:sample-extensions',
    'git:github.com/example/tools',
  ]);
  await action(controller, 'confirm');
  assert.deepEqual(updates, ['sample', 'extras']);
  const failures = (): string[] =>
    controller.view.value.packages
      .filter((row) => row.feedback)
      .map((row) => row.id);
  assert.deepEqual(failures(), ['extras']);
  await action(controller, 'retry', { id: 'package:extras' });
  assert.deepEqual(affected(), ['git:github.com/example/tools']);
  await action(controller, 'cancel');
  assert.deepEqual(updates, ['sample', 'extras']);
  await action(controller, 'retry', { id: 'package:extras' });
  await action(controller, 'confirm');
  assert.deepEqual(updates, ['sample', 'extras', 'extras']);
  assert.deepEqual(failures(), []);
  controller.dispose();
}

async function drainChecks(): Promise<void> {
  for (const alreadyClosed of [true, false]) {
    const sandbox = createSandboxSettings();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let closes = 0;
    let writes = 0;
    const controller = createSettingsController(true, () => 'fixture-target', {
      ...sandbox.service,
      async close(owner) {
        closes++;
        await gate;
        await sandbox.service.close(owner);
      },
      async request(owner, request) {
        if (request.kind === 'setModels') writes++;
        return sandbox.service.request(owner, request);
      },
    });
    await action(controller, 'open');
    if (alreadyClosed) await action(controller, 'close');
    const queued = alreadyClosed
      ? undefined
      : action(controller, 'model-toggle', { id: 'sample/model-2' });
    let drained = false;
    const finished = Promise.resolve(controller.dispose()).then(() => {
      drained = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(closes, 1);
    assert.equal(writes, 0);
    assert.equal(drained, false);
    release();
    await Promise.all([queued, finished]);
    assert.equal(writes, 0);
    assert.equal(drained, true);
    assert.equal(controller.view.value.open, false);
  }
}

await sharedPiChecks();
await drainChecks();
await providerChecks();
await packageRetryChecks();
await recoveryChecks();
await modelWriteChecks();
await sessionChangeChecks();
await sandboxChecks();
await nativeChecks();
await lifecycleChecks();
console.log('settings checks passed');
