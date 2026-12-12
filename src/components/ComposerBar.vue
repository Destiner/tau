<template>
  <div
    ref="composer"
    class="composer"
    :class="{ disabled: !canDraft, 'drop-composer': dragging }"
    :tabindex="isIosTarget ? -1 : undefined"
    @keydown.escape="dismissCommandMenu"
  >
    <div
      v-if="setupFailure"
      class="setup-failure"
      role="alert"
    >
      <ErrorNotice
        label="Model Setup Failed"
        :text="setupFailure.message"
      />
      <UiButton
        size="sm"
        :label="setupFailure.recovering ? 'Retrying…' : 'Retry Setup'"
        :disabled="!canRetrySetup || !canDraft || Boolean(reloadStatus)"
        @click="retrySetup"
      />
    </div>
    <CommandMenu
      v-if="commandMenuActive"
      ref="commandMenu"
      :commands="filteredCommands"
      :selected-index="commandSelectedIndex"
      :placement="commandMenuPlacement"
      :max-height="commandMenuMaxHeight"
      :offset="commandMenuOffset"
      @highlight="handleHighlight"
      @select="selectCommand"
    />
    <div
      v-for="(review, index) in activeController?.attachmentReviews ?? []"
      :key="review.id"
      class="attachment-review"
    >
      <span
        >{{
          review.uncertain
            ? 'Delivery unknown. Review before sending again.'
            : 'Unsent attachments'
        }}
        · {{ review.files.length }}
        {{ review.files.length === 1 ? 'file' : 'files' }}</span
      >
      <UiButton
        label="Restore"
        size="sm"
        variant="ghost"
        :disabled="
          Boolean(
            activeController?.attachmentSend ||
            activeController?.draft ||
            activeController?.attachments.length,
          )
        "
        @click="() => restoreReview(index)"
      />
      <UiButton
        label="Discard"
        size="sm"
        variant="ghost"
        @click="() => discardReview(index)"
      />
    </div>
    <DraftAttachments
      :files="activeController?.attachments ?? []"
      :hide-preview="dragging"
      @remove="removeAttachment"
    />
    <UiContextMenu :items="composerTextItems">
      <UiTextarea
        ref="composerField"
        v-model="draft"
        variant="unstyled"
        :rows="isIosTarget ? 2 : 4"
        maxlength="32768"
        placeholder="Message π"
        :disabled="!canDraft"
        :aria-expanded="commandMenuActive"
        :aria-controls="commandMenuActive ? 'command-menu' : undefined"
        :aria-activedescendant="
          commandMenuActive && selectedCommand
            ? `command-option-${commandSelectedIndex}`
            : undefined
        "
        aria-autocomplete="list"
        aria-label="Message Pi"
        @keydown="handleComposerKeydown"
        @paste="pasteAttachments"
      />
    </UiContextMenu>
    <div class="composer-toolbar">
      <ModelSelector
        v-model:open="modelSelectorOpen"
        :model-value="`${currentModelProvider}/${currentModelId}`"
        :models="models"
        :fallback-label="currentModelLabel"
        :disabled="settingsDisabled"
        label="Model"
        :tooltip="{ shortcut: commandHint?.('model.choose')?.shortcut }"
        @select="handleModelChange"
      />
      <UiSelect
        v-model:open="effortSelectorOpen"
        :model-value="currentEffort"
        :options="effortOptions"
        :fallback-label="currentEffortLabel"
        :disabled="settingsDisabled || efforts.length === 0"
        label="Thinking Effort"
        :tooltip="{ shortcut: commandHint?.('effort.choose')?.shortcut }"
        :max-width="110"
        @update:model-value="handleEffortChange"
      />
      <span
        v-if="reloadStatus"
        class="compaction-restriction"
        role="status"
      >
        {{
          reloadStatus === 'reloading'
            ? 'Reloading Pi resources…'
            : 'Reload result unknown. Recover this runtime before sending.'
        }}
      </span>
      <span
        v-else-if="compactionRestriction"
        class="compaction-restriction"
        role="status"
        :title="compactionRestriction"
      >
        {{ compactionRestriction }}
      </span>
      <UiTooltip
        v-if="retryPresentation"
        :text="retryPresentation.reason"
      >
        <span
          ref="retryIndicator"
          class="retry-indicator"
          role="status"
          tabindex="0"
          :aria-label="`Retrying. ${retryPresentation.reason}`"
          >Retrying…</span
        >
      </UiTooltip>
      <div
        v-if="
          activeController?.attachmentSend || activeController?.attachmentError
        "
        class="attachment-status"
        :role="activeController?.attachmentSend ? 'status' : 'alert'"
      >
        <template v-if="activeController?.attachmentSend">
          <UiSpinner aria-hidden="true" /><span>Sending…</span>
          <UiIconButton
            v-if="!activeController.attachmentSend.dispatched"
            label="Cancel Upload"
            :tooltip="false"
            size="sm"
            @click="cancelUpload"
            ><UiIcon name="cross"
          /></UiIconButton>
        </template>
        <template v-else-if="activeController">
          <UiTooltip :text="activeController.attachmentError"
            ><span
              class="attachment-failure"
              tabindex="0"
              ><UiIcon name="warning" />{{
                activeController.attachmentRetry
                  ? 'Upload failed'
                  : activeController.attachmentError
              }}</span
            ></UiTooltip
          >
          <UiButton
            v-if="
              activeController.attachmentRetry &&
              activeController.attachments.length
            "
            label="Retry"
            size="sm"
            variant="ghost"
            :disabled="
              !canSubmitContent(activeController) || (!canCompose && !canQueue)
            "
            @click="retryUpload"
          />
          <UiIconButton
            label="Dismiss Error"
            :tooltip="false"
            size="sm"
            @click="dismissAttachmentError"
            ><UiIcon name="cross"
          /></UiIconButton>
        </template>
      </div>
      <template v-if="streaming">
        <UiIconButton
          v-if="hasContent(activeController)"
          class="send-button"
          size="sm"
          variant="fill"
          :disabled="
            !canQueue ||
            extensionCommandDraft ||
            !canSubmitContent(activeController)
          "
          label="Queue Message"
          :tooltip="sendTooltip"
          @click="sendSteer"
        >
          <UiIcon name="queue" />
        </UiIconButton>
        <UiIconButton
          v-else
          class="send-button stop"
          size="sm"
          variant="fill"
          tone="danger"
          :disabled="compacting || stopping || !canDraft"
          label="Stop Pi"
          :tooltip="stopTooltip"
          @click="stopViaCommand"
        >
          <UiIcon name="stop" />
        </UiIconButton>
      </template>
      <UiIconButton
        v-else
        class="send-button"
        size="sm"
        variant="fill"
        :disabled="!canCompose || !canSubmitContent(activeController)"
        label="Send Message"
        :tooltip="sendTooltip"
        @click="sendSteer"
      >
        <UiIcon name="triangle" />
      </UiIconButton>
    </div>
    <div
      v-if="dragging"
      class="composer-drop"
    >
      Drop files to attach
    </div>
  </div>
</template>

<script setup lang="ts">
import {
  computed,
  inject,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
} from 'vue';

import { topModal } from '../composables/useDisabledFocusRepair';
import useTau from '../composables/useTau';
import {
  appCommandDispatchKey,
  appCommandLookupKey,
} from '../lib/app-commands/binding';
import { shortcutMatches } from '../lib/app-commands/shortcut';
import readClipboardImages from '../lib/attachment-clipboard';
import { clipboardImages, intakeAttachments } from '../lib/attachment-input';
import {
  canSubmitContent,
  hasContent,
  cancelAttachmentSend,
  restoreAttachmentReview,
  discardAttachmentReview,
} from '../lib/attachments';
import {
  type CommandMenuPlacement,
  type CommandOption,
  commandMenuLayout,
  commandSelection,
  filterCommands,
  projectCommands,
  slashCommandQuery,
} from '../lib/commands';
import isIosTarget from '../lib/native-target';
import invokesExtensionCommand from '../lib/pi/extension-command';
import type { ThinkingLevel } from '../lib/pi/model-scope';
import textFieldItems from '../lib/text-menu';

import CommandMenu from './CommandMenu.vue';
import DraftAttachments from './DraftAttachments.vue';
import ErrorNotice from './ErrorNotice.vue';
import ModelSelector from './ModelSelector.vue';
import UiButton from './ui/UiButton.vue';
import UiContextMenu from './ui/UiContextMenu.vue';
import UiIcon from './ui/UiIcon.vue';
import UiIconButton from './ui/UiIconButton.vue';
import type { UiMenuItem } from './ui/UiMenu.vue';
import UiSelect from './ui/UiSelect.vue';
import UiSpinner from './ui/UiSpinner.vue';
import UiTextarea from './ui/UiTextarea.vue';
import UiTooltip from './ui/UiTooltip.vue';

const props = defineProps<{
  headerElement: () => HTMLElement | undefined;
  reloadStatus?: 'reloading' | 'unknown';
  dragging?: boolean;
}>();

const emit = defineEmits<{ send: [intent: 'steer' | 'followUp'] }>();
const appCommandDispatch = inject(appCommandDispatchKey, undefined);
const commandHint = inject(appCommandLookupKey, undefined);
const sendTooltip = computed(() => {
  const command = commandHint?.('composer.send');
  return { text: command?.title, shortcut: command?.shortcut };
});
const stopTooltip = computed(() => {
  const command = commandHint?.('composer.stop');
  return { text: command?.title, shortcut: command?.shortcut };
});

const {
  activeController,
  setupFailure,
  canRetrySetup,
  retrySetup,
  canCompose,
  canDraft,
  canQueue,
  compactionRestriction,
  commands,
  compacting,
  currentEffort,
  currentEffortLabel,
  currentModelId,
  currentModelLabel,
  currentModelProvider,
  draft,
  effortLabels,
  efforts,
  models,
  selectEffort,
  selectModel,
  retryPresentation,
  settingsDisabled,
  stop,
  streaming,
  stopping,
  extensionCommandDraft,
} = useTau();

const composer = ref<HTMLElement>();
const composerField = ref<InstanceType<typeof UiTextarea>>();
const composerInput = computed(() => composerField.value?.input);
const retryIndicator = ref<HTMLElement>();
const commandMenu = ref<InstanceType<typeof CommandMenu>>();
const commandMenuDismissed = ref(false);
const commandSelectedIndex = ref(0);
const commandMenuPlacement = ref<CommandMenuPlacement>('above');
const commandMenuMaxHeight = ref<number>();
const commandMenuOffset = ref(0);
const modelSelectorOpen = ref(false);
const effortSelectorOpen = ref(false);

const commandQuery = computed(() => slashCommandQuery(draft.value));
const filteredCommands = computed(() =>
  commandQuery.value === null
    ? []
    : filterCommands(projectCommands(commands.value), commandQuery.value),
);
const commandMenuActive = computed(
  () =>
    canDraft.value &&
    !commandMenuDismissed.value &&
    filteredCommands.value.length > 0,
);
const selectedCommand = computed(
  () => filteredCommands.value[commandSelectedIndex.value],
);
const effortOptions = computed(() =>
  efforts.value.map((effort) => ({
    value: effort,
    label: effortLabels[effort],
  })),
);

let shellResize: ResizeObserver | undefined;
onMounted(() => {
  const shell = isIosTarget && composer.value?.closest('.app-shell');
  if (shell) {
    shellResize = new ResizeObserver(updateCommandMenuLayout);
    shellResize.observe(shell);
  }
  window.addEventListener('resize', updateCommandMenuLayout);
});
onBeforeUnmount(() => {
  shellResize?.disconnect();
  window.removeEventListener('resize', updateCommandMenuLayout);
});

watch(retryPresentation, (retry, previous) => {
  const origin = retryIndicator.value;
  if (retry || !previous || document.activeElement !== origin) return;
  void nextTick(() => {
    const container = composer.value;
    if (
      !container?.getClientRects().length ||
      container.closest('[inert]') ||
      topModal() ||
      (document.activeElement !== document.body &&
        document.activeElement !== origin)
    )
      return;
    const sendButton = container.querySelector<HTMLButtonElement>(
      '.send-button:not(:disabled)',
    );
    (sendButton ?? (isIosTarget ? container : composerInput.value))?.focus({
      preventScroll: true,
    });
  });
});

watch([commandQuery, commands], ([query]) => {
  commandSelectedIndex.value = 0;
  void revealCommandSelection();
  // A dismissed menu stays closed until the composer leaves the command it was

  if (query === null) commandMenuDismissed.value = false;
});

watch(
  () => props.reloadStatus,
  (status) => {
    if (status) closeSelectors();
  },
);

watch(modelSelectorOpen, (open) => {
  if (open) effortSelectorOpen.value = false;
});

watch(effortSelectorOpen, (open) => {
  if (open) modelSelectorOpen.value = false;
});

watch([commandMenuActive, filteredCommands], ([active], [wasActive]) => {
  if (!active) return;
  void nextTick(() => {
    updateCommandMenuLayout();
    if (!wasActive) void revealCommandSelection();
  });
});

async function revealCommandSelection(): Promise<void> {
  const index = commandSelectedIndex.value;
  const query = commandQuery.value;
  await nextTick();
  if (
    !commandMenuActive.value ||
    commandSelectedIndex.value !== index ||
    commandQuery.value !== query
  )
    return;
  updateCommandMenuLayout();
  await nextTick();
  if (
    commandMenuActive.value &&
    commandSelectedIndex.value === index &&
    commandQuery.value === query
  )
    void commandMenu.value?.reveal();
}

function updateCommandMenuLayout(): void {
  const menu = commandMenu.value?.menu;
  const anchor = composerInput.value;
  const container = composer.value;
  if (!menu || !anchor || !container) return;

  const anchorStyle = getComputedStyle(anchor);
  const anchorRect = anchor.getBoundingClientRect();
  const layout = commandMenuLayout({
    contentHeight: menu.scrollHeight + menu.offsetHeight - menu.clientHeight,
    composerTop: container.getBoundingClientRect().top,
    textTop: anchorRect.top + (Number.parseFloat(anchorStyle.paddingTop) || 0),
    textLineHeight: Number.parseFloat(anchorStyle.lineHeight) || 0,
    topBoundary: props.headerElement()?.getBoundingClientRect().bottom ?? 0,
    bottomBoundary: isIosTarget
      ? (container.closest('.app-shell')?.getBoundingClientRect().bottom ??
        window.innerHeight)
      : window.innerHeight,
  });

  commandMenuPlacement.value = layout.placement;
  commandMenuMaxHeight.value = layout.maxHeight;
  commandMenuOffset.value = layout.offset;
}

function localShortcut(event: KeyboardEvent, id: string): boolean {
  const shortcut = commandHint?.(id)?.shortcut;
  return Boolean(
    shortcut &&
    shortcutMatches(
      event,
      shortcut,
      /Mac/.test(navigator.platform) ? 'mac' : 'non-mac',
    ),
  );
}

function handleComposerKeydown(event: KeyboardEvent): void {
  if (commandMenuActive.value && !event.isComposing) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const lastIndex = filteredCommands.value.length - 1;
      if (lastIndex < 0) return;
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      commandSelectedIndex.value = Math.min(
        lastIndex,
        Math.max(0, commandSelectedIndex.value + delta),
      );
      void revealCommandSelection();
      return;
    }
    if (event.key === 'Tab' && !event.shiftKey) {
      event.preventDefault();
      if (selectedCommand.value) selectCommand(selectedCommand.value, true);
      return;
    }
    if (
      localShortcut(event, 'composer.send') ||
      localShortcut(event, 'composer.followUp')
    ) {
      event.preventDefault();
      if (selectedCommand.value)
        selectCommand(
          selectedCommand.value,
          false,
          event.metaKey || event.ctrlKey ? 'followUp' : 'steer',
        );
      return;
    }
  }

  if (
    localShortcut(event, 'composer.send') ||
    localShortcut(event, 'composer.followUp')
  ) {
    event.preventDefault();
    send(localShortcut(event, 'composer.followUp') ? 'followUp' : 'steer');
  }
}

function handleHighlight(index: number): void {
  commandSelectedIndex.value = index;
}

const attachmentCommandHint =
  'Complete the command with Tab, then send your attachments.';

watch(draft, () => {
  const controller = activeController.value;
  if (controller?.attachmentError === attachmentCommandHint)
    controller.attachmentError = '';
});

function selectCommand(
  command: CommandOption,
  completeOnly = false,
  intent: 'steer' | 'followUp' = 'steer',
): void {
  const selection = commandSelection(command, completeOnly);
  if (selection.submit && activeController.value?.attachments.length) {
    activeController.value.attachmentError = attachmentCommandHint;
    return;
  }
  // Choosing an action while a command is pending must not overwrite text
  // the user has started drafting for later.
  const controller = activeController.value;
  if (
    selection.submit &&
    (props.reloadStatus ||
      (controller &&
        (controller.promptSubmitting ||
          controller.compacting ||
          (controller.working && !controller.streaming) ||
          (controller.streaming &&
            invokesExtensionCommand(controller, selection.draft)))))
  )
    return;
  draft.value = selection.draft;
  commandSelectedIndex.value = 0;
  if (selection.submit) send(intent);
}

function sendSteer(): void {
  send('steer');
}
function stopViaCommand(): void {
  if (appCommandDispatch) appCommandDispatch('composer.stop');
  else void stop();
}
function send(intent: 'steer' | 'followUp' = 'steer'): void {
  if (props.reloadStatus || !canSubmitContent(activeController.value)) return;
  if (setupFailure.value && !extensionCommandDraft.value) return;
  emit('send', intent);
}

function dismissCommandMenu(event: KeyboardEvent): void {
  if (!commandMenuActive.value || event.isComposing) return;
  event.preventDefault();
  event.stopPropagation();
  commandMenuDismissed.value = true;
}

function handleModelChange(value: string): void {
  if (
    !setupFailure.value &&
    value === `${currentModelProvider.value}/${currentModelId.value}`
  )
    return;
  void selectModel(value);
}

function handleEffortChange(value: string): void {
  void selectEffort(value as ThinkingLevel);
}

function cancelUpload(): void {
  if (activeController.value) cancelAttachmentSend(activeController.value);
}
function retryUpload(): void {
  const controller = activeController.value;
  const intent = controller?.attachmentRetry;
  if (!controller || !intent) return;
  if ((intent !== 'prompt') !== controller.streaming) {
    controller.attachmentError =
      'Pi’s state changed. Dismiss this notice and send when ready.';
    controller.attachmentRetry = undefined;
    return;
  }
  send(intent === 'followUp' ? 'followUp' : 'steer');
}
function dismissAttachmentError(): void {
  const controller = activeController.value;
  if (controller) {
    controller.attachmentError = '';
    controller.attachmentRetry = undefined;
  }
}
function removeAttachment(id: string): void {
  const controller = activeController.value;
  if (!controller) return;
  dismissAttachmentError();
  controller.attachments = controller.attachments.filter(
    (file) => file.id !== id,
  );
  focus();
}
function restoreReview(index: number): void {
  if (activeController.value)
    restoreAttachmentReview(activeController.value, index);
}
function discardReview(index: number): void {
  if (activeController.value)
    discardAttachmentReview(activeController.value, index);
}
function pasteAttachments(event: ClipboardEvent): void {
  if (isIosTarget || !canDraft.value || !event.clipboardData || topModal())
    return;
  const files = clipboardImages(event.clipboardData);
  if (!files.length) return;
  event.preventDefault();
  if (activeController.value)
    void intakeAttachments(activeController.value, files);
}
function composerTextItems(): UiMenuItem[] {
  const controller = activeController.value;
  return textFieldItems(
    () => composerInput.value,
    pasteFromMenu,
    () =>
      controller === activeController.value && canDraft.value && !topModal(),
  );
}
async function pasteFromMenu(): Promise<boolean> {
  const controller = activeController.value;
  if (isIosTarget || !controller || !canDraft.value) return false;
  try {
    const files = await readClipboardImages();
    if (controller !== activeController.value || !canDraft.value || topModal())
      return true;
    if (!files.length) return false;
    void intakeAttachments(controller, files);
    return true;
  } catch {
    return (
      controller !== activeController.value ||
      !canDraft.value ||
      Boolean(topModal())
    );
  }
}

function focus(): void {
  if (!isIosTarget) composerInput.value?.focus();
}

function closeSelectors(): void {
  modelSelectorOpen.value = false;
  effortSelectorOpen.value = false;
}

defineExpose({
  focus,
  closeSelectors,
  get input() {
    return composerInput.value;
  },
});
</script>

<style scoped>
.composer {
  position: relative;
  width: 100%;
  margin: 0;
  background: transparent;
}

.drop-composer {
  border-radius: var(--radius-md);
  outline: 2px solid var(--accent);
  outline-offset: 4px;
}

.composer-drop {
  display: grid;
  position: absolute;
  z-index: 2;
  border-radius: inherit;
  background: color-mix(in srgb, var(--panel) 84%, transparent);
  color: var(--accent);
  pointer-events: none;
  inset: -4px;
  place-items: center;
}

.attachment-status {
  display: inline-flex;
  align-items: center;
  min-width: 0;
  margin-left: auto;
  gap: 4px;
  color: var(--muted);
  font-size: var(--text-xs);
  white-space: nowrap;
}

.attachment-failure {
  min-width: 0;
  overflow: hidden;
  color: var(--danger);
  text-overflow: ellipsis;
}

.attachment-review {
  display: flex;
  align-items: center;
  padding-bottom: 6px;
  gap: 4px;
  font-size: var(--text-xs);
}

.attachment-review span {
  flex: 1;
}

/* stylelint-disable-next-line no-descending-specificity */
.composer-toolbar:has(.attachment-status) :where(.send-button:not(.stop)) {
  display: none;
}

.composer.disabled {
  opacity: 0.68;
}

/*
 * The field sizes itself to its own content, between the four lines it opens
 * at and the ten it stops growing at. Measuring it from script instead means
 * collapsing it to its rows height on every keystroke, which rounds its height
 * to whole pixels and hands the space it gives up to the transcript for the
 * length of the measurement, clamping a reader sitting at the end away from it.
 */
/* stylelint-disable-next-line no-descending-specificity */
.composer textarea {
  display: block;
  width: 100%;
  min-height: calc(4lh + 7px);
  max-height: calc(10lh + 7px);
  padding: 4px 4px 3px;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--text);
  line-height: 1.45;
  resize: none;
  field-sizing: content;
}

.composer textarea::placeholder {
  color: var(--faint);
}

.compaction-restriction {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: var(--faint);
  font-size: var(--text-xs);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.composer-toolbar {
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 0;
}

.retry-indicator {
  display: inline-flex;
  align-items: center;
  height: var(--control-sm);
  padding: 0 4px;
  border-radius: var(--radius-sm);
  outline: 0;
  color: var(--accent);
  font-size: var(--text-xs);
  font-weight: 550;
  line-height: 1;
  white-space: nowrap;
}

.retry-indicator:focus-visible {
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 24%, transparent);
}

.send-button {
  margin-left: auto;
}

/* Phosphor's stop and triangle read larger than the old glyphs at the same
 * box size, so both are pulled in a touch inside the send/stop button. */
.send-button svg {
  font-size: 13px;
}

:global(:root[data-tau-ios] .app-shell .composer textarea) {
  min-height: var(--tau-touch-target);
  max-height: clamp(
    var(--tau-touch-target),
    calc(var(--tau-viewport-height) * 0.3),
    calc(6lh + 7px)
  );
  padding-top: 4px;
  overflow-y: auto;
  font-size: 16px;
}

:global(:root[data-tau-ios] .empty-session .composer textarea) {
  margin-top: auto;
}

/* When the header and two touch rows won't fit, put the toolbar beside the draft. */
@container ios-workspace (height < 150px) {
  :global(:root[data-tau-ios] .app-shell .composer) {
    display: grid;
    grid-template-columns: minmax(var(--tau-touch-target), 1fr) minmax(
        0,
        max-content
      );
    align-content: end;
    align-items: end;
    column-gap: 4px;
  }

  .setup-failure {
    grid-column: 1 / -1;
  }

  .composer-toolbar {
    min-width: 0;
  }
}
</style>
