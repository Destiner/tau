<template>
  <aside
    ref="sidebar"
    class="sidebar"
    :class="{ 'sidebar-ios': isIosTarget }"
    aria-label="Projects and Sessions"
  >
    <header
      v-if="!isIosTarget"
      class="sidebar-titlebar"
      @mousedown="handleTitlebarMouseDown"
      @dblclick="handleTitlebarDoubleClick"
    ></header>

    <div
      v-if="showingArchived"
      class="sidebar-body archived-body"
      @pointerenter="holdSessionOrder"
      @pointerleave="releaseSessionOrder"
    >
      <ArchivedSessionsList
        :now="relativeTimeNow"
        @show-conversation="showConversation"
      />
    </div>
    <UiContextMenu
      v-else
      :items="sidebarContextMenuItems"
      :min-width="176"
    >
      <div
        ref="projectList"
        class="sidebar-body projects-body"
        @pointerenter="holdSessionOrder"
        @pointerleave="releaseSessionOrder"
      >
        <div
          v-for="project in state.workspace?.projects"
          :key="project.path"
          class="project-group"
          :class="{ removing: projectActionsDisabled }"
          :data-id="project.path"
          :data-project-path="project.path"
        >
          <UiContextMenu :items="() => projectActionItems(project)">
            <div
              class="project-row"
              :class="{ selected: project.path === state.activeProjectPath }"
            >
              <UiTooltip
                v-if="!isIosTarget"
                text="Drag to Reorder"
              >
                <span
                  class="project-drag-handle"
                  aria-hidden="true"
                >
                  <UiIcon name="grip" />
                </span>
              </UiTooltip>
              <!-- Slower than control tooltips: reveal the location only when
                   the pointer pauses, not on the way to a session. -->
              <UiTooltip
                :text="projectLocation(project)"
                side="bottom"
                :delay="700"
              >
                <UiPreviewButton
                  class="project-select"
                  tabindex="0"
                  :aria-expanded="!project.collapsed"
                  :disabled="projectActionsDisabled"
                  @click="() => handleProjectToggle(project)"
                >
                  <UiStatusDot
                    v-if="projectIndicator(project)"
                    class="project-status"
                    :tone="projectIndicator(project) || undefined"
                    :label="indicatorLabel(projectIndicator(project))"
                  />
                  <span>{{ project.name }}</span>
                </UiPreviewButton>
              </UiTooltip>
              <UiIconButton
                class="project-toggle project-header-action"
                tabindex="0"
                size="md"
                variant="reveal"
                :label="`${project.collapsed ? 'Expand' : 'Collapse'} ${project.name}`"
                :aria-expanded="!project.collapsed"
                :disabled="projectActionsDisabled"
                @click="() => handleProjectToggle(project)"
              >
                <UiIcon
                  :name="project.collapsed ? 'chevron-right' : 'chevron-down'"
                />
              </UiIconButton>
              <UiIconButton
                class="project-header-action"
                tabindex="0"
                size="md"
                variant="reveal"
                :label="`New Session in ${project.name}`"
                :tooltip="{
                  text: newSessionHint(project)?.title ?? 'New Session',
                  shortcut: newSessionHint(project)?.shortcut,
                }"
                :disabled="
                  projectActionsDisabled ||
                  newSessionHint(project)?.available === false
                "
                @click="() => handleNewSession(project)"
              >
                <UiIcon
                  class="project-new-session-icon"
                  name="plus"
                />
              </UiIconButton>
            </div>
          </UiContextMenu>

          <div
            v-if="!project.collapsed"
            class="session-list"
          >
            <UiContextMenu
              v-for="session in orderedSessions(project)"
              :key="session.id"
              :items="() => sessionMenuItems(project, session)"
            >
              <div
                class="session-row"
                :data-session-id="session.id"
                :class="{
                  selected: isSessionSelected(project, session),
                }"
              >
                <UiTooltip
                  :text="session.title"
                  :disabled="restoringRowFocus"
                  content-class="session-tooltip"
                  side="bottom"
                  align="start"
                  :delay="700"
                >
                  <template #content>
                    <span class="session-tooltip-status">{{
                      sessionTooltipStatus(project, session)
                    }}</span>
                    <MarkdownText
                      class="session-tooltip-name"
                      :source="tooltipTitleMarkdown(session)"
                    />
                    <span
                      v-if="
                        sessionLastActive(project, session, relativeTimeNow)
                      "
                      class="session-tooltip-date"
                      >{{
                        expandedRelativeTime(
                          sessionLastActive(project, session, relativeTimeNow),
                        )
                      }}</span
                    >
                  </template>
                  <UiPreviewButton
                    class="session-select"
                    :aria-current="
                      isSessionSelected(project, session) ? 'page' : undefined
                    "
                    :disabled="projectActionsDisabled"
                    @click="() => handleSelectSession(project, session)"
                  >
                    <UiStatusDot
                      :tone="sessionIndicator(project, session) || undefined"
                      :label="
                        indicatorLabel(sessionIndicator(project, session))
                      "
                    />
                    <span class="session-copy">
                      <span class="session-title">{{ session.title }}</span>
                      <span
                        v-if="
                          sessionLastActive(project, session, relativeTimeNow)
                        "
                        class="session-time"
                      >
                        {{
                          sessionLastActive(project, session, relativeTimeNow)
                        }}
                      </span>
                    </span>
                  </UiPreviewButton>
                </UiTooltip>
                <UiIconButton
                  v-if="!isIosTarget && canArchiveSession(project, session)"
                  class="session-archive"
                  size="md"
                  variant="reveal"
                  :label="`Archive ${session.title}`"
                  :tooltip="archiveTooltip(project, session)"
                  :disabled="projectActionsDisabled"
                  @click="() => handleArchiveSession(project, session)"
                >
                  <UiIcon name="archive" />
                </UiIconButton>
              </div>
            </UiContextMenu>
            <div
              v-if="orderedSessions(project).length === 0"
              class="empty-sessions"
            >
              No active sessions
            </div>
          </div>
        </div>

        <div
          v-if="state.workspace && state.workspace.projects.length === 0"
          class="empty-projects"
        >
          <UiIcon name="folder" />
          <span>No projects yet</span>
        </div>
      </div>
    </UiContextMenu>

    <footer class="sidebar-footer">
      <div class="project-menu-wrap">
        <span class="project-menu-trigger">
          <UiMenu
            v-model:open="projectMenuOpen"
            :items="projectMenuItems"
            :min-width="176"
          >
            <template #trigger>
              <UiIconButton
                ref="openProjectButton"
                size="lg"
                :label="openProjectLabel"
                :tooltip="false"
                :disabled="projectActionsDisabled"
              >
                <UiIcon name="folder-plus" />
              </UiIconButton>
            </template>
          </UiMenu>
        </span>
        <UiTooltip
          :anchor="openProjectButton?.button"
          :text="openProjectLabel"
          shortcut="Mod+O"
          :disabled="projectActionsDisabled || projectMenuOpen"
        />
        <UiIconButton
          ref="archiveToggleButton"
          size="lg"
          :class="{ active: showingArchived }"
          :label="showingArchived ? 'Show Sessions' : 'Show Archived Sessions'"
          :tooltip="{ shortcut: 'Mod+Shift+H' }"
          @click="toggleArchivedView"
        >
          <UiIcon name="archive" />
        </UiIconButton>
        <UiIconButton
          v-if="!isIosTarget"
          label="Settings"
          size="lg"
          :tooltip="{ shortcut: 'Mod+,' }"
          :disabled="!commandHint?.('app.settings')?.available"
          @click="openSettings"
        >
          <UiIcon name="gear" />
        </UiIconButton>
        <IssueReportPopover
          v-if="adminMode"
          ref="issueReporter"
          :session-id="state.activeSessionId || undefined"
        />
      </div>
      <UpdateStatus
        v-if="!isIosTarget"
        ref="updateStatus"
      />
    </footer>

    <div
      v-if="!isIosTarget"
      ref="resizeHandle"
      class="sidebar-resize-handle"
      :class="{
        'pointer-focused': resizeHandlePointerFocused,
        'highlight-suppressed': resizeHighlightSuppressed,
      }"
      role="separator"
      :aria-label="resizeSidebarLabel"
      aria-orientation="vertical"
      :aria-valuemin="MIN_SIDEBAR_WIDTH"
      :aria-valuemax="MAX_SIDEBAR_WIDTH"
      :aria-valuenow="sidebarWidth"
      tabindex="0"
      @blur="resetSidebarResizeHighlight"
      @pointerdown="startSidebarResize"
      @pointermove="handleSidebarResize"
      @pointerleave="clearSidebarResizeHighlightSuppression"
      @pointerup="finishSidebarResize"
      @pointercancel="stopSidebarResize"
      @lostpointercapture="stopSidebarResize"
      @keydown="handleSidebarResizeKeydown"
    ></div>
    <UiTooltip
      v-if="!isIosTarget"
      :anchor="resizeHandle"
      :text="resizeSidebarLabel"
      side="right"
      :disabled="resizing"
    />
  </aside>
</template>

<script setup lang="ts">
import { getCurrentWindow } from '@tauri-apps/api/window';
import Sortable, { type SortableEvent } from 'sortablejs';
import { inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';

import type { ProjectSummary, SessionSummary } from '../composables/state';
import { tooltipTitleMarkdown } from '../composables/state';
import useTau from '../composables/useTau';
import { adminMode } from '../lib/admin-mode';
import {
  appCommandDispatchKey,
  appCommandLookupKey,
  type AppCommandHint,
} from '../lib/app-commands/binding';
import isIosTarget from '../lib/native-target';
import {
  applyHeldOrder,
  heldSessions,
  type HeldSession,
} from '../lib/session-order';
import {
  MAX_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  clampSidebarWidth,
  persistSidebarWidth,
} from '../lib/sidebar-width';

import ArchivedSessionsList from './ArchivedSessionsList.vue';
import IssueReportPopover from './IssueReportPopover.vue';
import UpdateStatus from './UpdateStatus.vue';
import MarkdownText from './ui/MarkdownText.vue';
import UiContextMenu from './ui/UiContextMenu.vue';
import UiIcon from './ui/UiIcon.vue';
import UiIconButton from './ui/UiIconButton.vue';
import UiMenu from './ui/UiMenu.vue';
import type { UiMenuItem } from './ui/UiMenu.vue';
import UiPreviewButton from './ui/UiPreviewButton.vue';
import UiStatusDot from './ui/UiStatusDot.vue';
import UiTooltip from './ui/UiTooltip.vue';
import type { ActionTooltip } from './ui/action-tooltip';

const props = defineProps<{
  sidebarWidth: number;
  resizing: boolean;
}>();

const emit = defineEmits<{
  'update:sidebar-width': [value: number];
  'update:resizing': [value: boolean];
  'show-conversation': [];
}>();

const {
  addLocalProject,
  archiveSession,
  canArchiveSession,
  indicatorLabel,
  projectActionsDisabled,
  isSessionSelected,
  isSessionUnread,
  markSessionRead,
  markSessionUnread,
  newSession,
  openProjectRename,
  openRemoteProjectDialog,
  projectIndicator,
  projectSessions,
  requestProjectRemoval,
  reorderProjects,
  selectSession,
  sessionIndicator,
  sessionTooltipStatus,
  expandedRelativeTime,
  sessionLastActive,
  state,
  toggleProject,
} = useTau();

const appCommandDispatch = inject(appCommandDispatchKey, undefined);
const commandHint = inject(appCommandLookupKey, undefined);
function openSettings(): void {
  appCommandDispatch?.('app.settings');
}

const projectList = ref<HTMLElement>();
const sidebar = ref<HTMLElement>();
const openProjectLabel = 'Open Project';
const openProjectButton = ref<InstanceType<typeof UiIconButton>>();
const archiveToggleButton = ref<InstanceType<typeof UiIconButton>>();
const restoringRowFocus = ref(false);
const projectMenuOpen = ref(false);
const updateStatus = ref<InstanceType<typeof UpdateStatus>>();
const issueReporter = ref<InstanceType<typeof IssueReportPopover>>();
const resizeSidebarLabel = 'Resize Sidebar';
const resizeHandle = ref<HTMLElement>();
const resizeHandlePointerFocused = ref(false);
const resizeHighlightSuppressed = ref(false);

const showingArchived = ref(false);
const relativeTimeNow = ref(Date.now());
let relativeTimeTimer: ReturnType<typeof setInterval> | undefined;

function refreshRelativeTime(): void {
  relativeTimeNow.value = Date.now();
}

function refreshRelativeTimeWhenVisible(): void {
  if (document.visibilityState === 'visible') refreshRelativeTime();
}

function showArchivedSessions(): void {
  if (showingArchived.value) return;
  releaseSessionOrder();
  showingArchived.value = true;
}

function showActiveSessions(): void {
  if (showingArchived.value) toggleArchivedView();
}

function toggleArchivedView(): void {
  if (showingArchived.value) {
    releaseSessionOrder();
    showingArchived.value = false;
    return;
  }
  showArchivedSessions();
}

/** Opens the footer menu through UiMenu's bound state, retaining its anchor. */
function openProjectMenu(): void {
  if (!projectActionsDisabled.value) projectMenuOpen.value = true;
}

function focusedProjectPath(): string | undefined {
  return document.activeElement?.closest<HTMLElement>('[data-project-path]')
    ?.dataset.projectPath;
}

function focusedSessionId(): string | undefined {
  return document.activeElement?.closest<HTMLElement>('[data-session-id]')
    ?.dataset.sessionId;
}

async function focusSelectedRow(): Promise<void> {
  if (isIosTarget && showingArchived.value) {
    archiveToggleButton.value?.button?.focus({ preventScroll: true });
    return;
  }
  const session = '.session-row.selected .session-select';
  const project = '.project-row.selected .project-select';
  const selectedRow =
    (isIosTarget ? sidebar.value?.querySelector(session) : null) ??
    sidebar.value?.querySelector(`${session}, ${project}`);
  if (!(selectedRow instanceof HTMLElement)) return;

  if (isIosTarget) {
    // Returning to the list should restore focus, not open a row preview.
    restoringRowFocus.value = true;
    await nextTick();
  }
  selectedRow.focus({ preventScroll: true });
  restoringRowFocus.value = false;
}

function moveProject(path: string, direction: 'up' | 'down'): void {
  const projects = state.workspace?.projects ?? [];
  const fromIndex = projects.findIndex((project) => project.path === path);
  if (fromIndex === -1) return;

  const toIndex = fromIndex + (direction === 'up' ? -1 : 1);
  if (toIndex < 0 || toIndex >= projects.length) return;
  void reorderProjects(fromIndex, toIndex);
}

const heldOrder = ref(new Map<string, HeldSession<SessionSummary>[]>());
let heldOrderElement: HTMLElement | undefined;
let projectSortable: Sortable | undefined;

onMounted(() => {
  refreshRelativeTime();
  relativeTimeTimer = setInterval(refreshRelativeTime, 60_000);
  window.addEventListener('focus', refreshRelativeTime);
  document.addEventListener('visibilitychange', refreshRelativeTimeWhenVisible);
  window.addEventListener('pointermove', releaseSessionOrderOutsideList);
  window.addEventListener('blur', releaseSessionOrder);
  document.addEventListener('visibilitychange', releaseSessionOrderWhenHidden);
});
onBeforeUnmount(() => {
  if (relativeTimeTimer) clearInterval(relativeTimeTimer);
  window.removeEventListener('focus', refreshRelativeTime);
  document.removeEventListener(
    'visibilitychange',
    refreshRelativeTimeWhenVisible,
  );
  projectSortable?.destroy();
  window.removeEventListener('pointermove', releaseSessionOrderOutsideList);
  window.removeEventListener('blur', releaseSessionOrder);
  document.removeEventListener(
    'visibilitychange',
    releaseSessionOrderWhenHidden,
  );
});

/**
 * Freezes the session order under the pointer. Only a mouse aims at a row it
 * can see; a touch or pen lands where it lands, and holding for one would
 * leave the order frozen until the next time a pointer happens to leave.
 */
function holdSessionOrder(event: PointerEvent): void {
  if (event.pointerType !== 'mouse') return;
  heldOrderElement = event.currentTarget as HTMLElement;
  heldOrder.value = new Map(
    (state.workspace?.projects ?? []).map((project) => [
      project.path,
      heldSessions(projectSessions(project)),
    ]),
  );
}

function releaseSessionOrder(): void {
  heldOrderElement = undefined;
  if (heldOrder.value.size > 0) heldOrder.value = new Map();
}

function releaseSessionOrderOutsideList(event: PointerEvent): void {
  if (
    event.pointerType === 'mouse' &&
    heldOrderElement &&
    !event.composedPath().includes(heldOrderElement)
  ) {
    releaseSessionOrder();
  }
}

function releaseSessionOrderWhenHidden(): void {
  if (document.visibilityState === 'hidden') releaseSessionOrder();
}

function projectLocation(project: ProjectSummary): string {
  return project.connectionString
    ? `${project.connectionString} · ${project.workingDirectory}`
    : project.workingDirectory;
}

function orderedSessions(project: ProjectSummary): SessionSummary[] {
  return applyHeldOrder(
    projectSessions(project),
    heldOrder.value.get(project.path),
  );
}

function projectTarget(project: ProjectSummary): { projectPath: string } {
  return { projectPath: project.path };
}

function sessionTarget(
  project: ProjectSummary,
  session: SessionSummary,
): { projectPath: string; sessionId: string } {
  return { projectPath: project.path, sessionId: session.id };
}

function newSessionHint(project: ProjectSummary): AppCommandHint | undefined {
  return commandHint?.('session.new', projectTarget(project));
}

function handleProjectToggle(project: ProjectSummary): void {
  if (appCommandDispatch) {
    appCommandDispatch(
      project.collapsed ? 'project.expand' : 'project.collapse',
      projectTarget(project),
    );
    return;
  }
  toggleProject(project);
}

function showConversation(): void {
  emit('show-conversation');
}

function handleSelectSession(
  project: ProjectSummary,
  session: SessionSummary,
): void {
  void selectSession(project, session);
  showConversation();
}

function handleNewSession(project: ProjectSummary): void {
  const previousSessionId = state.activeSessionId;
  if (appCommandDispatch) {
    appCommandDispatch('session.new', projectTarget(project));
  } else {
    void newSession(project);
  }

  showConversation();

  // Creation selects synchronously, before runtime startup. Reveal only its project.
  if (
    state.activeProjectPath === project.path &&
    state.activeSessionId !== previousSessionId &&
    heldOrder.value.has(project.path)
  ) {
    heldOrder.value.set(project.path, heldSessions(projectSessions(project)));
  }
}

function projectActionAnchor(path: string): HTMLButtonElement | undefined {
  const group = Array.from(
    sidebar.value?.querySelectorAll<HTMLElement>('.project-group') ?? [],
  ).find((element) => element.dataset.projectPath === path);
  return (
    group?.querySelector<HTMLButtonElement>('.project-select') ?? undefined
  );
}

function handleRenameProject(project: ProjectSummary): void {
  if (appCommandDispatch) {
    appCommandDispatch('project.rename', projectTarget(project));
    return;
  }
  openProjectRename(project);
}

function handleRemoveProject(project: ProjectSummary): void {
  if (appCommandDispatch) {
    appCommandDispatch('project.remove', projectTarget(project));
    return;
  }
  requestProjectRemoval(project);
}

function archiveTooltip(
  project: ProjectSummary,
  session: SessionSummary,
): ActionTooltip {
  const hint = commandHint?.(
    'session.archive',
    sessionTarget(project, session),
  );
  return { text: hint?.title ?? 'Archive Session', shortcut: hint?.shortcut };
}

function handleArchiveSession(
  project: ProjectSummary,
  session: SessionSummary,
): void {
  if (appCommandDispatch) {
    appCommandDispatch('session.archive', sessionTarget(project, session));
    return;
  }
  void archiveSession(project, session);
}

function handleSessionReadState(
  project: ProjectSummary,
  session: SessionSummary,
  unread: boolean,
): void {
  if (appCommandDispatch) {
    appCommandDispatch(
      unread ? 'session.markRead' : 'session.markUnread',
      sessionTarget(project, session),
    );
    return;
  }
  if (unread) markSessionRead(project, session);
  else markSessionUnread(project, session);
}

function handleOpenLocalProject(): void {
  if (appCommandDispatch) {
    appCommandDispatch('project.openLocal');
    return;
  }
  void addLocalProject();
}

function handleOpenRemoteProject(): void {
  if (appCommandDispatch) {
    appCommandDispatch('project.openRemote');
    return;
  }
  void openRemoteProjectDialog();
}

function projectMenuItems(): UiMenuItem[] {
  const remote: UiMenuItem = {
    label: 'Open Remote Project',
    disabled: projectActionsDisabled.value,
    run: handleOpenRemoteProject,
  };
  if (isIosTarget) return [remote];
  return [
    {
      label: 'Open Local Project',
      disabled: projectActionsDisabled.value,
      run: handleOpenLocalProject,
    },
    remote,
  ];
}

function projectActionItems(project: ProjectSummary): UiMenuItem[] {
  const target = projectTarget(project);
  const newHint = newSessionHint(project);
  const renameHint = commandHint?.('project.rename', target);
  const removeHint = commandHint?.('project.remove', target);
  return [
    {
      label: newHint?.title ?? 'New Session',
      icon: 'note-pencil',
      shortcut: newHint?.shortcut,
      disabled: projectActionsDisabled.value || newHint?.available === false,
      run: () => handleNewSession(project),
    },
    {
      label: renameHint?.title ?? 'Rename Project…',
      icon: 'note-pencil',
      disabled: projectActionsDisabled.value || renameHint?.available === false,
      run: () => handleRenameProject(project),
    },
    {
      label: removeHint?.title ?? 'Remove Project',
      icon: 'trash',
      tone: 'danger',
      shortcut: removeHint?.shortcut,
      disabled: projectActionsDisabled.value || removeHint?.available === false,
      run: () => handleRemoveProject(project),
    },
  ];
}

function sidebarContextMenuItems(): UiMenuItem[] {
  return [
    ...projectMenuItems(),
    {
      label: 'Show Archived Sessions',
      disabled: showingArchived.value,
      run: showArchivedSessions,
    },
  ];
}

function sessionMenuItems(
  project: ProjectSummary,
  session: SessionSummary,
): UiMenuItem[] {
  const unread = isSessionUnread(project, session);
  const target = { projectPath: project.path, sessionId: session.id };
  const readHint = commandHint?.(
    unread ? 'session.markRead' : 'session.markUnread',
    target,
  );
  const archiveHint = commandHint?.('session.archive', target);
  const disabled = projectActionsDisabled.value;
  const items: UiMenuItem[] = [
    {
      label: readHint?.title ?? (unread ? 'Mark as Read' : 'Mark as Unread'),
      shortcut: readHint?.shortcut,
      disabled: disabled || readHint?.available === false,
      run: () => handleSessionReadState(project, session, unread),
    },
  ];
  if (canArchiveSession(project, session)) {
    items.push({
      label: archiveHint?.title ?? 'Archive Session',
      shortcut: archiveHint?.shortcut,
      disabled: disabled || archiveHint?.available === false,
      run: () => handleArchiveSession(project, session),
    });
  }
  return items;
}

watch(
  projectList,
  (element) => {
    projectSortable?.destroy();
    projectSortable =
      element && !isIosTarget
        ? Sortable.create(element, {
            animation: 180,
            handle: '.project-drag-handle',
            draggable: '.project-group',
            ghostClass: 'project-sortable-ghost',
            chosenClass: 'project-sortable-chosen',
            dragClass: 'project-sortable-drag',
            forceFallback: true,
            fallbackOnBody: true,
            filter: '.project-group.removing',
            fallbackTolerance: 3,
            onEnd: finishProjectReordering,
          })
        : undefined;
  },
  { flush: 'post' },
);

function finishProjectReordering(event: SortableEvent): void {
  if (event.oldIndex === undefined || event.newIndex === undefined) return;
  void reorderProjects(event.oldIndex, event.newIndex);
}

function startSidebarResize(event: PointerEvent): void {
  if (event.button !== 0) return;
  const handle = event.currentTarget;
  if (!(handle instanceof HTMLElement)) return;

  event.preventDefault();
  resizeHandlePointerFocused.value = true;
  resizeHighlightSuppressed.value = false;
  emit('update:resizing', true);
  handle.setPointerCapture(event.pointerId);
  handle.focus({ preventScroll: true });
  updateSidebarWidth(event.clientX);
}

function handleSidebarResize(event: PointerEvent): void {
  if (props.resizing) updateSidebarWidth(event.clientX);
}

function finishSidebarResize(event: PointerEvent): void {
  if (!props.resizing) return;
  updateSidebarWidth(event.clientX);
  resizeHighlightSuppressed.value = true;
  stopSidebarResize();
}

function clearSidebarResizeHighlightSuppression(): void {
  if (!props.resizing) resizeHighlightSuppressed.value = false;
}

function resetSidebarResizeHighlight(): void {
  resizeHandlePointerFocused.value = false;
  resizeHighlightSuppressed.value = false;
}

function stopSidebarResize(): void {
  if (!props.resizing) return;
  emit('update:resizing', false);
  persistSidebarWidth(props.sidebarWidth);
}

function handleSidebarResizeKeydown(event: KeyboardEvent): void {
  resizeHandlePointerFocused.value = false;
  resizeHighlightSuppressed.value = false;
  const step = event.shiftKey ? 40 : 10;
  let nextWidth: number;

  switch (event.key) {
    case 'ArrowLeft':
      nextWidth = props.sidebarWidth - step;
      break;
    case 'ArrowRight':
      nextWidth = props.sidebarWidth + step;
      break;
    case 'Home':
      nextWidth = MIN_SIDEBAR_WIDTH;
      break;
    case 'End':
      nextWidth = MAX_SIDEBAR_WIDTH;
      break;
    default:
      return;
  }

  event.preventDefault();
  emit('update:sidebar-width', clampSidebarWidth(nextWidth));
  persistSidebarWidth(clampSidebarWidth(nextWidth));
}

function updateSidebarWidth(pointerX: number): void {
  const left = sidebar.value?.getBoundingClientRect().left ?? 0;
  emit('update:sidebar-width', clampSidebarWidth(pointerX - left));
}

function handleTitlebarMouseDown(event: MouseEvent): void {
  if (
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
  if (event.button !== 0 || isTitlebarControl(event.target)) return;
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

defineExpose({
  projectActionAnchor,
  focusSelectedRow,
  focusedProjectPath,
  focusedSessionId,
  moveProject,
  openProjectMenu,
  closeProjectMenu: () => {
    projectMenuOpen.value = false;
  },
  toggleArchivedView,
  showActiveSessions,
  get showingArchived() {
    return showingArchived.value;
  },
  openUpdateStatus: () => updateStatus.value?.openStatus(),
  openIssueReporter: () => issueReporter.value?.openReporter(),
  get openProjectButton() {
    return openProjectButton.value?.button;
  },
});
</script>

<style scoped>
.sidebar {
  display: flex;
  position: relative;
  flex-direction: column;
  min-width: 0;
  border-right: 1px solid var(--border);
  background: var(--panel);
}

.sidebar-resize-handle {
  position: absolute;
  z-index: 4;
  top: 0;
  right: -4px;
  bottom: 0;
  width: 9px;
  cursor: col-resize;
  touch-action: none;
}

.sidebar-resize-handle::after {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 4px;
  width: 1px;
  transition: opacity 120ms ease-out;
  opacity: 0;
  background: var(--muted);
}

.sidebar-resize-handle:hover::after,
.sidebar-resize-handle:focus-visible:not(.pointer-focused)::after {
  opacity: 0.4;
}

.sidebar-resize-handle.highlight-suppressed::after {
  opacity: 0;
}

.sidebar-resize-handle:focus-visible {
  outline: 0;
}

.sidebar-titlebar {
  display: flex;
  flex: none;
  align-items: center;
  height: 30px;
  min-height: 30px;
}

.sidebar-footer {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: space-between;
  padding: 6px;
}

/* Both sidebar bodies fill the space between titlebar and footer. The
 * overflow boundary lives here, on the element directly under the sidebar:
 * without it, a body's min-content height propagates up and stretches the
 * sidebar instead of scrolling. */
.sidebar-body {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}

.projects-body {
  padding: 6px;
  overflow: auto;
}

.project-menu-wrap {
  display: flex;
  align-items: center;
  gap: 2px;
}

.project-menu-trigger {
  display: flex;
}

.project-menu-wrap > .active {
  background: var(--selected);
  color: var(--text);
}

.project-row {
  display: flex;
  position: relative;
  align-items: center;
  min-width: 0;
  padding-right: 2px;
  border-radius: 7px;
  gap: 0;
}

.project-row:hover {
  background: var(--hover);
}

.project-drag-handle {
  display: grid;
  position: absolute;
  z-index: 2;
  top: 50%;
  left: 3px;
  width: 25px;
  height: 29px;
  transform: translateY(calc(-50% + 1px));
  color: var(--muted);
  touch-action: none;
  place-items: center;
}

.project-drag-handle svg {
  width: 9px;
  height: 13px;
  transform: translateX(-8px);
  transition:
    opacity 110ms ease,
    transform 160ms cubic-bezier(0.2, 0.8, 0.2, 1);
  opacity: 0;
}

.project-row:hover > .project-drag-handle svg,
.project-sortable-chosen > .project-row .project-drag-handle svg,
.project-sortable-drag > .project-row .project-drag-handle svg {
  transform: translateX(0);
  opacity: 1;
}

.project-select {
  display: flex;
  flex: 1;
  align-items: center;
  min-width: 0;
  padding: 7px 5px;
  transition: padding-left 160ms cubic-bezier(0.2, 0.8, 0.2, 1);
  background: transparent;
  color: var(--muted);
  text-align: left;
  gap: 3px;
}

.project-row > .project-header-action[data-size='md'] {
  width: var(--control-sm);
}

.project-header-action:disabled {
  --project-action-opacity: 0.45;
}

.project-row:hover > .project-header-action[data-reveal],
.project-row:has(> :focus-visible) > .project-header-action[data-reveal] {
  opacity: var(--project-action-opacity, 0.65);
}

.project-row > .project-header-action[data-reveal]:focus-visible,
.project-row > .project-header-action[data-reveal]:hover:not(:disabled) {
  opacity: 1;
}

.project-toggle {
  margin-right: 2px;
}

/* stylelint-disable-next-line no-descending-specificity */
.project-toggle svg {
  flex: none;
  width: 11px;
  transform: translateY(1px);
  color: var(--muted);
}

.project-new-session-icon {
  translate: -2px;
}

/* Nudged down with the chevron so both sit on the label's optical center. The
 * indicator otherwise sits on a text baseline, which this row does not use, so
 * it overrides the baseline lift rather than adding a transform of its own. */
.project-status {
  align-self: center;
  margin-right: 4px;

  --status-dot-nudge: 1px;
}

.project-select span {
  overflow: hidden;
  font-size: 13px;
  font-weight: 400;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.project-row.selected .project-select span {
  color: var(--text);
}

.project-sortable-chosen > .project-row .project-select,
.project-sortable-drag > .project-row .project-select,
.project-row:has(> .project-drag-handle):hover > .project-select {
  padding-left: 27px;
}

.project-sortable-ghost {
  opacity: 0.2;
}

.project-sortable-chosen > .project-row,
.project-sortable-drag > .project-row {
  background: var(--hover);
}

.project-sortable-drag {
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: 8px;
  opacity: 0.98;
  background: var(--panel-raised);
  box-shadow: 0 15px 30px var(--shadow-strong);
}

/* Context-menu triggers set inline pointer-events: auto. The floating clone
 * must stay transparent to hit testing so Sortable can find drop targets. */
.project-sortable-drag :deep(*) {
  pointer-events: none !important;
}

.session-list {
  margin: 1px 0 5px;
}

.session-row,
.empty-sessions {
  height: 29px;
}

.session-row {
  display: flex;
  position: relative;
  width: 100%;
  min-width: 0;
  border-radius: 7px;
  background: transparent;
}

.session-row:hover {
  background: var(--hover);
}

.session-row.selected {
  background: var(--selected);
}

.session-select {
  display: flex;
  align-items: baseline;
  width: 100%;
  min-width: 0;
  padding: 7px;
  background: transparent;
  text-align: left;
  gap: 7px;
}

.session-archive {
  position: absolute;
  top: 50%;
  right: 0;
  transform: translateY(-50%);
}

.session-row:hover :deep(.session-archive),
.session-row:focus-within :deep(.session-archive) {
  opacity: 0.65;
}

.session-row:has(> .session-archive):is(:hover, :focus-within) .session-time {
  opacity: 0;
}

.session-copy {
  display: flex;
  flex: 1;
  align-items: baseline;
  min-width: 0;
  gap: 7px;
}

.session-title {
  flex: 1;
  overflow: hidden;
  color: var(--text);
  font-size: 12px;
  text-overflow: ellipsis;
  white-space: nowrap;

  /* WebKit generates a native tooltip for ellipsized text even without title. */
  pointer-events: none;
}

/* stylelint-disable-next-line no-descending-specificity */
.session-time {
  flex: none;
  color: var(--faint);
  font-size: 10px;
}

.empty-sessions {
  display: flex;
  align-items: center;
  padding: 0 5px;
  color: var(--faint);
  font-size: 11px;
}

.empty-projects {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  min-height: 180px;
  color: var(--muted);
  font-size: 12px;
  gap: 8px;
}

/* stylelint-disable-next-line no-descending-specificity */
.empty-projects > svg {
  width: 24px;
  height: 24px;
  color: var(--faint);
}

.sidebar-ios {
  border-right: 0;
}

.sidebar-ios :is(.project-select, .session-select, .session-row) {
  min-height: var(--tau-touch-target);
}

.sidebar-ios .project-row > .project-header-action[data-size='md'],
.sidebar-ios .project-menu-wrap :deep(.ui-icon-button) {
  width: var(--tau-touch-target);
  height: var(--tau-touch-target);
}

.sidebar-ios .project-row > .project-header-action[data-size='md'] {
  opacity: 0.8;
}

.sidebar-ios .session-row {
  height: auto;
}

.sidebar-ios .session-select {
  align-items: center;
}
</style>
