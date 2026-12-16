/* eslint-disable @typescript-eslint/explicit-function-return-type -- inferred test fixtures */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRenderer, ref, ssrContextKey } from 'vue';

import {
  useAgentSettings,
  type AgentSettingsStore,
} from '../../composables/useAgentSettings';

import AgentSettings from './AgentSettings.vue';

vi.mock('../../composables/useAgentSettings', () => ({
  useAgentSettings: vi.fn(),
}));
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
afterEach(() => cleanup.splice(0).forEach((fn) => fn()));
function setup() {
  const store: ReturnType<typeof useAgentSettings> = {
    snapshot: ref<AgentSettingsStore['snapshot']['value']>(null),
    operations: {},
    auth: ref<AgentSettingsStore['auth']['value']>(null),
    loading: ref(false),
    error: ref(''),
    open: vi.fn(),
    close: vi.fn(),
    refresh: vi.fn(),
    mutate: vi.fn(),
    openAuth: vi.fn(),
    replyAuth: vi.fn(),
    cancelAuth: vi.fn(),
  };
  vi.mocked(useAgentSettings).mockReturnValue(store);
  const update = vi.fn();
  const app = renderer.createApp(
    { ...AgentSettings, render: () => null },
    { open: true, 'onUpdate:open': update },
  );
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  cleanup.push(() => app.unmount());
  const api = (
    app._instance as unknown as {
      setupState: {
        models: { hasUnsaved(): boolean; dismiss(): boolean };
        confirmClose: boolean;
        requestClose(): void;
        keepOpen(): void;
        finishClose(): void;
        escape(event: KeyboardEvent): void;
      };
    }
  ).setupState;
  return { api, store, update };
}
function escape(isComposing = false) {
  return {
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
    isComposing,
  } as unknown as KeyboardEvent;
}
describe('AgentSettings dismissal', () => {
  it('requires explicit discard for failed drafts and does not discard on No', () => {
    const { api, update } = setup();
    api.models = { hasUnsaved: () => true, dismiss: () => false };
    api.requestClose();
    expect(api.confirmClose).toBe(true);
    expect(update).not.toHaveBeenCalled();
    api.keepOpen();
    expect(update).not.toHaveBeenCalled();
    api.requestClose();
    api.finishClose();
    expect(update).toHaveBeenCalledExactlyOnceWith(false);
  });
  it('consumes Escape at the topmost layer and ignores IME composition', () => {
    const { api, store, update } = setup();
    store.auth.value = {
      key: 'provider:p',
      operationId: 'op',
      state: { state: 'waiting' },
    };
    api.escape(escape(true));
    expect(store.cancelAuth).not.toHaveBeenCalled();
    api.confirmClose = true;
    const event = escape();
    api.escape(event);
    expect(event.stopPropagation).toHaveBeenCalledOnce();
    expect(api.confirmClose).toBe(false);
    expect(store.cancelAuth).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    api.escape(escape());
    expect(store.cancelAuth).toHaveBeenCalledOnce();
    expect(update).not.toHaveBeenCalled();
  });
});
