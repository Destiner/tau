/* eslint-disable @typescript-eslint/explicit-function-return-type -- inferred test fixtures */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createRenderer,
  createSSRApp,
  reactive,
  ref,
  ssrContextKey,
  type Component,
} from 'vue';
import { renderToString } from 'vue/server-renderer';

import type { AgentSettingsStore } from '../../composables/useAgentSettings';
import type { SettingsMutation } from '../../lib/agent-settings/service';
import type { SettingsSnapshot } from '../../lib/agent-settings/types';

import McpsPage from './McpsPage.vue';
import PackagesPage from './PackagesPage.vue';
import ProvidersPage from './ProvidersPage.vue';

const renderer = createRenderer<object, object>({
  createElement: () => ({}),
  createText: () => ({}),
  createComment: () => ({}),
  insert: () => {},
  remove: () => {},
  setText: () => {},
  setElementText: () => {},
  parentNode: () => null,
  nextSibling: () => null,
  patchProp: () => {},
});
const cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup.splice(0).forEach((fn) => fn());
  vi.unstubAllGlobals();
});
function fixture() {
  const snapshot = ref<SettingsSnapshot | null>({
    targetId: 'local',
    revision: '1',
    version: '1',
    models: [],
    enabledModels: [],
    providers: [],
    servers: [],
    errors: {},
    packages: ['one', 'two'].map((id) => ({
      id,
      name: id,
      source: `npm:${id}`,
      kind: 'npm',
      installed: true,
      pinned: false,
      extensions: [],
    })),
  });
  const mutate = vi.fn<AgentSettingsStore['mutate']>().mockResolvedValue(true);
  const store: AgentSettingsStore = {
    snapshot,
    mutate,
    operations: reactive({}),
    auth: ref<AgentSettingsStore['auth']['value']>(null),
    loading: ref(false),
    error: ref(''),
    open: vi.fn(),
    close: vi.fn(),
    refresh: vi.fn(),
    replyAuth: vi.fn(),
    cancelAuth: vi.fn(),
  };
  return { store, mutate, snapshot };
}
function mount<T>(component: Component, store: AgentSettingsStore) {
  vi.stubGlobal('HTMLElement', class {});
  vi.stubGlobal('document', { activeElement: null });
  const app = renderer.createApp(
    { ...component, render: () => null },
    { store },
  );
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  cleanup.push(() => app.unmount());
  return {
    api: (app._instance as unknown as { setupState: T }).setupState,
    unmount: () => {
      cleanup.pop();
      app.unmount();
    },
  };
}
function deferred() {
  let resolve!: (value: boolean) => void;
  const promise = new Promise<boolean>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
interface PackageApi {
  askUpdateAll(): void;
  confirmUpdate(): Promise<void>;
  run(id: string, request: SettingsMutation): Promise<boolean>;
  isStandalone(
    item: NonNullable<SettingsSnapshot['packages'][number]>,
  ): boolean;
}
interface ProviderApi {
  connect(id: string, method: string, kind: 'apiKey'): void;
  askRemoval(id: string): void;
  saveKey(): Promise<void>;
  keyDraft: string;
  keyProvider: string | null;
  confirmation: string | null;
}
interface McpApi {
  signOut(id: string): Promise<void>;
  confirmation: string | null;
  run(id: string, request: SettingsMutation): Promise<boolean>;
}

describe('settings page audit', () => {
  it.each(['close/reopen', 'unmount'] as const)(
    'fences Update All after %s',
    async (event) => {
      const { store, mutate, snapshot } = fixture();
      const first = deferred();
      mutate.mockReturnValueOnce(first.promise);
      const { api, unmount } = mount<PackageApi>(PackagesPage, store);
      api.askUpdateAll();
      const pending = api.confirmUpdate();
      expect(mutate).toHaveBeenCalledTimes(1);
      if (event === 'unmount') unmount();
      else {
        const next = snapshot.value;
        snapshot.value = null;
        snapshot.value = next;
      }
      first.resolve(false);
      await pending;
      expect(mutate).toHaveBeenCalledTimes(1);
    },
  );

  it('continues Update All across ordinary snapshot revisions', async () => {
    const { store, mutate, snapshot } = fixture();
    mutate.mockImplementation(async () => {
      snapshot.value = { ...snapshot.value!, revision: '2' };
      return true;
    });
    const { api } = mount<PackageApi>(PackagesPage, store);
    api.askUpdateAll();
    await api.confirmUpdate();
    expect(mutate).toHaveBeenCalledTimes(2);
  });

  it('allows standalone extension toggles but never package removal or update', async () => {
    const { store, mutate, snapshot } = fixture();
    const item: SettingsSnapshot['packages'][number] = {
      id: 'global',
      name: 'Global extensions',
      source: 'global:extensions',
      kind: 'local',
      installed: true,
      pinned: false,
      extensions: [{ id: 'ext', name: 'Extension', enabled: true }],
    };
    snapshot.value!.packages = [item];
    const { api } = mount<PackageApi>(PackagesPage, store);
    expect(api.isStandalone(item)).toBe(true);
    expect(api.isStandalone({ ...item, source: '/local/package' })).toBe(false);
    await api.run(item.id, { kind: 'removePackage', package: item.id });
    api.askUpdateAll();
    await api.confirmUpdate();
    expect(mutate).not.toHaveBeenCalled();
    await api.run(item.id, {
      kind: 'setExtension',
      package: item.id,
      extension: 'ext',
      enabled: false,
    });
    expect(mutate).toHaveBeenCalledTimes(1);
  });

  it('offers API key methods for external providers without removing external credentials', async () => {
    const { store, snapshot, mutate } = fixture();
    snapshot.value!.providers = [
      {
        id: 'p',
        name: 'External Provider',
        status: 'external',
        methods: [
          { id: 'key', label: 'Key', kind: 'apiKey' },
          { id: 'oauth', label: 'Sign In', kind: 'oauth' },
        ],
      },
    ];
    const html = await renderToString(createSSRApp(ProvidersPage, { store }));
    expect(html).toContain('Use API Key');
    expect(html).not.toContain('Sign In');
    expect(html).not.toContain('>Remove<');
    const { api } = mount<ProviderApi>(ProvidersPage, store);
    api.askRemoval('p');
    expect(api.confirmation).toBeNull();
    api.connect('p', 'key', 'apiKey');
    api.keyDraft = 'test-only-key';
    await api.saveKey();
    expect(mutate).toHaveBeenCalledWith('provider:p', {
      kind: 'providerLogin',
      provider: 'p',
      method: 'key',
      value: 'test-only-key',
    });
  });

  it('does not let an old provider save clear the new owner draft', async () => {
    const { store, mutate, snapshot } = fixture();
    const first = deferred();
    mutate.mockReturnValueOnce(first.promise);
    const { api } = mount<ProviderApi>(ProvidersPage, store);
    api.connect('p', 'key', 'apiKey');
    api.keyDraft = 'old-test-key';
    const pending = api.saveKey();
    const next = snapshot.value;
    snapshot.value = null;
    snapshot.value = next;
    api.connect('p', 'key', 'apiKey');
    api.keyDraft = 'new-test-key';
    first.resolve(true);
    await pending;
    expect(api.keyDraft).toBe('new-test-key');
    expect(api.keyProvider).toBe('p');
  });

  it('does not let an old MCP sign-out close a new owner confirmation', async () => {
    const { store, mutate, snapshot } = fixture();
    const first = deferred();
    mutate.mockReturnValueOnce(first.promise);
    const { api, unmount } = mount<McpApi>(McpsPage, store);
    const pending = api.signOut('server');
    const next = snapshot.value;
    snapshot.value = null;
    snapshot.value = next;
    api.confirmation = 'new-server';
    first.resolve(true);
    await pending;
    expect(api.confirmation).toBe('new-server');
    unmount();
    await api.run('server', { kind: 'mcpLogin', server: 'server' });
    expect(mutate).toHaveBeenCalledTimes(1);
  });
});
