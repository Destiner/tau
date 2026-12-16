import { computed, ref, watch, type ComputedRef } from 'vue';

import { sessionWorkInProgress } from '../src/composables/state';
import type useTau from '../src/composables/useTau';
import { hasAttachmentWork } from '../src/lib/attachments';
import { invoke } from '../src/lib/native-transport';

type WorkspaceAction = {
  type: 'workspace';
  target: string;
  operation:
    'open' | 'remove' | 'close' | 'retry' | 'choose' | 'edit' | 'confirm';
  token: string;
  path: string;
  value: string;
};

interface Choice {
  name: string;
  path: string;
}
interface WorkspaceView {
  token: string;
  mode: 'choose' | 'remove' | '';
  native: boolean;
  firstRun: boolean;
  busy: boolean;
  disabled: boolean;
  name: string;
  path: string;
  description: string;
  error: string;
  choices: Choice[];
}
interface Opening {
  workspace: Tau['state']['workspace'];
  token: string;
  busy: boolean;
  error: string;
  name: string;
  choices: Choice[];
}

type Tau = ReturnType<typeof useTau>;
type Removal = NonNullable<Tau['state']['projectRemoval']>;
interface WorkspaceGuards {
  ready(): boolean;
  pendingAttachmentReads(path: string): boolean;
}

function createWorkspace(
  tau: Tau,
  native: boolean,
  guards?: WorkspaceGuards,
): {
  view: ComputedRef<WorkspaceView>;
  dispatch(action: WorkspaceAction): Promise<void>;
  dispose(): void;
} {
  const app = native && process.env.TAU_GPUI_RUNTIME === 'app';
  let sequence = 0;
  let disposed = false;
  const opening = ref<Opening | null>(null);
  const removalTokens = new WeakMap<Removal, string>();
  const removalIdentities = new WeakMap<
    Removal,
    {
      workspace: NonNullable<Tau['state']['workspace']>;
      project: NonNullable<Tau['state']['workspace']>['projects'][number];
      directory: string;
      connection: string;
    }
  >();
  const token = (): string => String(++sequence);
  const firstRun = computed(() =>
    Boolean(tau.state.workspace && !tau.state.workspace.projects.length),
  );
  const blocked = (path: string): boolean =>
    (native && !guards) ||
    Boolean(
      guards && (!guards.ready() || guards.pendingAttachmentReads(path)),
    ) ||
    tau.state.removingProjectPaths.includes(path) ||
    tau.state.controllers.some(
      (c) =>
        c.projectPath === path &&
        (c.draft.length > 0 ||
          hasAttachmentWork(c) ||
          Boolean(c.attachmentError) ||
          c.queueFailedDrafts.length > 0 ||
          c.queueSubmissions.length > 0 ||
          c.queue.steering.length > 0 ||
          c.queue.followUp.length > 0 ||
          Boolean(c.pendingPrompt) ||
          Boolean(c.submittedPrompt) ||
          c.starting ||
          c.working ||
          c.streaming ||
          c.stopping ||
          c.syncing ||
          c.compacting ||
          c.compactionReconciliationPending ||
          c.recoveringRuntime ||
          c.connectingRemote ||
          c.promptSubmitting ||
          c.queuePreparing ||
          c.queueClearing ||
          Boolean(c.reload) ||
          tau.state.extensionDialogs.some((d) => d.controllerKey === c.key) ||
          sessionWorkInProgress(c)),
    );
  function removalToken(removal: Removal): string {
    let id = removalTokens.get(removal);
    if (!id) {
      id = token();
      removalTokens.set(removal, id);
      const workspace = tau.state.workspace;
      const project = workspace?.projects.find(
        (p) =>
          p.path === removal.project.path &&
          p.workingDirectory === removal.project.workingDirectory &&
          (p.connectionString ?? '') ===
            (removal.project.connectionString ?? ''),
      );
      if (workspace && project)
        removalIdentities.set(removal, {
          workspace,
          project,
          directory: project.workingDirectory,
          connection: project.connectionString ?? '',
        });
    }
    return id;
  }
  function removalIsCurrent(removal: Removal): boolean {
    removalToken(removal);
    const identity = removalIdentities.get(removal);
    return Boolean(
      identity &&
      tau.state.workspace === identity.workspace &&
      identity.workspace.projects.filter((p) => p.path === removal.project.path)
        .length === 1 &&
      identity.workspace.projects.includes(identity.project) &&
      identity.project.workingDirectory === identity.directory &&
      (identity.project.connectionString ?? '') === identity.connection,
    );
  }
  async function load(form: Opening): Promise<void> {
    const workspace = tau.state.workspace;
    form.choices = [];
    form.busy = true;
    form.error = '';
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const choices = await Promise.race([
        invoke<Choice[]>('gpui_local_projects'),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('timeout')), 15000);
        }),
      ]);
      if (disposed || opening.value !== form) return;
      if (tau.state.workspace !== workspace) {
        form.error = 'The workspace changed. Reload the project folders.';
        return;
      }
      form.choices = choices.filter(
        (c) => typeof c.name === 'string' && typeof c.path === 'string',
      );
    } catch {
      if (!disposed && opening.value === form)
        form.error = 'Project folders could not be loaded. Try again.';
    } finally {
      clearTimeout(timer);
      if (!disposed && opening.value === form) form.busy = false;
    }
  }
  function open(): void {
    if (
      disposed ||
      opening.value ||
      tau.state.projectRemoval ||
      tau.state.projectRename ||
      tau.state.remoteDialogOpen ||
      tau.projectActionsDisabled.value
    )
      return;
    opening.value = {
      workspace: tau.state.workspace,
      token: token(),
      busy: native && !app,
      error: '',
      name: '',
      choices: [],
    };
    if (native && !app) void load(opening.value);
  }
  const stop = watch(
    [
      firstRun,
      (): boolean => tau.state.initializing,
      (): typeof tau.state.projectRemoval => tau.state.projectRemoval,
      (): typeof tau.state.projectRename => tau.state.projectRename,
    ],
    ([empty, initializing]) => {
      if (empty && !initializing && !app) open();
    },
    { immediate: true },
  );
  const view = computed<WorkspaceView>(() => {
    const removal = tau.state.projectRemoval;
    const form = opening.value;
    const project =
      removal &&
      tau.state.workspace?.projects.find(
        (p) => p.path === removal.project.path,
      );
    const unsafe = Boolean(project && blocked(project.path));
    return {
      token: removal ? removalToken(removal) : (form?.token ?? ''),
      mode: removal ? 'remove' : form ? 'choose' : '',
      native,
      firstRun: firstRun.value,
      busy: removal?.busy ?? form?.busy ?? false,
      disabled: removal
        ? unsafe ||
          tau.state.initializing ||
          tau.state.ownershipFailure !== null ||
          !project ||
          !removalIsCurrent(removal)
        : tau.projectActionsDisabled.value,
      name: removal?.project.name ?? form?.name ?? '',
      path: removal?.project.path ?? '',
      description: removal
        ? `This removes “${removal.project.name}” from Tau and closes its live sessions.${removal.project.connectionString ? ' Its saved-session list will also be removed from Tau.' : ''} Files on disk are not deleted.`
        : firstRun.value
          ? 'Open a project folder to get started.'
          : 'Choose a project folder.',
      error:
        removal && !removalIsCurrent(removal)
          ? 'This project changed. Close this dialog and try again.'
          : unsafe
            ? 'This project has unsent drafts, attachments, or active work. Finish or save that work before removing it.'
            : (removal?.error ?? form?.error ?? ''),
      choices: form?.choices ?? [],
    };
  });
  async function dispatch(action: WorkspaceAction): Promise<void> {
    if (disposed) return;
    if (action.operation === 'open') {
      open();
      return;
    }
    if (action.operation === 'remove') {
      if (
        opening.value ||
        tau.state.projectRemoval ||
        tau.state.projectRename ||
        tau.state.remoteDialogOpen ||
        tau.projectActionsDisabled.value
      )
        return;
      const project = tau.state.workspace?.projects.find(
        (p) => p.path === action.path,
      );
      if (project) {
        tau.requestProjectRemoval(project);
        if (tau.state.projectRemoval) removalToken(tau.state.projectRemoval);
      }
      return;
    }
    const current = view.value;
    if (!current.mode || action.token !== current.token || current.busy) return;
    if (action.operation === 'close') {
      if (current.mode === 'remove') tau.cancelProjectRemoval();
      else opening.value = null;
      return;
    }
    if (current.mode === 'remove') {
      if (
        action.operation !== 'confirm' ||
        action.path !== current.path ||
        current.disabled
      )
        return;
      if (blocked(current.path)) return;
      const removal = tau.state.projectRemoval;
      const timer = setTimeout(() => {
        if (
          !disposed &&
          removal &&
          tau.state.projectRemoval === removal &&
          removal.busy
        )
          removal.error =
            'Removal has not been confirmed. Wait before trying again.';
      }, 15000);
      try {
        await tau.confirmProjectRemoval();
      } finally {
        clearTimeout(timer);
      }
      return;
    }
    const form = opening.value;
    if (!form) return;
    if (form.workspace !== tau.state.workspace) {
      opening.value = null;
      return;
    }
    if (action.operation === 'edit' && !native) {
      form.name = action.value.slice(0, 80);
      form.error = '';
      return;
    }
    if (action.operation === 'retry' && native && !app) {
      await load(form);
      return;
    }
    if (action.operation !== 'choose' || current.disabled) return;
    const name = action.value.trim();
    if (
      tau.state.projectRemoval ||
      tau.state.projectRename ||
      tau.state.remoteDialogOpen ||
      (guards && !guards.ready())
    )
      return;
    const path = app
      ? action.path.startsWith('/') && !action.path.includes('\0')
        ? action.path
        : undefined
      : native
        ? form.choices.find((c) => c.path === action.path)?.path
        : /^[a-zA-Z0-9][a-zA-Z0-9 _-]{0,79}$/.test(name)
          ? `/sandbox/projects/${name}`
          : undefined;
    if (!path) {
      form.error = native
        ? 'Choose an available project folder.'
        : 'Use a project name with letters, numbers, spaces, hyphens, or underscores.';
      return;
    }
    form.busy = true;
    form.error = '';
    const timer = setTimeout(() => {
      if (!disposed && opening.value === form && form.busy)
        form.error =
          'Opening has not been confirmed. Wait before trying again.';
    }, 15000);
    try {
      await tau.addLocalProject(path);
      if (disposed || opening.value !== form) return;
      if (tau.state.workspace?.projects.some((p) => p.path === path))
        opening.value = null;
      else form.error = 'The project could not be opened. Try again.';
    } catch {
      if (!disposed && opening.value === form)
        form.error = 'The project could not be opened. Try again.';
    } finally {
      clearTimeout(timer);
      if (!disposed && opening.value === form) form.busy = false;
    }
  }
  return {
    view,
    dispatch,
    dispose(): void {
      disposed = true;
      stop();
      opening.value = null;
    },
  };
}

export { type WorkspaceAction, type WorkspaceGuards, createWorkspace };
