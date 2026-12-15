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
        :disabled="affected.length > 0"
      />
      <UiButton
        label="Update All"
        :tooltip="false"
        :disabled="
          unavailable || updatingAll || !eligible.length || affected.length > 0
        "
        @click="askUpdateAll"
      />
    </div>
    <div
      v-if="affected.length"
      class="inline-confirmation"
      role="group"
      :aria-label="confirmation ? 'Confirm Removal' : 'Confirm Update'"
    >
      <strong>{{
        confirmation
          ? 'Remove this source?'
          : affected.length === 1
            ? 'Update this source?'
            : 'Update these sources?'
      }}</strong>
      <div
        v-for="item in affected"
        :key="item.id"
      >
        <div class="path">{{ item.source }}</div>
        <span
          v-if="item.extensions.length"
          class="muted"
          >{{
            packageRows(item)
              .map((row) => row.name)
              .join(', ')
          }}</span
        >
      </div>
      <p v-if="confirmation">
        Remove this package and its extensions from configuration? Local source
        files are never deleted.
      </p>
      <p v-else>Updating packages may execute third-party code.</p>
      <div class="actions">
        <UiButton
          v-if="confirmation"
          label="Remove"
          :tooltip="false"
          variant="primary"
          :disabled="blocked(confirmation.id)"
          @click="remove"
        />
        <UiButton
          v-else
          label="Update"
          :tooltip="false"
          variant="primary"
          @click="confirmUpdate"
        />
        <UiButton
          label="Cancel"
          :tooltip="false"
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
    <div
      class="package-list settings-list"
      :inert="affected.length > 0"
    >
      <CollapsibleRoot
        v-for="{ item, extension, key, name, summary, error } in filtered"
        :key="key"
        v-model:open="expanded[key]"
        class="package"
        :aria-busy="operation(item.id)?.pending || undefined"
      >
        <div class="package-header settings-row interactive">
          <UiCheckbox
            v-if="extension"
            label=""
            :aria-label="`Enable ${name} from ${summary}`"
            :tooltip="false"
            :model-value="
              pendingExtensions[item.id]?.[extension.id] ?? extension.enabled
            "
            :disabled="blocked(item.id)"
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
          <CollapsibleTrigger as-child>
            <UiButton
              variant="plain"
              class="package-disclosure"
              :label="name"
              :aria-label="`${name} from ${summary}`"
              :tooltip="false"
            >
              <template #caption>
                <span class="caption">
                  <strong>{{ name }}</strong>
                  <span class="muted">{{ summary }}</span>
                </span>
                <UiIcon
                  class="package-chevron"
                  :name="expanded[key] ? 'chevron-down' : 'chevron-right'"
                />
              </template>
            </UiButton>
          </CollapsibleTrigger>
        </div>
        <CollapsibleContent class="package-details">
          <dl>
            <dt>Source</dt>
            <dd class="path">{{ item.source }}</dd>
            <template v-if="extension">
              <dt>Extension</dt>
              <dd class="path">{{ extension.name }}</dd>
            </template>
          </dl>
          <div
            v-if="!isStandalone(item)"
            class="actions"
          >
            <span
              v-if="item.extensions.length > 1"
              class="muted"
              >Shared by {{ item.extensions.length }} extensions</span
            >
            <UiButton
              v-if="canUpdate(item)"
              label="Update Source"
              :tooltip="false"
              :disabled="blocked(item.id) || updatingAll"
              @click="() => askUpdate([item])"
            />
            <UiButton
              label="Remove Source"
              :tooltip="false"
              :disabled="blocked(item.id) || updatingAll"
              @click="() => askRemoval(item)"
            />
          </div>
        </CollapsibleContent>
        <div
          v-if="error"
          class="feedback"
          role="alert"
        >
          <span>{{ error }}</span>
          <UiButton
            :label="operation(item.id)?.uncertain ? 'Refresh' : 'Retry'"
            :tooltip="false"
            :disabled="operation(item.id)?.pending || unavailable"
            @click="() => recover(item.id)"
          />
        </div>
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
import packageRows from '../../lib/agent-settings/package-rows';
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
const confirmation = ref<SettingsPackage | null>(null);
const updateConfirmation = ref<SettingsPackage[] | null>(null);
const affected = computed(() =>
  confirmation.value ? [confirmation.value] : (updateConfirmation.value ?? []),
);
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
    expanded.value = {};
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
const filtered = computed(() => {
  const term = query.value.trim().toLowerCase();
  return (props.store.snapshot.value?.packages ?? []).flatMap((item) => {
    const rows = packageRows(item);
    const request = retries.get(item.id);
    const failedRow =
      request?.kind === 'setExtension'
        ? rows.find((row) => row.extension?.id === request.extension)
        : undefined;
    return rows.flatMap((row) => {
      const error =
        row === (failedRow ?? rows[0]) ? operation(item.id)?.error : undefined;
      const search = [
        item.source,
        item.name,
        row.name,
        row.summary,
        row.extension?.name,
      ].join(' ');
      return error || search.toLowerCase().includes(term)
        ? [{ ...row, error }]
        : [];
    });
  });
});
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
    return success;
  } finally {
    if (mounted && epoch === generation) delete pendingExtensions.value[id];
  }
}
function askRemoval(item: SettingsPackage): void {
  if (
    affected.value.length ||
    updatingAll.value ||
    blocked(item.id) ||
    isStandalone(item)
  )
    return;
  confirmation.value = item;
  focusConfirmation();
}
function focusConfirmation(): void {
  origin =
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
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
    affected.value.length ||
    unavailable.value
  )
    return;
  const candidates = items.filter(
    (item) => canUpdate(item) && !blocked(item.id),
  );
  if (!candidates.length) return;
  updateConfirmation.value = candidates.map((item) => ({ ...item }));
  focusConfirmation();
}
function close(): void {
  confirmation.value = null;
  updateConfirmation.value = null;
  void nextTick(() => {
    if (origin?.isConnected && !origin.matches(':disabled')) origin.focus();
    else root.value?.querySelector<HTMLInputElement>('input')?.focus();
  });
}
function dismiss(): boolean {
  if (!affected.value.length) return false;
  close();
  return true;
}
async function remove(): Promise<void> {
  const item = confirmation.value;
  if (!item) return;
  close();
  await run(item.id, { kind: 'removePackage', package: item.id });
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
async function updateAll(confirmedIds: string[]): Promise<void> {
  if (!mounted || updatingAll.value || confirmation.value || unavailable.value)
    return;
  const epoch = generation;
  updatingAll.value = true;
  try {
    // Each package owns its result, so retries cannot replay completed updates.
    for (const id of confirmedIds) {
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
    if (request?.kind === 'setExtension') await run(id, request);
    else {
      const item = props.store.snapshot.value?.packages.find(
        (candidate) => candidate.id === id,
      );
      if (!item) return;
      if (request?.kind === 'updatePackages') askUpdate([item]);
      else if (request?.kind === 'removePackage') askRemoval(item);
    }
  }
}
defineExpose({ dismiss });
</script>

<style scoped>
.packages-page {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  font-size: var(--text-sm);
  line-height: var(--leading-ui);
  overflow-wrap: anywhere;
  gap: 12px;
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

.package-list {
  overflow-anchor: none;
}

strong {
  font-weight: 500;
}

.muted,
dt {
  color: var(--muted);
  font-size: var(--text-xs);
}

.package-disclosure {
  display: flex;
  flex: 1;
  align-items: center;
  align-self: stretch;
  min-width: 0;
  padding: 0;
  background: transparent;
  color: var(--text);
  text-align: left;
  gap: 12px;
  overflow-wrap: anywhere;
}

.caption {
  display: flex;
  flex: 1;
  flex-wrap: wrap;
  align-items: baseline;
  min-width: 0;
  column-gap: 12px;
}

.caption .muted {
  margin-left: auto;
}

.package-disclosure:focus-visible {
  outline: 1px solid var(--accent);
  outline-offset: 2px;
}

.package-chevron {
  flex: none;
  width: 12px;
  height: 12px;
  opacity: 0;
  color: var(--muted);
}

.package-header:hover .package-chevron {
  opacity: 1;
}

.package-details {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  margin-inline: var(--row-inset);
  padding-block: 8px;
  gap: 6px;
  font-size: var(--text-xs);
}

.package-header:has(.ui-checkbox) + .package-details {
  padding-left: calc(var(--checkbox-size) + var(--row-gap));
}

.package-details[data-state='closed'] {
  display: none;
}

dl {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 3px 12px;
}

p,
dl,
dd {
  margin: 0;
}

.path {
  font-family: ui-monospace, monospace;
  /* stylelint-disable-next-line property-no-vendor-prefix -- WKWebView needs the prefix before Safari 17.4 */
  -webkit-user-select: text;
  user-select: text;
}

.actions {
  flex-wrap: wrap;
}

.package-details .actions {
  justify-content: flex-end;
}

.actions .muted {
  margin-right: auto;
}

.inline-confirmation {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  gap: 8px;
  background: var(--panel);
}

.feedback {
  flex-wrap: wrap;
  color: var(--danger);
}

.package .feedback {
  margin: 0 var(--row-inset) 8px;
}

@media (width <= 660px) {
  .caption {
    flex-direction: column;
    align-items: stretch;
    gap: 1px;
  }

  .caption .muted {
    margin-left: 0;
  }
}
</style>
