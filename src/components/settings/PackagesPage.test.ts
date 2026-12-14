/* eslint-disable @typescript-eslint/explicit-function-return-type -- inferred test fixtures */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRenderer, reactive, ref, ssrContextKey } from 'vue';

import type { AgentSettingsStore } from '../../composables/useAgentSettings';
import type {
  SettingsSnapshot,
  SettingsPackage,
} from '../../lib/agent-settings/types';

import PackagesPage from './PackagesPage.vue';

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
  const snapshot = ref<SettingsSnapshot>({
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
  const store = {
    snapshot,
    mutate,
    operations: reactive({}),
    error: ref(''),
    refresh: vi.fn(),
  } as unknown as AgentSettingsStore;
  const app = renderer.createApp(
    { ...PackagesPage, render: () => null },
    { store },
  );
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  cleanup.push(() => app.unmount());
  const api = (
    app._instance as unknown as {
      setupState: {
        askUpdate(items: SettingsPackage[]): void;
        confirmUpdate(): Promise<void>;
        close(): void;
        recover(id: string): Promise<void>;
        updateConfirmation: SettingsPackage[] | null;
      };
    }
  ).setupState;
  return { snapshot, mutate, store, api };
}
describe('PackagesPage update confirmation', () => {
  it.each([1, 2])(
    'requires confirmation for %i packages and declines without dispatch',
    async (count) => {
      const { snapshot, mutate, api } = setup();
      api.askUpdate(snapshot.value.packages.slice(0, count));
      expect(api.updateConfirmation?.map((item) => item.source)).toEqual(
        snapshot.value.packages.slice(0, count).map((item) => item.source),
      );
      api.close();
      await api.confirmUpdate();
      expect(mutate).not.toHaveBeenCalled();
      api.askUpdate(snapshot.value.packages.slice(0, count));
      await api.confirmUpdate();
      expect(mutate.mock.calls.map((call) => call[1])).toEqual(
        snapshot.value.packages
          .slice(0, count)
          .map((item) => ({ kind: 'updatePackages', packages: [item.id] })),
      );
    },
  );
  it('requires confirmation again on retry and drops it when the target changes', async () => {
    const { snapshot, mutate, api } = setup();
    mutate.mockResolvedValueOnce(false);
    api.askUpdate([snapshot.value.packages[0]!]);
    await api.confirmUpdate();
    await api.recover('one');
    expect(api.updateConfirmation?.[0]?.id).toBe('one');
    api.close();
    expect(mutate).toHaveBeenCalledTimes(1);
    await api.recover('one');
    snapshot.value = { ...snapshot.value, targetId: 'remote' };
    await api.confirmUpdate();
    expect(mutate).toHaveBeenCalledTimes(1);
  });
  it('does not update a package whose source changed after confirmation opened', async () => {
    const { snapshot, mutate, api } = setup();
    api.askUpdate(snapshot.value.packages);
    snapshot.value = {
      ...snapshot.value,
      packages: snapshot.value.packages.map((item) =>
        item.id === 'one' ? { ...item, source: 'npm:other' } : item,
      ),
    };
    await api.confirmUpdate();
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(mutate.mock.calls[0]?.[1]).toEqual({
      kind: 'updatePackages',
      packages: ['two'],
    });
  });
});
