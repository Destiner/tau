import type useTau from '../src/composables/useTau';
import { hasAttachmentWork } from '../src/lib/attachments';
import {
  commandSelection,
  filterCommands,
  projectCommands,
  slashCommandQuery,
  type CommandOption,
} from '../src/lib/commands';
import invokesExtensionCommand from '../src/lib/pi/extension-command';
import { recoverReload } from '../src/lib/pi/runtime/reload';

type Tau = ReturnType<typeof useTau>;

interface ComposerView {
  commands: Pick<CommandOption, 'name' | 'source' | 'description'>[];
  setup: string;
  retryingSetup: boolean;
  canRetrySetup: boolean;
  status: string;
  recoverReload: boolean;
  stopping: boolean;
  retryReason: string;
}

type ComposerAction = {
  type: 'composer';
  target: string;
  operation: 'submit' | 'complete' | 'retrySetup' | 'recoverReload';
  text: string;
  command: string | null;
  followUp: boolean;
};

function matchingCommands(tau: Tau): CommandOption[] {
  const query = slashCommandQuery(tau.draft.value);
  return query === null || !tau.canDraft.value
    ? []
    : filterCommands(projectCommands(tau.commands.value), query);
}

function composerView(tau: Tau): ComposerView {
  const reload = tau.activeController.value?.reload?.status;
  const setup = tau.setupFailure.value;
  return {
    commands: matchingCommands(tau).map(({ name, source, description }) => ({
      name,
      source,
      description,
    })),
    setup: setup?.message ?? '',
    retryingSetup: !!setup?.recovering,
    canRetrySetup:
      !!setup && tau.canRetrySetup.value && tau.canDraft.value && !reload,
    status:
      reload === 'reloading'
        ? 'Reloading Pi resources…'
        : reload === 'unknown'
          ? 'Reload result unknown. Recover this runtime before sending.'
          : tau.compactionRestriction.value,
    recoverReload: reload === 'unknown',
    stopping: tau.stopping.value,
    retryReason: tau.retryPresentation.value?.reason ?? '',
  };
}

async function dispatchComposer(
  tau: Tau,
  action: ComposerAction,
): Promise<void> {
  const controller = tau.activeController.value;
  if (!controller || !tau.canDraft.value || tau.activeExtensionDialog.value)
    return;
  if (action.operation === 'retrySetup') {
    if (composerView(tau).canRetrySetup) await tau.retrySetup();
    return;
  }
  if (action.operation === 'recoverReload') {
    await recoverReload(controller);
    return;
  }
  if (
    action.text !== tau.draft.value ||
    slashCommandQuery(action.text) === null
  )
    return;
  const commands = matchingCommands(tau);
  // Enter can arrive before the frame acknowledging the last keystroke. Only
  // that path (null) may resolve the first result or send unmatched text.
  const command =
    action.command === null
      ? commands[0]
      : commands.find((item) => item.name === action.command);
  if (!command && action.command !== null) return;
  if (action.operation === 'complete') {
    if (command) tau.draft.value = commandSelection(command, true).draft;
    return;
  }
  if (action.operation !== 'submit' || hasAttachmentWork(controller)) return;
  if (command) {
    const { draft } = commandSelection(command);
    if (
      controller.reload ||
      controller.promptSubmitting ||
      controller.compacting ||
      (controller.working && !controller.streaming) ||
      (controller.streaming && invokesExtensionCommand(controller, draft))
    )
      return;
    tau.draft.value = draft;
  }
  if (!action.followUp || tau.canQueue.value)
    await tau.sendMessage(action.followUp ? 'followUp' : 'steer');
}

export { type ComposerAction, composerView, dispatchComposer };
