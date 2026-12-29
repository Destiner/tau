import { invoke } from '../../lib/native-transport';
import { hydrateTranscript } from '../../lib/pi/transcript';
import {
  state,
  type ProjectSummary,
  type SessionController,
  type SessionSummary,
} from '../state';

let navigationIntent = 0;
function beginNavigation(): number {
  navigationIntent += 1;
  return navigationIntent;
}
function isCurrentNavigation(intent: number): boolean {
  return intent === navigationIntent;
}

let lifecycle = 0;
function currentLifecycle(): number {
  return lifecycle;
}
function invalidateLifecycle(): void {
  beginNavigation();
  lifecycle += 1;
}
function cancelSavedPreview(): void {
  void invoke('cancel_saved_transcript').catch(() => undefined);
}

interface SavedTranscript {
  messages: unknown[] | null;
}

const previewNavigation = new WeakMap<SessionController, number>();
function readSavedSession(
  project: ProjectSummary,
  session: SessionSummary,
  controller: SessionController,
): void {
  if (!session.path || controller.messagesLoaded || controller.messages.length)
    return;
  const navigation = lifecycle;
  const activation = (previewNavigation.get(controller) ?? 0) + 1;
  previewNavigation.set(controller, activation);
  const generation = controller.generation;
  const streamSequence = controller.streamSequence;
  const hydrationSequence = controller.messagesHydrationSequence;
  void invoke<SavedTranscript>('read_saved_transcript', {
    projectPath: project.path,
    sessionId: session.id,
    sessionPath: session.path,
  })
    .then(({ messages }) => {
      if (
        !Array.isArray(messages) ||
        navigation !== lifecycle ||
        previewNavigation.get(controller) !== activation ||
        controller.disposed ||
        (generation !== 0 && controller.generation !== generation) ||
        controller.streamSequence !== streamSequence ||
        controller.messagesHydrationSequence !== hydrationSequence ||
        controller.messagesLoaded ||
        controller.messages.length > 0 ||
        controller.streaming ||
        state.activeControllerKey !== controller.key ||
        state.activeSessionId !== session.id ||
        state.activeProjectPath !== project.path
      )
        return;
      controller.messages = hydrateTranscript(messages, controller.messages);
      controller.savedContentLoaded = true;
    })
    .catch(() => undefined);
}

export {
  beginNavigation,
  isCurrentNavigation,
  currentLifecycle,
  invalidateLifecycle,
  cancelSavedPreview,
  readSavedSession,
};
