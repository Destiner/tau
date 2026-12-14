import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
  type Mocked,
} from 'vitest';

import type {
  SettingsMutation,
  SettingsService,
} from '../lib/agent-settings/service';
import type {
  SettingsAuthState,
  SettingsReply,
  SettingsSnapshot,
} from '../lib/agent-settings/types';

import { useAgentSettings } from './useAgentSettings';

vi.mock('../lib/agent-settings/service', () => ({ agentSettingsService: {} }));

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function snapshot(
  revision = 'r1',
  enabledModels = ['fixture/old'],
): SettingsSnapshot {
  return {
    targetId: 'target',
    revision,
    version: 'fixture',
    providers: [],
    models: [],
    enabledModels,
    servers: [],
    packages: [],
    errors: {},
  };
}
function saved(revision = 'r1', models?: string[]): SettingsReply {
  return { kind: 'snapshot', snapshot: snapshot(revision, models) };
}
function fixture(): {
  service: Mocked<SettingsService>;
  events: { scopeSaved: Mock; resourcesChanged: Mock };
  store: ReturnType<typeof useAgentSettings>;
} {
  const service = {
    request: vi.fn<SettingsService['request']>().mockResolvedValue(saved()),
    poll: vi.fn<SettingsService['poll']>(),
    reply: vi.fn<SettingsService['reply']>().mockResolvedValue(undefined),
    cancel: vi.fn<SettingsService['cancel']>().mockResolvedValue(undefined),
    close: vi.fn<SettingsService['close']>().mockResolvedValue(undefined),
  } satisfies SettingsService;
  const events = { scopeSaved: vi.fn(), resourcesChanged: vi.fn() };
  const store = useAgentSettings(events, service);
  return { store, service, events };
}
const models = { kind: 'setModels', models: ['fixture/new'] } as const;
// A fresh array keeps mutation fixtures compatible with the public mutable contract.
const modelChange = (): SettingsMutation => ({
  ...models,
  models: [...models.models],
});
async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('agent settings ownership and mutations', () => {
  it('does not emit success when a model readback differs from the submitted shortlist', async () => {
    const { store, service, events } = fixture();
    await store.open();
    service.request.mockResolvedValueOnce(saved('r2', ['fixture/different']));
    expect(await store.mutate('models', modelChange())).toBe(false);
    expect(store.operations.models?.uncertain).toBe(true);
    expect(events.scopeSaved).not.toHaveBeenCalled();
    store.close();
  });

  it('does not confirm an extension toggle that changes a sibling', async () => {
    const { store, service, events } = fixture();
    const before = snapshot();
    before.packages = [
      {
        id: 'p',
        name: 'P',
        source: 'npm:p',
        kind: 'npm',
        installed: true,
        pinned: false,
        extensions: [
          { id: 'a', name: 'A', enabled: false },
          { id: 'b', name: 'B', enabled: false },
        ],
      },
    ];
    service.request.mockResolvedValueOnce({
      kind: 'snapshot',
      snapshot: before,
    });
    await store.open();
    const after = structuredClone(before);
    after.revision = 'r2';
    after.packages[0]!.extensions.forEach((extension) => {
      extension.enabled = true;
    });
    service.request.mockResolvedValueOnce({
      kind: 'snapshot',
      snapshot: after,
    });
    expect(
      await store.mutate('package:p', {
        kind: 'setExtension',
        package: 'p',
        extension: 'a',
        enabled: true,
      }),
    ).toBe(false);
    expect(store.operations['package:p']?.uncertain).toBe(true);
    expect(events.resourcesChanged).not.toHaveBeenCalled();
    store.close();
  });
  it('drops a stale read that resolves after a confirmed mutation', async () => {
    const { store, service, events } = fixture();
    await store.open();
    const read = deferred<SettingsReply>();
    service.request
      .mockReturnValueOnce(read.promise)
      .mockResolvedValueOnce(saved('r2', models.models.slice()));
    const refresh = store.refresh();
    expect(await store.mutate('models', modelChange())).toBe(true);
    read.resolve(saved('r1'));
    await refresh;
    expect(store.snapshot.value).toEqual(snapshot('r2', models.models.slice()));
    expect(events.scopeSaved).toHaveBeenCalledExactlyOnceWith(models.models);
    expect(store.loading.value).toBe(false);
    store.close();
  });

  it('drops a read started during a write if it resolves after that write commits', async () => {
    const { store, service } = fixture();
    await store.open();
    const write = deferred<SettingsReply>();
    const read = deferred<SettingsReply>();
    service.request
      .mockReturnValueOnce(write.promise)
      .mockReturnValueOnce(read.promise);
    const mutation = store.mutate('models', modelChange());
    await flush();
    const refresh = store.refresh();
    write.resolve(saved('r2', [...models.models]));
    expect(await mutation).toBe(true);
    read.resolve(saved('r1'));
    await refresh;
    expect(store.snapshot.value?.revision).toBe('r2');
    store.close();
  });

  it('uses a new owner UUID on reopen and drops the old opening read', async () => {
    const { store, service } = fixture();
    const old = deferred<SettingsReply>();
    service.request
      .mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce(saved('new'));
    const opening = store.open();
    const firstOwner = service.request.mock.calls[0]![0];
    store.close();
    await store.open();
    const secondOwner = service.request.mock.calls[1]![0];
    expect(firstOwner).toMatch(/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i);
    expect(secondOwner).not.toBe(firstOwner);
    expect(service.close).toHaveBeenCalledExactlyOnceWith(firstOwner);
    old.resolve(saved('old'));
    await opening;
    expect(store.snapshot.value?.revision).toBe('new');
    expect(store.error.value).toBe('');
    store.close();
  });

  it('reconciles a dismissed mutation without accepting its late result', async () => {
    const { store, service, events } = fixture();
    await store.open();
    const old = deferred<SettingsReply>();
    service.request.mockReturnValueOnce(old.promise);
    const mutation = store.mutate('models', modelChange());
    await flush();
    store.close();
    service.request.mockResolvedValue(saved('new-owner'));
    await store.open();
    old.resolve(saved('old-owner'));
    expect(await mutation).toBe(false);
    expect(store.snapshot.value?.revision).toBe('new-owner');
    expect(store.operations).toEqual({});
    expect(events.scopeSaved).toHaveBeenCalledExactlyOnceWith(['fixture/old']);
    store.close();
  });

  it('reconciles committed scope after teardown even without reopening', async () => {
    const { store, service, events } = fixture();
    await store.open();
    const write = deferred<SettingsReply>();
    service.request.mockReturnValueOnce(write.promise);
    const mutation = store.mutate('models', modelChange());
    await flush();
    const stopped = deferred<void>();
    service.close.mockReturnValueOnce(stopped.promise);
    store.close();
    service.request.mockResolvedValue(saved('committed', [...models.models]));
    await flush();
    expect(events.scopeSaved).not.toHaveBeenCalled();
    expect(service.request).toHaveBeenCalledTimes(2);
    stopped.resolve(undefined);
    await flush();
    expect(events.scopeSaved).toHaveBeenCalledExactlyOnceWith(models.models);
    expect(store.snapshot.value).toBeNull();
    expect(
      service.request.mock.calls.map(([, request]) => request.kind),
    ).toEqual(['read', 'setModels', 'read']);
    write.resolve(saved('late'));
    expect(await mutation).toBe(false);
    expect(events.scopeSaved).toHaveBeenCalledTimes(1);
  });

  it('keeps dismissed writes for recovery if background readback fails', async () => {
    const { store, service, events } = fixture();
    await store.open();
    const write = deferred<SettingsReply>();
    service.request.mockReturnValueOnce(write.promise);
    const mutation = store.mutate('models', modelChange());
    await flush();
    service.request.mockRejectedValueOnce(new Error('offline'));
    store.close();
    await flush();
    expect(events.scopeSaved).not.toHaveBeenCalled();
    service.request.mockResolvedValueOnce(
      saved('recovered', [...models.models]),
    );
    await store.open();
    expect(events.scopeSaved).toHaveBeenCalledExactlyOnceWith(models.models);
    expect(store.snapshot.value?.revision).toBe('recovered');
    write.resolve(saved('late'));
    await mutation;
    store.close();
  });

  it('prevents duplicate submission even before the queued write starts', async () => {
    const { store, service } = fixture();
    await store.open();
    const pending = deferred<SettingsReply>();
    service.request.mockReturnValueOnce(pending.promise);
    const first = store.mutate('models', modelChange());
    expect(store.operations.models?.pending).toBe(true);
    expect(await store.mutate('models', modelChange())).toBe(false);
    await flush();
    expect(service.request).toHaveBeenCalledTimes(2);
    pending.resolve(saved('r2', [...models.models]));
    expect(await first).toBe(true);
    expect(store.operations.models?.pending).toBe(false);
    store.close();
  });

  it('serializes distinct mutations using the latest confirmed revision', async () => {
    const { store, service } = fixture();
    await store.open();
    const firstReply = deferred<SettingsReply>();
    service.request
      .mockReturnValueOnce(firstReply.promise)
      .mockResolvedValueOnce({
        kind: 'snapshot',
        snapshot: {
          ...snapshot('r3', [...models.models]),
          servers: [
            {
              id: 'fixture',
              name: 'Fixture',
              transport: 'stdio',
              enabled: false,
              auth: 'none',
              status: 'none',
            },
          ],
        },
      });
    const first = store.mutate('models', modelChange());
    const second = store.mutate('mcp:fixture', {
      kind: 'setMcpEnabled',
      server: 'fixture',
      enabled: false,
    });
    await flush();
    expect(service.request).toHaveBeenCalledTimes(2);
    expect(service.request.mock.calls[1]![1]).toMatchObject({
      revision: 'r1',
      targetId: 'target',
    });
    firstReply.resolve(saved('r2', [...models.models]));
    expect(await first).toBe(true);
    expect(await second).toBe(true);
    expect(service.request.mock.calls[2]![1]).toEqual({
      kind: 'setMcpEnabled',
      server: 'fixture',
      enabled: false,
      revision: 'r2',
      targetId: 'target',
    });
    expect(store.snapshot.value?.revision).toBe('r3');
    store.close();
  });

  it('requires read reconciliation after an unconfirmed write, without blind retries', async () => {
    const { store, service } = fixture();
    await store.open();
    service.request.mockResolvedValueOnce({
      kind: 'error',
      error: { code: 'unconfirmed' },
    });
    expect(await store.mutate('models', modelChange())).toBe(false);
    expect(store.operations.models).toMatchObject({
      pending: false,
      uncertain: true,
    });
    expect(await store.mutate('models', modelChange())).toBe(false);
    expect(
      await store.mutate('mcp:fixture', {
        kind: 'mcpLogout',
        server: 'fixture',
      }),
    ).toBe(false);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(service.request).toHaveBeenCalledTimes(2);
    service.request
      .mockResolvedValueOnce(saved('reconciled'))
      .mockResolvedValueOnce(saved('confirmed', [...models.models]));
    await store.refresh();
    expect(store.operations.models).toEqual({
      pending: false,
      uncertain: false,
      error: '',
    });
    expect(await store.mutate('models', modelChange())).toBe(true);
    expect(service.request.mock.calls[3]![1]).toMatchObject({
      revision: 'reconciled',
    });
    store.close();
  });

  it('keeps uncertainty when reconciliation itself fails', async () => {
    const { store, service } = fixture();
    await store.open();
    service.request.mockRejectedValueOnce(
      new Error('secret raw write failure'),
    );
    expect(await store.mutate('models', modelChange())).toBe(false);
    service.request.mockRejectedValueOnce(new Error('secret raw read failure'));
    await store.refresh();
    expect(store.error.value).toBe('Settings could not be read. Try again.');
    expect(store.operations.models?.uncertain).toBe(true);
    expect(await store.mutate('models', modelChange())).toBe(false);
    expect(JSON.stringify(store.operations)).not.toContain('secret');
    store.close();
  });

  it('bounds a hung write and ignores its eventual success', async () => {
    const { store, service, events } = fixture();
    await store.open();
    const hung = deferred<SettingsReply>();
    service.request.mockReturnValueOnce(hung.promise);
    const write = store.mutate('models', modelChange());
    await flush();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(await write).toBe(false);
    expect(store.operations.models).toMatchObject({
      pending: false,
      uncertain: true,
    });
    hung.resolve(saved('late'));
    await flush();
    expect(store.snapshot.value?.revision).toBe('r1');
    expect(events.scopeSaved).not.toHaveBeenCalled();
    expect(service.request).toHaveBeenCalledTimes(2);
    store.close();
  });
});

describe('agent settings read recovery', () => {
  it.each([
    ['unavailable', 'Install Pi or set TAU_PI_PATH'],
    ['unsupported', 'supported direct Pi launcher'],
    ['invalidConfig', 'Fix the global Pi configuration'],
  ] as const)(
    'explains %s without treating failure as empty settings',
    async (code, message) => {
      const { store, service } = fixture();
      service.request.mockResolvedValueOnce({ kind: 'error', error: { code } });
      await store.open();
      expect(store.snapshot.value).toBeNull();
      expect(store.error.value).toContain(message);
      expect(await store.mutate('models', modelChange())).toBe(false);
      store.close();
    },
  );

  it('emits scope invalidation only when reconciliation confirms the requested scope', async () => {
    const { store, service, events } = fixture();
    await store.open();
    service.request.mockResolvedValueOnce({
      kind: 'error',
      error: { code: 'unconfirmed' },
    });
    await store.mutate('models', modelChange());
    service.request.mockResolvedValueOnce({
      kind: 'snapshot',
      snapshot: {
        ...snapshot('broken'),
        errors: { scope: { code: 'invalidConfig' } },
      },
    });
    await store.refresh();
    expect(store.operations.models?.uncertain).toBe(true);
    expect(events.scopeSaved).not.toHaveBeenCalled();
    service.request.mockResolvedValueOnce(
      saved('confirmed', [...models.models]),
    );
    await store.refresh();
    expect(events.scopeSaved).toHaveBeenCalledExactlyOnceWith([
      ...models.models,
    ]);
    expect(store.operations.models?.uncertain).toBe(false);
    store.close();
  });

  it('does not confirm resource changes when the capability readback fails', async () => {
    const { store, service, events } = fixture();
    await store.open();
    service.request.mockResolvedValueOnce({
      kind: 'snapshot',
      snapshot: {
        ...snapshot('broken'),
        errors: { providers: { code: 'failed' } },
      },
    });
    expect(
      await store.mutate('provider:p', {
        kind: 'providerLogout',
        provider: 'p',
      }),
    ).toBe(false);
    expect(events.resourcesChanged).not.toHaveBeenCalled();
    service.request.mockResolvedValueOnce(saved('confirmed'));
    await store.refresh();
    expect(events.resourcesChanged).toHaveBeenCalledOnce();
    store.close();
  });
});

describe('agent settings authentication', () => {
  async function authenticating(): Promise<
    ReturnType<typeof fixture> & { mutation: Promise<boolean> }
  > {
    const context = fixture();
    await context.store.open();
    context.service.request.mockResolvedValueOnce({
      kind: 'auth',
      operationId: 'auth-operation',
      auth: {
        state: 'waiting',
        interaction: {
          id: 'prompt',
          kind: 'input',
          label: 'Code',
          secret: true,
        },
      },
    });
    const mutation = context.store.mutate('provider:fixture', {
      kind: 'providerLogin',
      provider: 'fixture',
      method: 'oauth',
    });
    await flush();
    return { ...context, mutation };
  }

  it('drops a completed poll that races with cancellation', async () => {
    const { store, service, events, mutation } = await authenticating();
    const poll = deferred<SettingsAuthState>();
    service.poll.mockReturnValueOnce(poll.promise);
    await vi.advanceTimersByTimeAsync(350);
    expect(service.poll).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      'auth-operation',
    );
    await store.cancelAuth();
    poll.resolve({ state: 'done', snapshot: snapshot('cancelled-result') });
    expect(await mutation).toBe(false);
    expect(store.auth.value).toBeNull();
    expect(store.snapshot.value?.revision).toBe('r1');
    expect(store.operations['provider:fixture']).toMatchObject({
      pending: false,
      error: '',
      uncertain: false,
    });
    expect(events.resourcesChanged).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1000);
    expect(service.poll).toHaveBeenCalledTimes(1);
    store.close();
  });

  it('reads back interrupted setup before a new mutation and does not let its old loop clear pending', async () => {
    const { store, service, events, mutation } = await authenticating();
    service.cancel.mockRejectedValueOnce({ code: 'unconfirmed' });
    service.request.mockResolvedValueOnce(saved('setup-wrote-device-id'));
    await store.cancelAuth();
    expect(store.snapshot.value?.revision).toBe('setup-wrote-device-id');
    expect(events.resourcesChanged).toHaveBeenCalledOnce();
    const secondWrite = deferred<SettingsReply>();
    service.request.mockReturnValueOnce(secondWrite.promise);
    const second = store.mutate('provider:fixture', {
      kind: 'providerLogin',
      provider: 'fixture',
      method: 'oauth',
    });
    await vi.advanceTimersByTimeAsync(350);
    expect(await mutation).toBe(false);
    expect(service.request.mock.lastCall?.[1]).toMatchObject({
      revision: 'setup-wrote-device-id',
      kind: 'providerLogin',
    });
    expect(store.operations['provider:fixture']?.pending).toBe(true);
    secondWrite.resolve(saved('connected'));
    expect(await second).toBe(true);
    store.close();
  });

  it('keeps cancellation pending and prevents another write until native cancellation settles', async () => {
    const { store, service, mutation } = await authenticating();
    const pending = deferred<void>();
    service.cancel.mockReturnValueOnce(pending.promise);
    const cancel = store.cancelAuth();
    await vi.advanceTimersByTimeAsync(350);
    await mutation;
    expect(store.operations['provider:fixture']?.pending).toBe(true);
    expect(await store.mutate('models', modelChange())).toBe(false);
    pending.resolve(undefined);
    await cancel;
    expect(store.operations['provider:fixture']?.pending).toBe(false);
    store.close();
  });

  it('does not poll after cancellation during the polling delay', async () => {
    const { store, service, mutation } = await authenticating();
    await store.cancelAuth();
    await vi.advanceTimersByTimeAsync(350);
    expect(await mutation).toBe(false);
    expect(service.poll).not.toHaveBeenCalled();
    expect(service.cancel).toHaveBeenCalledTimes(1);
    store.close();
  });

  it('prevents duplicate auth replies while the first is pending', async () => {
    const { store, service, mutation } = await authenticating();
    const reply = deferred<void>();
    service.reply.mockReturnValueOnce(reply.promise);
    const first = store.replyAuth('prompt', 'fixture-secret');
    await store.replyAuth('prompt', 'fixture-secret');
    expect(service.reply).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      'auth-operation',
      'prompt',
      'fixture-secret',
    );
    reply.resolve(undefined);
    await first;
    await store.cancelAuth();
    await vi.advanceTimersByTimeAsync(350);
    await mutation;
    store.close();
  });

  it('keeps an answered prompt dismissed until private polling advances', async () => {
    const { store, service, mutation } = await authenticating();
    const old = store.auth.value!.state;
    await store.replyAuth('wrong-prompt', 'secret');
    expect(service.reply).not.toHaveBeenCalled();
    await store.replyAuth('prompt', 'secret');
    await store.replyAuth('prompt', 'secret');
    expect(service.reply).toHaveBeenCalledTimes(1);
    service.poll.mockResolvedValueOnce(old);
    await vi.advanceTimersByTimeAsync(350);
    expect(store.auth.value?.state).toEqual({
      state: 'waiting',
      interaction: undefined,
    });
    await store.replyAuth('prompt', 'secret');
    expect(service.reply).toHaveBeenCalledTimes(1);
    service.poll.mockResolvedValueOnce({
      state: 'waiting',
      interaction: { id: 'next', kind: 'input', label: 'Next code' },
    });
    await vi.advanceTimersByTimeAsync(350);
    await store.replyAuth('next', 'secret');
    expect(service.reply).toHaveBeenCalledTimes(2);
    await store.cancelAuth();
    await vi.advanceTimersByTimeAsync(350);
    await mutation;
    store.close();
  });

  it('never exposes raw authentication or cancellation failures', async () => {
    const { store, service, mutation } = await authenticating();
    service.reply.mockRejectedValueOnce(new Error('fixture-secret raw reply'));
    await expect(store.replyAuth('prompt', 'fixture-secret')).rejects.toEqual(
      new Error(
        'Your answer could not be sent. Checking the current sign-in step.',
      ),
    );
    service.cancel.mockRejectedValueOnce(
      new Error('fixture-secret raw cancel'),
    );
    service.request.mockRejectedValueOnce(new Error('fixture-secret read'));
    await store.cancelAuth();
    expect(store.operations['provider:fixture']).toMatchObject({
      uncertain: true,
      error: 'Cancellation could not be verified. Check the saved state.',
    });
    expect(JSON.stringify(store.operations)).not.toContain('fixture-secret');
    await vi.advanceTimersByTimeAsync(350);
    await mutation;
    store.close();
  });

  it('drops an old owner auth poll after reopening', async () => {
    const { store, service, events, mutation } = await authenticating();
    const poll = deferred<SettingsAuthState>();
    service.poll.mockReturnValueOnce(poll.promise);
    await vi.advanceTimersByTimeAsync(350);
    store.close();
    service.request.mockResolvedValue(saved('new-owner'));
    await store.open();
    poll.resolve({ state: 'done', snapshot: snapshot('old-owner') });
    expect(await mutation).toBe(false);
    expect(store.snapshot.value?.revision).toBe('new-owner');
    expect(store.auth.value).toBeNull();
    expect(events.resourcesChanged).toHaveBeenCalledOnce();
    store.close();
  });
});
