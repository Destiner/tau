import type useTau from '../src/composables/useTau';
import { effectiveProjectTrust } from '../src/lib/pi/runtime/project-trust';

type Tau = ReturnType<typeof useTau>;

interface HeaderView {
  canRename: boolean;
  untrusted: boolean;
  pending: boolean;
  hasProject: boolean;
}

type HeaderAction = {
  type: 'header';
  target: string;
  name: string;
};

function headerView(tau: Tau): HeaderView {
  return {
    canRename: tau.canRenameSession.value,
    untrusted:
      effectiveProjectTrust(tau.activeController.value)?.trusted === false,
    pending: !!tau.activeController.value?.pendingSessionRename,
    hasProject: !!tau.activeProject.value,
  };
}

async function dispatchHeader(tau: Tau, action: HeaderAction): Promise<void> {
  const controller = tau.activeController.value;
  if (
    !controller ||
    action.target !==
      JSON.stringify([
        controller.key,
        controller.generation,
        controller.sessionId,
      ]) ||
    !tau.canRenameSession.value
  )
    return;
  // The shared controller owns normalization, optimistic naming, rollback,
  // the bounded RPC request, and session-local failure feedback.
  await tau.renameSession(action.name);
}

export { type HeaderAction, headerView, dispatchHeader };
