import { computed, watch, type ComputedRef } from 'vue';

import type { SshDestination } from '../src/composables/state';
import type useTau from '../src/composables/useTau';

type Tau = ReturnType<typeof useTau>;
type Choice = 'back' | 'select' | 'forward';
interface DirectoryOption {
  name: string;
  path: string;
  kind: Choice;
}
interface RemoteView {
  enabled: boolean;
  open: boolean;
  token: string;
  step: string;
  connection: string;
  filter: string;
  busy: boolean;
  error: string;
  forgetError: string;
  recent: string[];
  options: DirectoryOption[];
  path: string;
}
type RemoteAction = {
  type: 'remote';
  target: string;
  token: string;
  verb:
    | 'open'
    | 'close'
    | 'edit'
    | 'filter'
    | 'submit'
    | 'choose'
    | 'recent'
    | 'forget';
  value: string;
  path: string;
  kind: string;
};

// Only the private, opted-in fixture is ever reachable from the native spike.
function createRemote(
  tau: Tau,
  native: boolean,
): {
  view: ComputedRef<RemoteView>;
  dispatch(action: RemoteAction): Promise<void>;
  dispose(): void;
} {
  const enabled =
    native &&
    process.env.TAU_GPUI_RUNTIME === 'isolated' &&
    process.env.TAU_GPUI_LOOPBACK === '1';
  const root = process.env.TAU_GPUI_TEST_ROOT;
  const fixturePath = root ? `${root}/remote/project` : '';
  const s = tau.state;
  let revision = 0;
  let disposed = false;
  const target = computed(() => {
    const c = tau.activeController.value;
    return c ? JSON.stringify([c.key, c.generation, c.sessionId]) : '';
  });
  const stopOpen = watch(
    () => s.remoteDialogOpen,
    () => {
      revision += 1;
    },
    { flush: 'sync' },
  );
  function close(): void {
    revision += 1;
    // Invalidate the controller's dialog owner before clearing its pending state.
    s.remoteDialogOpen = false;
    s.remoteConnecting = false;
    tau.closeRemoteProjectDialog();
  }
  const stopTarget = watch(
    target,
    () => {
      if (enabled && s.remoteDialogOpen) close();
    },
    { flush: 'sync' },
  );
  const allowedRecent = (d: SshDestination): boolean =>
    d.host === 'tau-loopback' && !d.user && d.port === undefined;
  const recent = (): SshDestination[] =>
    (s.workspace?.recentSshDestinations ?? []).filter(allowedRecent);
  const options = computed<DirectoryOption[]>(() => {
    if (s.remoteWorkingDirectory !== fixturePath || !fixturePath) return [];
    // The backend deliberately exposes one folder, never its parent or arbitrary children.
    const option: DirectoryOption = {
      name: `Select ${s.remoteWorkingDirectory}`,
      path: fixturePath,
      kind: 'select',
    };
    const filter = s.remoteDirectoryFilter.trim().toLocaleLowerCase();
    return !filter || option.name.toLocaleLowerCase().includes(filter)
      ? [option]
      : [];
  });
  const view = computed<RemoteView>(() => ({
    enabled: enabled && !disposed,
    open: enabled && !disposed && s.remoteDialogOpen,
    token: String(revision),
    step: s.remoteDialogStep,
    connection: enabled ? s.remoteConnectionString : '',
    filter: enabled ? s.remoteDirectoryFilter : '',
    busy: s.remoteConnecting || s.remoteForgetPending,
    error: enabled ? s.remoteConnectionError : '',
    forgetError: enabled ? s.remoteForgetError : '',
    recent: enabled ? recent().map(() => 'tau-loopback') : [],
    options: enabled ? options.value : [],
    path:
      enabled && s.remoteWorkingDirectory === fixturePath ? fixturePath : '',
  }));
  async function submit(value: string): Promise<void> {
    s.remoteConnectionString = value;
    if (value !== 'tau-loopback') {
      s.remoteConnectionError =
        'Use tau-loopback for the isolated SSH connection.';
      return;
    }
    const owner = revision;
    const origin = target.value;
    await tau.submitRemoteConnection();
    if (disposed || owner !== revision || origin !== target.value) return;
    // A malformed fixture response is not authority to navigate or import elsewhere.
    if (
      s.remoteDialogOpen &&
      s.remoteDialogStep === 'directory' &&
      s.remoteWorkingDirectory !== fixturePath
    ) {
      s.remoteDialogStep = 'connection';
      s.remoteConnectionError =
        'The remote folder is unavailable. Check the connection and retry.';
    }
  }
  async function dispatch(action: RemoteAction): Promise<void> {
    if (!enabled || disposed || !fixturePath || action.target !== target.value)
      return;
    if (action.verb === 'open') {
      if (!s.remoteDialogOpen && !tau.projectActionsDisabled.value)
        tau.openRemoteProjectDialog();
      return;
    }
    if (
      !s.remoteDialogOpen ||
      action.token !== String(revision) ||
      view.value.busy
    )
      return;
    if (action.verb === 'close') {
      tau.closeRemoteProjectDialog();
      return;
    }
    if (s.remoteDialogMode !== 'add') return;
    if (s.remoteDialogStep === 'connection') {
      if (action.verb === 'edit') {
        s.remoteConnectionString = action.value;
        s.remoteConnectionError = '';
      } else if (action.verb === 'submit') await submit(action.value);
      else if (
        action.verb === 'recent' &&
        action.value === 'tau-loopback' &&
        recent().length
      )
        await submit('tau-loopback');
      else if (action.verb === 'forget' && action.value === 'tau-loopback') {
        const destination = recent()[0];
        if (destination) await tau.forgetRecentSshDestination(destination);
      }
    } else if (action.verb === 'filter') s.remoteDirectoryFilter = action.value;
    else if (
      action.verb === 'choose' &&
      action.kind === 'select' &&
      action.path === fixturePath &&
      s.remoteWorkingDirectory === fixturePath &&
      s.remoteConnectionString === 'tau-loopback' &&
      options.value.some(
        (option) => option.path === action.path && option.kind === action.kind,
      )
    ) {
      await tau.chooseRemoteDirectory(action.path, 'select');
    }
  }
  return {
    view,
    dispatch,
    dispose(): void {
      disposed = true;
      stopOpen();
      stopTarget();
      if (enabled && s.remoteDialogOpen) close();
    },
  };
}

export { type RemoteView, type RemoteAction, createRemote };
