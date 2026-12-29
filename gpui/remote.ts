import { computed, type ComputedRef } from '@vue/reactivity';

import type { SshDestination } from '../src/composables/state';
import type useTau from '../src/composables/useTau';
import { watch } from '../src/lib/observation';

type Tau = Pick<
  ReturnType<typeof useTau>,
  | 'state'
  | 'activeController'
  | 'projectActionsDisabled'
  | 'openRemoteProjectDialog'
  | 'closeRemoteProjectDialog'
  | 'submitRemoteConnection'
  | 'selectRecentSshDestination'
  | 'forgetRecentSshDestination'
  | 'chooseRemoteDirectory'
>;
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

function createRemote(
  tau: Tau,
  native: boolean,
): {
  view: ComputedRef<RemoteView>;
  dispatch(action: RemoteAction): Promise<void>;
  dispose(): void;
} {
  const app = process.env.TAU_GPUI_RUNTIME === 'app';
  const enabled =
    native &&
    (app ||
      (process.env.TAU_GPUI_RUNTIME === 'isolated' &&
        process.env.TAU_GPUI_LOOPBACK === '1'));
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
    app || (d.host === 'tau-loopback' && !d.user && d.port === undefined);
  const destinationLabel = ({ host, user, port }: SshDestination): string =>
    `${user ? `${user}@` : ''}${host}${port === undefined ? '' : ` -p ${port}`}`;
  const recent = (): SshDestination[] =>
    (s.workspace?.recentSshDestinations ?? []).filter(allowedRecent);
  const options = computed<DirectoryOption[]>(() => {
    if (!s.remoteWorkingDirectory) return [];
    if (!app && (s.remoteWorkingDirectory !== fixturePath || !fixturePath))
      return [];
    const choices: DirectoryOption[] = [];
    if (app) {
      const previous =
        s.remoteWorkingDirectory === s.remoteDirectoryRoot
          ? undefined
          : s.remoteDirectoryHistory[s.remoteDirectoryHistory.length - 1];
      if (previous)
        choices.push({ name: 'Go Back', path: previous, kind: 'back' });
    }
    choices.push({
      name: `Select ${s.remoteWorkingDirectory}`,
      path: s.remoteWorkingDirectory,
      kind: 'select',
    });
    if (app)
      choices.push(
        ...s.remoteDirectories.map((directory) => ({
          ...directory,
          kind: 'forward' as const,
        })),
      );
    const filter = s.remoteDirectoryFilter.trim().toLocaleLowerCase();
    return choices.filter((option) => {
      const name = option.name.toLocaleLowerCase();
      if (option.kind === 'forward' && option.name.startsWith('.'))
        return filter === name;
      return !filter || name.includes(filter);
    });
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
    recent: enabled ? recent().map(destinationLabel) : [],
    options: enabled ? options.value : [],
    path:
      enabled && (app || s.remoteWorkingDirectory === fixturePath)
        ? s.remoteWorkingDirectory
        : '',
  }));
  async function submit(value: string): Promise<void> {
    s.remoteConnectionString = value;
    if (!app && value !== 'tau-loopback') {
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
      !app &&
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
    if (
      !enabled ||
      disposed ||
      (!app && !fixturePath) ||
      action.target !== target.value
    )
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
    if (s.remoteDialogMode !== 'add') {
      if (app && action.verb === 'submit') await submit(action.value);
      return;
    }
    if (s.remoteDialogStep === 'connection') {
      if (action.verb === 'edit') {
        s.remoteConnectionString = action.value;
        s.remoteConnectionError = '';
      } else if (action.verb === 'submit') await submit(action.value);
      else if (action.verb === 'recent' || action.verb === 'forget') {
        const destination = recent().find(
          (item) => destinationLabel(item) === action.value,
        );
        if (!destination) return;
        if (action.verb === 'forget')
          await tau.forgetRecentSshDestination(destination);
        else if (app) await tau.selectRecentSshDestination(destination);
        else await submit('tau-loopback');
      }
    } else if (action.verb === 'filter') s.remoteDirectoryFilter = action.value;
    else if (
      action.verb === 'choose' &&
      (app ||
        (action.kind === 'select' &&
          action.path === fixturePath &&
          s.remoteWorkingDirectory === fixturePath &&
          s.remoteConnectionString === 'tau-loopback'))
    ) {
      const option = options.value.find(
        (item) => item.path === action.path && item.kind === action.kind,
      );
      if (option) await tau.chooseRemoteDirectory(option.path, option.kind);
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
