/* eslint-disable @typescript-eslint/explicit-function-return-type -- inferred test fixtures */
import { openUrl } from '@tauri-apps/plugin-opener';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createRenderer,
  createSSRApp,
  nextTick,
  ref,
  ssrContextKey,
} from 'vue';
import { renderToString } from 'vue/server-renderer';

import type { AgentSettingsStore } from '../../composables/useAgentSettings';
import type { SettingsInteraction } from '../../lib/agent-settings/types';

import AuthInteraction from './AuthInteraction.vue';

vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl: vi.fn() }));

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
  vi.clearAllMocks();
});
function setup(interaction: SettingsInteraction) {
  const auth: AgentSettingsStore['auth'] = ref({
    key: 'provider:p',
    operationId: 'op',
    state: { state: 'waiting', interaction },
  });
  const store: AgentSettingsStore = {
    snapshot: ref<AgentSettingsStore['snapshot']['value']>(null),
    operations: {},
    auth,
    loading: ref(false),
    error: ref(''),
    open: vi.fn(),
    close: vi.fn(),
    refresh: vi.fn(),
    mutate: vi.fn(),
    replyAuth: vi.fn(),
    cancelAuth: vi.fn(),
  };
  const app = renderer.createApp(
    { ...AuthInteraction, render: () => null },
    { store },
  );
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  let mounted = true;
  const unmount = () => {
    if (mounted) {
      mounted = false;
      app.unmount();
    }
  };
  cleanup.push(unmount);
  const api = (
    app._instance as unknown as {
      setupState: {
        answer: string;
        error: string;
        browserUrl: string | null;
        openBrowser: () => Promise<void>;
        submitAnswer: () => Promise<void>;
        cancel: () => Promise<void>;
      };
    }
  ).setupState;
  return { api, auth, store, unmount };
}
const prompt = (id: string, url?: string): SettingsInteraction => ({
  id,
  kind: url ? 'browser' : 'input',
  label: 'Sign in',
  url,
});
describe('AuthInteraction', () => {
  it('opens only explicit HTTPS URLs without credentials', async () => {
    const page = setup(prompt('1', 'http://example.com'));
    for (const url of [
      'http://example.com',
      'https://user:pass@example.com',
      'javascript:alert(1)',
      '//example.com',
    ]) {
      page.auth.value = {
        key: 'provider:p',
        operationId: 'op',
        state: { state: 'waiting', interaction: prompt('1', url) },
      };
      await nextTick();
      expect(page.api.browserUrl).toBeNull();
      await page.api.openBrowser();
    }
    expect(openUrl).not.toHaveBeenCalled();
    page.auth.value = {
      key: 'provider:p',
      operationId: 'op',
      state: {
        state: 'waiting',
        interaction: prompt('1', 'https://example.com/path'),
      },
    };
    await nextTick();
    expect(openUrl).not.toHaveBeenCalled();
    await page.api.openBrowser();
    expect(openUrl).toHaveBeenCalledExactlyOnceWith('https://example.com/path');
  });
  it.each(['input', 'select'] as const)(
    'keeps Open Browser available alongside a fast %s callback without exposing its URL',
    async (kind) => {
      const page = setup({
        ...prompt('fast', 'https://example.com/oauth?private=sentinel'),
        kind,
        options: [{ value: 'yes', label: 'Yes' }],
      });
      const html = await renderToString(
        createSSRApp(AuthInteraction, { store: page.store }),
      );
      expect(html).toContain('Open Browser');
      expect(html).not.toContain('sentinel');
      expect(html).toContain(kind === 'input' ? 'Continue' : 'Yes');
    },
  );
  it('preserves the answer and local error across identical sign-in polls', async () => {
    const page = setup(prompt('1'));
    page.api.answer = 'unfinished answer';
    page.api.error = 'Answer could not be sent.';
    for (let poll = 0; poll < 3; poll++) {
      page.auth.value = {
        key: 'provider:p',
        operationId: 'op',
        state: { state: 'waiting', interaction: prompt('1') },
      };
      await nextTick();
      expect(page.api.answer).toBe('unfinished answer');
      expect(page.api.error).toBe('Answer could not be sent.');
    }
    await page.api.submitAnswer();
    expect(page.store.replyAuth).toHaveBeenCalledExactlyOnceWith(
      '1',
      'unfinished answer',
    );
  });
  it('clears the private answer on prompt or operation change, cancel and unmount', async () => {
    const page = setup(prompt('1'));
    page.api.answer = 'secret';
    page.auth.value = {
      key: 'provider:p',
      operationId: 'op',
      state: { state: 'waiting', interaction: prompt('2') },
    };
    await nextTick();
    expect(page.api.answer).toBe('');
    page.api.answer = 'secret';
    page.auth.value = {
      key: 'provider:p',
      operationId: 'next',
      state: { state: 'waiting', interaction: prompt('2') },
    };
    await nextTick();
    expect(page.api.answer).toBe('');
    page.api.answer = 'secret';
    await page.api.cancel();
    expect(page.api.answer).toBe('');
    expect(page.store.cancelAuth).toHaveBeenCalledOnce();
    page.api.answer = 'secret';
    page.unmount();
    expect(page.api.answer).toBe('');
  });
  it('does not erase the next prompt draft when a preceding answer finishes late', async () => {
    const page = setup(prompt('first'));
    let resolve!: () => void;
    vi.mocked(page.store.replyAuth).mockReturnValueOnce(
      new Promise<void>((done) => {
        resolve = done;
      }),
    );
    page.api.answer = 'first answer';
    const pending = page.api.submitAnswer();
    page.auth.value = {
      key: 'provider:p',
      operationId: 'op',
      state: { state: 'waiting', interaction: prompt('next') },
    };
    await nextTick();
    page.api.answer = 'next answer';
    resolve();
    await pending;
    expect(page.api.answer).toBe('next answer');
    expect(page.api.error).toBe('');
  });
  it('shows safe local errors without leaking raw failures', async () => {
    const page = setup(prompt('1', 'https://example.com'));
    vi.mocked(openUrl).mockRejectedValueOnce(new Error('raw private error'));
    await page.api.openBrowser();
    expect(page.api.error).toBe('The browser could not be opened. Try again.');
    vi.mocked(page.store.replyAuth).mockRejectedValueOnce(
      new Error('raw private error'),
    );
    page.api.answer = 'secret';
    await page.api.submitAnswer();
    expect(page.api.error).toBe(
      'Your answer could not be sent. Checking the current sign-in step.',
    );
    expect(page.api.answer).toBe('secret');
    vi.mocked(page.store.cancelAuth).mockRejectedValueOnce(
      new Error('raw private error'),
    );
    await page.api.cancel();
    expect(page.api.error).toBe('Sign-in could not be cancelled. Try again.');
    expect(page.api.answer).toBe('');
  });
});
