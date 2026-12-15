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
  await action(controller, 'provider-filter', { value: 'sample' });
  await action(controller, 'search', { value: 'Model 03' });
  assert.deepEqual(
    controller.view.value.models.map((item) => item.id),
    ['sample/model-2'],
  );
  await action(controller, 'search', { value: '' });
  await action(controller, 'fixture-opaque');
  assert.equal(controller.view.value.opaque, true);
  await action(controller, 'model-toggle', { id: 'sample/model-2' });
  assert.equal(controller.view.value.shortlist[0]?.id, 'sample/*:high');
  await action(controller, 'models-reset');
  assert.equal(confirmationKind(), 'reset');
  await action(controller, 'confirm', { value: 'stale-confirmation' });
  assert.equal(confirmationKind(), 'reset');
  await action(controller, 'confirm');
  assert.equal(controller.view.value.opaque, false);
  assert.equal(controller.view.value.shortlist.length, 0);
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
  await action(controller, 'extension-toggle', {
    id: 'sample',
    value: 'review',
    enabled: false,
  });
  assert.equal(
    controller.view.value.packages.find((item) => item.id === 'sample')
      ?.extensions[0]?.enabled,
    false,
  );
  await action(controller, 'package-update', { id: 'pinned' });
  assert.equal(controller.view.value.confirmation, null);
  await action(controller, 'package-update', { id: 'sample' });
  await action(controller, 'confirm');
  assert.equal(
    controller.view.value.packages.find((item) => item.id === 'sample')
      ?.version,
    '1.0.1',
  );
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
  await action(controller, 'fixture-opaque');
  assert.deepEqual(writes, []);
  await action(controller, 'model-toggle', { id: 'sample/model-3' });
  assert.deepEqual(writes, ['setModels']);
  controller.dispose();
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

await sessionChangeChecks();
await sandboxChecks();
await nativeChecks();
await lifecycleChecks();
console.log('settings checks passed');
