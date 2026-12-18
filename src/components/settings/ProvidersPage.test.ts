/* oxlint-disable typescript/explicit-function-return-type -- inferred test fixtures */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createRenderer,
  createSSRApp,
  nextTick,
  reactive,
  ref,
  ssrContextKey,
} from 'vue';
import { renderToString } from 'vue/server-renderer';

import type { AgentSettingsStore } from '../../composables/useAgentSettings';
import type { SettingsSnapshot } from '../../lib/agent-settings/types';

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
function setup() {
  vi.stubGlobal('HTMLElement', class {});
  vi.stubGlobal('document', { activeElement: null });
  const snapshot = ref<SettingsSnapshot | null>({
    targetId: 'local',
    revision: '1',
    version: '1',
    enabledModels: [],
    models: [],
    providers: [
      {
        id: 'p',
        name: 'Provider',
        status: 'none',
        methods: [{ id: 'key', label: 'Key', kind: 'apiKey' }],
      },
    ],
    servers: [],
    packages: [],
    errors: {},
  });
  const mutate = vi.fn<AgentSettingsStore['mutate']>().mockResolvedValue(false);
  const store: AgentSettingsStore = {
    snapshot,
    operations: reactive({}),
    auth: ref<AgentSettingsStore['auth']['value']>(null),
    loading: ref(false),
    error: ref(''),
    open: vi.fn(),
    close: vi.fn(),
    refresh: vi.fn(),
    mutate,
    replyAuth: vi.fn(),
    cancelAuth: vi.fn(),
  };
  const app = renderer.createApp(
    { ...ProvidersPage, render: () => null },
    { store },
  );
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  cleanup.push(() => app.unmount());
  const api = (
    app._instance as unknown as {
      setupState: {
        keyDraft: string;
        keyProvider: string | null;
        connect: (id: string, method: string, kind: 'apiKey' | 'oauth') => void;
        close: () => void;
        saveKey: () => Promise<void>;
        recover: (id: string) => Promise<void>;
      };
    }
  ).setupState;
  return { api, mutate, store, snapshot };
}
describe('ProvidersPage credentials', () => {
  it('offers available login methods for unknown credentials without resolving them', async () => {
    const page = setup();
    page.snapshot.value!.providers[0] = {
      id: 'p',
      name: 'Provider',
      status: 'unknown',
      methods: [
        { id: 'key', label: 'Key', kind: 'apiKey' },
        { id: 'account', label: 'Sign In', kind: 'oauth' },
      ],
    };
    const html = await renderToString(
      createSSRApp(ProvidersPage, { store: page.store }),
    );
    expect(html).not.toContain('Unknown');
    expect(html).toContain('Use API Key');
    expect(html).toContain('Sign In');
    expect(html).not.toContain('Check State');
    expect(html).not.toContain('Sign Out');
    expect(page.mutate).not.toHaveBeenCalled();
    expect(page.store.refresh).not.toHaveBeenCalled();
    page.api.connect('p', 'key', 'apiKey');
    expect(page.api.keyProvider).toBe('p');
    expect(page.mutate).not.toHaveBeenCalled();
    page.api.close();
    page.api.connect('p', 'account', 'oauth');
    expect(page.mutate).toHaveBeenCalledExactlyOnceWith('provider:p', {
      kind: 'providerLogin',
      provider: 'p',
      method: 'account',
    });
  });
  it('puts saved accounts, keys and external configuration before the rest without changing the catalogue', async () => {
    const page = setup();
    const statuses = [
      'none',
      'oauth',
      'unknown',
      'external',
      'apiKey',
    ] as const;
    const entries = statuses.map((status) => ({
      id: status,
      name: status,
      status,
      methods: [],
    }));
    page.snapshot.value!.providers = entries;
    const html = await renderToString(
      createSSRApp(ProvidersPage, { store: page.store }),
    );
    expect(html).toMatch(
      /Configured.*id="oauth".*id="external".*id="apiKey".*Other Providers.*id="none".*id="unknown"/s,
    );
    expect(entries.map((p) => p.id)).toEqual(statuses);
    expect(page.store.refresh).not.toHaveBeenCalled();
  });
  it('clears the private key on cancel and successful save', async () => {
    const { api, mutate } = setup();
    api.connect('p', 'key', 'apiKey');
    api.keyDraft = 'secret';
    api.close();
    expect(api.keyDraft).toBe('');
    expect(api.keyProvider).toBeNull();
    api.connect('p', 'key', 'apiKey');
    api.keyDraft = 'new-secret';
    mutate.mockResolvedValueOnce(true);
    await api.saveKey();
    expect(api.keyDraft).toBe('');
    expect(api.keyProvider).toBeNull();
    await nextTick();
  });
  it('keeps a failed key for explicit retry but never replays it after cancel', async () => {
    const { api, mutate } = setup();
    api.connect('p', 'key', 'apiKey');
    api.keyDraft = 'secret';
    await api.saveKey();
    expect(api.keyDraft).toBe('secret');
    await api.recover('p');
    expect(mutate).toHaveBeenLastCalledWith('provider:p', {
      kind: 'providerLogin',
      provider: 'p',
      method: 'key',
      value: 'secret',
    });
    api.close();
    await api.recover('p');
    expect(mutate).toHaveBeenCalledTimes(2);
    expect(api.keyProvider).toBe('p');
    expect(api.keyDraft).toBe('');
    await api.saveKey();
    expect(mutate).toHaveBeenCalledTimes(2);
  });
});
