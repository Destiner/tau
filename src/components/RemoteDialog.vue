<template>
  <UiDialog
    v-model:open="open"
    :title="
      step === 'connection'
        ? 'SSH Connection'
        : isIosTarget
          ? 'Remote Working Directory'
          : 'Choose Remote Working Directory'
    "
    width="md"
    :busy="connecting"
    :return-focus="returnFocus"
  >
    <form
      v-if="step === 'connection'"
      id="remote-connection-form"
      class="remote-connection-form"
      @keydown="handleConnectionKeydown"
      @submit.prevent="submitConnection"
    >
      <label
        v-if="isIosTarget"
        for="remote-connection-destination"
        class="remote-ios-label"
        >SSH Connection String</label
      >
      <UiContextMenu
        :items="() => textFieldItems(() => connectionInput?.input)"
      >
        <UiInput
          id="remote-connection-destination"
          ref="connectionInput"
          :model-value="connectionString"
          :class="{ 'remote-ios-input': isIosTarget }"
          variant="mono"
          :error="destinationInvalid"
          type="text"
          inputmode="text"
          autocomplete="off"
          autocapitalize="off"
          :autocorrect="isIosTarget ? 'off' : undefined"
          spellcheck="false"
          :placeholder="
            isIosTarget ? 'user@example -p 1234' : 'ssh user@example -p 1234'
          "
          :aria-label="isIosTarget ? undefined : 'SSH Connection String'"
          :aria-describedby="
            destinationInvalid ? 'remote-connection-error' : undefined
          "
          :aria-invalid="destinationInvalid"
          :readonly="connecting || mode === 'retry'"
          @update:model-value="updateDestination"
        />
      </UiContextMenu>
      <template v-if="isIosTarget">
        <label class="remote-ios-label">
          Host Fingerprint
          <UiInput
            v-model="hostFingerprint"
            class="remote-ios-input"
            variant="mono"
            autocomplete="off"
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
            placeholder="SHA256:…"
            :readonly="connecting"
            :error="fieldInvalid('fingerprint')"
            :aria-invalid="fieldInvalid('fingerprint')"
            :aria-describedby="
              fieldInvalid('fingerprint')
                ? 'remote-fingerprint-help remote-connection-error'
                : 'remote-fingerprint-help'
            "
          />
        </label>
        <p
          id="remote-fingerprint-help"
          class="remote-ios-help"
        >
          Verify the host’s Ed25519 fingerprint from a trusted source, such as
          the server console.
        </p>
        <label class="remote-ios-label">
          Remote Directory
          <UiInput
            v-model="requestedDirectory"
            class="remote-ios-input"
            variant="mono"
            autocomplete="off"
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
            placeholder="/home/user/project"
            :readonly="connecting"
            :error="fieldInvalid('directory')"
            :aria-invalid="fieldInvalid('directory')"
            :aria-describedby="
              fieldInvalid('directory') ? 'remote-connection-error' : undefined
            "
          />
        </label>
        <div class="remote-ios-key">
          <UiButton
            :label="keyPending ? 'Copying…' : 'Copy Public Key'"
            class="remote-ios-action"
            :aria-disabled="keyPending || connecting || undefined"
            :tooltip="keyPending || connecting ? false : undefined"
            @click="copyPublicKey"
          />
          <p class="remote-ios-help">
            Add this device’s public key to the remote user’s
            <code>authorized_keys</code>.
          </p>
        </div>
        <p
          v-if="keyError"
          class="remote-dialog-error"
          role="alert"
        >
          {{ keyError }}
        </p>
        <p
          v-if="keyCopied"
          class="remote-ios-help"
          role="status"
        >
          Public key copied.
        </p>
        <p
          v-if="setupPending"
          class="remote-ios-help"
          role="status"
        >
          Loading saved SSH setup…
        </p>
        <p
          v-if="setupError"
          class="remote-dialog-error"
          role="alert"
        >
          {{ setupError }}
        </p>
      </template>
      <p
        v-if="connectionError"
        id="remote-connection-error"
        class="remote-dialog-error"
        role="alert"
      >
        {{ connectionError }}
      </p>
      <ul
        v-if="!isIosTarget && mode === 'add' && recentDestinations.length"
        ref="recentList"
        class="remote-recent-list"
        role="list"
        aria-label="Recent SSH destinations"
        :aria-busy="forgetPending || undefined"
      >
        <li
          v-for="destination in recentDestinations"
          :key="destinationLabel(destination)"
          class="remote-recent-row"
        >
          <UiButton
            variant="plain"
            class="remote-recent-destination ui-pick-row"
            :label="destinationLabel(destination)"
            :aria-disabled="recentActionsDisabled || undefined"
            :title="destinationLabel(destination)"
            :tooltip="false"
            @click="() => selectDestination(destination)"
          />
          <UiIconButton
            class="remote-recent-forget"
            size="lg"
            :label="`Forget ${destinationLabel(destination)}`"
            :title="`Forget ${destinationLabel(destination)}`"
            :aria-disabled="recentActionsDisabled || undefined"
            @click="
              (event: MouseEvent) => forgetDestination(destination, event)
            "
          >
            <UiIcon name="cross" />
          </UiIconButton>
        </li>
      </ul>
      <p
        v-if="!isIosTarget && mode === 'add' && forgetError"
        class="remote-dialog-error"
        role="alert"
      >
        {{ forgetError }}
      </p>
    </form>

    <div
      v-else-if="isIosTarget"
      class="remote-ios-result"
    >
      <p class="remote-ios-path">{{ workingDirectory }}</p>
      <ul
        v-if="directories.length"
        class="remote-ios-directories"
        aria-label="Remote subdirectories"
        role="list"
      >
        <li
          v-for="directory in directories"
          :key="directory.path"
        >
          {{ directory.name }}
        </li>
      </ul>
      <p
        v-else
        class="remote-ios-help"
      >
        No subdirectories.
      </p>
    </div>
    <div
      v-else
      class="remote-directory-dialog"
      @keydown="handleDirectorySurfaceKeydown"
    >
      <UiContextMenu
        :items="() => textFieldItems(() => directoryFilterInput?.input)"
      >
        <UiInput
          ref="directoryFilterInput"
          v-model="directoryFilter"
          class="remote-directory-filter"
          variant="mono"
          :error="Boolean(connectionError)"
          type="text"
          autocomplete="off"
          autocapitalize="off"
          spellcheck="false"
          placeholder="Filter directories"
          aria-label="Filter Remote Directories"
          aria-controls="remote-directory-list"
          :aria-activedescendant="`remote-directory-option-${selectedIndex}`"
          :aria-describedby="
            connectionError ? 'remote-directory-error' : undefined
          "
          :aria-invalid="Boolean(connectionError)"
          :readonly="connecting"
          @keydown="handleDirectoryKeydown"
        />
      </UiContextMenu>
      <p
        v-if="connectionError"
        id="remote-directory-error"
        class="remote-dialog-error"
        role="alert"
      >
        {{ connectionError }}
      </p>
      <div
        id="remote-directory-list"
        class="remote-directory-list"
        role="listbox"
      >
        <UiListOption
          v-for="(option, index) in directoryOptions"
          :id="`remote-directory-option-${index}`"
          :key="option.path"
          class="remote-directory-option ui-pick-row"
          tabindex="-1"
          :data-cursor="index === selectedIndex || undefined"
          :aria-selected="index === selectedIndex"
          :disabled="connecting"
          :title="option.path"
          @mousedown.prevent
          @mouseenter="() => highlight(index)"
          @click="() => chooseDirectory(option)"
        >
          {{ option.name }}
        </UiListOption>
      </div>
    </div>
    <template
      v-if="isIosTarget"
      #footer
    >
      <UiButton
        ref="dismissButton"
        :label="step === 'connection' ? 'Cancel' : 'Close'"
        size="md"
        :disabled="connecting"
        @click="cancel"
      />
      <UiButton
        v-if="step === 'connection'"
        type="submit"
        form="remote-connection-form"
        variant="primary"
        :label="connecting ? 'Checking…' : 'Connect'"
        class="remote-ios-action"
        size="md"
        :aria-disabled="connecting || undefined"
        :tooltip="connecting ? false : undefined"
      />
    </template>
  </UiDialog>
</template>

<script setup lang="ts">
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { computed, nextTick, ref, watch } from 'vue';

import type {
  RemoteDirectoryListing,
  SshDestination,
} from '../composables/state';
import { errorCopy } from '../lib/error-copy';
import isIosTarget from '../lib/native-target';
import { invokeTraced } from '../lib/telemetry';
import textFieldItems from '../lib/text-menu';

import UiButton from './ui/UiButton.vue';
import UiContextMenu from './ui/UiContextMenu.vue';
import UiDialog from './ui/UiDialog.vue';
import UiIcon from './ui/UiIcon.vue';
import UiIconButton from './ui/UiIconButton.vue';
import UiInput from './ui/UiInput.vue';
import UiListOption from './ui/UiListOption.vue';

interface RemoteDirectoryOption {
  name: string;
  path: string;
  kind: 'back' | 'select' | 'forward';
}

const open = defineModel<boolean>('open', { default: false });
const connectionString = defineModel<string>('connectionString', {
  default: '',
});
const hostFingerprint = defineModel<string>('hostFingerprint', { default: '' });
const requestedDirectory = defineModel<string>('requestedDirectory', {
  default: '',
});
const directoryFilter = defineModel<string>('directoryFilter', { default: '' });
const selectedIndex = defineModel<number>('selectedIndex', { default: 0 });

const props = withDefaults(
  defineProps<{
    step: 'connection' | 'directory';
    mode: 'add' | 'retry';
    connectionError: string;
    connectionErrorField?: '' | 'destination' | 'fingerprint' | 'directory';
    connecting: boolean;
    directoryOptions: RemoteDirectoryOption[];
    workingDirectory?: string;
    directories?: RemoteDirectoryListing['directories'];
    setupPending?: boolean;
    setupError?: string;
    recentDestinations?: SshDestination[];
    forgetPending?: boolean;
    forgetError?: string;
    returnFocus?: () => HTMLElement | undefined;
  }>(),
  {
    recentDestinations: () => [],
    connectionErrorField: '',
    workingDirectory: '',
    directories: () => [],
    setupError: '',
    forgetError: '',
    returnFocus: undefined,
  },
);

const emit = defineEmits<{
  'submit-connection': [];
  'choose-directory': [path: string, kind: 'back' | 'select' | 'forward'];
  'select-destination': [destination: SshDestination];
  'forget-destination': [destination: SshDestination];
}>();

const destinationInvalid = computed(() =>
  isIosTarget ? fieldInvalid('destination') : Boolean(props.connectionError),
);
function fieldInvalid(
  field: 'destination' | 'fingerprint' | 'directory',
): boolean {
  return Boolean(props.connectionError && props.connectionErrorField === field);
}
const connectionInput = ref<InstanceType<typeof UiInput>>();
const directoryFilterInput = ref<InstanceType<typeof UiInput>>();
const dismissButton = ref<InstanceType<typeof UiButton>>();
const keyPending = ref(false);
const keyCopied = ref(false);
const keyError = ref('');
let keyRevision = 0;
const recentList = ref<HTMLUListElement>();
const recentActionsDisabled = computed(
  () => props.connecting || props.forgetPending,
);
let forgetOrigin: HTMLButtonElement | undefined;

watch(
  () => [open.value, props.mode, props.step],
  () => {
    forgetOrigin = undefined;
    keyRevision += 1;
    keyPending.value = false;
    keyCopied.value = false;
    keyError.value = '';
  },
  { flush: 'sync' },
);

watch(
  () => [open.value, props.step] as const,
  ([isOpen, step]) => {
    if (!isOpen) return;
    void nextTick(() => {
      if (step === 'connection') connectionInput.value?.input?.focus();
      else if (isIosTarget) dismissButton.value?.button?.focus();
      else directoryFilterInput.value?.input?.focus();
    });
  },
);

watch(directoryFilter, () => {
  selectedIndex.value = 0;
});

watch(
  () => props.recentDestinations,
  (destinations, previous) => {
    const origin = forgetOrigin;
    forgetOrigin = undefined;
    if (!origin || origin !== document.activeElement) return;
    const buttons = recentList.value?.querySelectorAll<HTMLButtonElement>(
      '.remote-recent-forget',
    );
    if (!buttons) return;
    const index = Array.from(buttons).indexOf(origin);
    const removed = previous[index];
    const remaining = new Set(destinations.map(destinationLabel));
    if (!removed || remaining.has(destinationLabel(removed))) return;

    // Move focus before the dialog's focus trap sees the active row disappear.
    let next: HTMLButtonElement | undefined;
    for (const [i, destination] of previous.entries()) {
      if (!remaining.has(destinationLabel(destination))) continue;
      next = buttons[i];
      if (i > index) break;
    }
    (next ?? connectionInput.value?.input)?.focus();
  },
);

function destinationLabel({ host, user, port }: SshDestination): string {
  return `${user ? `${user}@` : ''}${host}${port === undefined ? '' : ` -p ${port}`}`;
}

function selectDestination(destination: SshDestination): void {
  if (!recentActionsDisabled.value) emit('select-destination', destination);
}

function forgetDestination(
  destination: SshDestination,
  event: MouseEvent,
): void {
  if (recentActionsDisabled.value) return;
  if (event.currentTarget instanceof HTMLButtonElement) {
    forgetOrigin = event.currentTarget;
    forgetOrigin.focus({ preventScroll: true });
  }
  emit('forget-destination', destination);
}

async function copyPublicKey(): Promise<void> {
  if (keyPending.value || props.connecting) return;
  const revision = keyRevision;
  keyPending.value = true;
  keyCopied.value = false;
  keyError.value = '';
  let failureCopy: string = errorCopy.iosSshKey;
  try {
    const result = await invokeTraced<string>('ios_ssh_public_key');
    if (revision !== keyRevision) return;
    const publicKey = typeof result === 'string' ? result.trim() : '';
    if (!/^ssh-ed25519 [A-Za-z0-9+/]+={0,2}(?: [^\r\n]+)?$/.test(publicKey)) {
      keyError.value = failureCopy;
      return;
    }
    failureCopy = errorCopy.iosSshCopy;
    await writeText(publicKey);
    if (revision === keyRevision) keyCopied.value = true;
  } catch {
    if (revision === keyRevision) keyError.value = failureCopy;
  } finally {
    if (revision === keyRevision) keyPending.value = false;
  }
}

function cancel(): void {
  open.value = false;
}

function updateDestination(value: string): void {
  if (isIosTarget && value.trim() !== connectionString.value.trim())
    hostFingerprint.value = '';
  connectionString.value = value;
}

function submitConnection(): void {
  if (!props.connecting && !(props.mode === 'add' && props.forgetPending)) {
    emit('submit-connection');
  }
}

function highlight(index: number): void {
  selectedIndex.value = index;
}

function chooseDirectory(option: RemoteDirectoryOption): void {
  emit('choose-directory', option.path, option.kind);
}

function handleConnectionKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && props.connecting) {
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  if (
    event.key === 'Enter' &&
    (event.metaKey || event.ctrlKey) &&
    !event.isComposing
  ) {
    event.preventDefault();
    if (
      event.target === connectionInput.value?.input ||
      (isIosTarget && event.target instanceof HTMLInputElement)
    ) {
      submitConnection();
    }
  }
  handleRecentKeys(event);
}

function handleRecentKeys(event: KeyboardEvent): void {
  if (
    !recentList.value ||
    recentActionsDisabled.value ||
    event.isComposing ||
    event.altKey ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')
  ) {
    return;
  }
  const input = connectionInput.value?.input;
  const rows = Array.from(
    recentList.value.querySelectorAll<HTMLButtonElement>(
      '.remote-recent-destination',
    ),
  );
  const index = rows.findIndex((row) => row === event.target);
  if (index < 0 && event.target !== input) return;
  const next = event.key === 'ArrowDown' ? index + 1 : index - 1;
  if (next < -1) return;
  event.preventDefault();
  if (next === -1) input?.focus();
  else rows[next]?.focus();
}

function handleDirectorySurfaceKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && props.connecting) {
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  if (!event.metaKey && !event.ctrlKey) return;

  if (event.key === 'ArrowUp') {
    event.preventDefault();
    if (props.connecting) return;
    const back = props.directoryOptions.find(
      (option) => option.kind === 'back',
    );
    if (back) chooseDirectory(back);
    return;
  }
  if (event.key === 'Enter' && !event.isComposing) {
    event.preventDefault();
    if (props.connecting) return;
    const select = props.directoryOptions.find(
      (option) => option.kind === 'select',
    );
    if (select) chooseDirectory(select);
  }
}

function handleDirectoryKeydown(event: KeyboardEvent): void {
  if (props.connecting || event.metaKey || event.ctrlKey) return;
  const lastIndex = props.directoryOptions.length - 1;
  if (lastIndex < 0) return;
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    const delta = event.key === 'ArrowDown' ? 1 : -1;
    selectedIndex.value = Math.min(
      lastIndex,
      Math.max(0, selectedIndex.value + delta),
    );
    scrollSelected();
    return;
  }
  if (event.key === 'Enter' && !event.isComposing) {
    event.preventDefault();
    const option = props.directoryOptions[selectedIndex.value];
    if (option) chooseDirectory(option);
  }
}

function scrollSelected(): void {
  void nextTick(() => {
    document
      .getElementById(`remote-directory-option-${selectedIndex.value}`)
      ?.scrollIntoView({ block: 'nearest' });
  });
}
</script>

<style scoped>
.remote-connection-form {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

/* Prevent the iOS focus zoom from moving the dialog's actions offscreen. */
.remote-ios-input {
  --text-sm: 16px;
}

.remote-ios-label {
  display: flex;
  flex-direction: column;
  margin-top: 4px;
  gap: 4px;
  font-size: var(--text-sm);
}

.remote-ios-help {
  margin: 0;
  color: var(--muted);
  font-size: var(--text-xs);
  line-height: var(--leading-ui);
}

.remote-ios-key {
  display: flex;
  align-items: center;
  margin-top: 4px;
  gap: 8px;
}

.remote-ios-action[aria-disabled='true'] {
  opacity: 0.5;
  pointer-events: none;
}

.remote-ios-path,
.remote-ios-directories {
  margin: 0;
  overflow-wrap: anywhere;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: var(--text-sm);
  user-select: text;
}

.remote-ios-directories {
  padding: 4px 0 0;
  color: var(--muted);
  list-style: none;
}

.remote-directory-dialog {
  display: contents;
}

.remote-directory-filter {
  flex: none;
}

.remote-dialog-error {
  margin: 0;
  color: var(--danger);
  font-size: var(--text-xs);
  line-height: var(--leading-ui);
}

.remote-recent-list {
  max-height: min(160px, 28vh);
  margin: 0;
  padding: 1px;
  overflow: auto;
  overscroll-behavior: contain;
  list-style: none;
}

.remote-recent-row {
  display: flex;
  border-radius: var(--radius-md);
  gap: 4px;
}

.remote-recent-row:hover {
  background: var(--hover);
}

.remote-recent-row:has(:focus-visible) {
  background: var(--selected);
}

.remote-recent-destination {
  flex: 1;
  min-width: 0;
  height: var(--control-lg);
  padding: 0 8px;
  overflow: hidden;
  background: transparent;
  color: var(--text);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: var(--text-sm);
  text-align: left;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.remote-recent-forget :deep(svg) {
  font-size: 11px;
}

.remote-recent-destination:is(:hover, :focus-visible) {
  background: transparent;
}

.remote-recent-destination:focus-visible {
  outline: none;
}

.remote-recent-forget:focus-visible {
  box-shadow: none;
}

.remote-recent-row [aria-disabled='true'] {
  opacity: 0.5;
}

.remote-directory-list {
  max-height: min(360px, calc(100vh - 150px));
  overflow-y: auto;
  overscroll-behavior: contain;
}

.remote-directory-option {
  display: block;
  width: 100%;
  height: var(--control-lg);
  padding: 0 8px;
  overflow: hidden;
  background: transparent;
  color: var(--text);
  font-size: var(--text-sm);
  text-align: left;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
