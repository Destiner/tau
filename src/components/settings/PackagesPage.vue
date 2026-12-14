<template>
  <section
    ref="root"
    class="packages-page"
    aria-label="Packages"
  >
    <h1>Packages</h1>
    <div class="toolbar">
      <UiInput
        v-model="query"
        type="search"
        aria-label="Search Packages"
        placeholder="Search packages"
      />
      <UiButton
        label="Update All"
        :tooltip="false"
        :disabled="
          unavailable ||
          updatingAll ||
          !eligible.length ||
          Boolean(confirmation || updateConfirmation)
        "
        @click="askUpdateAll"
      />
    </div>
    <div
      v-if="updateConfirmation"
      class="inline-confirmation"
      role="group"
      aria-label="Confirm Update"
    >
      <p>
        Updating packages may execute third-party code. Update these packages?
      </p>
      <ul>
        <li
          v-for="item in updateConfirmation"
          :key="item.id"
        >
          {{ item.name }} ({{ item.source }})
        </li>
      </ul>
      <div class="actions">
        <UiButton
          label="Yes"
          :tooltip="false"
          variant="primary"
          @click="confirmUpdate"
        />
        <UiButton
          label="No"
          :tooltip="false"
          variant="ghost"
          @click="close"
        />
      </div>
    </div>
    <div
      v-if="unavailable"
      class="feedback"
      role="alert"
    >
      <span>Packages could not be read.</span
      ><UiButton
        label="Retry"
        :tooltip="false"
        @click="store.refresh"
      />
    </div>
    <div class="package-list">
      <CollapsibleRoot
        v-for="item in filtered"
        :key="item.id"
        v-model:open="expanded[item.id]"
        class="package"
        :aria-busy="operation(item.id)?.pending || undefined"
      >
        <div class="package-header">
          <CollapsibleTrigger as-child
            ><UiButton
              :label="item.name"
              :tooltip="false"
              variant="plain"
              class="package-disclosure"
              ><template #caption
                ><strong>{{ item.name }}</strong
                ><UiIcon
                  :name="expanded[item.id] ? 'chevron-down' : 'chevron-right'"
                  class="package-chevron" /></template></UiButton
          ></CollapsibleTrigger>
        </div>
        <CollapsibleContent class="package-details">
          <div class="detail-summary">
            <p class="muted">
              {{ item.source }} ·
              {{
                !item.installed
                  ? 'Missing'
                  : item.kind === 'local'
                    ? 'Local'
                    : (item.version ?? 'Unknown version')
              }}{{ item.pinned ? ' · Pinned' : '' }}
            </p>
            <div
              v-if="!isStandalone(item)"
              class="actions"
            >
              <UiButton
                v-if="canUpdate(item)"
                label="Update"
                :tooltip="false"
                :disabled="
                  blocked(item.id) ||
                  Boolean(confirmation || updateConfirmation) ||
                  updatingAll
                "
                @click="() => askUpdate([item])"
              /><UiButton
                label="Remove"
                :tooltip="false"
                variant="ghost"
                :disabled="blocked(item.id) || confirmation === item.id"
                @click="() => askRemoval(item.id)"
              />
            </div>
          </div>
          <div
            v-if="confirmation === item.id"
            class="inline-confirmation"
            role="group"
            aria-label="Confirm Removal"
          >
            <p>
              Remove this package and its extensions from configuration? Local
              source files are never deleted.
            </p>
            <div class="actions">
              <UiButton
                label="Yes"
                :tooltip="false"
                variant="primary"
                :disabled="blocked(item.id)"
                @click="() => remove(item.id)"
              /><UiButton
                label="No"
                :tooltip="false"
                variant="ghost"
                :disabled="operation(item.id)?.pending"
                @click="close"
              />
            </div>
          </div>
          <div
            v-if="item.extensions.length"
            class="extensions"
          >
            <UiCheckbox
              v-for="extension in item.extensions"
              :key="extension.id"
              :label="extension.name"
              :aria-label="`${item.name}: ${extension.name}`"
              :tooltip="false"
              :model-value="
                pendingExtensions[item.id]?.[extension.id] ?? extension.enabled
              "
              :disabled="blocked(item.id) || confirmation === item.id"
              @update:model-value="
                (enabled) =>
                  run(item.id, {
                    kind: 'setExtension',
                    package: item.id,
                    extension: extension.id,
                    enabled,
                  })
              "
            />
          </div>
          <div
            v-if="operation(item.id)?.error"
            class="feedback"
            role="alert"
          >
            <span>{{ operation(item.id)?.error }}</span
            ><UiButton
              :label="operation(item.id)?.uncertain ? 'Check State' : 'Retry'"
              :tooltip="false"
              :disabled="operation(item.id)?.pending || unavailable"
              @click="() => recover(item.id)"
            />
          </div>
        </CollapsibleContent>
      </CollapsibleRoot>
    </div>
    <p
      v-if="store.snapshot.value && !filtered.length && !unavailable"
      class="muted"
    >
      {{ query ? 'No matching packages.' : 'No packages.' }}
    </p>
  </section>
</template>

<script setup lang="ts">
import {
  CollapsibleContent,
  CollapsibleRoot,
  CollapsibleTrigger,
} from 'reka-ui';
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';

import type { AgentSettingsStore } from '../../composables/useAgentSettings';
import type { SettingsMutation } from '../../lib/agent-settings/service';
import type { SettingsPackage } from '../../lib/agent-settings/types';
import UiButton from '../ui/UiButton.vue';
import UiCheckbox from '../ui/UiCheckbox.vue';
import UiIcon from '../ui/UiIcon.vue';
import UiInput from '../ui/UiInput.vue';

const props = defineProps<{ store: AgentSettingsStore }>();
const root = ref<HTMLElement>();
const query = ref('');
const expanded = ref<Record<string, boolean>>({});
const pendingExtensions = ref<Record<string, Record<string, boolean>>>({});
const confirmation = ref<string | null>(null);
const updateConfirmation = ref<SettingsPackage[] | null>(null);
const updatingAll = ref(false);
const retries = new Map<string, SettingsMutation>();
let origin: HTMLElement | null = null;
let generation = 0;
let mounted = true;
watch(
  [
    (): AgentSettingsStore => props.store,
    (): string | undefined => props.store.snapshot.value?.targetId,
  ],
  () => {
    generation++;
    confirmation.value = null;
    updateConfirmation.value = null;
    pendingExtensions.value = {};
    retries.clear();
  },
  { flush: 'sync' },
);
onBeforeUnmount(() => {
  mounted = false;
  generation++;
  retries.clear();
});
const unavailable = computed(() =>
  Boolean(props.store.snapshot.value?.errors.packages),
);
const operation = (
  id: string,
): AgentSettingsStore['operations'][string] | undefined =>
  props.store.operations[`package:${id}`];
const blocked = (id: string): boolean =>
  unavailable.value ||
  Boolean(props.store.error.value) ||
  Boolean(operation(id)?.pending || operation(id)?.uncertain);
const isStandalone = (item: SettingsPackage): boolean =>
  item.source === 'global:extensions' && item.kind === 'local';
const canUpdate = (item: SettingsPackage): boolean =>
  item.installed && !item.pinned && item.kind !== 'local';
const eligible = computed(() =>
  (props.store.snapshot.value?.packages ?? []).filter(
    (item) => canUpdate(item) && !blocked(item.id),
  ),
);
const filtered = computed(() =>
  (props.store.snapshot.value?.packages ?? []).filter(
    (item) =>
      operation(item.id)?.error ||
      `${item.name} ${item.source}`
        .toLowerCase()
        .includes(query.value.toLowerCase()),
  ),
);
async function run(id: string, request: SettingsMutation): Promise<boolean> {
  if (!mounted || blocked(id)) return false;
  const item = props.store.snapshot.value?.packages.find(
    (item) => item.id === id,
  );
  if (
    !item ||
    (request.kind === 'removePackage' && isStandalone(item)) ||
    (request.kind === 'updatePackages' && !canUpdate(item))
  )
    return false;
  const epoch = generation;
  const store = props.store;
  retries.set(id, request);
  if (request.kind === 'setExtension')
    pendingExtensions.value[id] = { [request.extension]: request.enabled };
  try {
    const success = await store.mutate(`package:${id}`, request);
    if (!mounted || epoch !== generation) return false;
    if (!success) expanded.value[id] = true;
    return success;
  } finally {
    if (mounted && epoch === generation) delete pendingExtensions.value[id];
  }
}
function askRemoval(id: string): void {
  if (updateConfirmation.value || updatingAll.value) return;
  origin =
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
  confirmation.value = id;
  void nextTick(() =>
    root.value
      ?.querySelector<HTMLElement>('.inline-confirmation button')
      ?.focus(),
  );
}
function askUpdateAll(): void {
  askUpdate(eligible.value);
}
function askUpdate(items: SettingsPackage[]): void {
  if (
    !mounted ||
    updatingAll.value ||
    confirmation.value ||
    updateConfirmation.value ||
    unavailable.value
  )
    return;
  const candidates = items.filter(
    (item) => canUpdate(item) && !blocked(item.id),
  );
  if (!candidates.length) return;
  origin =
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
  updateConfirmation.value = candidates.map((item) => ({ ...item }));
  void nextTick(() =>
    root.value
      ?.querySelector<HTMLElement>('[aria-label="Confirm Update"] button')
      ?.focus(),
  );
}
function close(): void {
  confirmation.value = null;
  updateConfirmation.value = null;
  void nextTick(() => {
    if (origin?.isConnected && !origin.matches(':disabled')) origin.focus();
    else root.value?.querySelector<HTMLElement>('.package-disclosure')?.focus();
  });
}
function dismiss(): boolean {
  if (
    !updateConfirmation.value &&
    (!confirmation.value || operation(confirmation.value)?.pending)
  )
    return false;
  close();
  return true;
}
async function remove(id: string): Promise<void> {
  if (await run(id, { kind: 'removePackage', package: id })) close();
}
async function confirmUpdate(): Promise<void> {
  const items = updateConfirmation.value;
  if (!items) return;
  const ids = items
    .filter((item) => {
      const current = props.store.snapshot.value?.packages.find(
        (candidate) => candidate.id === item.id,
      );
      return (
        current &&
        current.source === item.source &&
        current.name === item.name &&
        canUpdate(current) &&
        !blocked(current.id)
      );
    })
    .map((item) => item.id);
  close();
  await updateAll(ids);
}
async function updateAll(confirmedIds?: string[]): Promise<void> {
  if (!mounted || updatingAll.value || confirmation.value || unavailable.value)
    return;
  const epoch = generation;
  const ids = confirmedIds ?? eligible.value.map((item) => item.id);
  updatingAll.value = true;
  try {
    // Each package owns its result, so retries cannot replay completed updates.
    for (const id of ids) {
      // A closed owner must never submit the remaining batch to a new owner.
      if (!mounted || epoch !== generation) break;
      await run(id, { kind: 'updatePackages', packages: [id] });
    }
  } finally {
    updatingAll.value = false;
  }
}
async function recover(id: string): Promise<void> {
  if (operation(id)?.uncertain) await props.store.refresh();
  else {
    const request = retries.get(id);
    if (request?.kind === 'updatePackages') {
      const item = props.store.snapshot.value?.packages.find(
        (item) => item.id === id,
      );
      if (item) askUpdate([item]);
    } else if (
      request &&
      (await run(id, request)) &&
      request.kind === 'removePackage'
    )
      close();
  }
}
defineExpose({ dismiss });
</script>

<style scoped>
.packages-page {
  display: grid;
  gap: 12px;
  font-size: var(--text-sm);
}

h1 {
  margin: 0;
  font-size: var(--text-lg);
  font-weight: 600;
}

.toolbar,
.actions,
.feedback {
  display: flex;
  align-items: center;
  gap: 8px;
}

.toolbar :deep(.ui-input) {
  flex: 1;
  min-width: 80px;
  height: var(--control-md);
}

.toolbar :deep(.ui-button) {
  height: var(--control-md);
}

.package {
  padding: 3px 0;
}

strong {
  font-weight: 500;
}

.muted {
  color: var(--muted);
  font-size: var(--text-xs);
}

.package-header {
  display: flex;
  align-items: center;
  gap: 8px;
  border-radius: var(--radius-sm);
}

.package-header:hover,
.package-header:focus-within {
  background: var(--hover);
}

.package-disclosure {
  display: flex;
  flex: 1;
  align-items: center;
  justify-content: space-between;
  min-width: 0;
  min-height: var(--control-sm);
  padding: 0 8px;
  border: 0;
  background: transparent;
  color: var(--text);
  font: inherit;
  text-align: left;
  gap: 12px;
}

.package-disclosure strong {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.package-disclosure:focus-visible {
  outline: 1px solid var(--accent);
  outline-offset: -1px;
}

.package-chevron {
  flex: none;
  width: 12px;
  height: 12px;
  opacity: 0;
}

.package-header:hover .package-chevron,
.package-header:focus-within .package-chevron {
  opacity: 1;
}

.package-details {
  display: grid;
  margin: 0;
  gap: 8px;
}

.package-details[data-state='open'] {
  margin: 8px 8px 12px;
}

.package-details[data-state='closed'] {
  display: none;
}

.actions,
.extensions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.actions {
  justify-content: flex-end;
}

.detail-summary {
  display: flex;
  align-items: center;
  gap: 12px;
}

p {
  margin: 0;
  line-height: var(--leading-ui);
}

.detail-summary > p {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.detail-summary .actions {
  flex: none;
  flex-wrap: nowrap;
}

.inline-confirmation {
  display: grid;
  margin-top: 8px;
  padding: 12px;
  gap: 8px;
  background: var(--panel);
}

.feedback {
  flex-wrap: wrap;
  color: var(--danger);
}
</style>
