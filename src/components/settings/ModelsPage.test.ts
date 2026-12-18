/* oxlint-disable typescript/explicit-function-return-type -- inferred test fixtures */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRenderer, nextTick, reactive, ref, ssrContextKey } from 'vue';

import type { AgentSettingsStore } from '../../composables/useAgentSettings';
import type { SettingsSnapshot } from '../../lib/agent-settings/types';

import ModelsPage from './ModelsPage.vue';

vi.mock('@tanstack/vue-virtual', async () => {
  const { computed } = await import('vue');
  return {
    useVirtualizer: (options: { value: { count: number } }) =>
      computed(() => ({
        getTotalSize: () => options.value.count * 30,
        getVirtualItems: () =>
          Array.from({ length: options.value.count }, (_, index) => ({
            index,
            size: 30,
            start: index * 30,
          })),
        scrollToOffset: vi.fn(),
        scrollToIndex: vi.fn(),
      })),
  };
});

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
function snapshot(enabledModels = ['a/same', 'b/same']): SettingsSnapshot {
  return {
    targetId: 'local',
    revision: '1',
    version: '1',
    enabledModels,
    models: [
      { key: 'a/same', id: 'same', name: 'Alpha', provider: 'a' },
      { key: 'b/same', id: 'same', name: 'Beta', provider: 'b' },
      { key: 'a/third', id: 'third', name: 'Third', provider: 'a' },
    ],
    providers: [],
    servers: [],
    packages: [],
    errors: {},
  };
}
const cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup.splice(0).forEach((fn) => fn());
  vi.unstubAllGlobals();
});
async function flush(): Promise<void> {
  await nextTick();
  await Promise.resolve();
  await nextTick();
}
function setup(enabled?: string[], scopeError = false) {
  vi.stubGlobal('HTMLElement', class {});
  vi.stubGlobal('document', { activeElement: null, getElementById: vi.fn() });
  const initial = snapshot(enabled);
  if (scopeError) initial.errors.scope = { code: 'invalidConfig' };
  const state = ref(initial);
  const operations = reactive<
    Record<
      string,
      { pending: boolean; error: string | null; uncertain: boolean }
    >
  >({ models: { pending: false, error: null, uncertain: false } });
  const writes: { models: string[]; finish: (ok: boolean) => void }[] = [];
  const mutate = vi.fn(
    (_key: string, request: { models: string[] }) =>
      new Promise<boolean>((resolve) => {
        operations.models!.pending = true;
        operations.models!.error = null;
        writes.push({
          models: request.models,
          finish(ok) {
            if (ok) state.value = snapshot(request.models);
            else
              operations.models!.error =
                'Couldn’t save the shortlist. Try again.';
            operations.models!.pending = false;
            resolve(ok);
          },
        });
      }),
  );
  const refresh = vi.fn(async () => {
    state.value = snapshot(['a/third']);
    operations.models!.uncertain = false;
    operations.models!.error = null;
  });
  const store = {
    snapshot: state,
    error: ref(''),
    operations,
    mutate,
    refresh,
  } as unknown as AgentSettingsStore;
  // Vitest compiles SFCs for SSR; exercise the real setup with a no-op renderer.
  const app = renderer.createApp(
    { ...ModelsPage, render: () => null },
    { store },
  );
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  cleanup.push(() => app.unmount());
  const api = (app._instance as unknown as { setupState: unknown })
    .setupState as {
    draft: string[];
    locked: boolean;
    toggle: (key: string) => void;
    move: (index: number, delta: number) => void;
    recover: () => void;
    checkState: () => void;
    dirty: boolean;
  };
  async function act(action: () => void): Promise<void> {
    action();
    await flush();
  }
  const shortlist = (): string[] =>
    api.draft.map(
      (key) =>
        state.value.models.find((model) => model.key === key)?.name ?? key,
    );
  return { state, operations, writes, mutate, refresh, api, act, shortlist };
}

describe('ModelsPage', () => {
  it('queues the latest ordered canonical keys without overwriting edits from a read', async () => {
    const page = setup();
    await page.act(() => page.api.toggle('a/same'));
    await page.act(() => page.api.toggle('a/third'));
    page.state.value = snapshot(['a/same']);
    await flush();
    expect(page.shortlist()).toEqual(['Beta', 'Third']);
    expect(page.mutate).toHaveBeenCalledTimes(1);
    expect(page.writes[0]!.models).toEqual(['b/same']);
    page.writes[0]!.finish(true);
    await flush();
    expect(page.writes[1]!.models).toEqual(['b/same', 'a/third']);
    await page.act(() => page.api.move(1, -1));
    page.writes[1]!.finish(true);
    await flush();
    expect(page.writes[2]!.models).toEqual(['a/third', 'b/same']);
    page.writes[2]!.finish(true);
    await flush();
    expect(page.shortlist()).toEqual(['Third', 'Beta']);
  });

  it('keeps dirty drafts on failure and only retries by explicit action', async () => {
    const page = setup();
    await page.act(() => page.api.toggle('a/same'));
    page.writes[0]!.finish(false);
    await flush();
    await page.act(() => page.api.toggle('a/third'));
    page.state.value = snapshot(['a/same']);
    await flush();
    expect(page.mutate).toHaveBeenCalledTimes(1);
    expect(page.shortlist()).toEqual(['Beta', 'Third']);
    await page.act(page.api.recover);
    expect(page.writes[1]!.models).toEqual(['b/same', 'a/third']);
    page.writes[1]!.finish(true);
    await flush();
  });

  it('edits known models without dropping patterns, thinking suffixes or aliases', async () => {
    const preserved = ['a/*', 'a/same:high', 'missing/model'];
    const page = setup([...preserved, 'b/same']);
    expect(page.api.locked).toBe(false);
    await page.act(() => page.api.toggle('missing/model'));
    expect(page.mutate).not.toHaveBeenCalled();
    await page.act(() => page.api.toggle('b/same'));
    expect(page.writes[0]!.models).toEqual(preserved);
    page.writes[0]!.finish(true);
    await page.act(() => page.api.toggle('a/third'));
    expect(page.writes[1]!.models).toEqual([...preserved, 'a/third']);
    page.writes[1]!.finish(true);
    await flush();
    expect(page.shortlist()).toEqual([...preserved, 'Third']);
  });

  it('never silently deduplicates an existing shortlist', async () => {
    const page = setup(['a/same', 'a/same']);
    expect(page.api.locked).toBe(true);
    await page.act(() => page.api.toggle('a/third'));
    expect(page.mutate).not.toHaveBeenCalled();
  });

  it.each([
    ['canonical', ['a/same'], ['Alpha']],
    ['legacy', ['a/*', 'missing/model'], ['a/*', 'missing/model']],
  ])(
    'adopts recovered %s scope without retaining an unedited fallback',
    async (_kind, recovered, expected) => {
      const page = setup([], true);
      page.refresh.mockImplementation(async () => {
        page.state.value = snapshot(recovered);
      });
      await page.act(page.api.checkState);
      expect(page.shortlist()).toEqual(expected);
      expect(page.api.dirty).toBe(false);
      expect(page.mutate).not.toHaveBeenCalled();
      expect(page.api.locked).toBe(false);
    },
  );

  it('never replays a dirty shortlist against a different target', async () => {
    const page = setup();
    await page.act(() => page.api.toggle('a/same'));
    page.state.value = { ...snapshot(), targetId: 'remote' };
    page.writes[0]!.finish(false);
    await flush();
    expect(page.api.locked).toBe(true);
    await page.act(() => page.api.toggle('a/third'));
    expect(page.mutate).toHaveBeenCalledTimes(1);
    expect(page.shortlist()).toEqual(['Beta']);
  });

  it('locks uncertain writes and reconciles without discarding the failed draft', async () => {
    const page = setup();
    await page.act(() => page.api.toggle('a/same'));
    page.operations.models!.uncertain = true;
    page.writes[0]!.finish(false);
    await flush();
    page.operations.models!.uncertain = false;
    page.state.value = snapshot(['a/third']);
    await flush();
    expect(page.shortlist()).toEqual(['Beta']);
    expect(page.api.locked).toBe(true);
    await page.act(page.api.recover);
    expect(page.refresh).toHaveBeenCalledOnce();
    expect(page.shortlist()).toEqual(['Beta']);
    expect(page.api.locked).toBe(false);
    expect(page.mutate).toHaveBeenCalledTimes(1);
    await page.act(page.api.recover);
    expect(page.writes[1]!.models).toEqual(['b/same']);
    page.writes[1]!.finish(true);
    await flush();
  });
});
