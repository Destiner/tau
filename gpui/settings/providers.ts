import { shallowRef, type Ref } from '@vue/reactivity';

import type { useAgentSettings } from '../../src/composables/useAgentSettings';
import type {
  SettingsInteraction,
  SettingsProvider,
} from '../../src/lib/agent-settings/types';
import { watch } from '../../src/lib/observation';
import type { SettingsAction } from '../settings';

interface ProviderForm {
  provider: string;
  kind: 'key' | 'working' | SettingsInteraction['kind'];
  token: string;
  label: string;
  browser: boolean;
  options: string[];
  busy: boolean;
  error: string;
}

// Pi can include links in informational notices preceding an input prompt.
// Only the private settings operation may hold or open the sign-in URL.
function displayLabel(text: string, fallback: string): string {
  return /https?:\/\//i.test(text) ? fallback : text;
}

function createProviderForms(
  store: ReturnType<typeof useAgentSettings>,
  refresh: () => Promise<void>,
): {
  form: Readonly<Ref<ProviderForm | null>>;
  clear(): void;
  start(
    provider: string,
    method: SettingsProvider['methods'][number],
  ): Promise<void>;
  dispatch(action: SettingsAction): Promise<void>;
  stop(): void;
} {
  const form = shallowRef<ProviderForm | null>(null);
  type Flow = {
    provider: string;
    method: SettingsProvider['methods'][number];
    operation?: string;
    prompt?: string;
  };
  let flow: Flow | null = null;

  function clear(): void {
    flow = null;
    form.value = null;
  }

  function show(
    current: Flow,
    kind: ProviderForm['kind'],
    label: string,
    error = '',
  ): void {
    form.value = {
      provider: current.provider,
      token: crypto.randomUUID(),
      kind,
      label,
      busy: kind === 'working' && !current.operation,
      browser: false,
      options: [],
      error,
    };
  }

  const stop = watch(
    store.auth,
    (auth) => {
      if (!flow || !auth || auth.key !== 'provider:' + flow.provider) return;
      const { state, operationId } = auth;
      if (state.state !== 'waiting' && state.state !== 'working') return;
      const prompt = state.interaction;
      // Repeated polls of a waiting prompt must not reset the native editor.
      if (flow.operation === operationId && flow.prompt === prompt?.id) return;
      flow.operation = operationId;
      flow.prompt = prompt?.id;
      show(
        flow,
        prompt?.kind ?? 'working',
        prompt
          ? displayLabel(prompt.label, 'Continue Sign In')
          : 'Waiting for authorization…',
      );
      if (prompt && form.value) {
        form.value = {
          ...form.value,
          browser: !!prompt.url,
          options:
            prompt.options?.map(({ label }, i) =>
              displayLabel(label, 'Option ' + (i + 1)),
            ) ?? [],
        };
      }
    },
    { flush: 'sync' },
  );

  async function login(current: Flow, value?: string): Promise<void> {
    const { provider, method } = current;
    current.operation = undefined;
    current.prompt = undefined;
    show(
      current,
      'working',
      method.kind === 'apiKey' ? 'Saving API key…' : 'Signing in…',
    );
    const key = 'provider:' + provider;
    const ok = await store.mutate(key, {
      kind: 'providerLogin',
      provider,
      method: method.id,
      ...(value === undefined ? {} : { value }),
    });
    if (current !== flow) return;
    const operation = store.operations[key];
    if (
      !ok &&
      method.kind === 'apiKey' &&
      !operation?.uncertain &&
      operation?.error
    ) {
      show(current, 'key', 'API Key', operation.error);
    } else {
      clear();
      if (operation?.uncertain) await refresh();
    }
  }

  async function start(
    provider: string,
    method: Flow['method'],
  ): Promise<void> {
    if (flow) return;
    flow = { provider, method };
    if (method.kind === 'apiKey') show(flow, 'key', 'API Key');
    else await login(flow);
  }

  async function dispatch(action: SettingsAction): Promise<void> {
    const step = form.value;
    const current = flow;
    if (
      !current ||
      !step ||
      step.busy ||
      action.formToken !== step.token ||
      action.id !== step.provider
    )
      return;
    const { verb, value } = action;
    if (verb === 'provider-cancel') {
      if (step.kind === 'key') clear();
      else if (current.operation) {
        form.value = { ...step, busy: true };
        await store.cancelAuth();
        if (current === flow) clear();
      }
      return;
    }
    if (step.kind === 'key') {
      if (verb === 'provider-submit' && value?.trim())
        await login(current, value.trim());
      return;
    }
    const auth = store.auth.value;
    if (
      !auth ||
      auth.operationId !== current.operation ||
      auth.state.state !== 'waiting'
    )
      return;
    const prompt = auth.state.interaction;
    if (!prompt || current.prompt !== prompt.id) return;
    if (verb === 'provider-browser' && step.browser) {
      const opening = { ...step, busy: true, error: '' };
      form.value = opening;
      let error = '';
      try {
        await store.openAuth(prompt.id);
      } catch {
        error = 'The browser could not be opened. Try again or cancel sign-in.';
      }
      if (form.value === opening) form.value = { ...step, error };
      return;
    }
    if (verb !== 'provider-submit' || !value?.trim()) return;
    const answer =
      prompt.kind === 'select' && /^(?:[1-9][0-9]?|0)$/.test(value)
        ? prompt.options?.[Number(value)]?.value
        : prompt.kind === 'input'
          ? value
          : undefined;
    if (answer === undefined) return;
    form.value = { ...step, busy: true, error: '' };
    try {
      await store.replyAuth(prompt.id, answer);
    } catch {
      if (flow === current && form.value) {
        form.value = {
          ...form.value,
          error:
            'Could not send your answer. Checking the current sign-in step.',
        };
      }
    }
  }
  return { form, clear, start, dispatch, stop };
}

export { createProviderForms, type ProviderForm };
