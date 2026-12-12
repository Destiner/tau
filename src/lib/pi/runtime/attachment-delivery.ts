import {
  controllerCanQueue,
  controllerHasPendingDialog,
  createController,
  createPhantomSession,
  nextControllerKey,
  state,
  type SessionController,
} from '../../../composables/state';
import { rememberAttachmentPreviews } from '../../attachment-references';
import { flushAttachmentDrafts } from '../../attachment-store';
import {
  attachmentSignal,
  hasAttachmentWork,
  moveAttachmentDrafts,
  settleAttachmentSend,
  type AttachmentDraft,
} from '../../attachments';

import { stageAttachments } from './attachment-transfer';

async function prepareAttachmentMessage(
  controller: SessionController,
  submission: AttachmentDraft,
): Promise<string | undefined> {
  const { generation, sessionId, sessionPath } = controller;
  const signal = attachmentSignal(controller);
  const current = (): boolean =>
    Boolean(
      signal &&
      !signal.aborted &&
      controller.attachmentSend?.id === submission.id &&
      !submission.dispatched &&
      !controller.disposed &&
      controller.ready &&
      !controller.runtimeDisconnected &&
      controller.generation === generation &&
      controller.sessionId === sessionId &&
      controller.sessionPath === sessionPath &&
      !controller.reload &&
      !controller.stopping &&
      !controllerHasPendingDialog(controller) &&
      !state.removingProjectPaths.includes(controller.projectPath) &&
      (submission.queue
        ? controllerCanQueue(controller)
        : !controller.streaming &&
          !controller.compacting &&
          !controller.pendingSettingRequestId),
    );
  try {
    await flushAttachmentDrafts(controller);
    if (!signal || !current()) return;
    const suffix = await stageAttachments(controller, submission, signal);
    if (!current()) return;
    rememberAttachmentPreviews(controller, suffix, submission.files);
    const text = submission.draft.trim();
    return text
      ? `${text}${/^\/\S+$/.test(text) ? ' ' : '\n\n'}${suffix}`
      : suffix;
  } catch {
    return;
  }
}

// Pi reuses the controller for the next phase. Leave unsent work attached to
// the old identity, or in a separate draft if that identity was never saved.
function preserveReplacedAttachments(controller: SessionController): void {
  if (!hasAttachmentWork(controller)) return;
  const project = state.workspace?.projects.find(
    (item) => item.path === controller.projectPath,
  );
  if (!project) return;
  const send = controller.attachmentSend;
  if (send) {
    settleAttachmentSend(
      controller,
      send.id,
      send.dispatched ? 'unknown' : 'failed',
    );
    if (controller.pendingPrompt?.attachmentId === send.id)
      controller.pendingPrompt = undefined;
    if (controller.submittedPrompt?.attachmentId === send.id)
      controller.submittedPrompt = undefined;
    controller.promptSubmitting = false;
  }
  let session = project.sessions.find(
    (row) =>
      row.id === controller.sessionId && row.path === controller.sessionPath,
  );
  const key = nextControllerKey();
  if (!session) {
    const phantom = createPhantomSession(project.path, key);
    phantom.selected = false;
    state.ephemeralSessions.push(phantom);
    session = phantom;
  }
  const previous = createController(project, session, key);
  moveAttachmentDrafts(controller, previous);
}

export { prepareAttachmentMessage, preserveReplacedAttachments };
