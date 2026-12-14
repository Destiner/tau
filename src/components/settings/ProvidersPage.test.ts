/* eslint-disable @typescript-eslint/explicit-function-return-type -- inferred test fixtures */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRenderer, nextTick, reactive, ref, ssrContextKey } from 'vue';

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
        connect: (id: string, method: string, kind: 'apiKey') => void;
        close: () => void;
        saveKey: () => Promise<void>;
        recover: (id: string) => Promise<void>;
      };
    }
  ).setupState;
  return { api, mutate };
}
describe('ProvidersPage credentials', () => {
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
