<template>
  <DialogRoot
    :open="open"
    @update:open="updateOpen"
  >
    <DialogPortal>
      <DialogOverlay class="agent-settings-overlay ui-modal-overlay" />
      <DialogContent
        class="agent-settings"
        :aria-describedby="undefined"
        @escape-key-down="escape"
        @pointer-down-outside.prevent
        @open-auto-focus="initialFocus"
        @close-auto-focus="restoreFocus"
      >
        <header class="settings-title">
          <DialogTitle>Settings</DialogTitle>
          <UiIconButton
            label="Close Settings"
            @click="requestClose"
            ><UiIcon
              name="cross"
              class="close-icon"
          /></UiIconButton>
        </header>
        <div
          v-if="confirmClose"
          class="close-confirmation"
          role="alert"
        >
          <span
            >Discard unsaved changes and close? Pending changes may still
            finish.</span
          >
          <UiButton
            label="Yes"
            :tooltip="false"
            @click="finishClose"
          />
          <UiButton
            label="No"
            :tooltip="false"
            @click="keepOpen"
          />
        </div>
        <div class="settings-body">
          <nav aria-label="Settings">
            <UiButton
              v-for="item in pages"
              :key="item"
              :ref="
                (element) => {
                  if (item === 'Providers')
                    firstNav = element as InstanceType<typeof UiButton> | null;
                }
              "
              :label="item"
              :tooltip="false"
              variant="ghost"
              :aria-current="page === item ? 'page' : undefined"
              @click="() => (page = item)"
            />
          </nav>
          <main class="settings-main">
            <div
              v-if="store.error.value"
              class="read-error"
              role="alert"
            >
              <span>{{ store.error.value }}</span
              ><UiButton
                label="Retry"
                :tooltip="false"
                :disabled="store.loading.value"
                @click="store.refresh"
              />
            </div>
            <p
              v-if="!store.snapshot.value && store.loading.value"
              role="status"
            >
              Loading settings…
            </p>
            <template v-if="store.snapshot.value">
              <ProvidersPage
                v-show="page === 'Providers'"
                ref="providers"
                :store="store"
              />
              <ModelsPage
                v-show="page === 'Models'"
                ref="models"
                :store="store"
              />
              <McpsPage
                v-show="page === 'MCPs'"
                ref="mcps"
                :store="store"
                @open-provider="openProviders"
              />
              <PackagesPage
                v-show="page === 'Packages'"
                ref="packages"
                :store="store"
              />
            </template>
          </main>
        </div>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>

<script setup lang="ts">
import {
  DialogContent,
  DialogOverlay,
  DialogPortal,
  DialogRoot,
  DialogTitle,
} from 'reka-ui';
import { nextTick, onBeforeUnmount, ref, shallowRef, watch } from 'vue';

import { useAgentSettings } from '../../composables/useAgentSettings';
import UiButton from '../ui/UiButton.vue';
import UiIcon from '../ui/UiIcon.vue';
import UiIconButton from '../ui/UiIconButton.vue';

import McpsPage from './McpsPage.vue';
import ModelsPage from './ModelsPage.vue';
import PackagesPage from './PackagesPage.vue';
import ProvidersPage from './ProvidersPage.vue';

const open = defineModel<boolean>('open', { default: false });
const props = defineProps<{ returnFocus?: () => HTMLElement | undefined }>();
const emit = defineEmits<{
  'scope-saved': [models: string[]];
  'resources-changed': [];
}>();
const store = useAgentSettings({
  scopeSaved: (models) => emit('scope-saved', models),
  resourcesChanged: () => emit('resources-changed'),
});
const pages = ['Providers', 'Models', 'MCPs', 'Packages'] as const;
const page = ref<(typeof pages)[number]>('Providers');
const models = shallowRef<InstanceType<typeof ModelsPage>>();
const providers = shallowRef<InstanceType<typeof ProvidersPage>>();
const mcps = shallowRef<InstanceType<typeof McpsPage>>();
const packages = shallowRef<InstanceType<typeof PackagesPage>>();
const firstNav = shallowRef<InstanceType<typeof UiButton> | null>(null);
const confirmClose = ref(false);
watch(
  open,
  (value) => {
    confirmClose.value = false;
    if (value) {
      page.value = 'Providers';
      void store.open();
    } else store.close();
  },
  { immediate: true },
);
function updateOpen(value: boolean): void {
  if (!value) requestClose();
}
function keepOpen(): void {
  confirmClose.value = false;
}
function openProviders(provider?: string): void {
  page.value = 'Providers';
  providers.value?.focusProvider(provider);
}
function finishClose(): void {
  open.value = false;
}
function requestClose(): void {
  if (
    models.value?.hasUnsaved() ||
    providers.value?.hasUnsaved() ||
    Object.values(store.operations).some((operation) => operation.pending)
  )
    confirmClose.value = true;
  else finishClose();
}
function escape(event: KeyboardEvent): void {
  event.preventDefault();
  event.stopPropagation();
  if (event.isComposing || event.keyCode === 229) return;
  if (confirmClose.value) {
    confirmClose.value = false;
    return;
  }
  if (store.auth.value) {
    void store.cancelAuth();
    return;
  }
  if (page.value === 'Models' && models.value?.dismiss()) return;
  if (page.value === 'Providers' && providers.value?.dismiss()) return;
  if (page.value === 'MCPs' && mcps.value?.dismiss()) return;
  if (page.value === 'Packages' && packages.value?.dismiss()) return;
  requestClose();
}
function restoreFocus(event: Event): void {
  const target = props.returnFocus?.();
  if (!target) return;
  event.preventDefault();
  target.focus({ preventScroll: true });
}
function initialFocus(event: Event): void {
  event.preventDefault();
  void nextTick(() => firstNav.value?.button?.focus());
}
onBeforeUnmount(store.close);
defineExpose({ focus: () => firstNav.value?.button?.focus() });
</script>

<style scoped>
.agent-settings-overlay {
  z-index: 30;
}

.agent-settings {
  display: flex;
  position: fixed;
  z-index: 31;
  top: 50%;
  left: 50%;
  flex-direction: column;
  width: min(820px, calc(100vw - 32px));
  height: min(580px, calc(100dvh - 48px));
  overflow: hidden;
  transform: translate(-50%, -50%);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: var(--canvas);
  box-shadow: 0 12px 40px var(--shadow-soft);
}

.settings-title {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: space-between;
  padding: 8px 16px;
  border-bottom: 1px solid var(--border);
}

.settings-title h2 {
  margin: 0;
  font-size: var(--text-md);
  font-weight: 600;
}

.close-icon {
  width: 18px;
  height: 18px;
}

.settings-body {
  display: flex;
  flex: 1;
  min-height: 0;
}

nav {
  display: flex;
  flex: none;
  flex-direction: column;
  width: 156px;
  padding: 16px 10px;
  border-right: 1px solid var(--border);
  gap: 4px;
}

nav :deep(button) {
  justify-content: flex-start;
  height: 30px;
  font-size: var(--text-sm);
}

nav :deep([aria-current='page']) {
  background: var(--selected);
  color: var(--text);
}

.settings-main {
  flex: 1;
  min-width: 0;
  padding: 16px 10px;
  overflow: auto;
}

.settings-main :deep(.ui-button.ghost:not([role='tab'])) {
  border-color: var(--border);
}

.settings-main :deep(.ui-icon-button) {
  border: 1px solid var(--border);
}

.close-confirmation,
.read-error {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  padding: 8px 16px;
  gap: 8px;
  font-size: var(--text-sm);
}

.read-error {
  padding: 0 0 12px;
  color: var(--danger);
}

p {
  color: var(--muted);
  font-size: var(--text-sm);
}

@media (width <= 660px) {
  .settings-body {
    flex-direction: column;
  }

  nav {
    flex-direction: row;
    width: auto;
    overflow-x: auto;
    border-right: 0;
    border-bottom: 1px solid var(--border);
  }
}
</style>
