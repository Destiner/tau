import { computed, shallowRef } from 'vue';

import { controllerByKey, type SessionSummary } from '../src/composables/state';
import useTau from '../src/composables/useTau';
import installBrowserSandbox from '../src/dev/browser-sandbox';
import installPiScenarioAdapter from '../src/dev/pi-scenario-adapter';
import { groupArchivedByTime } from '../src/lib/archived-groups';
import { displayAttachmentText } from '../src/lib/attachment-references';
import {
  installNativeTransport,
  type NativeTransport,
} from '../src/lib/native-transport';
import {
  applyHeldOrder,
  heldSessions,
  type HeldSession,
} from '../src/lib/session-order';

import { transcriptAttachments } from './attachments';
import { createAttachments, type AttachmentsAction } from './attachments';
import choicesView from './choices';
import {
  composerView,
  dispatchComposer,
  type ComposerAction,
} from './composer';
import {
  extensionView,
  dispatchExtension,
  type ExtensionAction,
} from './extension';
import {
  feedbackView,
  dispatchFeedback,
  type FeedbackAction,
} from './feedback';
import { fileLinks } from './files';
import { createFiles, type FilesAction } from './files';
import { headerView, dispatchHeader, type HeaderAction } from './header';
import {
  projectsView,
  dispatchProjects,
  type ProjectsAction,
} from './projects';
import { createRemote, type RemoteAction } from './remote';
import { createSettings, type SettingsAction } from './settings';
import {
  messageView,
  dispatchTranscript,
  type TranscriptAction,
} from './transcript';
import { createWorkspace, type WorkspaceAction } from './workspace';

type Action =
  | WorkspaceAction
  | RemoteAction
  | SettingsAction
  | AttachmentsAction
  | FilesAction
  | ComposerAction
  | ExtensionAction
  | FeedbackAction
  | HeaderAction
  | ProjectsAction
  | TranscriptAction
  | { type: 'advanceGate' }
  | { type: 'archiveActive'; target: string }
  | { type: 'setUnread'; project: string; session: string; unread: boolean }
  | { type: 'holdSessions'; hold: boolean }
  | { type: 'showArchive'; show: boolean }
  | {
      type: 'select' | 'selectArchived' | 'archive' | 'unarchive';
      project: string;
      session: string;
    }
  | { type: 'toggle' | 'new' | 'activateProject'; project: string }
  | { type: 'edit'; owner: string; text: string; afterSend?: boolean }
  | {
      type: 'send';
      target: string;
      text: string;
      followUp: boolean;
      attachmentRevision?: string;
    }
  | { type: 'model' | 'effort'; target: string; value: string }
  | { type: 'answer'; target: string; dialog: string; value: string | null }
  | { type: 'restoreQueueDraft'; target: string; index: number; text: string }
  | { type: 'stop' | 'retry' | 'clearQueue' | 'dismissQueue'; target: string };

// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
function createSession(scenario?: string, native?: NativeTransport) {
  if (native) installNativeTransport(native);
  else {
    // Only the in-memory fixtures require Tauri's mocked window registry.
    const location = { search: '' };
    Object.assign(globalThis, { location, window: { crypto, location } });
    if (scenario) installPiScenarioAdapter(scenario);
    else installBrowserSandbox(90);
  }

  const tau = useTau();
  const remote = createRemote(tau, !!native);
  const settings = createSettings(!!native);
  const attachments = createAttachments(tau, !!native);
  const workspace = createWorkspace(tau, !!native, {
    // The host accepts no actions until durable drafts have been restored.
    ready: () => !tau.state.initializing,
    pendingAttachmentReads: attachments.pendingAttachmentReads,
  });
  const files = createFiles(tau, !!native);
  const target = computed(() => {
    const c = tau.activeController.value;
    return c ? JSON.stringify([c.key, c.generation, c.sessionId]) : '';
  });

  const now = shallowRef(Date.now());
  const clock = setInterval(() => {
    now.value = Date.now();
  }, 60_000);
  function relativeAge(timestamp: number, lastActive: string): string {
    if (timestamp > 0) return tau.relativeTimestamp(timestamp, now.value);
    if (/^\d{4}-\d\d-\d\dT/.test(lastActive)) {
      const iso = Date.parse(lastActive);
      return Number.isFinite(iso) ? tau.relativeTimestamp(iso, now.value) : '';
    }
    return lastActive;
  }
  const showingArchive = shallowRef(false);
  const held = shallowRef<Map<string, HeldSession<SessionSummary>[]>>();
  const archived = computed(() => {
    if (!showingArchive.value) return null;
    const entries = tau.archivedSessionEntries.value;
    return groupArchivedByTime(
      entries,
      ({ projectPath, session }) => tau.sessionSortAt(projectPath, session),
      now.value,
    ).map(({ label, items }) => ({
      label,
      items: items.map(({ projectPath, projectName, session }) => {
        const timestamp = tau.sessionSortAt(projectPath, session);
        const age = relativeAge(timestamp, session.lastActive);
        return {
          project: projectPath,
          meta: [projectName, session.model].filter(Boolean).join(' · '),
          id: session.id,
          title: session.title,
          selected:
            projectPath === tau.state.activeProjectPath &&
            session.id === tau.state.activeSessionId,
          age,
          elapsed: tau.expandedRelativeTime(age),
          status: 'Archived',
        };
      }),
    }));
  });

  // File references depend on the transcript and project, not on the editor.
  const messages = computed(() =>
    tau.messages.value.map((entry) => {
      const row = messageView(entry);
      if (native && entry.kind === 'assistant' && entry.text.includes('](')) {
        const links = fileLinks(tau, entry.text);
        if (links.length) row.details.links = links;
      }
      if (
        native &&
        entry.kind === 'user' &&
        row.details.display !== undefined
      ) {
        const files = transcriptAttachments(
          entry.text,
          tau.activeController.value?.key,
        );
        if (files.length) row.details.files = files;
      }
      return row;
    }),
  );

  const view = computed(() => {
    const c = tau.activeController.value;
    const prompt = tau.activeExtensionDialog.value;
    const working =
      tau.streaming.value &&
      !tau.compacting.value &&
      tau.messages.value.at(-1)?.kind !== 'assistant';
    const queue = tau.activeQueue.value;
    return {
      owner: c?.key ?? '',
      ready: !tau.state.initializing,
      header: headerView(tau),
      inProgress: tau.inProgressSessionCount.value,
      projectsState: projectsView(tau),
      choices: choicesView(tau),
      composer: composerView(tau),
      feedbackState: feedbackView(tau),
      compacting: tau.compacting.value,
      target: target.value,
      project: tau.activeProject.value?.path ?? '',
      title: tau.sessionTitle.value,
      archived: archived.value,
      projectsDisabled: tau.projectActionsDisabled.value,
      projects: (tau.state.workspace?.projects ?? []).map((project) => ({
        id: project.path,
        name: project.name,
        location: project.connectionString
          ? `${project.connectionString} · ${project.workingDirectory}`
          : project.workingDirectory,
        collapsed: project.collapsed,
        sessions: applyHeldOrder(
          tau.projectSessions(project),
          held.value?.get(project.path),
        ).map((session) => {
          // The sidebar hides its age behind a working indicator. The picker
          // still needs an age for a running conversation in the background.
          const relative = relativeAge(
            tau.sessionSortAt(project.path, session),
            session.lastActive,
          );
          const age = tau.sessionLastActive(project, session, now.value)
            ? relative
            : '';
          return {
            elapsed: tau.expandedRelativeTime(relative),
            status: tau.sessionTooltipStatus(project, session),
            canArchive: tau.canArchiveSession(project, session),
            unread: tau.isSessionUnread(project, session),
            id: session.id,
            title: session.title,
            selected: tau.isSessionSelected(project, session),
            indicator: tau.sessionIndicator(project, session),
            age,
          };
        }),
      })),
      workspace: workspace.view.value,
      remote: remote.view.value,
      settings: settings.view.value,
      attachments: attachments.view.value,
      files: files.view.value,
      messages: messages.value,
      draft: tau.draft.value,
      loading: tau.sessionLoading.value,
      empty:
        tau.canDraft.value &&
        !tau.sessionLoading.value &&
        !tau.messages.value.length &&
        !tau.compacting.value &&
        !prompt,
      canDraft: tau.canDraft.value,
      canSend:
        !!c &&
        !attachments.view.value.reading &&
        !c.attachmentSend &&
        (!c.attachments.length || attachments.view.value.canSend) &&
        (!c.attachmentError || !!c.attachmentRetry) &&
        (tau.streaming.value
          ? tau.canQueue.value && !tau.extensionCommandDraft.value
          : tau.canCompose.value),
      streaming: tau.streaming.value,
      activity: tau.stopping.value ? 'Stopping' : working ? 'Working' : null,
      queue: {
        steering: queue.steering.map(displayAttachmentText),
        followUp: queue.followUp.map(displayAttachmentText),
      },
      queueFeedback: tau.queueFeedback.value,
      failedDrafts: tau.queueFailedDrafts.value.map(displayAttachmentText),
      canRestoreDraft: !c?.draft && !c?.attachments.length,
      queueBusy: tau.queueBusy.value,
      canStop:
        tau.canDraft.value && !tau.compacting.value && !tau.stopping.value,
      model: tau.currentModelLabel.value,
      effort: tau.currentEffortLabel.value,
      settingsDisabled: tau.settingsDisabled.value,
      models: tau.models.value.map((model) => ({
        value: `${model.provider}/${model.id}`,
        label: model.name || model.id,
      })),
      efforts: tau.efforts.value.map((value) => ({
        value,
        label: tau.effortLabels[value],
      })),
      prompt: extensionView(tau),
      disconnected: !!c?.runtimeDisconnected,
    };
  });

  // A workflow may pause on a delayed identity probe. Queue fixture steps,
  // not UI actions: opening another session must not wait for the probe.
  let step = Promise.resolve();
  async function dispatch(action: Action): Promise<void> {
    if (action.type === 'advanceGate') {
      if (native) {
        if (
          process.env.GPUI_KIT_DRIVER === 'stdin' &&
          process.env.TAU_GPUI_LOOPBACK === '1' &&
          process.env.TAU_GPUI_ATTACHMENT_PROBE === '1'
        ) {
          const { default: probe } = await import('./attachment-probe');
          await probe(tau);
        }
        return;
      }
      const tape = window.__TAU_PI_SCENARIO__;
      if (!tape) return;
      step = step.then(async () => {
        const next = tape.gates().find((g) => !g.released);
        if (!next) return;
        await tape.waitForGate(next.name);
        await tape.releaseGate(next.name);
      });
      return step;
    }
    if (action.type === 'showArchive') {
      held.value = undefined;
      showingArchive.value = action.show;
      return;
    }
    if (action.type === 'holdSessions') {
      if (!action.hold) held.value = undefined;
      else if (!showingArchive.value && !held.value) {
        held.value = new Map(
          (tau.state.workspace?.projects ?? []).map((p) => [
            p.path,
            heldSessions(tau.projectSessions(p)),
          ]),
        );
      }
      return;
    }
    if ('project' in action) {
      const project = tau.state.workspace?.projects.find(
        (p) => p.path === action.project,
      );
      if (!project) return;
      if (action.type === 'activateProject') tau.activateProject(project);
      else if (action.type === 'new') await tau.newSession(project);
      else if (action.type === 'toggle') await tau.toggleProject(project);
      else if ('session' in action && !tau.projectActionsDisabled.value) {
        const fromArchive =
          action.type === 'selectArchived' || action.type === 'unarchive';
        const session = fromArchive
          ? project.sessions.find((s) => s.archived && s.id === action.session)
          : tau.projectSessions(project).find((s) => s.id === action.session);
        if (!session) return;
        if (action.type === 'setUnread') {
          if (action.unread) tau.markSessionUnread(project, session);
          else tau.markSessionRead(project, session);
        } else if (action.type === 'archive')
          await tau.archiveSession(project, session);
        else if (action.type === 'unarchive')
          await tau.unarchiveSession(project, session);
        else await tau.selectSession(project, session);
      }
      return;
    }

    // An edit queued just behind a navigation still belongs to the editor
    // that produced it. Never route a late Send to the newly selected row.
    if (action.type === 'edit') {
      const controller = controllerByKey(action.owner);
      if (!controller || controller.disposed) return;
      // If a send was rejected before the first follow-on edit reached
      // the host, retain the rejected text in the controller's unsent list.
      if (
        action.afterSend &&
        controller.draft &&
        controller.draft !== action.text
      ) {
        controller.queueFailedDrafts.push(controller.draft);
      }
      if (controller === tau.activeController.value)
        tau.draft.value = action.text;
      else controller.draft = action.text;
      return;
    }
    if (action.type === 'workspace') {
      if (action.target === target.value) await workspace.dispatch(action);
      return;
    }
    if (action.type === 'remote') {
      if (action.target === target.value) await remote.dispatch(action);
      return;
    }
    if (action.type === 'settings') {
      if (action.target === target.value) await settings.dispatch(action);
      return;
    }
    if (action.type === 'attachments') {
      if (action.target === target.value) await attachments.dispatch(action);
      return;
    }
    if (action.type === 'files') {
      if (action.target === target.value) await files.dispatch(action);
      return;
    }
    if (action.type === 'projects') {
      if (action.target === target.value) await dispatchProjects(tau, action);
      return;
    }
    if (action.type === 'feedback') {
      if (action.target === target.value) await dispatchFeedback(tau, action);
      return;
    }
    if (action.type === 'extension' || action.type === 'answer')
      return dispatchExtension(tau, action);
    if (!target.value || action.target !== target.value) return;
    switch (action.type) {
      case 'header':
        return dispatchHeader(tau, action);
      case 'composer':
        return dispatchComposer(tau, action);
      case 'loadHistory':
        return dispatchTranscript(tau, action);
      case 'archiveActive': {
        const project = tau.activeProject.value;
        const session = project?.sessions.find(
          (s) => s.id === tau.state.activeSessionId,
        );
        if (!project || !session) return;
        if (session.archived) await tau.unarchiveSession(project, session);
        else await tau.archiveSession(project, session);
        break;
      }
      case 'send':
        if (
          action.text === tau.draft.value &&
          !tau.activeExtensionDialog.value &&
          view.value.canSend &&
          (action.attachmentRevision === undefined
            ? !tau.activeController.value?.attachments.length
            : attachments.validateSend({
                ...action,
                attachmentRevision: action.attachmentRevision,
              }))
        )
          await tau.sendMessage(action.followUp ? 'followUp' : 'steer');
        break;
      case 'restoreQueueDraft':
        if (view.value.failedDrafts[action.index] === action.text)
          tau.recoverQueueDraft(action.index);
        break;
      case 'dismissQueue':
        tau.dismissQueueFeedback();
        break;
      case 'clearQueue':
        if (!tau.queueBusy.value) await tau.clearQueue();
        break;
      case 'stop':
        await tau.stop();
        break;
      case 'retry':
        await tau.recoverSession();
        break;
      case 'model':
        await tau.selectModel(action.value);
        break;
      case 'effort': {
        const option = tau.efforts.value.find(
          (level) => level === action.value,
        );
        if (option) await tau.selectEffort(option);
        break;
      }
    }
  }

  return {
    view,
    dispatch,
    initialize: tau.initialize,
    async resumeActive(): Promise<void> {
      const project = tau.activeProject.value;
      const controller = tau.activeController.value;
      if (
        !project ||
        !controller ||
        controller.phantom ||
        controller.generation ||
        controller.runtimeDisconnected
      )
        return;
      const session = project.sessions.find(
        (s) => s.id === controller.sessionId,
      );
      if (session) await tau.selectSession(project, session);
    },
    dispose(): void {
      clearInterval(clock);
      workspace.dispose();
      remote.dispose();
      settings.dispose();
      attachments.dispose();
      files.dispose();
      return tau.dispose();
    },
  };
}

export type { Action };
export default createSession;
