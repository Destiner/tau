import {
  abortAcknowledgeDelay,
  abortProbeTimers,
  activeController,
  clearActiveSession,
  controllerByKey,
  controllerHasPendingDialog,
  createPhantomSession,
  sessionTitleMarkdown,
  ephemeralSessionByController,
  idleRuntimeLimit,
  isControllerSelected,
  nextRequestId,
  presentRemoteConnectionError,
  replacementProbeDelays,
  replacementProbeTimers,
  setControllerError,
  setControllerLifecycle,
  state,
  touchController,
  workspaceContainsSession,
  type EphemeralSession,
  type ProjectSummary,
  type SessionController,
} from '../../../composables/state';
import { flushAttachmentDrafts } from '../../attachment-store';
import { hasAttachmentWork } from '../../attachments';
import { errorCopy, rpcFailureCopy } from '../../error-copy';
import isIosTarget from '../../native-target';
import { invoke } from '../../native-transport';
import { invokeTraced, startRpcSpan } from '../../telemetry';
import { PiRpcMethod, PiRpcOutcome } from '../../telemetry/attributes';
import { TraceContext } from '../../telemetry/trace-context';
import { piOwnerArgs } from '../ownership';
import { queueHasWork } from '../queue';
import {
  rpcSpanKey,
  registerPendingRpcSpan,
  endPendingRpcSpan,
  abandonPendingRpcSpans,
  flushStreamAggregate,
  retainCommandDispatch,
  discardCommandDispatch,
  type RpcDispatchSnapshot,
} from '../rpc-bookkeeping';
import {
  localModelScopeRevision,
  localSettingsResourceRevision,
} from '../settings-invalidation';
import { stringValue } from '../transcript';

import { discardControllerDialogs } from './extensions';
import { setHistoryLoading } from './history';
import {
  adoptProjectTrustGeneration,
  projectTrustRevision,
  retireProjectTrustGeneration,
} from './project-trust';
import {
  settleInterruptedSubmittedPrompt,
  cancelPendingPrompt,
} from './prompts';
import { resetQueue } from './queue-state';
import {
  staleRegistration,
  captureConnectedSessionIdentity,
  controllerIdentityMatches,
  connectedSessionIdentityMatches,
  hasMeaningfulAssistantActivity,
  registrationArchiveSnapshot,
  mergeRegisteredSession,
  beginRegistrationMutation,
  registrationMutationIsCurrent,
  finishRegistrationMutation,
  registerSession,
  selectRegisteredSession,
  canRegisterConnectedSession,
} from './registration';
import {
  clearReload,
  resumeReloadDeadline,
  transferReloadRead,
} from './reload';
import { cancelSetup, failPendingSetup } from './setup';

const materializationVerificationRetryDelays = [250, 750, 1_500];
const commandRefreshTimeoutMs = 10_000;
const commandRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
const compactionRefreshTimeoutMs = 10_000;
const compactionRefreshWatches = new Map<
  string,
  {
    requestId: string;
    snapshot: RpcDispatchSnapshot;
    timer: ReturnType<typeof setTimeout>;
  }
>();

function clearCompactionRefreshWatch(controller: SessionController): void {
  const watch = compactionRefreshWatches.get(controller.key);
  if (watch) clearTimeout(watch.timer);
  compactionRefreshWatches.delete(controller.key);
}

function failCompactionRefresh(
  controller: SessionController,
  requestId: string,
): void {
  const watch = compactionRefreshWatches.get(controller.key);
  if (!watch || watch.requestId !== requestId) return;
  clearCompactionRefreshWatch(controller);
  if (
    controller.compactionReconciliationPending &&
    rpcDispatchStillCurrent(controller, watch.snapshot, 'get_messages')
  ) {
    // Keep the ordering barrier until an authoritative read succeeds.
    setControllerError(controller, errorCopy.sessionRefresh);
  }
}

function watchCompactionRefresh(
  controller: SessionController,
  requestId: string,
  snapshot: RpcDispatchSnapshot,
): void {
  clearCompactionRefreshWatch(controller);
  const timer = setTimeout(() => {
    endPendingRpcSpan(
      rpcSpanKey(controller.runtimeId, snapshot.generation, requestId),
      'timeout',
    );
    failCompactionRefresh(controller, requestId);
  }, compactionRefreshTimeoutMs);
  compactionRefreshWatches.set(controller.key, { requestId, snapshot, timer });
}

async function retryCompactionRefresh(
  controller: SessionController,
): Promise<void> {
  if (
    !controller.compactionReconciliationPending ||
    compactionRefreshWatches.has(controller.key) ||
    controller.disposed ||
    !controller.ready ||
    controller.runtimeDisconnected
  )
    return;
  try {
    await rpc(controller, {
      id: nextRequestId('compaction-messages'),
      type: 'get_messages',
    });
  } catch {
    // Dispatch cleanup surfaces the failed read; only explicit reselection retries.
  }
}

function commandHasPendingWork(controller: SessionController): boolean {
  return Boolean(
    controller.reload ||
    controller.pendingPrompt ||
    controller.submittedPrompt ||
    controller.promptSubmitting ||
    controller.commandPromptRequestId ||
    controller.commandSyncRequestId ||
    controller.commandMessagesRequestId ||
    controller.postSettlementHydration,
  );
}

function clearCommandRefreshWatch(controller: SessionController): void {
  const timer = commandRefreshTimers.get(controller.key);
  if (timer) clearTimeout(timer);
  commandRefreshTimers.delete(controller.key);
  controller.commandSyncRequestId = '';
  controller.commandMessagesRequestId = '';
  controller.commandSyncingRequestId = '';
}

function failCommandRefresh(controller: SessionController): void {
  const settlesSyncing =
    Boolean(controller.commandSyncingRequestId) &&
    controller.commandSyncingRequestId === controller.commandMessagesRequestId;
  clearCommandRefreshWatch(controller);
  if (controller.disposed) return;
  if (settlesSyncing)
    setControllerLifecycle(
      controller,
      { syncing: false },
      'get_messages_failed',
    );
  controller.commandRefreshFailed = true;
  setControllerError(controller, errorCopy.sessionRefresh);
}

function watchCommandRefresh(controller: SessionController): void {
  const generation = controller.generation;
  commandRefreshTimers.set(
    controller.key,
    setTimeout(() => {
      if (
        controller.disposed ||
        controller.generation !== generation ||
        (!controller.commandSyncRequestId &&
          !controller.commandMessagesRequestId)
      )
        return;
      endPendingRpcSpan(
        rpcSpanKey(
          controller.runtimeId,
          generation,
          controller.commandMessagesRequestId ||
            controller.commandSyncRequestId,
        ),
        'timeout',
      );
      failCommandRefresh(controller);
    }, commandRefreshTimeoutMs),
  );
}

interface MaterializationVerificationRetry {
  generation: number;
  sessionId: string;
  sessionPath: string;
  nextAttempt: number;
  timer?: ReturnType<typeof setTimeout>;
}

const materializationVerificationRetries = new Map<
  string,
  MaterializationVerificationRetry
>();

interface EmbeddedLaunch {
  status: 'current' | 'expiring' | 'expired';
  requireAcknowledgement: boolean;
  acknowledgedGeneration?: number;
}

const embeddedLaunches = new WeakMap<SessionController, EmbeddedLaunch>();

function acceptsEmbeddedLaunchEvent(
  controller: SessionController,
  generation: number,
): boolean {
  const launch = embeddedLaunches.get(controller);
  // After a timeout, even a new `started` event may belong to the expired
  // launch. Only the successor's start reply can confirm its generation.
  return (
    !launch ||
    (launch.status === 'current' &&
      (!launch.requireAcknowledgement ||
        generation === launch.acknowledgedGeneration))
  );
}

async function startController(
  controller: SessionController,
  project: ProjectSummary,
  sessionPath?: string,
  preserveMessages = false,
  parentContext?: TraceContext,
): Promise<void> {
  const previousLaunch = embeddedLaunches.get(controller);
  if (
    controller.starting ||
    controller.disposed ||
    previousLaunch?.status === 'expiring'
  )
    return;
  const embeddedLaunch: EmbeddedLaunch | undefined =
    isIosTarget && project.connectionString
      ? {
          status: 'current',
          requireAcknowledgement: Boolean(
            previousLaunch &&
            (previousLaunch.status === 'expired' ||
              previousLaunch.requireAcknowledgement),
          ),
        }
      : undefined;
  if (embeddedLaunch) embeddedLaunches.set(controller, embeddedLaunch);
  const ownsLaunch = (): boolean =>
    !embeddedLaunch ||
    (embeddedLaunch.status === 'current' &&
      embeddedLaunches.get(controller) === embeddedLaunch);
  retireProjectTrustGeneration(controller, controller.generation);
  controller.projectTrustSuspended = false;
  // A grant confirmed while this launch is in flight may be too late for Pi.
  const trustRevisionAtLaunch = projectTrustRevision();
  controller.localSettingsResourceRevision = project.connectionString
    ? undefined
    : localSettingsResourceRevision();
  clearReload(controller, true);
  controller.reloadFence = undefined;
  cancelSetup(controller);
  resetQueue(controller, controller.generation > 0);
  setControllerLifecycle(
    controller,
    {
      ready: false,
      starting: true,
      stopping: false,
      working: Boolean(controller.pendingPrompt),
      connectingRemote: Boolean(project.connectionString),
    },
    'controller_start',
    parentContext,
  );
  controller.compacting = false;
  controller.compactionReason = undefined;
  controller.compactionStartedWhileStreaming = false;
  clearCompactionRefreshWatch(controller);
  controller.compactionReconciliationPending = false;
  controller.compactionStreamSequence = controller.streamSequence;
  controller.bootstrapStateRequestId = '';
  controller.bootstrapSessionPath = sessionPath ?? '';
  controller.runStateRequestId = '';
  controller.startMessagesRequestId = '';
  controller.historyRequestId = '';
  setHistoryLoading(controller, false);
  controller.commandPromptRequestId = '';
  clearCommandRefreshWatch(controller);
  controller.commandRefreshFailed = false;
  controller.replacementProbeRequestId = '';
  clearSessionNameRefresh(controller);
  controller.sessionNameRevision = 0;
  controller.postSettlementHydration = false;
  controller.provisionalReplacement = undefined;
  controller.settledAssistantActivity = false;
  controller.materializationBarrierRequestId = '';
  controller.materializationStateRequestId = '';
  controller.materializationMessagesRequestId = '';
  controller.pendingSessionRename = undefined;
  settleInterruptedSubmittedPrompt(controller);
  controller.pendingEffort = '';
  controller.pendingSettingRequestId = '';
  controller.abortProbeRequestId = '';
  controller.remoteConnectionTimedOut = false;
  clearSettingRequestWatch(controller);
  touchController(controller);
  clearSessionReplacementWatch(controller);
  clearMaterializationVerificationWatch(controller);
  clearAbortWatch(controller);
  clearRemoteConnectionWatch(controller);
  if (project.connectionString)
    watchRemoteConnection(controller, embeddedLaunch);
  if (!preserveMessages && controller.messages.length === 0) {
    controller.messages = [];
  }
  controller.models = [];
  controller.efforts = [];
  controller.commands = [];
  controller.commandsLoaded = false;
  controller.retry = undefined;
  discardControllerDialogs(controller);
  void refreshModelScope(controller, project, parentContext);

  let startedGeneration: number | undefined;
  try {
    if (project.connectionString) {
      const generation = await invokeTraced<number>(
        'start_pi_remote',
        {
          ...piOwnerArgs(),
          runtimeId: controller.runtimeId,
          connectionString: project.connectionString,
          workingDirectory: project.workingDirectory,
          sessionPath: sessionPath ?? null,
        },
        parentContext,
      );
      if (!ownsLaunch()) return;
      if (embeddedLaunch) embeddedLaunch.acknowledgedGeneration = generation;
      controller.generation = generation;
    } else {
      controller.generation = await invokeTraced<number>(
        'start_pi',
        {
          ...piOwnerArgs(),
          runtimeId: controller.runtimeId,
          projectPath: project.workingDirectory,
          sessionPath: sessionPath ?? null,
        },
        parentContext,
      );
    }
    startedGeneration = controller.generation;
    adoptProjectTrustGeneration(controller, startedGeneration);
    if (
      controller.disposed ||
      (project.connectionString && !controller.connectingRemote)
    ) {
      await stopControllerProcess(controller, parentContext, false);
      return;
    }
    // Only commands from the new generation can inherit its trust revision.
    controller.commands = [];
    controller.commandsLoaded = false;
    controller.commandCatalogueTrustRevision = trustRevisionAtLaunch;
    await requestBootstrap(controller, parentContext);
  } catch {
    if (
      !ownsLaunch() ||
      controller.disposed ||
      (startedGeneration !== undefined &&
        controller.generation !== startedGeneration)
    )
      return;
    retireProjectTrustGeneration(
      controller,
      controller.projectTrust?.generation ?? controller.generation,
    );
    clearRemoteConnectionWatch(controller);
    setControllerLifecycle(
      controller,
      { starting: false, connectingRemote: false, syncing: false },
      'controller_start_failed',
      parentContext,
    );
    const message = project.connectionString
      ? errorCopy.remoteConnection
      : errorCopy.piStart;
    if (controller.pendingPrompt) {
      cancelPendingPrompt(controller, message, !project.connectionString);
    }
    if (controller.recoveringRuntime || controller.runtimeDisconnected) {
      failRuntimeRecovery(controller, parentContext);
    } else if (project.connectionString) {
      presentRemoteConnectionError(controller, message);
    } else setControllerError(controller, message);
  }
}

const modelScopeReads = new WeakMap<SessionController, symbol>();

async function refreshModelScope(
  controller: SessionController,
  project: ProjectSummary,
  parentContext?: TraceContext,
): Promise<void> {
  const read = Symbol();
  modelScopeReads.set(controller, read);
  const revision = localModelScopeRevision();
  const isCurrent = (): boolean =>
    !controller.disposed &&
    modelScopeReads.get(controller) === read &&
    (Boolean(project.connectionString) ||
      revision === localModelScopeRevision());
  try {
    const patterns = project.connectionString
      ? await invokeTraced<string[]>(
          'read_remote_model_scope',
          { connectionString: project.connectionString },
          parentContext,
        )
      : await invokeTraced<string[]>('read_model_scope', {}, parentContext);
    if (!isCurrent() || !Array.isArray(patterns)) return;
    controller.modelScope = patterns.filter(
      (pattern) => typeof pattern === 'string',
    );
  } catch {
    if (isCurrent()) controller.modelScope = [];
  }
}

async function requestBootstrap(
  controller: SessionController,
  parentContext?: TraceContext,
): Promise<void> {
  const snapshot = captureRpcDispatchSnapshot(controller);
  await rpc(
    controller,
    { id: nextRequestId('models'), type: 'get_available_models' },
    parentContext,
  );
  if (!rpcDispatchStillCurrent(controller, snapshot)) return;
  await rpc(
    controller,
    { id: nextRequestId('commands'), type: 'get_commands' },
    parentContext,
  );
  if (!rpcDispatchStillCurrent(controller, snapshot)) return;
  const stateRequestId = nextRequestId('state');
  controller.bootstrapStateRequestId = stateRequestId;
  if (controller.pendingPrompt) {
    controller.pendingPrompt.stateRequestId = stateRequestId;
  }
  await rpc(
    controller,
    { id: stateRequestId, type: 'get_state' },
    parentContext,
  );
}

function captureRpcDispatchSnapshot(
  controller: SessionController,
): RpcDispatchSnapshot {
  return {
    generation: controller.generation,
    sessionId: controller.sessionId,
    sessionPath: controller.sessionPath,
    messagesHydrationSequence: controller.messagesHydrationSequence,
    streamSequence: controller.streamSequence,
    replacementProbeRequestId: controller.replacementProbeRequestId,
    sessionNameRevision: controller.sessionNameRevision,
    materializationBarrierRequestId: controller.materializationBarrierRequestId,
    materializationStateRequestId: controller.materializationStateRequestId,
    materializationMessagesRequestId:
      controller.materializationMessagesRequestId,
    pendingPrompt: controller.pendingPrompt,
    submittedPrompt: controller.submittedPrompt,
  };
}

function rpcDispatchStillCurrent(
  controller: SessionController,
  snapshot: RpcDispatchSnapshot,
  method?: string,
): boolean {
  return (
    !controller.disposed &&
    (embeddedLaunches.get(controller)?.status ?? 'current') === 'current' &&
    controller.generation === snapshot.generation &&
    controller.sessionId === snapshot.sessionId &&
    controller.sessionPath === snapshot.sessionPath &&
    (method !== 'get_messages' ||
      controller.messagesHydrationSequence ===
        snapshot.messagesHydrationSequence)
  );
}

function cleanupRejectedRpcDispatch(
  controller: SessionController,
  requestId: string,
  method: string,
  snapshot: RpcDispatchSnapshot,
): void {
  if (!rpcDispatchStillCurrent(controller, snapshot, method)) return;

  if (
    controller.recoveringRuntime &&
    (controller.bootstrapStateRequestId === requestId ||
      controller.startMessagesRequestId === requestId)
  ) {
    failRuntimeRecovery(controller);
  }
  if (method === 'get_messages') failCompactionRefresh(controller, requestId);
  if (controller.bootstrapStateRequestId === requestId) {
    controller.bootstrapStateRequestId = '';
    setControllerLifecycle(
      controller,
      { starting: false, syncing: false },
      'bridge_event_failed',
    );
  }
  if (controller.runStateRequestId === requestId) {
    controller.runStateRequestId = '';
  }
  if (controller.startMessagesRequestId === requestId) {
    controller.startMessagesRequestId = '';
    setControllerLifecycle(
      controller,
      { starting: false, syncing: false },
      'bridge_event_failed',
    );
  }
  if (controller.commandPromptRequestId === requestId) {
    controller.commandPromptRequestId = '';
  }
  if (
    controller.commandSyncRequestId === requestId ||
    controller.commandMessagesRequestId === requestId
  ) {
    failCommandRefresh(controller);
  }
  if (controller.replacementProbeRequestId === requestId) {
    controller.replacementProbeRequestId = '';
  }
  if (controller.sessionNameStateRequestId === requestId) {
    const revision = controller.sessionNameStateRevision;
    const trailing = finishSessionNameRefresh(controller, requestId, revision);
    if (trailing) void requestSessionNameRefresh(controller);
  }
  if (controller.materializationBarrierRequestId === requestId) {
    controller.materializationBarrierRequestId = '';
  }
  if (controller.abortProbeRequestId === requestId) {
    controller.abortProbeRequestId = '';
  }
  if (controller.historyRequestId === requestId) {
    controller.historyRequestId = '';
    setHistoryLoading(controller, false);
  }
  // Setting dispatchers clear their own pending ID alongside feedback. Clearing
  // it here would make a current failure indistinguishable from a stale one.
  const pending = snapshot.pendingPrompt;
  const rejectsPendingPrompt = Boolean(
    pending &&
    controller.pendingPrompt === pending &&
    (pending.stateRequestId === requestId ||
      pending.messagesRequestId === requestId ||
      pending.settingsRequestId === requestId ||
      (method === 'get_available_thinking_levels' &&
        pending.messagesRequestId)),
  );
  if (rejectsPendingPrompt) {
    if (pending?.settingsRequestId === requestId) failPendingSetup(controller);
    else cancelPendingPrompt(controller, rpcFailureCopy(method));
  }

  const submitted = snapshot.submittedPrompt;
  if (controller.submittedPrompt === submitted && submitted) {
    if (submitted.admissionStateRequestId === requestId) {
      submitted.admissionStateRequestId = '';
    }
    if (submitted.admissionMessagesRequestId === requestId) {
      submitted.admissionMessagesRequestId = '';
    }
  }

  const rejectsMaterializationState =
    method === 'get_state' &&
    snapshot.materializationStateRequestId === requestId &&
    controller.materializationStateRequestId === requestId;
  const rejectsMaterializationMessages =
    method === 'get_messages' &&
    snapshot.materializationMessagesRequestId === requestId &&
    controller.materializationMessagesRequestId === requestId;
  const rejectsMaterializationPrerequisite =
    method === 'get_available_thinking_levels' &&
    Boolean(snapshot.materializationMessagesRequestId) &&
    controller.materializationMessagesRequestId ===
      snapshot.materializationMessagesRequestId;
  if (rejectsMaterializationState) {
    controller.materializationStateRequestId = '';
  }
  if (rejectsMaterializationMessages || rejectsMaterializationPrerequisite) {
    controller.materializationMessagesRequestId = '';
  }
  if (
    rejectsMaterializationState ||
    rejectsMaterializationMessages ||
    rejectsMaterializationPrerequisite
  ) {
    setControllerLifecycle(
      controller,
      { syncing: false },
      'bridge_event_failed',
    );
    scheduleMaterializationVerificationRetry(controller);
  } else if (
    method === 'get_messages' &&
    controller.syncing &&
    retainsProvisionalReplacement(controller)
  ) {
    setControllerLifecycle(
      controller,
      { syncing: false },
      'bridge_event_failed',
    );
  }
}

async function rpc(
  controller: SessionController,
  request: Record<string, unknown>,
  parentContext?: TraceContext,
): Promise<void> {
  const requestId = stringValue(request.id);
  const method = stringValue(request.type);
  if (
    controller.reload &&
    !(
      method === 'prompt' &&
      requestId &&
      requestId === controller.reload.requestId &&
      controller.reload.phase === 'dispatch'
    ) &&
    [
      'prompt',
      'steer',
      'follow_up',
      'clear_queue',
      'set_model',
      'set_thinking_level',
      'set_session_name',
      'new_session',
      'switch_session',
      'fork',
      'compact',
      'abort',
    ].includes(method)
  ) {
    throw new Error('Runtime reload owns mutations');
  }
  if (method === 'extension_ui_response') resumeReloadDeadline(controller);
  transferReloadRead(controller, method, requestId);
  if (method === 'get_messages') {
    if (controller.startMessagesRequestId) {
      controller.startMessagesRequestId = requestId;
    }
    if (controller.commandMessagesRequestId) {
      if (
        controller.commandSyncingRequestId ===
        controller.commandMessagesRequestId
      )
        controller.commandSyncingRequestId = requestId;
      controller.commandMessagesRequestId = requestId;
    }
    if (controller.materializationMessagesRequestId) {
      controller.materializationMessagesRequestId = requestId;
    }
    if (controller.pendingPrompt?.messagesRequestId) {
      controller.pendingPrompt.messagesRequestId = requestId;
    }
    if (controller.submittedPrompt?.admissionMessagesRequestId) {
      controller.submittedPrompt.admissionMessagesRequestId = requestId;
    }
    controller.messagesHydrationSequence += 1;
  }
  const snapshot = captureRpcDispatchSnapshot(controller);
  if (method === 'get_messages' && controller.compactionReconciliationPending) {
    watchCompactionRefresh(controller, requestId, snapshot);
  }
  const key = requestId
    ? rpcSpanKey(controller.runtimeId, controller.generation, requestId)
    : undefined;
  const expectsResponse = method !== 'extension_ui_response';
  let fireAndForgetSpanEnd: ((outcome: PiRpcOutcome) => void) | undefined;
  if (key) {
    const span = startRpcSpan(
      method as PiRpcMethod,
      requestId,
      controller.runtimeId,
      controller.generation,
      parentContext,
      {
        sessionId: controller.sessionId,
        controllerId: controller.key,
      },
    );
    if (expectsResponse) {
      registerPendingRpcSpan(
        key,
        span.end,
        snapshot,
        method,
        span.context,
        () => {
          if (
            rpcDispatchStillCurrent(controller, snapshot, method) &&
            controller.recoveringRuntime &&
            (controller.bootstrapStateRequestId === requestId ||
              controller.startMessagesRequestId === requestId)
          ) {
            cleanupRejectedRpcDispatch(controller, requestId, method, snapshot);
            return;
          }
          if (
            method === 'prompt' &&
            controller.submittedPrompt?.requestId === requestId &&
            controller.submittedPrompt.attachmentId &&
            !controller.submittedPrompt.accepted
          ) {
            settleInterruptedSubmittedPrompt(controller);
            controller.commandPromptRequestId = '';
            setControllerLifecycle(
              controller,
              { working: controller.streaming },
              'prompt_failed',
            );
            return;
          }
          if (
            controller.pendingPrompt?.attachmentId &&
            controller.pendingPrompt === snapshot.pendingPrompt
          ) {
            cleanupRejectedRpcDispatch(controller, requestId, method, snapshot);
          }
          // Span expiry must also settle an unanswered reconciliation read.
          if (
            !rpcDispatchStillCurrent(controller, snapshot, method) ||
            !(
              (method === 'get_state' &&
                controller.materializationStateRequestId === requestId) ||
              (method === 'get_messages' &&
                controller.materializationMessagesRequestId === requestId) ||
              (method === 'get_available_thinking_levels' &&
                Boolean(snapshot.materializationMessagesRequestId) &&
                controller.materializationMessagesRequestId ===
                  snapshot.materializationMessagesRequestId) ||
              (method === 'get_messages' &&
                controller.syncing &&
                retainsProvisionalReplacement(controller))
            )
          )
            return;
          setControllerError(controller, rpcFailureCopy(method));
          cleanupRejectedRpcDispatch(controller, requestId, method, snapshot);
        },
      );
      if (
        method === 'prompt' &&
        controller.commandPromptRequestId === requestId
      )
        retainCommandDispatch(key);
    } else {
      // Pi consumes extension UI responses without emitting a response envelope.
      fireAndForgetSpanEnd = span.end;
    }
  }
  try {
    await invoke('send_pi', {
      ...piOwnerArgs(),
      generation: snapshot.generation,
      runtimeId: controller.runtimeId,
      request,
    });
    fireAndForgetSpanEnd?.('success');
  } catch (error) {
    if (fireAndForgetSpanEnd) fireAndForgetSpanEnd('error');
    else if (key) endPendingRpcSpan(key, 'error');
    if (key) discardCommandDispatch(key);
    if (requestId) {
      cleanupRejectedRpcDispatch(controller, requestId, method, snapshot);
    }
    throw error;
  }
}

const piConnectionFailureMessage = 'The Pi connection failed. Try again.';

const piProcessExitMessage = 'The Pi process stopped unexpectedly. Try again.';

const remotePiConnectionFailureMessage =
  'The remote Pi connection failed. Check the connection and try again.';

const remotePiProcessExitMessage =
  'The remote Pi process stopped unexpectedly. Check the connection and try again.';

const runtimeDisconnectedMessage = 'The connection was lost.';

const remoteReconnectFailureMessage =
  'The remote connection failed. Try reconnecting again.';

function failRuntimeRecovery(
  controller: SessionController,
  parentContext?: TraceContext,
): void {
  const remote =
    controller.connectingRemote ||
    state.workspace?.projects.find(
      (project) => project.path === controller.projectPath,
    )?.connectionString;
  controller.recoveringRuntime = false;
  controller.runtimeDisconnected = true;
  setControllerLifecycle(
    controller,
    { ready: false, starting: false, syncing: false, connectingRemote: false },
    'controller_start_failed',
    parentContext,
  );
  setControllerError(
    controller,
    remote ? remoteReconnectFailureMessage : piConnectionFailureMessage,
  );
  void stopControllerProcess(controller, parentContext, false);
}

const remoteConnectionTimeoutMessage =
  'The remote connection timed out. Check the connection and try again.';

const remoteConnectionTimeoutMs = 10_000;

const settingRequestTimeoutMs = 10_000;

const sessionNameRefreshTimeoutMs = 10_000;

const promptAdmissionReconcileDelay = 150;

const remoteConnectionTimers = new Map<string, ReturnType<typeof setTimeout>>();

const settingRequestTimers = new Map<string, ReturnType<typeof setTimeout>>();

const sessionNameRefreshTimers = new Map<
  string,
  ReturnType<typeof setTimeout>
>();

function watchRemoteConnection(
  controller: SessionController,
  embeddedLaunch?: EmbeddedLaunch,
): void {
  clearRemoteConnectionWatch(controller);
  remoteConnectionTimers.set(
    controller.key,
    setTimeout(() => {
      remoteConnectionTimers.delete(controller.key);
      void expireRemoteConnection(controller, embeddedLaunch);
    }, remoteConnectionTimeoutMs),
  );
}

async function expireRemoteConnection(
  controller: SessionController,
  embeddedLaunch?: EmbeddedLaunch,
): Promise<void> {
  if (controller.disposed || !controller.connectingRemote) return;
  if (embeddedLaunch) {
    if (embeddedLaunches.get(controller) !== embeddedLaunch) return;
    // Stop the reservation or installed runtime before admitting another launch.
    // In either case, the expiring launch's events and IPC reply are now stale.
    embeddedLaunch.status = 'expiring';
    const generation = controller.generation;
    controller.projectTrustSuspended = true;
    retireProjectTrustGeneration(
      controller,
      controller.projectTrust?.generation ?? generation,
    );
    let stopped = false;
    try {
      await invokeTraced('stop_pi', {
        ...piOwnerArgs(),
        runtimeId: controller.runtimeId,
      });
      stopped = true;
    } catch {
      // Retry can replace a failed stop; Reconnect must try stopping again.
    }
    if (!controller.disposed) {
      if (stopped) reconcileStoppedController(controller, generation);
      else if (controller.recoveringRuntime)
        controller.recoveryStopFailed = true;
    }
    embeddedLaunch.status = 'expired';
    if (controller.disposed) return;
  }
  controller.remoteConnectionTimedOut = true;
  if (controller.pendingPrompt) {
    cancelPendingPrompt(controller, remoteConnectionTimeoutMessage, false);
  }
  if (controller.recoveringRuntime) {
    controller.recoveringRuntime = false;
    controller.runtimeDisconnected = true;
    setControllerLifecycle(
      controller,
      { starting: false, connectingRemote: false, syncing: false },
      'bridge_event_failed',
    );
    setControllerError(controller, remoteReconnectFailureMessage);
  } else {
    presentRemoteConnectionError(controller, remoteConnectionTimeoutMessage);
  }
  if (!embeddedLaunch) void stopControllerProcess(controller, undefined, false);
  else if (!controller.generation)
    await discardReleasedEmptySession(controller);
}

function clearRemoteConnectionWatch(controller: SessionController): void {
  const timer = remoteConnectionTimers.get(controller.key);
  if (!timer) return;
  remoteConnectionTimers.delete(controller.key);
  clearTimeout(timer);
}

function watchSettingRequest(controller: SessionController): void {
  clearSettingRequestWatch(controller);
  settingRequestTimers.set(
    controller.key,
    setTimeout(() => {
      settingRequestTimers.delete(controller.key);
      if (!controller.pendingSettingRequestId) return;
      controller.unconfirmedSettingRequestId =
        controller.pendingSettingRequestId;
      controller.pendingSettingRequestId = '';
      controller.pendingEffort = '';
      setControllerError(controller, errorCopy.settingConfirmation);
    }, settingRequestTimeoutMs),
  );
}

function clearSettingRequestWatch(controller: SessionController): void {
  controller.unconfirmedSettingRequestId = undefined;
  const timer = settingRequestTimers.get(controller.key);
  if (!timer) return;
  settingRequestTimers.delete(controller.key);
  clearTimeout(timer);
}

function clearSessionNameRefresh(controller: SessionController): void {
  const timer = sessionNameRefreshTimers.get(controller.key);
  if (timer) clearTimeout(timer);
  sessionNameRefreshTimers.delete(controller.key);
  controller.sessionNameStateRequestId = '';
  controller.sessionNameStateRevision = 0;
}

function finishSessionNameRefresh(
  controller: SessionController,
  requestId: string,
  revision: number,
): boolean {
  if (controller.sessionNameStateRequestId !== requestId) return false;
  clearSessionNameRefresh(controller);
  return controller.sessionNameRevision > revision;
}

async function requestSessionNameRefresh(
  controller: SessionController,
): Promise<void> {
  if (
    controller.disposed ||
    !controller.generation ||
    controller.sessionNameStateRequestId
  ) {
    return;
  }
  const requestId = nextRequestId('session-name-state');
  const revision = controller.sessionNameRevision;
  controller.sessionNameStateRequestId = requestId;
  controller.sessionNameStateRevision = revision;
  sessionNameRefreshTimers.set(
    controller.key,
    setTimeout(() => {
      if (controller.sessionNameStateRequestId !== requestId) return;
      endPendingRpcSpan(
        rpcSpanKey(controller.runtimeId, controller.generation, requestId),
        'timeout',
      );
      const trailing = finishSessionNameRefresh(
        controller,
        requestId,
        revision,
      );
      if (trailing) void requestSessionNameRefresh(controller);
    }, sessionNameRefreshTimeoutMs),
  );
  try {
    await rpc(controller, { id: requestId, type: 'get_state' });
  } catch {
    // Transport cleanup clears this cosmetic request. A later notification or
    // ordinary state synchronization can retry without stopping the runtime.
  }
}

async function syncAfterCommand(controller: SessionController): Promise<void> {
  if (controller.disposed || !controller.generation) return;
  clearCommandRefreshWatch(controller);
  const requestId = nextRequestId('command-sync');
  controller.commandRefreshFailed = false;
  controller.commandSyncRequestId = requestId;
  watchCommandRefresh(controller);
  try {
    await rpc(controller, { id: requestId, type: 'get_state' });
  } catch {
    if (controller.commandSyncRequestId === requestId)
      failCommandRefresh(controller);
  }
}

function watchSessionReplacement(controller: SessionController): void {
  clearSessionReplacementWatch(controller);
  if (controller.disposed || !controller.generation) return;
  replacementProbeTimers.set(
    controller.key,
    replacementProbeDelays.map((delay, index) =>
      setTimeout(() => {
        void probeSessionReplacement(
          controller,
          index === replacementProbeDelays.length - 1,
        );
      }, delay),
    ),
  );
}

async function probeSessionReplacement(
  controller: SessionController,
  last: boolean,
): Promise<void> {
  if (last) replacementProbeTimers.delete(controller.key);
  if (
    controller.disposed ||
    !controller.generation ||
    controller.starting ||
    controller.streaming ||
    controller.working ||
    controllerHasPendingDialog(controller)
  ) {
    return;
  }
  const requestId = nextRequestId('replacement-probe');
  controller.replacementProbeRequestId = requestId;
  try {
    await rpc(controller, { id: requestId, type: 'get_state' });
  } catch {
    if (controller.replacementProbeRequestId === requestId)
      controller.replacementProbeRequestId = '';
  }
}

function clearSessionReplacementWatch(controller: SessionController): void {
  const timers = replacementProbeTimers.get(controller.key);
  if (timers) {
    replacementProbeTimers.delete(controller.key);
    for (const timer of timers) clearTimeout(timer);
  }
  controller.replacementProbeRequestId = '';
}

function watchingSessionReplacement(controller: SessionController): boolean {
  // The last timer leaves the schedule before its get_state response arrives.
  // Keep idle eviction away from the runtime until that identity read settles.
  return (
    replacementProbeTimers.has(controller.key) ||
    Boolean(controller.replacementProbeRequestId)
  );
}

function materializationRetryMatches(
  controller: SessionController,
  retry: MaterializationVerificationRetry,
): boolean {
  return (
    !controller.disposed &&
    controller.generation === retry.generation &&
    controller.sessionId === retry.sessionId &&
    controller.sessionPath === retry.sessionPath
  );
}

function scheduleMaterializationVerificationRetry(
  controller: SessionController,
): void {
  if (
    controller.disposed ||
    !controller.generation ||
    !controller.postSettlementHydration ||
    controller.materializationVerified
  ) {
    clearMaterializationVerificationWatch(controller);
    return;
  }

  let retry = materializationVerificationRetries.get(controller.key);
  if (retry && !materializationRetryMatches(controller, retry)) {
    clearMaterializationVerificationWatch(controller);
    retry = undefined;
  }
  retry ??= {
    generation: controller.generation,
    sessionId: controller.sessionId,
    sessionPath: controller.sessionPath,
    nextAttempt: 0,
  };
  if (retry.timer) return;
  if (retry.nextAttempt >= materializationVerificationRetryDelays.length) {
    materializationVerificationRetries.delete(controller.key);
    controller.postSettlementHydration = false;
    controller.settledAssistantActivity = false;
    setControllerLifecycle(
      controller,
      { syncing: false },
      'materialization_retry',
    );
    releaseOrCacheRuntime(controller);
    return;
  }

  const delay = materializationVerificationRetryDelays[retry.nextAttempt];
  retry.timer = setTimeout(() => {
    retry.timer = undefined;
    retry.nextAttempt += 1;
    if (!materializationRetryMatches(controller, retry)) {
      if (materializationVerificationRetries.get(controller.key) === retry) {
        materializationVerificationRetries.delete(controller.key);
      }
      return;
    }
    void verifySessionMaterialization(controller, retry);
  }, delay);
  materializationVerificationRetries.set(controller.key, retry);
}

async function verifySessionMaterialization(
  controller: SessionController,
  retry: MaterializationVerificationRetry,
): Promise<void> {
  if (
    !materializationRetryMatches(controller, retry) ||
    !controller.postSettlementHydration ||
    controller.materializationVerified ||
    controller.starting ||
    controller.streaming ||
    controller.working
  ) {
    clearMaterializationVerificationWatch(controller);
    return;
  }
  setControllerLifecycle(
    controller,
    { syncing: true },
    'materialization_retry',
  );
  const requestId = nextRequestId('materialization-retry');
  controller.materializationStateRequestId = requestId;
  try {
    await rpc(controller, { id: requestId, type: 'get_state' });
  } catch {
    // Transport cleanup schedules the next bounded attempt for this identity.
  }
}

function clearMaterializationVerificationWatch(
  controller: SessionController,
): void {
  const retry = materializationVerificationRetries.get(controller.key);
  if (!retry) return;
  materializationVerificationRetries.delete(controller.key);
  if (retry.timer) clearTimeout(retry.timer);
}

function watchingMaterializationVerification(
  controller: SessionController,
): boolean {
  return materializationVerificationRetries.has(controller.key);
}

function watchAbort(controller: SessionController): void {
  clearAbortWatch(controller);
  if (controller.disposed || !controller.generation) return;
  abortProbeTimers.set(
    controller.key,
    setTimeout(() => {
      void probeAbort(controller);
    }, abortAcknowledgeDelay),
  );
}

async function probeAbort(controller: SessionController): Promise<void> {
  abortProbeTimers.delete(controller.key);
  if (controller.disposed || !controller.generation || !controller.stopping) {
    return;
  }
  const requestId = nextRequestId('abort-probe');
  controller.abortProbeRequestId = requestId;
  try {
    await rpc(controller, { id: requestId, type: 'get_state' });
  } catch {
    controller.abortProbeRequestId = '';
    setControllerLifecycle(
      controller,
      { stopping: false },
      'abort_probe_failed',
    );
    setControllerError(controller, errorCopy.stopWork);
  }
}

function clearAbortWatch(controller: SessionController): void {
  const timer = abortProbeTimers.get(controller.key);
  if (!timer) return;
  abortProbeTimers.delete(controller.key);
  clearTimeout(timer);
}

async function reconcileAcknowledgedAbort(
  controller: SessionController,
): Promise<void> {
  if (
    controller.disposed ||
    !controller.generation ||
    (!controller.streaming && !controller.stopping)
  ) {
    return;
  }
  clearAbortWatch(controller);
  controller.postSettlementHydration = true;
  controller.settledAssistantActivity =
    hasMeaningfulAssistantActivity(controller);
  setControllerLifecycle(controller, { syncing: true }, 'abort_acknowledged');
  const stateRequestId = nextRequestId('abort-settled-state');
  controller.materializationStateRequestId = stateRequestId;
  if (controller.submittedPrompt?.accepted) {
    controller.submittedPrompt.admissionStateRequestId = stateRequestId;
  }
  await rpc(controller, { id: stateRequestId, type: 'get_state' });
}

function applySessionName(
  controller: SessionController,
  name: string,
  fallbackTitle = '',
  fallbackTitleMarkdown?: string,
): void {
  controller.sessionName = name;
  const title = name || fallbackTitle;
  if (!title) return;
  const titleMarkdown = fallbackTitleMarkdown ?? sessionTitleMarkdown(title);

  const ephemeral = ephemeralSessionByController(controller.key);
  if (ephemeral && !ephemeral.phantom) {
    ephemeral.title = title;
    ephemeral.titleMarkdown = titleMarkdown;
    return;
  }

  const project = state.workspace?.projects.find(
    (candidate) => candidate.path === controller.projectPath,
  );
  const session = project?.sessions.find(
    (candidate) => candidate.id === controller.sessionId,
  );
  if (session) {
    session.title = title;
    session.titleMarkdown = titleMarkdown;
  }
}

async function persistSessionName(
  controller: SessionController,
): Promise<void> {
  if (controller.phantom || !controller.sessionId || !controller.sessionPath) {
    return;
  }
  await registerConnectedSession(controller);
}

async function registerConnectedSession(
  controller: SessionController,
  parentContext?: TraceContext,
  // Set when Pi handed Tau this identity rather than Tau opening a session it
  // already listed: adopting a session means its row must exist and be
  // reachable, even when Tau had archived it before Pi handed it back.
  adopted = false,
  // Set when the caller holds no materialization proof and is using the
  // registration itself as the probe. Local Pi returns a row only when a
  // session file backs it, so the answer comes back either way.
  probeMaterialization = false,
): Promise<boolean | void> {
  if (!probeMaterialization && !canRegisterConnectedSession(controller)) return;
  const identity = captureConnectedSessionIdentity(controller);
  const identityHolds = (): boolean =>
    probeMaterialization
      ? !controller.phantom && controllerIdentityMatches(controller, identity)
      : connectedSessionIdentityMatches(controller, identity);
  if (!identityHolds()) return;
  const mutation = beginRegistrationMutation(identity);
  const archivedAtDispatch = registrationArchiveSnapshot(identity);
  try {
    const session = await registerSession(identity, adopted, parentContext);
    if (!identityHolds() || !registrationMutationIsCurrent(mutation)) {
      return;
    }
    if (
      !mergeRegisteredSession(identity.projectPath, session, archivedAtDispatch)
    )
      return;
    removeRegisteredEphemeralSession(controller);
    if (
      !isControllerSelected(controller) ||
      (session?.selected && state.activeProjectPath === identity.projectPath)
    )
      return;
    state.activeSessionId = identity.sessionId;
    state.activeSessionPath = identity.sessionPath;
    await selectRegisteredSession(
      controller,
      identity,
      mutation,
      archivedAtDispatch,
      parentContext,
    );
  } catch (error) {
    if (
      error === staleRegistration ||
      !identityHolds() ||
      !registrationMutationIsCurrent(mutation)
    )
      return;
    if (controller.recoveringRuntime)
      failRuntimeRecovery(controller, parentContext);
    else setControllerError(controller, errorCopy.sessionRegistration);
    return false;
  } finally {
    finishRegistrationMutation(mutation);
  }
}

async function promoteMaterializedSession(
  controller: SessionController,
): Promise<void> {
  const session = ephemeralSessionByController(controller.key);
  if (
    !session ||
    workspaceContainsSession(controller) ||
    !controller.materializationVerified
  ) {
    return;
  }
  await registerConnectedSession(controller, undefined, true);
}

async function retireUnsavedSession(
  controller: SessionController,
): Promise<void> {
  const staleSessionId = controller.sessionId;
  if (workspaceContainsSession(controller)) {
    try {
      const result = await invokeTraced<{
        sessionId: string;
        archived: boolean;
        activeSessionId: string;
      }>('archive_session', {
        projectPath: controller.projectPath,
        sessionId: staleSessionId,
      });
      const project = state.workspace?.projects.find(
        (entry) => entry.path === controller.projectPath,
      );
      const row = project?.sessions.find(
        (entry) => entry.id === staleSessionId,
      );
      if (row && result.sessionId === staleSessionId) {
        row.archived = result.archived;
      }
      if (project) {
        for (const entry of project.sessions) {
          entry.selected = entry.id === result.activeSessionId;
        }
      }
    } catch {
      // A row Tau cannot retire is still worth replacing with a session that
      // works, and the message below says why it is there.
    }
  }
  if (controller.disposed) return;

  const previous = ephemeralSessionByController(controller.key);
  if (previous) removeEphemeralSession(previous, false);
  const session = createPhantomSession(controller.projectPath, controller.key);
  state.ephemeralSessions.push(session);

  controller.phantom = true;
  controller.sessionId = session.id;
  controller.sessionPath = '';
  controller.sessionName = '';
  controller.lastUserMessageAt = 0;
  controller.hasPiTranscript = false;
  controller.materializationVerified = false;
  controller.provisionalReplacement = undefined;
  controller.postSettlementHydration = false;
  controller.settledAssistantActivity = false;
  controller.materializationBarrierRequestId = '';
  controller.materializationStateRequestId = '';
  controller.materializationMessagesRequestId = '';
  controller.compactionReason = undefined;
  controller.compactionStartedWhileStreaming = false;
  clearCompactionRefreshWatch(controller);
  controller.compactionReconciliationPending = false;
  controller.compactionStreamSequence = controller.streamSequence;
  controller.messages = [];
  controller.localErrors = [];
  if (isControllerSelected(controller)) {
    state.activeSessionId = session.id;
    state.activeSessionPath = '';
  }
  setControllerError(controller, errorCopy.unsavedSession);
}

function retainsProvisionalReplacement(controller: SessionController): boolean {
  const identity = controller.provisionalReplacement;
  return Boolean(
    identity &&
    !controller.disposed &&
    controller.generation === identity.generation &&
    controller.sessionId === identity.sessionId &&
    controller.sessionPath === identity.sessionPath,
  );
}

function removeEmptyActivePhantom(): void {
  const controller = activeController.value;
  const session = controller
    ? ephemeralSessionByController(controller.key)
    : undefined;
  // An empty command-only session is disposable only after its handler and
  // identity/history reconciliation have finished.
  if (
    !controller ||
    !session ||
    workspaceContainsSession(controller) ||
    controller.lastUserMessageAt > 0 ||
    controller.hasPiTranscript ||
    controller.postSettlementHydration ||
    retainsProvisionalReplacement(controller) ||
    commandHasPendingWork(controller) ||
    controller.commandRefreshFailed ||
    hasAttachmentWork(controller) ||
    controller.draft.trim() ||
    queueHasWork(controller.queue, controller.queueSubmissions) ||
    controller.queueFailedDrafts.length > 0 ||
    controller.working ||
    controller.streaming ||
    controllerHasPendingDialog(controller)
  ) {
    return;
  }
  removeEphemeralSession(session, true);
}

function discardUnregisteredEphemeralSession(
  controller: SessionController,
): boolean {
  const session = ephemeralSessionByController(controller.key);
  if (!session || workspaceContainsSession(controller)) return false;
  if (hasAttachmentWork(controller)) {
    controller.attachments = [];
    controller.attachmentReviews = [];
    controller.attachmentSend = undefined;
    void flushAttachmentDrafts(controller).catch(() => undefined);
  }
  removeEphemeralSession(session, true);
  return true;
}

function removeRegisteredEphemeralSession(controller: SessionController): void {
  const session = ephemeralSessionByController(controller.key);
  if (session && !session.phantom) removeEphemeralSession(session, false);
}

function removeEphemeralSession(
  session: EphemeralSession,
  removeController: boolean,
): void {
  const index = state.ephemeralSessions.indexOf(session);
  if (index >= 0) state.ephemeralSessions.splice(index, 1);
  if (removeController) {
    const controller = controllerByKey(session.controllerKey);
    if (controller) {
      clearReload(controller, true);
      controller.disposed = true;
      controller.provisionalReplacement = undefined;
      controller.retry = undefined;
      clearSessionReplacementWatch(controller);
      clearSessionNameRefresh(controller);
      clearCommandRefreshWatch(controller);
      clearMaterializationVerificationWatch(controller);
      clearAbortWatch(controller);
      void stopControllerProcess(controller);
      const controllerIndex = state.controllers.indexOf(controller);
      if (controllerIndex >= 0) state.controllers.splice(controllerIndex, 1);
      if (state.activeControllerKey === controller.key) clearActiveSession();
    }
  }
}

function removeProjectUiState(projectPath: string): void {
  state.ephemeralSessions = state.ephemeralSessions.filter(
    (session) => session.projectPath !== projectPath,
  );
  for (const controller of state.controllers) {
    if (controller.projectPath !== projectPath) continue;
    clearReload(controller, true);
    controller.disposed = true;
    controller.provisionalReplacement = undefined;
    controller.retry = undefined;
    clearSessionReplacementWatch(controller);
    clearSessionNameRefresh(controller);
    clearCommandRefreshWatch(controller);
    clearMaterializationVerificationWatch(controller);
    clearAbortWatch(controller);
  }
  state.controllers = state.controllers.filter(
    (controller) => controller.projectPath !== projectPath,
  );
}

function canReleaseRuntime(controller: SessionController): boolean {
  return (
    !isControllerSelected(controller) &&
    !controller.runtimeDisconnected &&
    controller.ready &&
    !controller.streaming &&
    !controller.working &&
    !hasAttachmentWork(controller) &&
    !commandHasPendingWork(controller) &&
    !controller.commandRefreshFailed &&
    !controller.setupFailure &&
    !controller.starting &&
    !controller.syncing &&
    !controller.pendingSettingRequestId &&
    !queueHasWork(controller.queue, controller.queueSubmissions) &&
    !controller.queuePreparing &&
    !controller.queueClearing &&
    !controller.pendingSessionRename &&
    !controller.sessionNameStateRequestId &&
    !controllerHasPendingDialog(controller) &&
    !watchingSessionReplacement(controller) &&
    !watchingMaterializationVerification(controller)
  );
}

function sessionHasPiActivity(controller: SessionController): boolean {
  return (
    controller.hasPiTranscript ||
    controller.lastUserMessageAt > 0 ||
    hasMeaningfulAssistantActivity(controller)
  );
}

async function discardReleasedEmptySession(
  controller: SessionController,
): Promise<boolean> {
  const ephemeral = ephemeralSessionByController(controller.key);
  if (
    !ephemeral ||
    workspaceContainsSession(controller) ||
    controller.materializationVerified ||
    state.remoteRetry?.controllerKey === controller.key ||
    controller.runtimeDisconnected ||
    controller.setupFailure ||
    controller.commandRefreshFailed ||
    controller.reload ||
    hasAttachmentWork(controller) ||
    controller.draft.trim() ||
    queueHasWork(controller.queue, controller.queueSubmissions) ||
    controller.queueFailedDrafts.length > 0 ||
    controllerHasPendingDialog(controller)
  ) {
    return false;
  }
  // Tau losing its runtime before it could verify materialization is not
  // evidence that Pi has no file for this session: a run that streamed for an
  // hour without settling never verifies. Register to find out, because the
  // returned row exists only when a file backs it, so a real session is
  // adopted here and an unwritten one still falls through.
  if (
    controller.sessionId &&
    controller.sessionPath &&
    sessionHasPiActivity(controller)
  ) {
    await registerConnectedSession(controller, undefined, true, true);
    if (controller.disposed || workspaceContainsSession(controller)) {
      return false;
    }
  }
  const released = ephemeralSessionByController(controller.key);
  if (!released) return false;
  removeEphemeralSession(released, true);
  return true;
}

function releaseRuntime(controller: SessionController | undefined): void {
  if (!controller || !canReleaseRuntime(controller)) return;
  void stopControllerProcess(controller);
}

function releaseOrCacheRuntime(controller: SessionController): void {
  if (!retainsProvisionalReplacement(controller)) releaseRuntime(controller);
  releaseIdleRuntimes();
}

function releaseIdleRuntimes(): void {
  const idle = state.controllers
    .filter((controller) => canReleaseRuntime(controller))
    .sort(
      (first, second) => second.lastActiveSequence - first.lastActiveSequence,
    );
  for (const controller of idle.slice(idleRuntimeLimit)) {
    void stopControllerProcess(controller);
  }
}

async function stopControllerProcess(
  controller: SessionController,
  parentContext?: TraceContext,
  restartSelected = true,
): Promise<void> {
  if (!controller.generation && !controller.starting) return;
  const generation = controller.generation;
  controller.projectTrustSuspended = true;
  retireProjectTrustGeneration(
    controller,
    controller.projectTrust?.generation ?? generation,
  );
  const stoppedSessionId = controller.sessionId;
  try {
    await invokeTraced(
      'stop_pi',
      { ...piOwnerArgs(), runtimeId: controller.runtimeId },
      parentContext,
    );
  } catch {
    if (controller.generation !== generation || controller.disposed) return;
    if (controller.runtimeDisconnected) {
      controller.recoveryStopFailed = true;
      controller.recoveringRuntime = false;
    } else setControllerError(controller, errorCopy.closePi);
    return;
  }
  if (controller.generation !== generation) return;
  controller.recoveryStopFailed = false;
  // Pi replaces a session on a live runtime without starting a new process, so
  // the generation check above cannot see it. A stop authorised while the
  // predecessor sat idle must not be read as permission to drop the successor
  // that landed while it was in flight.
  const replacedDuringStop = controller.sessionId !== stoppedSessionId;
  reconcileStoppedController(controller, generation, parentContext);

  if (!replacedDuringStop && (await discardReleasedEmptySession(controller))) {
    return;
  }

  if (
    (replacedDuringStop ||
      (restartSelected && isControllerSelected(controller))) &&
    !controller.disposed &&
    !controller.phantom &&
    !controller.runtimeDisconnected
  ) {
    const project = state.workspace?.projects.find(
      (item) => item.path === controller.projectPath,
    );
    if (project) {
      void startController(controller, project, controller.sessionPath);
    }
  }
}

function reconcileStoppedController(
  controller: SessionController,
  generation: number,
  parentContext?: TraceContext,
): void {
  clearSessionReplacementWatch(controller);
  clearSessionNameRefresh(controller);
  clearCommandRefreshWatch(controller);
  clearReload(controller, true);
  controller.reloadFence = undefined;
  controller.commandPromptRequestId = '';
  controller.commandRefreshFailed = false;
  clearMaterializationVerificationWatch(controller);
  clearAbortWatch(controller);
  clearRemoteConnectionWatch(controller);
  discardControllerDialogs(controller, generation);
  abandonPendingRpcSpans(controller.runtimeId, generation, 'abandoned_stop');
  flushStreamAggregate(controller.runtimeId, generation);
  resetQueue(controller, true);
  cancelSetup(controller);
  controller.generation = 0;
  controller.provisionalReplacement = undefined;
  controller.retry = undefined;
  controller.compacting = false;
  controller.compactionReason = undefined;
  controller.compactionStartedWhileStreaming = false;
  clearCompactionRefreshWatch(controller);
  controller.compactionReconciliationPending = false;
  controller.compactionStreamSequence = controller.streamSequence;
  setControllerLifecycle(
    controller,
    {
      ready: false,
      streaming: false,
      stopping: false,
      starting: false,
      working: false,
      connectingRemote: false,
      syncing: false,
    },
    'process_stopped',
    parentContext,
  );
  controller.runStateRequestId = '';
  controller.abortProbeRequestId = '';
  controller.historyRequestId = '';
  setHistoryLoading(controller, false);
  controller.pendingEffort = '';
  controller.pendingSettingRequestId = '';
  controller.remoteConnectionTimedOut = false;
  clearSettingRequestWatch(controller);
}

export {
  startController,
  acceptsEmbeddedLaunchEvent,
  refreshModelScope,
  requestBootstrap,
  rpcDispatchStillCurrent,
  retryCompactionRefresh,
  clearCompactionRefreshWatch,
  failCompactionRefresh,
  rpc,
  piConnectionFailureMessage,
  piProcessExitMessage,
  remotePiConnectionFailureMessage,
  remotePiProcessExitMessage,
  runtimeDisconnectedMessage,
  remoteReconnectFailureMessage,
  failRuntimeRecovery,
  remoteConnectionTimeoutMessage,
  remoteConnectionTimeoutMs,
  settingRequestTimeoutMs,
  promptAdmissionReconcileDelay,
  watchRemoteConnection,
  clearRemoteConnectionWatch,
  watchSettingRequest,
  clearSettingRequestWatch,
  clearSessionNameRefresh,
  finishSessionNameRefresh,
  requestSessionNameRefresh,
  syncAfterCommand,
  clearCommandRefreshWatch,
  failCommandRefresh,
  watchSessionReplacement,
  probeSessionReplacement,
  clearSessionReplacementWatch,
  watchingSessionReplacement,
  scheduleMaterializationVerificationRetry,
  clearMaterializationVerificationWatch,
  watchingMaterializationVerification,
  watchAbort,
  probeAbort,
  clearAbortWatch,
  reconcileAcknowledgedAbort,
  applySessionName,
  persistSessionName,
  registerConnectedSession,
  promoteMaterializedSession,
  retireUnsavedSession,
  retainsProvisionalReplacement,
  removeEmptyActivePhantom,
  discardUnregisteredEphemeralSession,
  removeRegisteredEphemeralSession,
  removeEphemeralSession,
  removeProjectUiState,
  canReleaseRuntime,
  discardReleasedEmptySession,
  releaseRuntime,
  releaseOrCacheRuntime,
  releaseIdleRuntimes,
  stopControllerProcess,
};
