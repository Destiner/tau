import type useTau from '../src/composables/useTau';

type Tau = ReturnType<typeof useTau>;
type Rename = NonNullable<Tau['state']['projectRename']>;
const openings = new WeakMap<Rename, string>();
let sequence = 0;

function renameToken(form: Rename): string {
  let token = openings.get(form);
  if (!token) {
    token = String(++sequence);
    openings.set(form, token);
  }
  return token;
}

interface ProjectsView {
  disabled: boolean;
  items: {
    path: string;
    name: string;
    collapsed: boolean;
    canMoveUp: boolean;
    canMoveDown: boolean;
  }[];
  rename: {
    token: string;
    path: string;
    name: string;
    location: string;
    saving: boolean;
    showProgress: boolean;
    unconfirmed: boolean;
    error: string;
  } | null;
}

type ProjectsAction = {
  type: 'projects';
  target: string;
  path: string;
  verb:
    | 'rename'
    | 'edit'
    | 'submit'
    | 'close'
    | 'up'
    | 'down'
    | 'move'
    | 'new'
    | 'toggle';
  value: string;
  token: string;
};

function projectsView(tau: Tau): ProjectsView {
  const projects = tau.state.workspace?.projects ?? [];
  const form = tau.state.projectRename;
  const project = projects.find((item) => item.path === form?.projectPath);
  return {
    disabled: tau.projectActionsDisabled.value,
    items: projects.map((item, index) => ({
      path: item.path,
      name: item.name,
      collapsed: item.collapsed,
      canMoveUp: index > 0,
      canMoveDown: index + 1 < projects.length,
    })),
    rename:
      form && project
        ? {
            token: renameToken(form),
            path: form.projectPath,
            name: form.name,
            location: [project.connectionString, project.workingDirectory]
              .filter(Boolean)
              .join(' · '),
            saving: form.saving,
            showProgress: form.showProgress,
            unconfirmed: form.unconfirmed,
            error: form.error,
          }
        : null,
  };
}

// The caller checks the active runtime target before dispatching.
async function dispatchProjects(
  tau: Tau,
  action: ProjectsAction,
): Promise<void> {
  const form = tau.state.projectRename;
  if (
    action.verb === 'edit' ||
    action.verb === 'submit' ||
    action.verb === 'close'
  ) {
    if (
      !form ||
      form.projectPath !== action.path ||
      renameToken(form) !== action.token
    )
      return;
    if (action.verb === 'close') tau.closeProjectRename();
    else if (!form.saving) {
      if (action.verb === 'edit') {
        form.name = action.value;
        form.error = '';
      } else {
        // Submit the exact native field value, even if its last edit frame is pending.
        form.name = action.value;
        await tau.submitProjectRename();
      }
    }
    return;
  }
  if (tau.projectActionsDisabled.value || form) return;
  const projects = tau.state.workspace?.projects ?? [];
  const index = projects.findIndex((item) => item.path === action.path);
  const project = projects[index];
  if (!project) return;
  switch (action.verb) {
    case 'rename':
      tau.openProjectRename(project);
      if (tau.state.projectRename)
        openings.set(tau.state.projectRename, String(++sequence));
      break;
    case 'new':
      await tau.newSession(project);
      break;
    case 'toggle':
      await tau.toggleProject(project);
      break;
    case 'up':
    case 'down':
    case 'move': {
      // Drag destinations are project identities, not stale sidebar indices.
      const destination =
        action.verb === 'move'
          ? projects.findIndex((item) => item.path === action.value)
          : index + (action.verb === 'up' ? -1 : 1);
      if (
        destination !== index &&
        destination >= 0 &&
        destination < projects.length
      )
        await tau.reorderProjects(index, destination);
      break;
    }
  }
}

export { type ProjectsAction, projectsView, dispatchProjects };
