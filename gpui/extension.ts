import {
  controllerByKey,
  type ExtensionDialog,
} from '../src/composables/state';
import type useTau from '../src/composables/useTau';

type Tau = ReturnType<typeof useTau>;

type ExtensionView = {
  id: string;
  method: ExtensionDialog['method'];
  title: string;
  message: string;
  options: string[];
  placeholder: string;
  draft: string;
  disabled: boolean;
  error: string;
};

function extensionView(tau: Tau): ExtensionView | undefined {
  const prompt = tau.activeExtensionDialog.value;
  if (!prompt) return undefined;
  return {
    id: prompt.key,
    method: prompt.method,
    title: prompt.title,
    message: prompt.message ?? '',
    options: prompt.options ?? [],
    placeholder: prompt.placeholder ?? '',
    draft: prompt.draft,
    disabled: prompt.submitting || tau.projectActionsDisabled.value,
    error: prompt.error,
  };
}

type ExtensionAction = {
  type: 'extension';
  target: string;
  dialog: string;
  edit: boolean;
  value: string | boolean;
};

type Answer = {
  type: 'answer';
  target: string;
  dialog: string;
  value: string | null;
};

async function dispatchExtension(
  tau: Tau,
  action: ExtensionAction | Answer,
): Promise<void> {
  // A last edit can arrive just behind navigation, even to a disabled project.
  // Preserve its owning draft; only answers require the active, enabled target.
  const edit = action.type === 'extension' && action.edit;
  const prompt = edit
    ? tau.state.extensionDialogs.find((item) => item.key === action.dialog)
    : tau.activeExtensionDialog.value;
  if (!prompt || prompt.key !== action.dialog || prompt.submitting) return;
  const c = controllerByKey(prompt.controllerKey);
  if (
    !c ||
    c.disposed ||
    c.runtimeId !== prompt.runtimeId ||
    c.generation !== prompt.generation ||
    JSON.stringify([c.key, c.generation, c.sessionId]) !== action.target ||
    (!edit && tau.projectActionsDisabled.value)
  )
    return;

  const { value } = action;
  if (action.type === 'answer') {
    if (value === null) await tau.cancelExtensionDialog();
    else if (
      prompt.method === 'select' &&
      typeof value === 'string' &&
      prompt.options?.includes(value)
    )
      await tau.submitExtensionDialog(value);
  } else if (prompt.method === 'input' || prompt.method === 'editor') {
    if (typeof value !== 'string') return;
    prompt.draft = value;
    if (!edit) await tau.submitExtensionDialog(value);
  } else if (
    prompt.method === 'confirm' &&
    !edit &&
    typeof value === 'boolean'
  ) {
    await tau.submitExtensionDialog(value);
  }
}

export { extensionView, type ExtensionAction, dispatchExtension };
