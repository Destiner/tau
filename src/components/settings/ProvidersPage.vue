<template>
  <section
    ref="root"
    class="providers-page"
    aria-label="Providers"
  >
    <h1>Providers</h1>
    <div
      v-if="store.snapshot.value?.errors.providers"
      class="feedback"
      role="alert"
    >
      <span>Provider connections could not be read.</span>
      <UiButton
        label="Retry"
        :tooltip="false"
        @click="store.refresh"
      />
    </div>
    <template
      v-for="group in groups"
      :key="group.title"
    >
      <h2 v-if="group.title">{{ group.title }}</h2>
      <div
        v-for="provider in group.providers"
        :key="provider.id"
        class="provider-group"
        :data-provider-id="provider.id"
      >
        <div
          class="provider-row"
          :aria-busy="operation(provider.id)?.pending || undefined"
        >
          <span class="provider-name">{{ provider.name }}</span>
          <div class="actions row-actions">
            <template
              v-if="
                provider.status === 'none' ||
                provider.status === 'external' ||
                provider.status === 'unknown'
              "
            >
              <UiButton
                v-for="method in provider.methods.filter(
                  (method) =>
                    provider.status !== 'external' || method.kind === 'apiKey',
                )"
                :key="method.id"
                :label="method.kind === 'apiKey' ? 'Use API Key' : method.label"
                :tooltip="false"
                :disabled="blocked(provider.id)"
                @click="() => connect(provider.id, method.id, method.kind)"
              />
            </template>
            <UiButton
              v-else-if="
                provider.status === 'apiKey' || provider.status === 'oauth'
              "
              :label="
                provider.status === 'oauth' ? 'Sign Out' : 'Remove API Key'
              "
              :tooltip="false"
              :disabled="blocked(provider.id)"
              @click="() => askRemoval(provider.id)"
            />
          </div>
        </div>
        <div
          v-if="confirmation === provider.id"
          class="provider-detail inline-confirmation"
          role="group"
          aria-label="Confirm Removal"
        >
          <span>{{
            provider.status === 'oauth' ? 'Sign out?' : 'Remove API key?'
          }}</span>
          <div class="actions">
            <UiButton
              label="Yes"
              :tooltip="false"
              :disabled="blocked(provider.id)"
              @click="() => remove(provider.id)"
            />
            <UiButton
              label="No"
              :tooltip="false"
              :disabled="operation(provider.id)?.pending"
              @click="close"
            />
          </div>
        </div>
        <form
          v-if="keyProvider === provider.id"
          class="provider-detail key-form"
          @submit.prevent="saveKey"
        >
          <label :for="keyInputId">API Key</label>
          <UiInput
            :id="keyInputId"
            v-model="keyDraft"
            type="password"
            autocomplete="off"
            :spellcheck="false"
            :disabled="operation(provider.id)?.pending"
          />
          <div class="actions">
            <UiButton
              label="Save"
              :tooltip="false"
              variant="primary"
              type="submit"
              :disabled="blocked(provider.id) || !keyDraft.trim()"
            />
            <UiButton
              label="Cancel"
              :tooltip="false"
              variant="ghost"
              :disabled="operation(provider.id)?.pending"
              @click="close"
            />
          </div>
        </form>
        <AuthInteraction
          v-if="store.auth.value?.key === `provider:${provider.id}`"
          :store="store"
        />
        <div
          v-if="operation(provider.id)?.error"
          class="feedback"
          role="alert"
        >
          <span>{{ operation(provider.id)?.error }}</span>
          <UiButton
            :label="operation(provider.id)?.uncertain ? 'Refresh' : 'Retry'"
            :tooltip="false"
            :disabled="
              operation(provider.id)?.pending ||
              Boolean(store.snapshot.value?.errors.providers)
            "
            @click="() => recover(provider.id)"
          />
        </div>
      </div>
    </template>
    <p
      v-if="
        store.snapshot.value &&
        !store.snapshot.value.providers.length &&
        !store.snapshot.value.errors.providers
      "
      class="muted"
    >
      No providers.
    </p>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, useId, watch } from 'vue';

import type { AgentSettingsStore } from '../../composables/useAgentSettings';
import type { SettingsMutation } from '../../lib/agent-settings/service';
import type { SettingsProvider } from '../../lib/agent-settings/types';
import UiButton from '../ui/UiButton.vue';
import UiInput from '../ui/UiInput.vue';

import AuthInteraction from './AuthInteraction.vue';

const props = defineProps<{ store: AgentSettingsStore }>();
const root = ref<HTMLElement>();
const keyInputId = useId();
const keyProvider = ref<string | null>(null);
const keyMethod = ref('');
const keyDraft = ref('');
const confirmation = ref<string | null>(null);
const retries = new Map<string, SettingsMutation>();
let origin: HTMLElement | null = null;
let mounted = true;
let generation = 0;
watch(
  [
    (): AgentSettingsStore => props.store,
    (): string | undefined => props.store.snapshot.value?.targetId,
  ],
  () => {
    generation++;
    keyDraft.value = '';
    keyProvider.value = null;
    keyMethod.value = '';
    confirmation.value = null;
    retries.clear();
  },
  { flush: 'sync' },
);
const groups = computed(() => {
  const configured: SettingsProvider[] = [];
  const others: SettingsProvider[] = [];
  for (const provider of props.store.snapshot.value?.providers ?? []) {
    if (provider.status === 'unknown' || provider.status === 'none')
      others.push(provider);
    else configured.push(provider);
  }
  return [
    { title: 'Configured', providers: configured },
    { title: configured.length ? 'Other Providers' : '', providers: others },
  ].filter((group) => group.providers.length);
});
const operation = (
  id: string,
): AgentSettingsStore['operations'][string] | undefined =>
  props.store.operations[`provider:${id}`];
const blocked = (id: string): boolean =>
  Boolean(
    !mounted ||
    props.store.error.value ||
    props.store.snapshot.value?.errors.providers ||
    operation(id)?.pending ||
    operation(id)?.uncertain ||
    (keyProvider.value && keyProvider.value !== id) ||
    (confirmation.value && confirmation.value !== id) ||
    props.store.auth.value,
  );
function remember(): void {
  origin =
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
}
function close(): void {
  generation++;
  keyDraft.value = '';
  keyProvider.value = null;
  keyMethod.value = '';
  confirmation.value = null;
  void nextTick(() => {
    if (origin?.isConnected) origin.focus();
  });
}
function dismiss(): boolean {
  if (
    (keyProvider.value && !operation(keyProvider.value)?.pending) ||
    (confirmation.value && !operation(confirmation.value)?.pending)
  ) {
    close();
    return true;
  }
  return false;
}
async function run(id: string, request: SettingsMutation): Promise<boolean> {
  if (blocked(id)) return false;
  const epoch = generation;
  const store = props.store;
  // Credentials remain only in the private field, never in retry descriptors.
  retries.set(
    id,
    request.kind === 'providerLogin'
      ? {
          kind: 'providerLogin',
          provider: request.provider,
          method: request.method,
        }
      : request,
  );
  const success = await store.mutate(`provider:${id}`, request);
  if (!mounted || epoch !== generation || !success) return false;
  // Moving between sections replaces the focused control. Don't steal focus
  // if the user has already moved elsewhere during sign-in.
  if (
    root.value &&
    (document.activeElement === document.body ||
      document.activeElement === root.value.closest('[role="dialog"]'))
  )
    focusProvider(id);
  return true;
}
function connect(id: string, method: string, kind: 'apiKey' | 'oauth'): void {
  if (blocked(id)) return;
  remember();
  generation++;
  keyDraft.value = '';
  confirmation.value = null;
  keyProvider.value = null;
  if (kind === 'apiKey') {
    keyProvider.value = id;
    keyMethod.value = method;
    void nextTick(() =>
      root.value?.querySelector<HTMLInputElement>('input')?.focus(),
    );
  } else void run(id, { kind: 'providerLogin', provider: id, method });
}
function askRemoval(id: string): void {
  if (blocked(id)) return;
  const provider = props.store.snapshot.value?.providers.find(
    (item) => item.id === id,
  );
  if (
    !provider ||
    (provider.status !== 'apiKey' && provider.status !== 'oauth')
  )
    return;
  remember();
  close();
  confirmation.value = id;
}
async function remove(id: string): Promise<void> {
  if (await run(id, { kind: 'providerLogout', provider: id })) close();
}
async function saveKey(): Promise<void> {
  const id = keyProvider.value;
  if (!id || blocked(id) || !keyDraft.value.trim()) return;
  if (
    await run(id, {
      kind: 'providerLogin',
      provider: id,
      method: keyMethod.value,
      value: keyDraft.value,
    })
  )
    close();
}
async function recover(id: string): Promise<void> {
  if (operation(id)?.uncertain) await props.store.refresh();
  else if (keyProvider.value === id) await saveKey();
  else {
    const request = retries.get(id);
    if (
      request?.kind === 'providerLogin' &&
      props.store.snapshot.value?.providers
        .find((provider) => provider.id === id)
        ?.methods.some(
          (method) => method.id === request.method && method.kind === 'apiKey',
        )
    ) {
      connect(id, request.method, 'apiKey');
    } else if (request && (await run(id, request))) close();
  }
}
function focusProvider(id?: string): void {
  if (!id) return;
  void nextTick(() =>
    root.value
      ?.querySelector<HTMLElement>(
        `[data-provider-id="${CSS.escape(id)}"] button`,
      )
      ?.focus(),
  );
}
defineExpose({
  dismiss,
  hasUnsaved: () => Boolean(keyDraft.value),
  focusProvider,
});
onBeforeUnmount(() => {
  mounted = false;
  generation++;
  keyDraft.value = '';
  retries.clear();
});
</script>

<style scoped>
.providers-page {
  font-size: var(--text-sm);
  line-height: var(--leading-ui);
}

h1 {
  margin: 0 0 13px;
  font-size: var(--text-lg);
  font-weight: 600;
}

h2 {
  margin: 18px 0 3px;
  color: var(--muted);
  font-size: var(--text-xs);
  font-weight: 600;
}

h1 + h2 {
  margin-top: 0;
}

.provider-row {
  display: flex;
  align-items: center;
  min-height: 34px;
  padding: 3px 0;
  gap: 12px;
}

.provider-name {
  min-width: 0;
  overflow: hidden;
  font-weight: 500;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.row-actions {
  flex-shrink: 0;
  max-width: 100%;
  margin-left: auto;
}

@media (width <= 660px) {
  .provider-row {
    flex-wrap: wrap;
    gap: 6px;
  }
}

.provider-detail {
  display: grid;
  padding: 4px 0 16px;
  gap: 10px;
}

.actions,
.feedback {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.key-form {
  width: 100%;
  max-width: 400px;
}

.feedback {
  margin: 8px 0;
  color: var(--danger);
}

.muted {
  color: var(--muted);
}
</style>
