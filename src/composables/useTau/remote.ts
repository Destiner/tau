import { watch } from 'vue';

import { errorCopy } from '../../lib/error-copy';
import isIosTarget from '../../lib/native-target';
import {
  cancelPendingPrompt,
  registerConnectedSession,
  startController,
  stopControllerProcess,
} from '../../lib/pi/runtime';
import { invokeTraced } from '../../lib/telemetry';
import {
  activeController,
  activeProject,
  projectActionsDisabled,
  applyRemoteDirectoryListing,
  canRecoverRuntime,
  clearRemoteDirectoryBrowser,
  clearRemoteRetry,
  controllerByKey,
  state,
  workspaceContainsSession,
  type IosSshChallenge,
  type ProjectSummary,
  type RemoteDirectoryChoice,
  type RemoteDirectoryListing,
  type RemoteProjectImport,
  type SshDestination,
} from '../state';

import {
  beginNavigation,
  currentLifecycle,
  isCurrentNavigation,
} from './navigation';
import { mergeImportedProject } from './projects';
import { writeWorkspace } from './workspace-writes';

interface IosSshHost {
  fingerprint: string;
  trusted: boolean;
}

const iosSshErrors = new Map<string, string>([
  [
    'ios_ssh_destination',
    'Enter an SSH destination as user@host, with an optional -p PORT.',
  ],
  [
    'ios_ssh_directory',
    'The remote home directory could not be opened. Check its permissions and reconnect.',
  ],
  [
    'ios_ssh_directory_size',
    'The home directory listing is too large. Reduce the number of entries and reconnect.',
  ],
  [
    'ios_ssh_host_key',
    'The host key could not be verified. Check the host key through a trusted channel before reconnecting.',
  ],
  ['ios_ssh_identity', errorCopy.iosSshKey],
  [
    'ios_ssh_auth',
    'The host rejected this device’s key. Add the public key to the remote user’s authorized_keys and try again.',
  ],
  ['ios_ssh_connection', errorCopy.remoteConnection],
]);

let dialogRevision = 0;
let openingIntent = 0;
let needsIosSetup = true;

function resetIosConnectionState(): void {
  state.remoteIosChallenge = undefined;
  state.remoteDestinationInvalid = false;
  state.remoteSetupPending = false;
}

watch(
  () => state.remoteConnectionString,
  () => {
    if (
      !isIosTarget ||
      state.remoteDialogMode !== 'add' ||
      state.remoteDialogStep !== 'connection'
    )
      return;
    needsIosSetup = false;
    dialogRevision += 1;
    resetIosConnectionState();
    state.remoteConnectionError = '';
    state.remoteConnecting = false;
  },
  { flush: 'sync' },
);

watch(
  () => [state.remoteDialogOpen, state.remoteDialogMode] as const,
  ([open, mode], [, previousMode]) => {
    if (!isIosTarget || (open && mode === previousMode)) return;
    dialogRevision += 1;
    resetIosConnectionState();
    if (!open) {
      state.remoteConnectionError = '';
      if (mode === 'add' && state.remoteDialogStep === 'connection')
        state.remoteConnecting = false;
    }
  },
  { flush: 'sync' },
);

function dialogOwner(): () => boolean {
  const revision = dialogRevision;
  const lifecycle = currentLifecycle();
  const mode = state.remoteDialogMode;
  return () =>
    revision === dialogRevision &&
    lifecycle === currentLifecycle() &&
    mode === state.remoteDialogMode &&
    state.remoteDialogOpen;
}

function openRemoteProjectDialog(): void {
  if (projectActionsDisabled.value) return;
  openingIntent = beginNavigation();
  dialogRevision += 1;
  clearRemoteRetry();
  state.remoteDialogMode = 'add';
  state.remoteDialogStep = 'connection';
  if (!isIosTarget) state.remoteConnectionString = '';
  resetIosConnectionState();
  state.remoteConnectionError = '';
  state.remoteForgetError = '';
  state.remoteConnecting = false;
  clearRemoteDirectoryBrowser();
  state.remoteDialogOpen = true;
  if (isIosTarget && needsIosSetup) void loadIosSshSetup();
}

async function loadIosSshSetup(): Promise<void> {
  const ownsDialog = dialogOwner();
  state.remoteSetupPending = true;
  try {
    const setup = await invokeTraced<{ connectionString: string } | null>(
      'ios_ssh_setup',
    );
    if (!ownsDialog() || !needsIosSetup) return;
    needsIosSetup = false;
    if (setup) state.remoteConnectionString = setup.connectionString;
  } catch {
    if (ownsDialog() && needsIosSetup)
      state.remoteConnectionError = errorCopy.iosSshSetup;
  } finally {
    if (ownsDialog()) state.remoteSetupPending = false;
  }
}

function closeRemoteProjectDialog(): void {
  if (state.remoteConnecting) return;
  if (state.remoteDialogOpen) beginNavigation();
  dialogRevision += 1;
  const retryController = state.remoteRetry
    ? controllerByKey(state.remoteRetry.controllerKey)
    : undefined;
  if (state.remoteDialogMode === 'retry' && retryController?.pendingPrompt) {
    cancelPendingPrompt(retryController, '');
  }
  clearRemoteRetry();
  state.remoteDialogOpen = false;
  state.remoteConnectionError = '';
  state.remoteForgetError = '';
  clearRemoteDirectoryBrowser();
}

function canUseRecentSshDestination(destination: SshDestination): boolean {
  return (
    !isIosTarget &&
    !projectActionsDisabled.value &&
    state.remoteDialogOpen &&
    state.remoteDialogMode === 'add' &&
    state.remoteDialogStep === 'connection' &&
    !state.remoteConnecting &&
    !state.remoteForgetPending &&
    (state.workspace?.recentSshDestinations ?? []).some(
      ({ host, user, port }) =>
        host === destination.host &&
        user === destination.user &&
        port === destination.port,
    )
  );
}

async function selectRecentSshDestination(
  destination: SshDestination,
): Promise<void> {
  if (!canUseRecentSshDestination(destination)) return;
  const { host, user, port } = destination;
  const target = user ? `${user}@${host}` : host;
  state.remoteConnectionString =
    port !== undefined
      ? `ssh -p ${port} ${target}`
      : target === 'ssh'
        ? 'ssh ssh'
        : target;
  await submitRemoteConnection();
}

async function forgetRecentSshDestination(
  destination: SshDestination,
): Promise<void> {
  if (!canUseRecentSshDestination(destination)) return;
  const ownsDialog = dialogOwner();
  const lifecycle = currentLifecycle();
  state.remoteForgetPending = true;
  state.remoteForgetError = '';
  try {
    const recent = await writeWorkspace<SshDestination[]>(
      'forget_ssh_destination',
      { destination },
    );
    if (lifecycle === currentLifecycle() && state.workspace)
      state.workspace.recentSshDestinations = recent;
  } catch {
    if (ownsDialog() && state.remoteDialogStep === 'connection')
      state.remoteForgetError = errorCopy.forgetSshDestination;
  } finally {
    if (lifecycle === currentLifecycle()) state.remoteForgetPending = false;
  }
}

async function submitRemoteConnection(
  action?: IosSshChallenge['kind'],
): Promise<void> {
  if (
    projectActionsDisabled.value ||
    !state.remoteDialogOpen ||
    state.remoteConnecting ||
    state.remoteDialogStep !== 'connection'
  ) {
    return;
  }
  if (state.remoteDialogMode === 'retry') {
    await retryRemoteConnection();
    return;
  }
  if (state.remoteForgetPending || state.remoteSetupPending) return;
  const challenge = isIosTarget ? state.remoteIosChallenge : undefined;
  if (action !== challenge?.kind) return;
  state.remoteForgetError = '';

  const connectionString = state.remoteConnectionString.trim();
  if (!connectionString) {
    state.remoteDestinationInvalid = true;
    state.remoteConnectionError = 'Enter an SSH connection string.';
    return;
  }
  const ownsDialog = dialogOwner();
  state.remoteConnecting = true;
  state.remoteConnectionError = '';
  state.remoteDestinationInvalid = false;
  let hostFingerprint = challenge?.fingerprint;
  try {
    if (isIosTarget && !challenge) {
      const host = await invokeTraced<IosSshHost>('ios_ssh_host', {
        connectionString,
      });
      if (!ownsDialog()) return;
      if (!host.trusted) {
        state.remoteIosChallenge = {
          kind: 'trust',
          fingerprint: host.fingerprint,
        };
        return;
      }
      hostFingerprint = host.fingerprint;
    }
    const listing = await invokeTraced<RemoteDirectoryListing>(
      'probe_remote_project',
      isIosTarget
        ? { connectionString, hostFingerprint }
        : { connectionString },
    );
    if (!ownsDialog()) return;
    state.remoteIosChallenge = undefined;
    state.remoteDialogStep = 'directory';
    applyRemoteDirectoryListing(listing, true);
  } catch (error) {
    if (ownsDialog()) {
      state.remoteIosChallenge =
        isIosTarget && error === 'ios_ssh_auth' && hostFingerprint
          ? { kind: 'auth', fingerprint: hostFingerprint }
          : undefined;
      state.remoteConnectionError =
        (isIosTarget && typeof error === 'string' && iosSshErrors.get(error)) ||
        errorCopy.remoteConnection;
      state.remoteDestinationInvalid =
        isIosTarget && error === 'ios_ssh_destination';
    }
  } finally {
    if (ownsDialog()) state.remoteConnecting = false;
  }
}

function createRemote(activateProject: (project: ProjectSummary) => void): {
  chooseRemoteDirectory: (
    path: string,
    choice: RemoteDirectoryChoice,
  ) => Promise<boolean>;
} {
  async function chooseRemoteDirectory(
    path: string,
    choice: RemoteDirectoryChoice,
  ): Promise<boolean> {
    if (
      projectActionsDisabled.value ||
      !state.remoteDialogOpen ||
      state.remoteDialogMode !== 'add' ||
      state.remoteConnecting ||
      state.remoteDialogStep !== 'directory'
    ) {
      return false;
    }
    const ownsDialog = dialogOwner();
    const lifecycle = currentLifecycle();
    const intent = openingIntent;
    state.remoteConnecting = true;
    state.remoteConnectionError = '';
    try {
      if (choice === 'select') {
        const imported = await writeWorkspace<RemoteProjectImport>(
          'import_remote_project',
          {
            connectionString: state.remoteConnectionString,
            workingDirectory: state.remoteWorkingDirectory,
            host: state.remoteDirectoryHost,
          },
        );
        // The committed history is independent of which dialog or session is open.
        if (lifecycle === currentLifecycle() && state.workspace)
          state.workspace.recentSshDestinations =
            imported.recentSshDestinations;
        if (!ownsDialog()) return false;
        const project = isCurrentNavigation(intent)
          ? mergeImportedProject(imported.project)
          : undefined;
        if (project) activateProject(project);
        state.remoteConnecting = false;
        state.remoteDialogOpen = false;
        clearRemoteDirectoryBrowser();
        return Boolean(project);
      } else {
        const currentDirectory = state.remoteWorkingDirectory;
        const listing = await invokeTraced<RemoteDirectoryListing>(
          'list_remote_directories',
          {
            connectionString: state.remoteConnectionString,
            workingDirectory: path,
          },
        );
        if (!ownsDialog()) return false;
        if (choice === 'back') state.remoteDirectoryHistory.pop();
        else state.remoteDirectoryHistory.push(currentDirectory);
        applyRemoteDirectoryListing(listing);
      }
    } catch {
      if (ownsDialog())
        state.remoteConnectionError =
          choice === 'select'
            ? errorCopy.importRemoteProject
            : errorCopy.remoteDirectory;
    } finally {
      if (ownsDialog()) state.remoteConnecting = false;
    }
    return false;
  }
  return { chooseRemoteDirectory };
}

async function retryRemoteConnection(): Promise<void> {
  if (projectActionsDisabled.value) return;
  const retry = state.remoteRetry;
  const controller = retry ? controllerByKey(retry.controllerKey) : undefined;
  const project = state.workspace?.projects.find(
    (item) => item.path === retry?.projectPath,
  );
  if (!retry || !controller || !project?.connectionString) {
    state.remoteConnectionError = errorCopy.remoteSessionUnavailable;
    return;
  }

  const ownsDialog = dialogOwner();
  state.remoteConnecting = true;
  state.remoteConnectionError = '';
  try {
    await startController(
      controller,
      project,
      retry.sessionPath,
      retry.preserveMessages,
    );
  } catch {
    if (ownsDialog() && state.remoteRetry === retry) {
      state.remoteConnecting = false;
      state.remoteConnectionError = errorCopy.remoteConnection;
    }
  }
}

async function recoverSession(): Promise<void> {
  if (projectActionsDisabled.value) return;
  const controller = activeController.value;
  const project = activeProject.value;
  if (!controller || !project || !canRecoverRuntime.value) return;

  controller.recoveringRuntime = true;
  if (controller.recoveryStopFailed) {
    await stopControllerProcess(controller, undefined, false);
    if (controller.generation || controller.disposed) {
      controller.recoveringRuntime = false;
      return;
    }
  }
  if (
    !project.connectionString &&
    controller.sessionPath &&
    !workspaceContainsSession(controller)
  ) {
    const verified = await registerConnectedSession(
      controller,
      undefined,
      true,
      true,
    );
    if (verified === false) return;
  }
  if (
    controller.disposed ||
    controller.generation !== 0 ||
    !controller.recoveringRuntime
  )
    return;
  await startController(
    controller,
    project,
    project.connectionString || workspaceContainsSession(controller)
      ? controller.sessionPath || undefined
      : undefined,
    true,
  );
}

export {
  openRemoteProjectDialog,
  closeRemoteProjectDialog,
  submitRemoteConnection,
  selectRecentSshDestination,
  forgetRecentSshDestination,
  createRemote,
  recoverSession,
};
