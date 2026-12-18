import type useTau from '../src/composables/useTau';

type Tau = ReturnType<typeof useTau>;

interface FeedbackView {
  incident: {
    id: number;
    title: string;
    message: string;
    action: 'initialize' | 'reconnect' | 'reload' | '';
  } | null;
  modal: boolean;
  busy: boolean;
  remote: boolean;
  canRetry: boolean;
}

type FeedbackAction = {
  type: 'feedback';
  target: string;
  incident: number;
  operation: 'dismiss' | 'initialize';
};

function feedbackView(tau: Tau): FeedbackView {
  const incident = tau.activeFeedback.value;
  const controller = tau.activeController.value;
  return {
    incident: incident
      ? {
          id: incident.id,
          title: incident.title,
          message: incident.message,
          action: incident.action ?? '',
        }
      : null,
    modal:
      Boolean(incident) &&
      incident?.action !== 'reconnect' &&
      !tau.state.remoteDialogOpen &&
      !tau.state.projectRename &&
      !tau.state.projectRemoval,
    busy:
      incident?.action === 'initialize'
        ? tau.state.initializing
        : incident?.action === 'reconnect'
          ? Boolean(controller?.recoveringRuntime)
          : false,
    remote: Boolean(tau.activeProject.value?.connectionString),
    canRetry: tau.canRecoverRuntime.value,
  };
}

// The bridge checks the target; the incident check also rejects stale dismissal
// after an unrelated failure arrives in the same runtime generation.
async function dispatchFeedback(
  tau: Tau,
  action: FeedbackAction,
): Promise<void> {
  const incident = tau.activeFeedback.value;
  if (!incident || incident.id !== action.incident) return;
  const view = feedbackView(tau);
  if (!view.modal || view.busy) return;
  if (action.operation === 'dismiss') {
    if (incident.action === 'initialize' || incident.action === 'reload')
      return;
    tau.acknowledgeFeedback(incident);
  } else if (incident.action === 'initialize') {
    tau.acknowledgeFeedback(incident);
    await tau.initialize();
  }
}

export { type FeedbackAction, feedbackView, dispatchFeedback };
