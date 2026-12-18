<template>
  <section
    class="models-page"
    aria-label="Models"
  >
    <h1>Models</h1>
    <p
      v-if="!store.snapshot.value"
      class="muted"
    >
      Loading models…
    </p>
    <div
      v-if="readError"
      class="save-error"
      role="alert"
    >
      <span
        >Models could not be read. Check the saved state before editing.</span
      >
      <UiButton
        label="Refresh"
        :tooltip="false"
        :disabled="busy"
        @click="checkState"
      />
    </div>
    <p
      v-if="duplicates"
      class="muted"
    >
      Remove duplicate shortlist entries in Pi before editing.
    </p>
    <div class="section-line">
      <div
        class="tabs"
        role="tablist"
        aria-label="Models"
      >
        <UiButton
          v-for="tab in tabs"
          :id="`${instanceId}-${tab}`"
          :key="tab"
          :label="tab"
          :tooltip="false"
          variant="ghost"
          role="tab"
          :aria-selected="activeTab === tab"
          :aria-controls="`${instanceId}-${tab}-panel`"
          :tabindex="activeTab === tab ? 0 : -1"
          @click="() => (activeTab = tab)"
          @keydown="(event: KeyboardEvent) => tabKey(event, tab)"
        />
      </div>
    </div>
    <section
      v-show="activeTab === 'Shortlist'"
      :id="`${instanceId}-Shortlist-panel`"
      role="tabpanel"
      :aria-labelledby="`${instanceId}-Shortlist`"
      tabindex="0"
    >
      <p
        v-if="store.snapshot.value && !draft.length"
        class="muted"
      >
        All available models.
      </p>
      <ol
        v-else
        class="shortlist settings-list"
      >
        <li
          v-for="({ id, name, provider, known }, index) in shortlist"
          :key="`${index}-${id}`"
          class="settings-row"
        >
          <span class="identity">
            <strong>{{ name }}</strong>
            <small>{{ provider }}</small>
          </span>
          <div
            class="actions"
            :class="{ preserved: !known }"
          >
            <UiIconButton
              :label="`Move ${name} · ${provider} up`"
              :disabled="locked || index === 0"
              @click="() => move(index, -1)"
              ><UiIcon
                name="chevron-up"
                class="model-action-icon"
            /></UiIconButton>
            <UiIconButton
              :label="`Move ${name} · ${provider} down`"
              :disabled="locked || index === draft.length - 1"
              @click="() => move(index, 1)"
              ><UiIcon
                name="chevron-down"
                class="model-action-icon"
            /></UiIconButton>
            <UiIconButton
              v-if="known"
              :label="`Remove ${name} · ${provider}`"
              :disabled="locked"
              @click="() => toggle(id)"
              ><UiIcon
                name="cross"
                class="model-action-icon"
            /></UiIconButton>
          </div>
        </li>
      </ol>
    </section>
    <section
      v-show="activeTab === 'Available'"
      :id="`${instanceId}-Available-panel`"
      class="available-panel"
      role="tabpanel"
      :aria-labelledby="`${instanceId}-Available`"
      tabindex="0"
    >
      <UiInput
        v-model="query"
        type="search"
        aria-label="Search Models"
        placeholder="Search provider, model, or ID"
      />
      <div
        ref="catalogueElement"
        class="catalogue settings-list"
        tabindex="0"
        aria-label="Available Models"
        @keydown="catalogueKey"
      >
        <div
          class="virtual-models"
          :style="{ height: virtualizer.getTotalSize() + 'px' }"
        >
          <div
            v-for="{ item, model } in virtualModels"
            :key="model.key"
            class="settings-row interactive virtual-row"
            :style="{
              height: item.size + 'px',
              transform: 'translateY(' + item.start + 'px)',
            }"
          >
            <UiCheckbox
              :id="`${instanceId}-model-${model.key}`"
              label=""
              :aria-label="`${draft.includes(model.key) ? 'Remove' : 'Add'} ${model.name} · ${model.provider}`"
              :data-model-index="item.index"
              :tooltip="false"
              :model-value="draft.includes(model.key)"
              :disabled="locked"
              @update:model-value="() => toggle(model.key)"
            />
            <label
              :for="`${instanceId}-model-${model.key}`"
              class="identity"
              ><strong>{{ model.name }}</strong
              ><small>{{ model.provider }}</small></label
            >
          </div>
        </div>
        <p
          v-if="!filtered.length"
          class="muted"
        >
          No matching models.
        </p>
      </div>
    </section>
    <div
      v-if="error"
      class="save-error"
      role="alert"
    >
      <span>{{ error }}</span>
      <UiButton
        :label="
          checking
            ? 'Checking…'
            : uncertain || checkFailed || targetChanged
              ? 'Refresh'
              : 'Retry'
        "
        :tooltip="false"
        :disabled="busy"
        @click="recover"
      />
    </div>
  </section>
</template>

<script setup lang="ts">
import { useVirtualizer } from '@tanstack/vue-virtual';
import { computed, nextTick, ref, useId, watch } from 'vue';

import type { AgentSettingsStore } from '../../composables/useAgentSettings';
import type {
  SettingsModel,
  SettingsSnapshot,
} from '../../lib/agent-settings/types';
import UiButton from '../ui/UiButton.vue';
import UiCheckbox from '../ui/UiCheckbox.vue';
import UiIcon from '../ui/UiIcon.vue';
import UiIconButton from '../ui/UiIconButton.vue';
import UiInput from '../ui/UiInput.vue';

const props = defineProps<{ store: AgentSettingsStore }>();
const catalogue = computed<SettingsModel[]>(
  () => props.store.snapshot.value?.models ?? [],
);
const modelByKey = computed(
  () => new Map(catalogue.value.map((model) => [model.key, model])),
);
const saved = ref<string[]>([]);
const draft = ref<string[]>([]);
const instanceId = useId();
const tabs = ['Shortlist', 'Available'] as const;
type Tab = (typeof tabs)[number];
const activeTab = ref<Tab>('Shortlist');
const query = ref('');
const catalogueElement = ref<HTMLElement>();
const saving = ref(false);
const checking = ref(false);
const failed = ref(false);
const unknown = ref(false);
const checkFailed = ref(false);
const targetId = ref<string>();
const targetChanged = computed(() =>
  Boolean(
    targetId.value && props.store.snapshot.value?.targetId !== targetId.value,
  ),
);
const operation = computed(() => props.store.operations.models);
const uncertain = computed(
  () => unknown.value || Boolean(operation.value?.uncertain),
);
const readError = computed(() =>
  Boolean(
    props.store.snapshot.value?.errors.models ||
    props.store.snapshot.value?.errors.scope,
  ),
);
const busy = computed(
  () => saving.value || checking.value || Boolean(operation.value?.pending),
);
const blocked = computed(
  () =>
    !props.store.snapshot.value ||
    Boolean(props.store.error.value) ||
    readError.value ||
    uncertain.value ||
    checking.value ||
    checkFailed.value ||
    targetChanged.value,
);
const shortlist = computed(() =>
  draft.value.map((id) => {
    const model = modelByKey.value.get(id);
    return {
      id,
      name: model?.name ?? id,
      provider: model?.provider ?? 'Not in catalogue',
      known: Boolean(model),
    };
  }),
);
const duplicates = computed(
  () => new Set(draft.value).size !== draft.value.length,
);
const locked = computed(() => blocked.value || duplicates.value);
const dirty = computed(
  () => JSON.stringify(draft.value) !== JSON.stringify(saved.value),
);
const error = computed(() => {
  if (targetChanged.value)
    return 'The settings target changed. Check the saved state before editing.';
  if (uncertain.value || checkFailed.value)
    return 'The saved shortlist could not be verified. Check the saved state before editing.';
  if (failed.value || operation.value?.error)
    return (
      operation.value?.error ||
      'Couldn’t save the shortlist. Your changes are kept. Retry to save them.'
    );
  return '';
});
function adopt(snapshot: SettingsSnapshot): void {
  targetId.value = snapshot.targetId;
  saved.value = [...snapshot.enabledModels];
  draft.value = [...snapshot.enabledModels];
}
watch(
  () => props.store.snapshot.value,
  (snapshot) => {
    if (
      !snapshot ||
      saving.value ||
      checking.value ||
      dirty.value ||
      failed.value ||
      uncertain.value
    )
      return;
    adopt(snapshot);
  },
  { immediate: true },
);
watch(
  () => operation.value?.uncertain,
  (value) => {
    if (value) unknown.value = true;
  },
  { immediate: true, flush: 'sync' },
);
const filtered = computed(() =>
  catalogue.value.filter((model) =>
    `${model.name} ${model.provider} ${model.id} ${model.key}`
      .toLowerCase()
      .includes(query.value.trim().toLowerCase()),
  ),
);
const virtualizer = useVirtualizer(
  computed(() => ({
    count: filtered.value.length,
    getScrollElement: (): HTMLElement | null => catalogueElement.value ?? null,
    estimateSize: (): number => 30,
    getItemKey: (index: number): string | number =>
      filtered.value[index]?.key ?? index,
    overscan: 8,
    enabled: activeTab.value === 'Available',
  })),
);
const virtualModels = computed(() =>
  virtualizer.value.getVirtualItems().flatMap((item) => {
    const model = filtered.value[item.index];
    return model ? [{ item, model }] : [];
  }),
);
watch(query, () => {
  catalogueElement.value?.scrollTo(0, 0);
  virtualizer.value.scrollToOffset(0);
});
async function catalogueKey(event: KeyboardEvent): Promise<void> {
  if (
    !(event.target instanceof HTMLElement) ||
    !event.target.matches('[data-model-index]')
  )
    return;
  const index = Number(event.target.dataset.modelIndex);
  const target =
    event.key === 'ArrowDown'
      ? index + 1
      : event.key === 'ArrowUp'
        ? index - 1
        : event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? filtered.value.length - 1
            : null;
  if (target === null || target < 0 || target >= filtered.value.length) return;
  event.preventDefault();
  virtualizer.value.scrollToIndex(target, { align: 'auto' });
  await nextTick();
  requestAnimationFrame(() =>
    catalogueElement.value
      ?.querySelector<HTMLElement>(`[data-model-index="${target}"]`)
      ?.focus({ preventScroll: true }),
  );
}
function tabKey(event: KeyboardEvent, tab: Tab): void {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  activeTab.value =
    event.key === 'Home'
      ? 'Shortlist'
      : event.key === 'End'
        ? 'Available'
        : tab === 'Shortlist'
          ? 'Available'
          : 'Shortlist';
  void nextTick(() =>
    document.getElementById(`${instanceId}-${activeTab.value}`)?.focus(),
  );
}
function toggle(key: string): void {
  if (locked.value || !modelByKey.value.has(key)) return;
  draft.value = draft.value.includes(key)
    ? draft.value.filter((item) => item !== key)
    : [...draft.value, key];
  void save();
}
function move(index: number, delta: number): void {
  if (locked.value || index + delta < 0 || index + delta >= draft.value.length)
    return;
  const next = [...draft.value];
  const item = next.splice(index, 1)[0];
  if (item) next.splice(index + delta, 0, item);
  draft.value = next;
  void save();
}
async function save(retry = false): Promise<void> {
  if (
    busy.value ||
    locked.value ||
    !dirty.value ||
    ((failed.value || operation.value?.error) && !retry)
  )
    return;
  // Capture each write; edits made while it runs remain queued in the draft.
  saving.value = true;
  failed.value = false;
  const submitted = [...draft.value];
  const submittedTarget = targetId.value;
  try {
    const ok = await props.store.mutate('models', {
      kind: 'setModels',
      models: submitted,
    });
    if (!ok) failed.value = true;
    else if (props.store.snapshot.value?.targetId === submittedTarget)
      saved.value = submitted;
    else {
      unknown.value = true;
      failed.value = true;
    }
  } catch {
    // A rejected transport cannot prove that the write did not happen.
    unknown.value = true;
    failed.value = true;
  } finally {
    saving.value = false;
  }
  if (!failed.value && !uncertain.value && dirty.value) void save();
}
async function checkState(): Promise<void> {
  if (busy.value) return;
  checking.value = true;
  const before = props.store.snapshot.value;
  try {
    await props.store.refresh();
    const snapshot = props.store.snapshot.value;
    if (
      !snapshot ||
      snapshot === before ||
      readError.value ||
      operation.value?.uncertain
    ) {
      checkFailed.value = true;
      return;
    }
    const retained = dirty.value || failed.value ? [...draft.value] : null;
    if (snapshot.targetId !== targetId.value) {
      checkFailed.value = true;
      return;
    }
    adopt(snapshot);
    if (retained) draft.value = retained;
    failed.value = dirty.value;
    unknown.value = false;
    checkFailed.value = false;
  } catch {
    checkFailed.value = true;
  } finally {
    checking.value = false;
  }
}
function recover(): void {
  if (uncertain.value || checkFailed.value || targetChanged.value)
    void checkState();
  else void save(true);
}
defineExpose({ hasUnsaved: () => dirty.value });
</script>

<style scoped>
h1 {
  margin: 0;
  font-size: var(--text-lg);
  font-weight: 600;
}

.models-page,
.available-panel {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 12px;
  font-size: var(--text-sm);
}

.section-line,
.actions,
.tabs {
  display: flex;
  align-items: center;
  gap: 8px;
}

.section-line,
.shortlist .settings-row {
  justify-content: space-between;
}

.tabs {
  gap: 2px;
}

.tabs :deep(.ui-button) {
  height: var(--control-lg);
  padding-bottom: 3px;
  border-radius: 0;
}

.tabs :deep(.ui-button[aria-selected='true']) {
  background: var(--hover);
  box-shadow: inset 0 -2px var(--accent);
  color: var(--text);
}

.muted,
small {
  color: var(--muted);
}

.shortlist {
  margin-block: 0;
  padding: 0;
  list-style: none;
}

.identity {
  display: flex;
  align-items: baseline;
  min-width: 0;
  gap: 10px;
}

strong {
  font-weight: 500;
}

small {
  min-width: 0;
  overflow: hidden;
  font-size: var(--text-xs);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.identity strong {
  flex-shrink: 0;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.model-action-icon {
  width: 12px;
  height: 12px;
}

.actions {
  flex: none;
  flex-wrap: wrap;
  justify-content: flex-end;
}

.actions.preserved {
  padding-right: calc(var(--control-md) + 8px);
}

.actions :deep(.ui-icon-button:not(:disabled)) {
  opacity: 1;
}

.actions :deep(.ui-icon-button:hover:not(:disabled)) {
  color: var(--text);
}

.shortlist .identity strong {
  flex-shrink: 1;
}

.shortlist .identity small {
  flex-shrink: 0;
}

.catalogue {
  height: min(360px, calc(100dvh - 275px));
  min-height: 100px;
  overflow-y: auto;
}

.virtual-row .identity {
  flex: 1;
}

@media (width <= 660px) {
  .shortlist .identity {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 1px;
  }
}

.virtual-models {
  position: relative;
  width: 100%;
}

.virtual-row {
  position: absolute;
  top: 0;
  left: 0;
  width: 100%;
}

p {
  margin: 0;
  line-height: var(--leading-ui);
}

.save-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  color: var(--danger);
}
</style>
