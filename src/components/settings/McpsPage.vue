<template>
  <section
    class="mcps-page"
    aria-label="MCPs"
  >
    <h1>MCPs</h1>
    <div
      v-if="store.snapshot.value?.errors.mcp"
      class="feedback"
      role="alert"
    >
      <span>MCP servers could not be read.</span
      ><UiButton
        label="Retry"
        :tooltip="false"
        @click="store.refresh"
      />
    </div>
    <div
      v-for="server in store.snapshot.value?.servers ?? []"
      :key="server.id"
      class="server"
      :aria-busy="operation(server.id)?.pending || undefined"
    >
      <div class="row">
        <UiCheckbox
          :id="`${instanceId}-${server.id}`"
          label=""
          :aria-label="`Enable ${server.name}`"
          :tooltip="false"
          :model-value="pendingEnabled[server.id] ?? server.enabled"
          :disabled="blocked(server.id)"
          @update:model-value="
            (enabled) =>
              run(server.id, {
                kind: 'setMcpEnabled',
                server: server.id,
                enabled,
              })
          "
        />
        <label
          :for="`${instanceId}-${server.id}`"
          class="identity"
          ><strong>{{ server.name }}</strong
          ><span
            >{{
              server.transport === 'http'
                ? 'HTTP'
                : server.transport === 'stdio'
                  ? 'stdio'
                  : 'Unknown transport'
            }}
            · {{ status(server) }}</span
          ></label
        >
        <div class="actions">
          <UiButton
            v-if="server.auth === 'oauth' && confirmation !== server.id"
            :label="
              server.status === 'stored'
                ? 'Sign Out'
                : server.status === 'unknown'
                  ? 'Check State'
                  : 'Sign In'
            "
            :tooltip="false"
            :disabled="blocked(server.id)"
            @click="() => authenticate(server)"
          />
          <UiButton
            v-if="server.auth === 'provider'"
            label="Manage Account"
            :tooltip="false"
            :disabled="Boolean(store.snapshot.value?.errors.mcp)"
            @click="() => emit('open-provider', server.provider)"
          />
        </div>
      </div>
      <div
        v-if="confirmation === server.id"
        class="confirmation"
        role="group"
        aria-label="Confirm Sign Out"
      >
        <span>Sign out?</span>
        <div class="actions">
          <UiButton
            label="Yes"
            :tooltip="false"
            :disabled="blocked(server.id)"
            @click="() => signOut(server.id)"
          /><UiButton
            label="No"
            :tooltip="false"
            :disabled="operation(server.id)?.pending"
            @click="close"
          />
        </div>
      </div>
      <AuthInteraction
        v-if="store.auth.value?.key === `mcp:${server.id}`"
        :store="store"
      />
      <div
        v-if="operation(server.id)?.error"
        class="feedback"
        role="alert"
      >
        <span>{{ operation(server.id)?.error }}</span
        ><UiButton
          :label="operation(server.id)?.uncertain ? 'Check State' : 'Retry'"
          :tooltip="false"
          :disabled="
            operation(server.id)?.pending ||
            Boolean(store.snapshot.value?.errors.mcp)
          "
          @click="() => recover(server.id)"
        />
      </div>
    </div>
    <p
      v-if="
        store.snapshot.value &&
        !store.snapshot.value.servers.length &&
        !store.snapshot.value.errors.mcp
      "
      class="muted"
    >
      No MCP servers.
    </p>
  </section>
</template>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, useId, watch } from 'vue';

import type { AgentSettingsStore } from '../../composables/useAgentSettings';
import type { SettingsMutation } from '../../lib/agent-settings/service';
import type { SettingsServer } from '../../lib/agent-settings/types';
import UiButton from '../ui/UiButton.vue';
import UiCheckbox from '../ui/UiCheckbox.vue';

import AuthInteraction from './AuthInteraction.vue';

const props = defineProps<{ store: AgentSettingsStore }>();
const emit = defineEmits<{ 'open-provider': [provider?: string] }>();
const instanceId = useId();
const confirmation = ref<string | null>(null);
const pendingEnabled = ref<Record<string, boolean>>({});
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
    confirmation.value = null;
    pendingEnabled.value = {};
    retries.clear();
  },
  { flush: 'sync' },
);
onBeforeUnmount(() => {
  mounted = false;
  generation++;
  retries.clear();
});
const operation = (
  id: string,
): AgentSettingsStore['operations'][string] | undefined =>
  props.store.operations[`mcp:${id}`];
const blocked = (id: string): boolean =>
  Boolean(
    !mounted ||
    props.store.error.value ||
    props.store.snapshot.value?.errors.mcp ||
    operation(id)?.pending ||
    operation(id)?.uncertain ||
    props.store.auth.value,
  );
function status(server: SettingsServer): string {
  if (server.auth === 'provider')
    return `${props.store.snapshot.value?.providers.find((provider) => provider.id === server.provider)?.name ?? 'Provider'} account`;
  if (server.auth === 'external') return 'External';
  if (server.auth === 'none') return 'No sign-in';
  if (server.auth === 'unsupported') return 'Sign-in unavailable';
  return server.status === 'stored'
    ? 'Account'
    : server.status === 'unknown'
      ? 'Unknown'
      : 'Not signed in';
}
async function run(id: string, request: SettingsMutation): Promise<boolean> {
  if (blocked(id)) return false;
  const epoch = generation;
  const store = props.store;
  retries.set(id, request);
  if (request.kind === 'setMcpEnabled')
    pendingEnabled.value[id] = request.enabled;
  try {
    const success = await store.mutate(`mcp:${id}`, request);
    return mounted && epoch === generation && success;
  } finally {
    if (mounted && epoch === generation) delete pendingEnabled.value[id];
  }
}
function authenticate(server: SettingsServer): void {
  if (blocked(server.id)) return;
  if (server.status === 'unknown') {
    void props.store.refresh();
    return;
  }
  if (server.status === 'stored') {
    origin =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    confirmation.value = server.id;
  } else void run(server.id, { kind: 'mcpLogin', server: server.id });
}
function close(): void {
  generation++;
  confirmation.value = null;
  void nextTick(() => {
    if (origin?.isConnected) origin.focus();
  });
}
function dismiss(): boolean {
  if (!confirmation.value || operation(confirmation.value)?.pending)
    return false;
  close();
  return true;
}
async function signOut(id: string): Promise<void> {
  if (await run(id, { kind: 'mcpLogout', server: id })) close();
}
async function recover(id: string): Promise<void> {
  if (operation(id)?.uncertain) await props.store.refresh();
  else {
    const request = retries.get(id);
    if (request && (await run(id, request)) && request.kind === 'mcpLogout')
      close();
  }
}
defineExpose({ dismiss });
</script>

<style scoped>
.mcps-page {
  font-size: var(--text-sm);
}

h1 {
  margin: 0 0 16px;
  font-size: var(--text-lg);
  font-weight: 600;
}

.server {
  padding: 3px 0;
}

.row,
.actions,
.feedback {
  display: flex;
  align-items: center;
  gap: 12px;
}

.row {
  min-height: var(--control-sm);
}

.identity {
  display: flex;
  flex: 1;
  align-items: baseline;
  min-width: 0;
  gap: 10px;
}

strong {
  flex-shrink: 0;
  max-width: 100%;
  overflow: hidden;
  font-weight: 500;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.identity span {
  min-width: 0;
  overflow: hidden;
  color: var(--muted);
  font-size: var(--text-xs);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.actions {
  flex: none;
  gap: 6px;
}

.actions :deep(.ui-button) {
  height: 22px;
}

.confirmation {
  display: grid;
  margin-top: 12px;
  gap: 8px;
}

.feedback {
  flex-wrap: wrap;
  margin-top: 8px;
  color: var(--danger);
}

.muted {
  color: var(--muted);
}
</style>
