<template>
  <div
    class="app-shell"
    :class="{
      'empty-workspace': workspaceShellVisible,
      'ios-workspace': isIosTarget,
      'resizing-sidebar': resizingSidebar,
      'window-inactive': !windowFocused,
    }"
    :style="{ '--sidebar-width': `${sidebarWidth}px` }"
  >
    <main
      v-if="workspaceShellVisible"
      class="first-run"
    >
      <header
        class="first-run-titlebar"
        @mousedown="handleTitlebarMouseDown"
        @dblclick="handleTitlebarDoubleClick"
      >
        <span class="first-run-project-anchor">
          <UiMenu
            v-model:open="firstRunProjectMenuOpen"
            :items="firstRunProjectMenuItems"
            side="bottom"
          >
            <template #trigger>
              <UiIconButton
                ref="firstRunProjectTrigger"
                :label="openProjectLabel"
                size="md"
                variant="fill"
                :disabled="projectActionsDisabled"
                :tooltip="false"
              >
                <UiIcon name="folder-plus" />
              </UiIconButton>
            </template>
          </UiMenu>
          <UiTooltip
            :anchor="firstRunProjectTrigger?.button"
            :text="openProjectLabel"
            shortcut="Mod+O"
            :disabled="firstRunProjectMenuOpen || projectActionsDisabled"
          />
        </span>
        <UiIconButton
          v-if="!isIosTarget"
          label="Settings"
          size="md"
          variant="fill"
          :tooltip="{ shortcut: 'Mod+,', side: 'bottom' }"
          :disabled="!commands.discover('app.settings', context())?.available"
          @click="handleSettings"
        >
          <UiIcon name="gear" />
        </UiIconButton>
        <UiIconButton
          label="Open Command Palette"
          size="md"
          variant="fill"
          :tooltip="{
            text: 'Command Palette',
            shortcut: 'Mod+K',
            side: 'bottom',
            contentClass: 'first-run-palette-tooltip',
          }"
          @click="togglePalette"
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linecap="round"
          >
            <circle
              cx="10.8"
              cy="10.8"
              r="6.5"
            />
            <path d="m16 16 5 5" />
          </svg>
        </UiIconButton>
      </header>
      <section class="first-run-content">
        <div
          v-if="preparationIndicatorVisible"
          class="first-run-preparing"
          role="status"
        >
          <UiSpinner :label="preparationLabel" />
          <span>{{ preparationLabel }}</span>
        </div>
        <template v-if="workspaceIsEmpty">
          <div class="first-run-version">
            <span class="first-run-name">tau</span>
            <span class="first-run-version-number">{{ appVersion }}</span>
          </div>
          <div class="first-run-actions">
            <UiButton
              v-if="!isIosTarget"
              ref="firstRunLocalProjectButton"
              label="Open Local Project"
              variant="ghost"
              size="md"
              @click="addLocalProject"
            />
            <UiButton
              ref="firstRunRemoteProjectButton"
              label="Open Remote Project"
              variant="ghost"
              size="md"
              :class="{ 'first-run-touch-action': isIosTarget }"
              :tooltip="isIosTarget ? false : undefined"
              @click="openRemoteProjectDialog"
            />
          </div>
        </template>
      </section>
    </main>

    <template v-else>
      <ProjectSidebar
        ref="projectSidebar"
        v-model:sidebar-width="sidebarWidth"
        v-model:resizing="resizingSidebar"
        :inert="isIosTarget && !mobileListVisible ? true : undefined"
        @show-conversation="showMobileConversation"
      />

      <main
        class="session-pane"
        :inert="mobileListVisible ? true : undefined"
        :class="{
          'empty-session': sessionIsEmpty,
          'loading-session': sessionLoading,
          'has-queue': queueVisible && !recoveryFeedback,
        }"
      >
        <SessionHeader
          ref="sessionHeader"
          :palette-open="paletteOpen"
          :project-trust-shield="untrustedProject"
          @project-trust="openProjectTrust"
          @mousedown="handleTitlebarMouseDown"
          @dblclick="handleTitlebarDoubleClick"
          @composer-focus="focusComposer"
          @back-to-sessions="focusSidebar"
          @palette-toggle="togglePalette"
          @new-session="handleNewSession"
        />

        <TranscriptSearch
          v-if="find.current.value.open && !sessionLoading && !sessionIsEmpty"
          ref="transcriptSearch"
          :query="find.current.value.query"
          :total="find.current.value.matches.length"
          :current="findOrdinal"
          :busy="find.current.value.busy"
          :pending="find.current.value.pending"
          @query="updateFindQuery"
          @navigate="navigateFind"
          @close="closeFind"
        />

        <div
          v-if="sessionLoading"
          class="session-loading"
        >
          <template v-if="loadingIndicatorVisible">
            <UiSpinner label="Loading session" />
            <span>Loading</span>
          </template>
        </div>

        <TranscriptView
          v-else-if="!sessionIsEmpty"
          :key="state.activeControllerKey"
          ref="transcriptView"
          :messages="messages"
          :search-open="find.current.value.open"
          :search-matches="find.current.value.matches"
          :active-search-match="find.current.value.activeMatch ?? undefined"
          :compacting="compacting"
          :show-working-indicator="showWorkingIndicator"
          :working-label="stopping ? 'Stopping' : 'Working'"
          :base-path="transcriptBasePath"
          :copy-paths="Boolean(activeProject?.connectionString)"
          :remote-project-path="
            activeProject?.connectionString ? activeProject.path : undefined
          "
          :session-key="state.activeControllerKey"
          :prompt="activeExtensionDialog"
          :prompt-disabled="projectActionsDisabled"
          @prompt-submit="handleExtensionSubmit"
          @prompt-cancel="cancelExtensionDialog"
          @prompt-draft="updateExtensionDraft"
          @load-history="loadEarlierHistory"
        />

        <!--
        A prompt takes the composer's place rather than sitting above it: the
        session is waiting on an answer, so there is nothing to send.
      -->
        <MessageQueue
          v-if="queueVisible && !sessionLoading && !recoveryFeedback"
          ref="messageQueue"
          :session-key="state.activeControllerKey"
          :queue="activeQueue"
          :feedback="queueFeedback"
          :busy="queueBusy"
          :failed-drafts="queueFailedDrafts"
          :can-recover="!hasContent(activeController)"
          @clear="handleQueueClear"
          @recover="handleQueueRecover"
          @dismiss="dismissQueueFeedback"
        />
        <footer
          v-if="recoveryFeedback || (!sessionLoading && !activeExtensionDialog)"
          class="composer-area"
        >
          <ReconnectStatus
            v-if="recoveryFeedback"
            :message="recoveryFeedback.message"
            :busy="feedbackActionBusy"
            :disabled="!canRecoverRuntime"
            :remote="Boolean(activeProject?.connectionString)"
            @reconnect="recoverSession"
          />
          <template v-else>
            <UiButton
              v-if="activeController?.reload?.status === 'unknown'"
              label="Recover Pi Runtime"
              :disabled="activeController.stopping"
              @click="recoverActiveReload"
            />
            <ComposerBar
              ref="composerBar"
              :reload-status="activeController?.reload?.status"
              :dragging="attachmentDragging"
              :header-element="() => sessionHeader?.header"
              @send="dispatchComposerSend"
            />
          </template>
        </footer>
      </main>
    </template>

    <CommandPalette
      v-model:open="paletteOpen"
      v-model:query="paletteQuery"
      v-model:selected-id="paletteSelectedId"
      :rows="paletteRows"
      :page-title="paletteTitle"
      :placeholder="palettePlaceholder"
      :nested="palettePage !== 'root'"
      @select="selectPaletteRow"
      @back="backPalette"
      @close="restorePaletteFocus"
    />

    <UiDialog
      v-model:open="projectTrustOpen"
      class="project-trust-dialog"
      title="Untrusted Project"
      :description="projectTrustDescription"
      :return-focus="projectTrustReturnFocus"
      :busy="projectTrustBusy"
      data-modal-size="compact"
    >
      <template #footer>
        <UiButton
          size="md"
          :label="projectTrustCloseLabel"
          :tooltip="false"
          :disabled="projectTrustBusy"
          @click="closeProjectTrust"
        />
        <UiButton
          v-if="projectTrustPhase.kind === 'offer' || projectTrustBusy"
          size="md"
          variant="primary"
          :label="projectTrustBusy ? 'Saving…' : 'Trust'"
          :tooltip="false"
          :disabled="projectTrustBusy"
          @click="grantProjectTrust"
        />
        <UiButton
          v-else-if="projectTrustRetry"
          size="md"
          variant="primary"
          :label="
            projectTrustPhase.kind === 'unconfirmed' ? 'Recheck' : 'Try Again'
          "
          :tooltip="false"
          @click="recheckProjectTrust"
        />
      </template>
    </UiDialog>
    <ProjectRenameDialog :return-focus="projectRenameReturnFocus" />
    <UiConfirmation
      :open="state.projectRemoval !== null"
      title="Remove project?"
      action="Remove"
      busy-action="Removing…"
      class-prefix="project-removal"
      :description="projectRemovalDescription"
      :busy="state.projectRemoval?.busy"
      :error="state.projectRemoval?.error"
      :return-focus="projectRemovalReturnFocus"
      @cancel="cancelProjectRemoval"
      @confirm="confirmProjectRemoval"
    />
    <AgentSettings
      v-if="!isIosTarget"
      v-model:open="settingsOpen"
      :return-focus="settingsReturnFocus"
      @scope-saved="applyLocalModelScope"
      @resources-changed="invalidateLocalSettingsResources"
    />
    <QuitConfirmation
      v-if="!isIosTarget"
      :open="quitRequest !== null"
      :session-count="quitSessionCount"
      :busy="quitBusy"
      :error="quitError"
      :title="quitTitle"
      :action="quitAction"
      @cancel="cancelQuit"
      @confirm="confirmQuit"
    />

    <FeedbackDialog
      :key="activeFeedback?.id"
      class="feedback-dialog"
      :open="feedbackDialogOpen"
      :incident="activeFeedback"
      :busy="feedbackActionBusy"
      :return-focus="feedbackReturnFocus"
      @action="handleFeedbackAction"
      @close="closeFeedback"
    />

    <RemoteDialog
      v-model:open="state.remoteDialogOpen"
      v-model:connection-string="state.remoteConnectionString"
      v-model:directory-filter="state.remoteDirectoryFilter"
      v-model:selected-index="state.remoteDirectorySelectedIndex"
      :step="state.remoteDialogStep"
      :mode="state.remoteDialogMode"
      :ios-challenge="state.remoteIosChallenge"
      :connection-error="state.remoteConnectionError"
      :invalid-destination="state.remoteDestinationInvalid"
      :connecting="state.remoteConnecting"
      :directory-options="remoteDirectoryOptions"
      :setup-pending="state.remoteSetupPending"
      :recent-destinations="state.workspace?.recentSshDestinations"
      :forget-pending="state.remoteForgetPending"
      :forget-error="state.remoteForgetError"
      :return-focus="remoteDialogReturnFocus"
      @submit-connection="submitRemoteConnection"
      @choose-directory="handleChooseDirectory"
      @select-destination="selectRecentSshDestination"
      @forget-destination="forgetRecentSshDestination"
    />
  </div>
</template>

<script setup lang="ts">
import { invoke } from '@tauri-apps/api/core';
import { type UnlistenFn, listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  provide,
  ref,
  watch,
} from 'vue';

import CommandPalette, {
  type CommandPaletteRow,
} from './components/CommandPalette.vue';
import ComposerBar from './components/ComposerBar.vue';
import FeedbackDialog from './components/FeedbackDialog.vue';
import MessageQueue from './components/MessageQueue.vue';
import ProjectRenameDialog from './components/ProjectRenameDialog.vue';
import ProjectSidebar from './components/ProjectSidebar.vue';
import QuitConfirmation from './components/QuitConfirmation.vue';
import ReconnectStatus from './components/ReconnectStatus.vue';
import RemoteDialog from './components/RemoteDialog.vue';
import SessionHeader from './components/SessionHeader.vue';
import TranscriptSearch from './components/TranscriptSearch.vue';
import TranscriptView from './components/TranscriptView.vue';
import AgentSettings from './components/settings/AgentSettings.vue';
import UiButton from './components/ui/UiButton.vue';
import UiConfirmation from './components/ui/UiConfirmation.vue';
import UiDialog from './components/ui/UiDialog.vue';
import UiIcon from './components/ui/UiIcon.vue';
import UiIconButton from './components/ui/UiIconButton.vue';
import UiMenu from './components/ui/UiMenu.vue';
import UiSpinner from './components/ui/UiSpinner.vue';
import UiTooltip from './components/ui/UiTooltip.vue';
import {
  applyLocalModelScope,
  invalidateLocalSettingsResources,
  type ProjectSummary,
  type SessionSummary,
} from './composables/state';
import useProjectTrust from './composables/useProjectTrust';
import useTau from './composables/useTau';
import { useTranscriptFind } from './composables/useTranscriptFind';
import { createAdminCodeMatcher } from './lib/admin-code';
import { adminMode, toggleAdminMode } from './lib/admin-mode';
import {
  CommandRegistry,
  formatShortcut,
  shortcutMatches,
} from './lib/app-commands';
import {
  appCommandDispatchKey,
  appCommandLookupKey,
  type AppCommandTarget,
} from './lib/app-commands/binding';
import { paletteLayerOpen } from './lib/app-commands/surface';
import appVersion from './lib/app-version';
import installAttachmentDrop from './lib/attachment-drop';
import { intakeAttachments } from './lib/attachment-input';
import { canSubmitContent, hasContent } from './lib/attachments';
import installIosViewport from './lib/ios-viewport';
import groupModelsByProvider from './lib/model-selector';
import isIosTarget from './lib/native-target';
import { recoverReload } from './lib/pi/runtime/reload';
import {
  preferredSessionPickerId,
  resolveSessionPickerTarget,
  sessionPickerEntries,
} from './lib/session-picker';
import { loadSidebarWidth } from './lib/sidebar-width';
import sshDisplayHost from './lib/ssh-host';
import { invokeTraced } from './lib/telemetry';
import { useUpdate } from './lib/update';

const attachmentDragging = ref(false);
let cleanupAttachmentDrop: (() => void) | undefined;

const NEW_SESSION_EVENT = 'tau://new-session';
const SETTINGS_EVENT = 'tau://settings';
const settingsOpen = ref(false);
let settingsOrigin: HTMLElement | undefined;
const QUIT_REQUEST_EVENT = 'tau://quit-requested';
const FULLSCREEN_VIEWER_STATE_EVENT = 'tau:fullscreen-viewer-state';

const LOADING_INDICATOR_DELAY_MS = 200;
const PREPARATION_INDICATOR_DELAY_MS = 200;
const preparationLabel = isIosTarget ? 'Loading workspace' : 'Preparing Pi';
const EDITABLE_SELECTOR = 'input, textarea, select';

interface QuitRequest {
  requestId: number;
  intent?: 'ordinary' | 'updateRestart';
  operationId?: number;
}

const transcriptView = ref<InstanceType<typeof TranscriptView>>();
const transcriptSearch = ref<InstanceType<typeof TranscriptSearch>>();
const projectSidebar = ref<InstanceType<typeof ProjectSidebar>>();
const sessionHeader = ref<InstanceType<typeof SessionHeader>>();
const composerBar = ref<InstanceType<typeof ComposerBar>>();

async function recoverActiveReload(): Promise<void> {
  await recoverReload(activeController.value);
}
const messageQueue = ref<InstanceType<typeof MessageQueue>>();
const firstRunProjectMenuOpen = ref(false);
const openProjectLabel = 'Open Project';
const firstRunProjectTrigger = ref<InstanceType<typeof UiIconButton>>();
const firstRunLocalProjectButton = ref<InstanceType<typeof UiButton>>();
const firstRunRemoteProjectButton = ref<InstanceType<typeof UiButton>>();
const windowFocused = ref(true);
const loadingIndicatorVisible = ref(false);
const preparationIndicatorVisible = ref(false);
const sidebarWidth = ref(loadSidebarWidth());
const resizingSidebar = ref(false);
const mobileListRequested = ref(false);
let cleanupIosViewport: (() => void) | undefined;
const quitRequest = ref<QuitRequest | null>(null);
const quitSessionCount = ref(0);
const quitBusy = ref(false);
const quitError = ref('');
const feedbackFocusTarget = ref<HTMLElement>();
const fullscreenViewerOpen = ref(false);
const adminCode = createAdminCodeMatcher(isEditableTarget);
const update = useUpdate();
let unlistenWindowFocus: UnlistenFn | undefined;
let unlistenNewSessionMenu: UnlistenFn | undefined;
let unlistenSettingsMenu: UnlistenFn | undefined;
let unlistenQuitRequest: UnlistenFn | undefined;
let loadingIndicatorTimer: ReturnType<typeof setTimeout> | undefined;
let preparationIndicatorTimer: ReturnType<typeof setTimeout> | undefined;
const {
  state,
  activeController,
  activeFeedback,
  activeProject,
  projectActionsDisabled,
  messages,
  canDraft,
  activeQueue,
  queueFeedback,
  dismissQueueFeedback,
  queueBusy,
  queueFailedDrafts,
  clearQueue,
  recoverQueueDraft,
  streaming,
  compacting,
  stopping,
  promptSubmitting,
  inProgressSessionCount,
  activeExtensionDialog,
  sessionLoading,
  initialize,
  acknowledgeFeedback,
  archiveSession,
  unarchiveSession,
  canArchiveSession,
  canRecoverRuntime,
  canRenameSession,
  canCompose,
  canQueue,
  extensionCommandDraft,
  efforts,
  effortLabels,
  models,
  currentModelProvider,
  currentModelId,
  currentEffort,
  selectModel,
  selectEffort,
  settingsDisabled,
  projectSessions,
  selectSession,
  activateProject,
  toggleProject,
  openProjectRename,
  requestProjectRemoval,
  cancelProjectRemoval,
  confirmProjectRemoval,
  isSessionUnread,
  markSessionRead,
  markSessionUnread,
  stop,
  addLocalProject,
  openRemoteProjectDialog,
  dispose,
  closeRemoteProjectDialog,
  submitRemoteConnection,
  chooseRemoteDirectory,
  selectRecentSshDestination,
  forgetRecentSshDestination,
  newSession,
  sendMessage,
  recoverSession,
  loadEarlierHistory,
  submitExtensionDialog,
  cancelExtensionDialog,
} = useTau();
const {
  open: projectTrustOpen,
  untrusted: untrustedProject,
  phase: projectTrustPhase,
  busy: projectTrustBusy,
  description: projectTrustDescription,
  show: showProjectTrust,
  close: closeProjectTrust,
  recheck: recheckProjectTrust,
  grant: grantProjectTrust,
  returnFocus: projectTrustOrigin,
} = useProjectTrust(activeController, activeProject);
const projectTrustRetry = computed(() =>
  ['unconfirmed', 'unavailable', 'mismatch'].includes(
    projectTrustPhase.value.kind,
  ),
);
const projectTrustCloseLabel = computed(() =>
  ['saved', 'unsupported'].includes(projectTrustPhase.value.kind)
    ? 'Close'
    : 'Cancel',
);

/**
 * An indicator without a state still reserves its slot, so it stays hidden
 * from assistive tech until it carries a meaning worth announcing. UiStatusDot
 * renders that itself from the label.
 */

type PalettePage = 'root' | 'sessions' | 'projects' | 'models' | 'efforts';
type CommandContext = {
  projectPath: string;
  sessionId: string;
  blocked: boolean;
};
const platform = /Mac|iPhone|iPad/.test(navigator.platform) ? 'mac' : 'non-mac';
const paletteOpen = ref(false);
watch(
  paletteOpen,
  (open) => {
    paletteLayerOpen.value = open;
  },
  { flush: 'sync' },
);
const paletteQuery = ref('');
const paletteSelectedId = ref<string | null>(null);
const palettePage = ref<PalettePage>('root');
const paletteOrigin = ref<HTMLElement>();
const paletteSelection = ref({ projectPath: '', sessionId: '' });
const rootSelection = ref<string | null>(null);
const rootQuery = ref('');
const paletteTitle = computed(
  () =>
    ({
      root: 'Command Palette',
      sessions: 'Switch Session',
      projects: 'Switch Project',
      models: 'Choose Model',
      efforts: 'Choose Thinking Effort',
    })[palettePage.value],
);
const palettePlaceholder = computed(
  () =>
    ({
      root: 'Search commands…',
      sessions: 'Search sessions…',
      projects: 'Search projects…',
      models: 'Search models…',
      efforts: 'Search efforts…',
    })[palettePage.value],
);
function navigationBlockingSurface(): boolean {
  return Boolean(
    settingsOpen.value ||
    state.projectRename ||
    state.projectRemoval ||
    quitRequest.value ||
    state.remoteDialogOpen ||
    projectTrustOpen.value ||
    feedbackDialogOpen.value ||
    fullscreenViewerOpen.value ||
    sessionHeader.value?.renaming ||
    document.querySelector('.issue-report-popover[data-state="open"]'),
  );
}
const context = (pinned = false): CommandContext => {
  return {
    projectPath: pinned
      ? paletteSelection.value.projectPath
      : state.activeProjectPath,
    sessionId: pinned
      ? paletteSelection.value.sessionId
      : state.activeSessionId,
    blocked: navigationBlockingSurface(),
  };
};
const commandProject = (ctx: CommandContext): ProjectSummary | undefined =>
  state.workspace?.projects.find((project) => project.path === ctx.projectPath);
const commandSession = (ctx: CommandContext): SessionSummary | undefined => {
  const project = commandProject(ctx);
  if (!project) return undefined;
  return (
    projectSessions(project).find((s) => s.id === ctx.sessionId) ??
    project.sessions.find((s) => s.id === ctx.sessionId)
  );
};
const find = useTranscriptFind({
  activeController,
  controllers: () => state.controllers,
  messages,
});
const findOrigins = new Map<string, HTMLElement>();
const findOrdinal = computed(() => {
  const current = find.current.value;
  return current.activeMatch
    ? current.matches.indexOf(current.activeMatch) + 1
    : 0;
});
watch(
  () =>
    state.controllers
      .filter((controller) => !controller.disposed)
      .map((controller) => controller.key),
  (keys) => {
    for (const key of findOrigins.keys())
      if (!keys.includes(key)) findOrigins.delete(key);
  },
);
watch(
  () => state.activeControllerKey,
  () => transcriptView.value?.cancelSearchNavigation(),
  { flush: 'sync' },
);
watch(find.revealRequest, (request) => {
  if (
    !request ||
    request.key !== state.activeControllerKey ||
    !find.current.value.open
  )
    return;
  void nextTick(() => {
    if (
      request.key === state.activeControllerKey &&
      find.revealRequest.value === request &&
      find.current.value.open
    )
      void transcriptView.value?.revealSearchMatch(request.match);
  });
});
function openFind(): void {
  const origin =
    document.activeElement instanceof HTMLElement &&
    !document.activeElement.closest('.command-palette')
      ? document.activeElement
      : paletteOrigin.value;
  if (!find.current.value.open && origin && origin !== document.body)
    findOrigins.set(state.activeControllerKey, origin);
  find.open();
  void nextTick(() => {
    if (!context().blocked && !paletteOpen.value)
      transcriptSearch.value?.focus(true);
  });
}
function updateFindQuery(query: string): void {
  transcriptView.value?.cancelSearchNavigation();
  find.setQuery(query);
}
function navigateFind(direction: number): void {
  if (context().blocked || find.current.value.pending) return;
  find.navigate(direction);
  transcriptSearch.value?.focus();
}
function closeFind(): void {
  if (context().blocked || paletteOpen.value) return;
  const key = state.activeControllerKey;
  transcriptView.value?.cancelSearchNavigation();
  find.close();
  void nextTick(() => {
    if (
      key !== state.activeControllerKey ||
      context().blocked ||
      paletteOpen.value
    )
      return;
    const origin = findOrigins.get(key);
    if (
      origin?.isConnected &&
      !origin.closest('.transcript-search') &&
      !origin.matches(':disabled')
    )
      origin.focus({ preventScroll: true });
    else focusAfterPaletteNavigation();
  });
}

const commands = new CommandRegistry<CommandContext>();
function controlContext(target?: AppCommandTarget): CommandContext {
  return { ...context(), ...target };
}
provide(appCommandDispatchKey, (id, target) => {
  void commands.dispatch(id, controlContext(target));
});
provide(appCommandLookupKey, (id, target) => {
  const entry = commands.discover(id, controlContext(target));
  return (
    entry && {
      title: entry.title,
      shortcut: entry.definition.shortcuts?.[0]?.shortcut,
      available: entry.available,
    }
  );
});
const bindings: Array<{ id: string; shortcut: string }> = [];
function register(
  id: string,
  title: string | ((ctx: CommandContext) => string),
  shortcut: string | undefined,
  available: (ctx: CommandContext) => boolean,
  execute: (ctx: CommandContext) => void | Promise<void>,
  group = 'Navigation',
  variantGroup?: string,
  scope = 'app',
): void {
  if (shortcut && scope === 'app' && !variantGroup)
    bindings.push({ id, shortcut });
  commands.register({
    id,
    title,
    palette: true,
    group,
    ...(shortcut ? { shortcuts: [{ shortcut, scope, variantGroup }] } : {}),
    availability: (ctx) =>
      available(ctx)
        ? { available: true }
        : { available: false, reason: 'Unavailable' },
    execute,
  });
}
function safe(ctx: CommandContext): boolean {
  return !ctx.blocked && !projectActionsDisabled.value;
}
function active(ctx: CommandContext): boolean {
  return safe(ctx) && Boolean(commandProject(ctx));
}
function session(ctx: CommandContext): boolean {
  return active(ctx) && Boolean(commandSession(ctx));
}
function currentSession(ctx: CommandContext): boolean {
  return (
    session(ctx) &&
    ctx.projectPath === state.activeProjectPath &&
    ctx.sessionId === state.activeSessionId
  );
}
function page(value: PalettePage): void {
  rootQuery.value = paletteQuery.value;
  rootSelection.value = paletteSelectedId.value;
  palettePage.value = value;
  paletteQuery.value = '';
  paletteSelectedId.value =
    value === 'sessions'
      ? preferredSessionPickerId(
          sessionPickerEntries(
            state.workspace?.projects ?? [],
            projectSessions,
          ),
          state.activeProjectPath,
          state.activeSessionId,
        )
      : value === 'models'
        ? `${currentModelProvider.value}/${currentModelId.value}`
        : value === 'efforts'
          ? currentEffort.value
          : value === 'projects'
            ? state.activeProjectPath
            : null;
  void nextTick(() =>
    document.querySelector<HTMLInputElement>('.command-palette input')?.focus(),
  );
}
register(
  'session.new',
  'New Session',
  'Mod+N',
  active,
  async (ctx) => {
    const project = commandProject(ctx);
    if (project) await newSession(project);
  },
  'Session',
);
const firstRunProjectMenuItems = [
  ...(!isIosTarget
    ? [
        {
          label: 'Open Local Project',
          run: (): void => {
            void commands.dispatch('project.openLocal', context());
          },
        },
      ]
    : []),
  {
    label: 'Open Remote Project',
    run: (): void => {
      void commands.dispatch('project.openRemote', context());
    },
  },
];
register(
  'project.open',
  'Open Project',
  'Mod+O',
  safe,
  () => {
    if (projectSidebar.value) projectSidebar.value.openProjectMenu();
    else firstRunProjectMenuOpen.value = true;
  },
  'Project',
);
if (!isIosTarget) {
  register(
    'project.openLocal',
    'Open Local Project',
    'Mod+Shift+O',
    safe,
    async () => {
      await addLocalProject();
    },
    'Project',
  );
}
register(
  'project.openRemote',
  'Open Remote Project',
  'Mod+Alt+O',
  safe,
  () => openRemoteProjectDialog(),
  'Project',
);
register(
  'session.switch',
  'Switch Session',
  'Mod+P',
  (ctx) => safe(ctx) && Boolean(state.workspace?.projects.length),
  () => {
    if (!paletteOpen.value) openPalette();
    page('sessions');
  },
);
register(
  'project.switch',
  'Switch Project',
  'Mod+Shift+P',
  (ctx) => safe(ctx) && Boolean(state.workspace?.projects.length),
  () => {
    if (!paletteOpen.value) openPalette();
    page('projects');
  },
);
register(
  'session.rename',
  'Rename Session',
  'Mod+Shift+R',
  (ctx) => currentSession(ctx) && canRenameSession.value,
  () => sessionHeader.value?.beginRename(),
  'Session',
);
register(
  'session.archive',
  'Archive Session',
  'Mod+Shift+A',
  (ctx) =>
    session(ctx) &&
    Boolean(
      commandSession(ctx) &&
      !commandSession(ctx)?.archived &&
      canArchiveSession(commandProject(ctx)!, commandSession(ctx)!),
    ),
  (ctx) => archiveSession(commandProject(ctx)!, commandSession(ctx)!),
  'Session',
  'archive',
);
register(
  'session.unarchive',
  'Unarchive Session',
  'Mod+Shift+A',
  (ctx) => session(ctx) && Boolean(commandSession(ctx)?.archived),
  (ctx) => unarchiveSession(commandProject(ctx)!, commandSession(ctx)!),
  'Session',
  'archive',
);
register(
  'session.markRead',
  'Mark as Read',
  'Mod+Shift+U',
  (ctx) =>
    session(ctx) &&
    Boolean(isSessionUnread(commandProject(ctx)!, commandSession(ctx)!)),
  (ctx) => markSessionRead(commandProject(ctx)!, commandSession(ctx)!),
  'Session',
  'read',
);
register(
  'session.markUnread',
  'Mark as Unread',
  'Mod+Shift+U',
  (ctx) =>
    session(ctx) &&
    !isSessionUnread(commandProject(ctx)!, commandSession(ctx)!),
  (ctx) => markSessionUnread(commandProject(ctx)!, commandSession(ctx)!),
  'Session',
  'read',
);
register(
  'sidebar.toggleArchived',
  () =>
    projectSidebar.value?.showingArchived
      ? 'Show Active Sessions'
      : 'Show Archived Sessions',
  'Mod+Shift+H',
  (ctx) => safe(ctx) && (!isIosTarget || Boolean(projectSidebar.value)),
  () => focusSidebar('toggle-archive'),
);
register(
  'project.expand',
  'Expand Project',
  undefined,
  (ctx) => active(ctx) && Boolean(commandProject(ctx)?.collapsed),
  (ctx) => toggleProject(commandProject(ctx)!),
  'Project',
);
register(
  'project.collapse',
  'Collapse Project',
  undefined,
  (ctx) => active(ctx) && !commandProject(ctx)?.collapsed,
  (ctx) => toggleProject(commandProject(ctx)!),
  'Project',
);
register(
  'project.moveUp',
  'Move Project Up',
  undefined,
  (ctx) =>
    active(ctx) &&
    (state.workspace?.projects.findIndex((p) => p.path === ctx.projectPath) ??
      0) > 0,
  (ctx) => projectSidebar.value?.moveProject(ctx.projectPath, 'up'),
  'Project',
);
register(
  'project.moveDown',
  'Move Project Down',
  undefined,
  (ctx) =>
    active(ctx) &&
    (state.workspace?.projects.findIndex((p) => p.path === ctx.projectPath) ??
      -1) <
      (state.workspace?.projects.length ?? 0) - 1,
  (ctx) => projectSidebar.value?.moveProject(ctx.projectPath, 'down'),
  'Project',
);
register(
  'project.rename',
  'Rename Project…',
  undefined,
  active,
  (ctx) => {
    const origin = document.activeElement;
    if (origin instanceof HTMLElement && origin.closest('[role="menu"]'))
      renameOrigin = projectSidebar.value?.projectActionAnchor(ctx.projectPath);
    else if (
      origin instanceof HTMLElement &&
      origin !== document.body &&
      !origin.closest('.command-palette')
    )
      renameOrigin = origin;
    openProjectRename(commandProject(ctx)!);
  },
  'Project',
);
register(
  'project.remove',
  'Remove Project',
  undefined,
  active,
  (ctx) => {
    if (
      document.activeElement instanceof HTMLElement &&
      document.activeElement !== document.body &&
      !document.activeElement.closest('.command-palette')
    ) {
      // Menu items disappear; use the project's persistent trigger instead.
      removalOrigin = document.activeElement.closest('.ui-menu')
        ? projectSidebar.value?.projectActionAnchor(ctx.projectPath)
        : document.activeElement;
    }
    requestProjectRemoval(commandProject(ctx)!);
  },
  'Project',
);
register(
  'focus.composer',
  'Focus Composer',
  undefined,
  (ctx) => safe(ctx) && Boolean(composerBar.value),
  () => composerBar.value?.focus(),
);
register(
  'focus.sidebar',
  'Focus Sidebar',
  undefined,
  (ctx) => safe(ctx) && (!isIosTarget || Boolean(projectSidebar.value)),
  () => focusSidebar(),
);
register(
  'transcript.find',
  'Find in Transcript',
  'Mod+F',
  (ctx) =>
    safe(ctx) &&
    !sessionLoading.value &&
    Boolean(
      activeController.value && transcriptView.value && messages.value.length,
    ),
  openFind,
);
register(
  'focus.transcript',
  'Focus Transcript',
  undefined,
  (ctx) => safe(ctx) && Boolean(transcriptView.value),
  () => {
    const el = document.querySelector<HTMLElement>('.transcript');
    if (el) {
      el.tabIndex = -1;
      el.focus({ preventScroll: true });
    }
  },
);
register(
  'model.choose',
  'Choose Model',
  'Mod+Shift+M',
  (ctx) => currentSession(ctx) && !settingsDisabled.value,
  () => {
    if (!paletteOpen.value) openPalette();
    page('models');
  },
  'Composer',
);
register(
  'effort.choose',
  'Choose Thinking Effort',
  'Mod+Shift+E',
  (ctx) =>
    currentSession(ctx) && !settingsDisabled.value && efforts.value.length > 0,
  () => {
    if (!paletteOpen.value) openPalette();
    page('efforts');
  },
  'Composer',
);
register(
  'composer.send',
  () => (streaming.value ? 'Queue Steering Message' : 'Send Message'),
  isIosTarget ? undefined : 'Enter',
  (ctx) =>
    currentSession(ctx) &&
    (streaming.value
      ? canQueue.value && !extensionCommandDraft.value
      : canCompose.value) &&
    canSubmitContent(activeController.value),
  () => handleComposerSend('steer'),
  'Composer',
  undefined,
  'composer',
);
register(
  'composer.followUp',
  'Queue Follow-up Message',
  'Mod+Enter',
  (ctx) =>
    currentSession(ctx) &&
    canQueue.value &&
    !extensionCommandDraft.value &&
    canSubmitContent(activeController.value),
  () => handleComposerSend('followUp'),
  'Composer',
  undefined,
  'composer',
);
register(
  'composer.stop',
  'Stop Pi',
  'Mod+.',
  (ctx) =>
    currentSession(ctx) &&
    streaming.value &&
    !stopping.value &&
    !compacting.value &&
    canDraft.value,
  () => stop(),
  'Composer',
);
register(
  'queue.clear',
  'Clear Queued Messages',
  undefined,
  (ctx) =>
    currentSession(ctx) &&
    !queueBusy.value &&
    Boolean(
      activeQueue.value.steering.length || activeQueue.value.followUp.length,
    ),
  handleQueueClear,
  'Composer',
);
register(
  'queue.review',
  'Review Unsent Messages',
  'Mod+Shift+D',
  (ctx) => currentSession(ctx) && queueFailedDrafts.value.length > 0,
  () => messageQueue.value?.openReview(),
  'Composer',
);
if (!isIosTarget) {
  register(
    'app.updates',
    'Show Update Status',
    undefined,
    (ctx) => safe(ctx) && !workspaceShellVisible.value,
    () => projectSidebar.value?.openUpdateStatus(),
    'App',
  );
  register(
    'app.checkUpdates',
    'Check for Updates',
    undefined,
    (ctx) => safe(ctx) && !workspaceShellVisible.value,
    () => update.check(true),
    'App',
  );
}
if (!isIosTarget) {
  register(
    'app.settings',
    'Settings',
    'Mod+,',
    (ctx) => safe(ctx) && !activeExtensionDialog.value,
    () => {
      const focused = document.activeElement;
      settingsOrigin =
        focused instanceof HTMLElement && focused !== document.body
          ? focused
          : paletteOrigin.value;
      settingsOpen.value = true;
    },
    'App',
  );
}
function handleSettings(): void {
  void commands.dispatch('app.settings', context());
}
function settingsReturnFocus(): HTMLElement | undefined {
  return (
    otherModalFocus('agent-settings') ??
    [
      settingsOrigin,
      composerBar.value?.input,
      firstRunFocusTarget(),
      document.querySelector<HTMLElement>('.session-palette-button'),
    ].find((target) => target?.isConnected && !target.matches(':disabled')) ??
    undefined
  );
}
register(
  'app.reportIssue',
  'Report an Issue',
  undefined,
  (ctx) => safe(ctx) && adminMode.value && Boolean(projectSidebar.value),
  () => projectSidebar.value?.openIssueReporter(),
  'App',
);
if (!isIosTarget) {
  register(
    'app.quit',
    'Quit Tau',
    'Mod+Q',
    (ctx) => !ctx.blocked,
    async () => {
      await invokeTraced('request_quit');
    },
    'App',
  );
}
register(
  'history.load',
  'Load Earlier Messages',
  'Mod+Shift+B',
  (ctx) =>
    currentSession(ctx) &&
    Boolean(activeController.value?.historyLayers.length),
  () => loadEarlierHistory(),
);
register(
  'remote.reconnect',
  () =>
    activeProject.value?.connectionString
      ? 'Reconnect Remote Session'
      : 'Retry Session',
  'Mod+Shift+C',
  (ctx) => currentSession(ctx) && canRecoverRuntime.value,
  () => recoverSession(),
  'Session',
);
register(
  'session.next',
  'Next Session',
  undefined,
  (ctx) =>
    active(ctx) &&
    projectSessions(commandProject(ctx)!).some((s) => !s.archived),
  () => navigateSession(1),
);
register(
  'session.previous',
  'Previous Session',
  undefined,
  (ctx) =>
    active(ctx) &&
    projectSessions(commandProject(ctx)!).some((s) => !s.archived),
  () => navigateSession(-1),
);
function navigateSession(direction: number): void {
  const project = activeProject.value;
  if (!project) return;
  const list = projectSessions(project).filter((s) => !s.archived);
  const index = list.findIndex((s) => s.id === state.activeSessionId);
  const target =
    list[index < 0 ? (direction > 0 ? 0 : list.length - 1) : index + direction];
  if (target) void selectSession(project, target);
}
const paletteRows = computed<CommandPaletteRow[]>(() => {
  if (palettePage.value === 'root') {
    const ctx = context(true);
    return commands.palette(ctx).map(({ definition, title }) => ({
      id: definition.id,
      title: [
        'session.switch',
        'project.switch',
        'model.choose',
        'effort.choose',
        'project.open',
      ].includes(definition.id)
        ? `${title}…`
        : title,
      shortcut: definition.shortcuts?.[0]
        ? formatShortcut(definition.shortcuts[0].shortcut, platform)
        : undefined,
      detail: ['project.remove', 'project.rename'].includes(definition.id)
        ? [
            commandProject(ctx)?.name,
            commandProject(ctx)?.connectionString,
            commandProject(ctx)?.workingDirectory,
          ]
            .filter(Boolean)
            .join(' · ')
        : [
              'session.archive',
              'session.unarchive',
              'session.markRead',
              'session.markUnread',
            ].includes(definition.id)
          ? commandSession(ctx)?.title
          : undefined,
    }));
  }
  if (palettePage.value === 'sessions')
    return sessionPickerEntries(
      state.workspace?.projects ?? [],
      projectSessions,
    ).map((entry) => ({
      id: entry.id,
      title: entry.session.title,
      detail:
        entry.projectPath === state.activeProjectPath &&
        entry.sessionId === state.activeSessionId
          ? 'Current'
          : entry.session.lastActive,
      section: { id: entry.projectPath, label: entry.projectName },
    }));
  if (palettePage.value === 'projects')
    return (state.workspace?.projects ?? []).map((p) => ({
      id: p.path,
      title: p.name,
      detail: p.connectionString ?? p.workingDirectory,
    }));
  if (palettePage.value === 'models')
    return groupModelsByProvider(models.value).flatMap(
      ({ id, label, models }) => {
        const section = { id, label };
        return models.map((model) => ({
          id: `${id}/${model.id}`,
          title: model.name,
          searchText: model.id,
          section,
        }));
      },
    );
  return efforts.value.map((effort) => ({
    id: effort,
    title: effortLabels[effort],
  }));
});
function openPalette(): void {
  if (state.projectRename || state.projectRemoval || quitRequest.value) return;
  sessionHeader.value?.preparePaletteOpen();
  paletteOrigin.value =
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : undefined;
  paletteSelection.value = {
    projectPath: state.activeProjectPath,
    sessionId: state.activeSessionId,
  };
  palettePage.value = 'root';
  paletteQuery.value = '';
  paletteSelectedId.value = null;
  paletteOpen.value = true;
}
function focusAfterPaletteNavigation(): void {
  void nextTick(() => {
    if (navigationBlockingSurface()) return;
    const prompt = activeExtensionDialog.value
      ? document.querySelector<HTMLElement>('.session-pane .extension-prompt')
      : null;
    if (prompt) {
      const origin = paletteOrigin.value;
      const control =
        origin?.isConnected &&
        prompt.contains(origin) &&
        origin.matches(':not(:disabled)')
          ? origin
          : prompt.querySelector<HTMLElement>(
              '[role="option"][aria-selected="true"]:not(:disabled), input:not(:disabled), textarea:not(:disabled), .extension-prompt-actions button:not(:disabled)',
            );
      control?.focus({ preventScroll: true });
    } else composerBar.value?.focus();
  });
}
function restorePaletteFocus(): void {
  void nextTick(() => {
    if (state.projectRename || state.projectRemoval || quitRequest.value)
      return;
    if (
      paletteOrigin.value?.isConnected &&
      paletteOrigin.value !== document.body
    )
      paletteOrigin.value.focus({ preventScroll: true });
    else focusAfterPaletteNavigation();
  });
}
function togglePalette(): void {
  if (paletteOpen.value) {
    paletteOpen.value = false;
    restorePaletteFocus();
  } else openPalette();
}
function backPalette(): void {
  palettePage.value = 'root';
  paletteQuery.value = rootQuery.value;
  paletteSelectedId.value = rootSelection.value;
  void nextTick(() =>
    document.querySelector<HTMLInputElement>('.command-palette input')?.focus(),
  );
}
async function selectPaletteRow(id: string): Promise<void> {
  if (palettePage.value === 'root') {
    const ctx = context(true);
    if (!commands.palette(ctx).some(({ definition }) => definition.id === id))
      return;
    const nested = [
      'session.switch',
      'project.switch',
      'model.choose',
      'effort.choose',
    ].includes(id);
    if (!nested) {
      if (id === 'project.remove') removalOrigin = paletteOrigin.value;
      if (id === 'project.rename') renameOrigin = paletteOrigin.value;
      paletteOpen.value = false;
      await nextTick();
      composerBar.value?.closeSelectors();
      projectSidebar.value?.closeProjectMenu();
    }
    const result = await commands.dispatch(id, ctx);
    if (result.status !== 'executed' && !nested) paletteOpen.value = true;
    else if (
      !nested &&
      ![
        'queue.review',
        'transcript.find',
        'focus.composer',
        'focus.sidebar',
        'focus.transcript',
      ].includes(id) &&
      !(isIosTarget && id === 'sidebar.toggleArchived')
    ) {
      if (['session.new', 'session.next', 'session.previous'].includes(id))
        focusAfterPaletteNavigation();
      else if (!context().blocked) restorePaletteFocus();
    }
    return;
  }
  const ctx = context(true);
  if (ctx.blocked || projectActionsDisabled.value) return;
  if (palettePage.value === 'sessions') {
    const target = resolveSessionPickerTarget(
      id,
      state.workspace?.projects ?? [],
      projectSessions,
    );
    if (!target) return;
    paletteOpen.value = false;
    composerBar.value?.closeSelectors();
    projectSidebar.value?.showActiveSessions();
    void selectSession(target.project, target.session);
    focusAfterPaletteNavigation();
  } else if (palettePage.value === 'projects') {
    const target = state.workspace?.projects.find((p) => p.path === id);
    if (!target) return;
    paletteOpen.value = false;
    composerBar.value?.closeSelectors();
    projectSidebar.value?.showActiveSessions();
    activateProject(target);
    focusAfterPaletteNavigation();
  } else if (palettePage.value === 'models') {
    if (
      ctx.blocked ||
      !currentSession(ctx) ||
      settingsDisabled.value ||
      !models.value.some((m) => `${m.provider}/${m.id}` === id)
    )
      return;
    paletteOpen.value = false;
    composerBar.value?.closeSelectors();
    void selectModel(id);
    void nextTick(() => composerBar.value?.focus());
  } else {
    const effort = efforts.value.find((e) => e === id);
    if (
      !effort ||
      ctx.blocked ||
      !currentSession(ctx) ||
      settingsDisabled.value
    )
      return;
    paletteOpen.value = false;
    composerBar.value?.closeSelectors();
    void selectEffort(effort);
    void nextTick(() => composerBar.value?.focus());
  }
}

const recoveryFeedback = computed(() =>
  activeFeedback.value?.action === 'reconnect'
    ? activeFeedback.value
    : undefined,
);
const feedbackDialogOpen = computed(
  () =>
    Boolean(activeFeedback.value) &&
    !recoveryFeedback.value &&
    !projectTrustOpen.value &&
    quitRequest.value === null &&
    !state.remoteDialogOpen &&
    !state.projectRename &&
    !state.projectRemoval &&
    !fullscreenViewerOpen.value,
);
const quitTitle = computed(() =>
  quitRequest.value?.intent === 'updateRestart' ? 'Restart Tau?' : 'Quit Tau?',
);
const quitAction = computed(() =>
  quitRequest.value?.intent === 'updateRestart' ? 'Restart' : 'Quit',
);
const feedbackActionBusy = computed(() => {
  switch (activeFeedback.value?.action) {
    case 'initialize':
      return state.initializing;
    case 'reconnect':
      return Boolean(
        activeController.value?.recoveringRuntime ||
        activeController.value?.starting,
      );
    default:
      return false;
  }
});
commands.register({
  id: 'feedback.action',
  title: 'Retry',
  shortcuts: [{ shortcut: 'Mod+Enter', scope: 'feedback-dialog' }],
  availability: () =>
    feedbackDialogOpen.value &&
    activeFeedback.value?.action &&
    !feedbackActionBusy.value
      ? { available: true }
      : { available: false, reason: 'Feedback action unavailable' },
  execute: () => handleFeedbackAction(),
});
const workspaceIsEmpty = computed(
  () => state.workspace !== null && state.workspace.projects.length === 0,
);
const workspaceShellVisible = computed(
  () => state.workspace === null || workspaceIsEmpty.value,
);
const mobileListVisible = computed(
  () => isIosTarget && (mobileListRequested.value || !activeController.value),
);
const sessionIsEmpty = computed(
  () =>
    canDraft.value &&
    !sessionLoading.value &&
    messages.value.length === 0 &&
    !compacting.value &&
    !activeExtensionDialog.value,
);
const queueVisible = computed(() =>
  Boolean(
    activeQueue.value.steering.length ||
    activeQueue.value.followUp.length ||
    queueFeedback.value ||
    queueFailedDrafts.value.length,
  ),
);
const transcriptBasePath = computed(
  () => activeProject.value?.workingDirectory,
);
const showWorkingIndicator = computed(() => {
  if (stopping.value) return true;
  if (!streaming.value || compacting.value) return false;
  return messages.value[messages.value.length - 1]?.kind !== 'assistant';
});
const remoteDirectoryOptions = computed(() => {
  if (!state.remoteWorkingDirectory) return [];
  const options = [] as Array<{
    name: string;
    path: string;
    kind: 'back' | 'select' | 'forward';
  }>;
  const previousDirectory =
    state.remoteWorkingDirectory === state.remoteDirectoryRoot
      ? undefined
      : state.remoteDirectoryHistory[state.remoteDirectoryHistory.length - 1];
  if (previousDirectory) {
    options.push({
      name: 'Go Back',
      path: previousDirectory,
      kind: 'back',
    });
  }
  options.push({
    name: `Select ${state.remoteWorkingDirectory}`,
    path: state.remoteWorkingDirectory,
    kind: 'select',
  });
  options.push(
    ...state.remoteDirectories.map((directory) => ({
      ...directory,
      kind: 'forward' as const,
    })),
  );

  const filter = state.remoteDirectoryFilter.trim().toLocaleLowerCase();
  return options.filter((option) => {
    const name = option.name.toLocaleLowerCase();
    if (option.kind === 'forward' && option.name.startsWith('.')) {
      return filter === name;
    }
    return !filter || name.includes(filter);
  });
});

if (!isIosTarget) {
  watch(
    () => !workspaceShellVisible.value,
    (available) => {
      update.setInteractiveAvailable(available);
      void invokeTraced('set_check_for_updates_menu_enabled', {
        enabled: available,
      }).catch(() => undefined);
    },
    { immediate: true, flush: 'sync' },
  );
}

watch(
  [
    (): string | undefined => state.activeControllerKey,
    paletteOpen,
    fullscreenViewerOpen,
    activeExtensionDialog,
    canDraft,
    recoveryFeedback,
    sessionLoading,
    (): boolean => navigationBlockingSurface(),
  ],
  () => {
    attachmentDragging.value = false;
  },
);

onMounted(() => {
  if (!isIosTarget)
    cleanupAttachmentDrop = installAttachmentDrop({
      contains: (target) =>
        target instanceof Element &&
        Boolean(target.closest('.session-pane')) &&
        !target.closest('.session-header, .ui-menu, [role="dialog"], [inert]'),
      enabled: () =>
        Boolean(
          composerBar.value?.input &&
          canDraft.value &&
          !paletteOpen.value &&
          !navigationBlockingSurface() &&
          !activeExtensionDialog.value &&
          !recoveryFeedback.value &&
          !document.querySelector(
            '[role="dialog"][data-state="open"], .ui-menu',
          ),
        ),
      highlight: (active) => {
        attachmentDragging.value = active;
      },
      attach: (files) => {
        const controller = activeController.value;
        if (controller) {
          void intakeAttachments(controller, files);
          composerBar.value?.focus();
        }
      },
      reject: (message) => {
        if (activeController.value)
          activeController.value.attachmentError = message;
      },
    });
  if (isIosTarget) cleanupIosViewport = installIosViewport();
  else update.initialize();
  void initialize();
  if (!isIosTarget) {
    void watchWindowFocus();
    void watchMenuActions();
  }
  document.addEventListener('contextmenu', handleDocumentContextMenu);
  document.addEventListener('keydown', handleDocumentKeydown);
  window.addEventListener('keydown', handlePaletteEscape, true);
  window.addEventListener(
    FULLSCREEN_VIEWER_STATE_EVENT,
    handleFullscreenViewerState,
  );
});
onBeforeUnmount(() => {
  cleanupAttachmentDrop?.();
  paletteLayerOpen.value = false;
  cleanupIosViewport?.();
  if (!isIosTarget) update.dispose();
  dispose();
  clearTimeout(loadingIndicatorTimer);
  clearTimeout(preparationIndicatorTimer);
  unlistenWindowFocus?.();
  unlistenNewSessionMenu?.();
  unlistenSettingsMenu?.();
  unlistenQuitRequest?.();
  document.removeEventListener('contextmenu', handleDocumentContextMenu);
  document.removeEventListener('keydown', handleDocumentKeydown);
  window.removeEventListener('keydown', handlePaletteEscape, true);
  window.removeEventListener(
    FULLSCREEN_VIEWER_STATE_EVENT,
    handleFullscreenViewerState,
  );
});

watch(
  () => state.initializing && state.workspace === null,
  (preparing) => {
    clearTimeout(preparationIndicatorTimer);
    preparationIndicatorVisible.value = false;
    if (!preparing) return;
    preparationIndicatorTimer = setTimeout(() => {
      preparationIndicatorVisible.value = true;
    }, PREPARATION_INDICATOR_DELAY_MS);
  },
  { immediate: true },
);

function firstRunFocusTarget(): HTMLButtonElement | undefined {
  return (
    firstRunLocalProjectButton.value?.button ??
    firstRunRemoteProjectButton.value?.button
  );
}

watch(workspaceIsEmpty, (empty) => {
  if (!empty) return;
  mobileListRequested.value = false;
  void nextTick(() => {
    if (!paletteOpen.value && !navigationBlockingSurface())
      firstRunFocusTarget()?.focus();
  });
});

watch(activeExtensionDialog, (dialog) => {
  const focused = document.activeElement;
  const needsRepair =
    focused === document.body ||
    (focused instanceof HTMLElement &&
      Boolean(focused.closest('.extension-prompt')));
  void nextTick(() => {
    if (
      !navigationBlockingSurface() &&
      !paletteOpen.value &&
      !dialog &&
      needsRepair &&
      (document.activeElement === document.body ||
        document.activeElement === focused) &&
      !activeFeedback.value &&
      !fullscreenViewerOpen.value
    ) {
      composerBar.value?.focus();
    }
  });
});

watch(activeFeedback, (incident, previous) => {
  if (incident && incident.id !== previous?.id) {
    const focused = document.activeElement;
    feedbackFocusTarget.value =
      focused instanceof HTMLElement ? focused : undefined;
    return;
  }
  if (
    !incident &&
    previous?.action === 'reconnect' &&
    previous.controllerKey === state.activeControllerKey
  ) {
    const controllerKey = state.activeControllerKey;
    const focused = document.activeElement;
    const recoveryOwnedFocus =
      focused === document.body ||
      (focused instanceof Element &&
        Boolean(focused.closest('.reconnect-status')));
    void nextTick(() => {
      if (
        recoveryOwnedFocus &&
        controllerKey === state.activeControllerKey &&
        (document.activeElement === focused ||
          document.activeElement === document.body) &&
        !navigationBlockingSurface() &&
        !paletteOpen.value &&
        !state.remoteDialogOpen &&
        !activeExtensionDialog.value &&
        !activeFeedback.value &&
        !fullscreenViewerOpen.value
      ) {
        if (isIosTarget)
          mobileNavigationControl()?.focus({ preventScroll: true });
        else composerBar.value?.focus();
      }
    });
  }
});

/**
 * Closing the remote dialog anywhere — Escape, the scrim, a finished
 * connection — runs the same cleanup the explicit close used to.
 */
watch(
  () => state.remoteDialogOpen,
  (open) => {
    if (!open) closeRemoteProjectDialog();
  },
);

watch(
  () => state.activeControllerKey,
  (controllerKey) => {
    sessionHeader.value?.cancelRename();
    if (!controllerKey) return;
    void nextTick(() => {
      if (
        !navigationBlockingSurface() &&
        !paletteOpen.value &&
        !state.remoteDialogOpen &&
        !activeExtensionDialog.value &&
        !activeFeedback.value &&
        !fullscreenViewerOpen.value
      ) {
        composerBar.value?.focus();
      }
    });
  },
);

/**
 * Hydration is usually quicker than a spinner takes to read, and one that
 * arrives and leaves within a few frames reads as slower than none at all.
 */
watch(
  sessionLoading,
  (loading) => {
    clearTimeout(loadingIndicatorTimer);
    if (!loading) {
      loadingIndicatorVisible.value = false;
      return;
    }
    loadingIndicatorTimer = setTimeout(() => {
      loadingIndicatorVisible.value = true;
    }, LOADING_INDICATOR_DELAY_MS);
  },
  { immediate: true },
);

watch(sessionLoading, (loading) => {
  if (loading) return;
  void nextTick(() => {
    if (
      !navigationBlockingSurface() &&
      !paletteOpen.value &&
      !state.remoteDialogOpen &&
      !activeExtensionDialog.value &&
      !activeFeedback.value &&
      !fullscreenViewerOpen.value
    ) {
      composerBar.value?.focus();
    }
  });
});

watch(canDraft, (enabled) => {
  if (!enabled) return;
  void nextTick(() => {
    if (
      !navigationBlockingSurface() &&
      !paletteOpen.value &&
      document.activeElement === document.body &&
      !sessionLoading.value &&
      !state.remoteDialogOpen &&
      !activeExtensionDialog.value &&
      !activeFeedback.value &&
      !fullscreenViewerOpen.value
    ) {
      composerBar.value?.focus();
    }
  });
});

watch(promptSubmitting, () => {
  void nextTick(() => {
    if (
      !navigationBlockingSurface() &&
      !paletteOpen.value &&
      !state.remoteDialogOpen &&
      !activeExtensionDialog.value &&
      !activeFeedback.value &&
      !fullscreenViewerOpen.value
    ) {
      composerBar.value?.focus();
    }
  });
});

function handleFullscreenViewerState(event: Event): void {
  fullscreenViewerOpen.value = Boolean((event as CustomEvent<unknown>).detail);
}

function closeFeedback(): void {
  if (activeFeedback.value) acknowledgeFeedback(activeFeedback.value);
}

function feedbackReturnFocus(): HTMLElement | undefined {
  if (isIosTarget)
    return otherModalFocus('feedback-dialog') ?? mobileNavigationControl();
  const previous = feedbackFocusTarget.value;
  if (previous?.isConnected) return previous;
  return (
    composerBar.value?.input ??
    firstRunFocusTarget() ??
    projectSidebar.value?.openProjectButton
  );
}

async function handleFeedbackAction(): Promise<void> {
  const incident = activeFeedback.value;
  if (!incident?.action) return;
  if (incident.action === 'reconnect') {
    await recoverSession();
    return;
  }
  acknowledgeFeedback(incident);
  if (incident.action === 'initialize') {
    await initialize();
    return;
  }
  window.location.reload();
}

function focusComposer(): void {
  if (
    !paletteOpen.value &&
    !navigationBlockingSurface() &&
    !activeFeedback.value &&
    !fullscreenViewerOpen.value
  )
    composerBar.value?.focus();
}

async function handleQueueClear(): Promise<void> {
  await clearQueue();
  if (!queueVisible.value) {
    focusAfterPaletteNavigation();
  }
}

function handleQueueRecover(index: number): void {
  recoverQueueDraft(index);
  focusAfterPaletteNavigation();
}

function openProjectTrust(trigger: HTMLButtonElement): void {
  if (!paletteOpen.value && !navigationBlockingSurface())
    showProjectTrust(trigger);
}

function projectTrustReturnFocus(): HTMLElement | undefined {
  return (
    otherModalFocus('project-trust-dialog') ??
    (isIosTarget ? mobileNavigationControl() : undefined) ??
    [
      projectTrustOrigin(),
      composerBar.value?.input,
      firstRunFocusTarget(),
      projectSidebar.value?.openProjectButton,
    ].find((control) => control?.isConnected && !control.matches(':disabled'))
  );
}

function otherModalFocus(closingClass: string): HTMLElement | undefined {
  const newerModal = Array.from(
    document.querySelectorAll<HTMLElement>(
      '[role="dialog"]:not([aria-modal="false"]), [role="alertdialog"]',
    ),
  )
    .reverse()
    .find((element) => !element.classList.contains(closingClass));
  if (newerModal) {
    const focused = document.activeElement;
    return focused instanceof HTMLElement && newerModal.contains(focused)
      ? focused
      : (newerModal.querySelector<HTMLElement>(
          'button:not(:disabled), input:not(:disabled), textarea:not(:disabled)',
        ) ?? newerModal);
  }
  return undefined;
}

let renameOrigin: HTMLElement | undefined;
function projectRenameReturnFocus(): HTMLElement | undefined {
  return (
    otherModalFocus('project-rename') ??
    (isIosTarget ? mobileNavigationControl() : undefined) ??
    [
      renameOrigin,
      composerBar.value?.input,
      firstRunFocusTarget(),
      projectSidebar.value?.openProjectButton,
    ].find(
      (control) =>
        control?.isConnected &&
        control !== document.body &&
        !control.closest('[role="menu"], .command-palette') &&
        !control.matches(':disabled'),
    )
  );
}

let removalOrigin: HTMLElement | undefined;
const projectRemovalDescription = computed(() => {
  const removal = state.projectRemoval;
  if (!removal) return '';
  const project =
    state.workspace?.projects.find(
      (item) => item.path === removal.project.path,
    ) ?? removal.project;
  const host = sshDisplayHost(project.connectionString);
  return `This removes “${project.name}”${host ? ` on ${host}` : ''} from Tau, closes its live sessions, and discards unsent drafts.${project.connectionString ? ' Its saved-session list will also be removed from Tau.' : ''}`;
});
function projectRemovalReturnFocus(): HTMLElement | undefined {
  if (quitRequest.value) return undefined;
  if (isIosTarget)
    return otherModalFocus('project-removal') ?? mobileNavigationControl();
  if (
    removalOrigin?.isConnected &&
    removalOrigin.matches(':not(:disabled)') &&
    removalOrigin !== document.body
  )
    return removalOrigin;
  return [
    composerBar.value?.input,
    firstRunFocusTarget(),
    projectSidebar.value?.openProjectButton,
  ].find(
    (control) => control?.isConnected && control.matches(':not(:disabled)'),
  );
}

function mobileNavigationControl(): HTMLElement | undefined {
  if (workspaceShellVisible.value) return firstRunFocusTarget();
  return mobileListVisible.value
    ? projectSidebar.value?.openProjectButton
    : (sessionHeader.value?.header?.querySelector<HTMLButtonElement>(
        '.back-to-sessions',
      ) ?? undefined);
}

function mobileNavigationBlocked(): boolean {
  return navigationBlockingSurface() || paletteOpen.value;
}

async function focusSidebar(action?: 'toggle-archive'): Promise<void> {
  if (isIosTarget) {
    if (mobileNavigationBlocked()) return;
    if (!mobileListVisible.value) {
      composerBar.value?.closeSelectors();
      if (document.activeElement instanceof HTMLElement)
        document.activeElement.blur();
    }
    mobileListRequested.value = true;
    await nextTick();
    if (!mobileListVisible.value || mobileNavigationBlocked()) return;
  }

  if (action === 'toggle-archive') {
    projectSidebar.value?.toggleArchivedView();
    if (!isIosTarget) return;
    await nextTick();
    if (!mobileListVisible.value || mobileNavigationBlocked()) return;
  }

  const sidebar = projectSidebar.value;
  await sidebar?.focusSelectedRow();
  if (document.activeElement === document.body)
    sidebar?.openProjectButton?.focus({ preventScroll: true });
}

function showMobileConversation(): void {
  if (!isIosTarget) return;
  mobileListRequested.value = false;
  void nextTick(() => {
    if (!mobileNavigationBlocked())
      mobileNavigationControl()?.focus({ preventScroll: true });
  });
}

function remoteDialogReturnFocus(): HTMLElement | undefined {
  if (isIosTarget)
    return otherModalFocus('remote-dialog') ?? mobileNavigationControl();
  if (state.remoteDialogMode === 'retry' && composerBar.value?.input) {
    return composerBar.value.input;
  }
  return (
    firstRunRemoteProjectButton.value?.button ??
    projectSidebar.value?.openProjectButton ??
    firstRunProjectTrigger.value?.button
  );
}

/** A send starts with the transcript pinned to its end. */
function dispatchComposerSend(intent: 'steer' | 'followUp'): void {
  void commands.dispatch(
    intent === 'followUp' && streaming.value
      ? 'composer.followUp'
      : 'composer.send',
    context(),
  );
}

function handleComposerSend(intent: 'steer' | 'followUp'): void {
  if (!canSubmitContent(activeController.value)) return;
  if (!streaming.value) transcriptView.value?.scrollToEnd();
  void sendMessage(intent);
}

function handleExtensionSubmit(value: string | boolean): void {
  void submitExtensionDialog(value);
}

function updateExtensionDraft(value: string): void {
  if (activeExtensionDialog.value) activeExtensionDialog.value.draft = value;
}

async function handleChooseDirectory(
  path: string,
  kind: 'back' | 'select' | 'forward',
): Promise<void> {
  if (await chooseRemoteDirectory(path, kind)) showMobileConversation();
}

function handleNewSession(): void {
  if (paletteOpen.value) return;
  void commands.dispatch('session.new', focusedProjectContext());
}

async function watchWindowFocus(): Promise<void> {
  try {
    unlistenWindowFocus = await getCurrentWindow().onFocusChanged(
      ({ payload }) => {
        windowFocused.value = payload;
        if (payload) update.handleFocus();
      },
    );
  } catch {
    // Running in a plain browser, which has no window to follow.
  }
}

async function watchMenuActions(): Promise<void> {
  try {
    unlistenNewSessionMenu = await listen(NEW_SESSION_EVENT, handleNewSession);
    unlistenSettingsMenu = await listen(SETTINGS_EVENT, handleSettings);
  } catch {
    // Running in a plain browser, which has no menu bar.
  }

  try {
    unlistenQuitRequest = await listen<QuitRequest>(
      QUIT_REQUEST_EVENT,
      ({ payload }) => void handleQuitRequest(payload),
    );
    const pending = await invoke<QuitRequest | null>('pending_quit_request');
    if (pending) await handleQuitRequest(pending);
  } catch {
    // Running in a plain browser, which has no application menu.
  }
}

async function handleQuitRequest(request: QuitRequest): Promise<void> {
  if (!Number.isSafeInteger(request.requestId) || request.requestId <= 0)
    return;
  if (
    request.intent === 'updateRestart' &&
    (!Number.isSafeInteger(request.operationId) ||
      (request.operationId ?? 0) <= 0)
  )
    return;
  if (quitRequest.value?.requestId === request.requestId) return;

  const sessionCount = inProgressSessionCount.value;
  if (sessionCount === 0) {
    try {
      const accepted = await invokeTraced<boolean>('resolve_quit_request', {
        requestId: request.requestId,
        confirmed: true,
      });
      if (accepted) {
        if (
          request.intent === 'updateRestart' &&
          request.operationId !== undefined
        ) {
          await update.install(request.requestId, request.operationId);
        }
        return;
      }
    } catch {
      quitError.value =
        request.intent === 'updateRestart'
          ? 'Tau could not restart. Try again.'
          : 'Tau could not quit. Try again.';
    }
  } else {
    quitError.value = '';
  }

  quitSessionCount.value = sessionCount;
  quitRequest.value = request;
}

function cancelQuit(): void {
  void resolveQuitRequest(false);
}

function confirmQuit(): void {
  void resolveQuitRequest(true);
}

async function resolveQuitRequest(confirmed: boolean): Promise<void> {
  const request = quitRequest.value;
  if (!request || quitBusy.value) return;

  quitBusy.value = true;
  quitError.value = '';
  try {
    const accepted = await invokeTraced<boolean>('resolve_quit_request', {
      requestId: request.requestId,
      confirmed,
    });
    if (!accepted) {
      quitError.value = 'This quit request expired. Press ⌘Q to try again.';
      return;
    }
    if (
      confirmed &&
      request.intent === 'updateRestart' &&
      request.operationId !== undefined
    ) {
      await update.install(request.requestId, request.operationId);
    }
    quitRequest.value = null;
  } catch {
    quitError.value = confirmed
      ? request.intent === 'updateRestart'
        ? 'Tau could not restart. Try again.'
        : 'Tau could not quit. Try again.'
      : 'The confirmation could not close. Try again.';
  } finally {
    quitBusy.value = false;
  }
}

/**
 * The webview's own menu offers reloads and page navigation, which a desktop
 * app has no use for, so every menu in Tau is its own. The menus themselves
 * are reka's; this only keeps the webview's native one from ever appearing.
 */
function handleDocumentContextMenu(event: MouseEvent): void {
  event.preventDefault();
}

// Existing fullscreen and quit listeners run in document capture; the palette
// must dismiss before either underlying surface sees Escape.
function handlePaletteEscape(event: KeyboardEvent): void {
  if (!paletteOpen.value || event.key !== 'Escape') return;
  event.preventDefault();
  event.stopImmediatePropagation();
  paletteOpen.value = false;
  restorePaletteFocus();
}

function focusedProjectContext(): CommandContext {
  const ctx = context();
  const path = projectSidebar.value?.focusedProjectPath();
  if (path) ctx.projectPath = path;
  return ctx;
}

function focusedSessionContext(): CommandContext {
  const id = projectSidebar.value?.focusedSessionId();
  if (!id) return context();
  const ctx = focusedProjectContext();
  // A focused row is an explicit target. An identity that disappeared must
  // fail availability rather than silently retarget the active session.
  ctx.sessionId = id;
  return ctx;
}

function handleDocumentKeydown(event: KeyboardEvent): void {
  if (event.defaultPrevented) return;
  if (shortcutMatches(event, 'Mod+K', platform)) {
    event.preventDefault();
    togglePalette();
    return;
  }
  if (paletteOpen.value) return;
  if (
    event.key === 'Escape' &&
    !event.isComposing &&
    find.current.value.open &&
    !context().blocked
  ) {
    event.preventDefault();
    event.stopPropagation();
    closeFind();
    return;
  }
  if (
    !event.repeat &&
    !event.isComposing &&
    !event.getModifierState?.('AltGraph')
  ) {
    const projectCtx = focusedProjectContext();
    const sessionCtx = focusedSessionContext();
    if (
      document.activeElement?.matches('.project-select, .project-toggle') &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.shiftKey &&
      ['ArrowRight', 'ArrowLeft'].includes(event.key)
    ) {
      event.preventDefault();
      void commands.dispatch(
        event.key === 'ArrowRight' ? 'project.expand' : 'project.collapse',
        projectCtx,
      );
      return;
    }
    if (
      ['session.archive', 'session.markRead'].some((id) =>
        shortcutMatches(
          event,
          commands.get(id)?.shortcuts?.[0]?.shortcut ?? '',
          platform,
        ),
      )
    ) {
      event.preventDefault();
      void commands.dispatchShortcut(event, sessionCtx, ['app'], platform);
      return;
    }
    const binding = bindings.find(
      ({ shortcut }) =>
        shortcutMatches(event, shortcut, platform) &&
        (isIosTarget ||
          !['Mod+N', 'Mod+Q'].includes(shortcut) ||
          !('__TAURI_INTERNALS__' in window)),
    );
    if (binding) {
      event.preventDefault();
      void commands.dispatch(
        binding.id,
        ['session.new', 'project.moveUp', 'project.moveDown'].includes(
          binding.id,
        )
          ? projectCtx
          : context(),
      );
      return;
    }
  }
  if (adminCode.press(event, Date.now())) void toggleAdminMode();
  suppressSystemBeep(event);
}

/**
 * WKWebView rings the system bell for a keystroke nothing can take, which is
 * every letter typed while a button holds focus. Space is left alone because it
 * activates the focused control.
 */
function suppressSystemBeep(event: KeyboardEvent): void {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (event.key.length !== 1 || event.key === ' ') return;
  if (isEditableTarget(event.target)) return;
  event.preventDefault();
}

function isEditableTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element && Boolean(target.closest(EDITABLE_SELECTOR))
  );
}

function handleTitlebarMouseDown(event: MouseEvent): void {
  if (
    isIosTarget ||
    event.button !== 0 ||
    event.detail > 1 ||
    isTitlebarControl(event.target)
  ) {
    return;
  }
  void getCurrentWindow()
    .startDragging()
    .catch(() => undefined);
}

function handleTitlebarDoubleClick(event: MouseEvent): void {
  if (isIosTarget || event.button !== 0 || isTitlebarControl(event.target))
    return;
  event.preventDefault();
  void getCurrentWindow()
    .toggleMaximize()
    .catch(() => undefined);
}

function isTitlebarControl(target: EventTarget | null): boolean {
  return (
    !(target instanceof Element) ||
    Boolean(target.closest('button, a, input, select, textarea'))
  );
}
</script>

<style scoped>
.app-shell {
  --sidebar-width: 260px;

  display: grid;
  grid-template-columns: var(--sidebar-width) minmax(0, 1fr);

  /* Pin the single row to the viewport so an overflowing sidebar or session
   * pane scrolls inside itself instead of stretching the window layout. */
  grid-template-rows: minmax(0, 1fr);
  width: 100%;
  height: 100%;
  background: var(--canvas);
}

.app-shell.window-inactive {
  --selected: var(--selected-inactive);
}

.app-shell.empty-workspace,
.app-shell.ios-workspace {
  grid-template-columns: minmax(0, 1fr);
}

.app-shell.ios-workspace {
  container: ios-workspace / size;
}

/* Keep the scroll owners laid out, even when the other pane is on screen. */
.ios-workspace > :is(.sidebar, .session-pane) {
  grid-area: 1 / 1;
}

.ios-workspace > [inert] {
  visibility: hidden;
  pointer-events: none;
}

.app-shell.resizing-sidebar,
.app-shell.resizing-sidebar * {
  cursor: col-resize;
  /* stylelint-disable-next-line property-no-vendor-prefix -- WKWebView needs the prefix before Safari 17.4 */
  -webkit-user-select: none;
  user-select: none;
}

.app-shell.resizing-sidebar :deep(.sidebar-resize-handle)::after {
  opacity: 0.4;
}

.first-run {
  display: grid;
  grid-template-rows: 30px minmax(0, 1fr);
  min-width: 0;
  min-height: 0;
}

.first-run-titlebar {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  min-height: 30px;
  padding-right: 8px;
}

.first-run-project-anchor {
  display: flex;
}

.first-run-titlebar svg {
  width: 16px;
  height: 16px;
}

:global(.first-run-palette-tooltip .ui-tooltip-label) {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

:global(.first-run-palette-tooltip kbd) {
  padding: 1px 4px;
  border: 1px solid var(--border);
  border-radius: var(--radius-xs);
  color: var(--muted);
  font-size: var(--text-xs);
}

.first-run-content {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  min-height: 0;
  padding: 24px;
  color: var(--muted);
  text-align: center;
}

.first-run-version {
  display: flex;
  align-items: center;
  margin: 0 0 14px;
  padding: 4px 6px;
  gap: 8px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: var(--text-xs);
  line-height: var(--leading-tight);
  white-space: nowrap;
}

.first-run-name {
  color: var(--text);
}

.first-run-version-number {
  color: var(--faint);
}

.first-run-actions {
  display: flex;
  gap: 2px;
}

/* Keep the first tap a native button click, not a double-tap zoom gesture. */
.first-run-touch-action {
  touch-action: manipulation;
}

.first-run-preparing {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  color: var(--muted);
  font-size: var(--text-sm);
}

.session-pane {
  display: grid;
  position: relative;
  grid-template-rows: auto minmax(0, 1fr) auto;
  min-width: 0;
  min-height: 0;
}

.ios-workspace > .session-pane {
  grid-template-columns: minmax(0, 1fr);
}

.session-pane.has-queue:not(.empty-session, .loading-session) {
  grid-template-rows: auto minmax(0, 1fr) auto auto;
}

.session-pane.empty-session,
.session-pane.loading-session {
  grid-template-rows: auto minmax(0, 1fr);
}

.session-loading {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding-bottom: 24px;
  color: var(--muted);
  font-size: 12px;
}

.composer-area {
  min-width: 0;
  padding: 6px 8px 8px 6px;
  border-top: 1px solid var(--border);
  background: var(--canvas);
}

.empty-session .composer-area,
.empty-session :deep(.composer) {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
}

.empty-session .composer-area {
  border-top: 0;
}

.empty-session :deep(.composer textarea) {
  flex: 1;
  max-height: none;
  padding-top: 16px;
}

@container ios-workspace (height < 150px) {
  .composer-area {
    padding-block: 2px;
  }
}
</style>
