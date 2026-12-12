import {
  setControllerError,
  setControllerLifecycle,
  type SessionController,
} from '../../../composables/state';
import { setEditorDraft, settleAttachmentSend } from '../../attachments';
import invokesExtensionCommand from '../extension-command';

const confirmedAdmissionRequestIds = new Set<string>();

function appendOptimisticPrompt(
  controller: SessionController,
  message: string,
  id: string,
): void {
  const invocation = skillInvocation(controller, message);
  if (!invocation) {
    controller.messages.push({
      id,
      kind: 'user',
      text: message,
      pending: true,
    });
    return;
  }

  controller.messages.push({
    id,
    kind: 'skill',
    text: '',
    pending: true,
    skillName: invocation.name,
    ...(invocation.userMessage ? { skillPrompt: invocation.userMessage } : {}),
  });
}

function skillInvocation(
  controller: SessionController,
  message: string,
): { name: string; userMessage: string } | undefined {
  if (!message.startsWith('/')) return undefined;
  const space = message.indexOf(' ');
  const commandName = space < 0 ? message.slice(1) : message.slice(1, space);
  const command = controller.commands.find(
    (candidate) =>
      candidate.name === commandName && candidate.source === 'skill',
  );
  if (!command) return undefined;
  return {
    name: commandName.slice('skill:'.length),
    userMessage: space < 0 ? '' : message.slice(space + 1).trim(),
  };
}

function restoreSubmittedDraft(
  controller: SessionController,
  submittedDraft: string,
): void {
  if (controller.attachments.length) {
    controller.attachmentReviews.push({
      id: crypto.randomUUID(),
      draft: controller.draft,
      files: controller.attachments,
    });
    controller.attachments = [];
    controller.attachmentError = '';
    controller.attachmentRetry = undefined;
    controller.draft = submittedDraft;
    return;
  }
  if (controller.draft.trim() === submittedDraft.trim()) return;
  setEditorDraft(
    controller,
    controller.draft
      ? `${submittedDraft}\n\n${controller.draft}`
      : submittedDraft,
  );
}

function confirmSubmittedPrompt(controller: SessionController): void {
  const submitted = controller.submittedPrompt;
  if (!submitted) return;
  if (submitted.admissionStateRequestId) {
    confirmedAdmissionRequestIds.add(submitted.admissionStateRequestId);
  }
  if (submitted.admissionMessagesRequestId) {
    confirmedAdmissionRequestIds.add(submitted.admissionMessagesRequestId);
  }
  settleAttachmentSend(controller, submitted.attachmentId, 'accepted');
  submitted.accepted = true;
  controller.promptSubmitting = false;
  if (submitted.optimisticId) {
    const optimistic = controller.messages.find(
      (message) => message.id === submitted.optimisticId,
    );
    if (optimistic) {
      delete optimistic.pending;
      if (optimistic.kind === 'user') {
        optimistic.pendingUserEvent = 'optimistic';
      }
    }
  }
  controller.submittedPrompt = undefined;
}

function releaseSubmittedPrompt(controller: SessionController): void {
  controller.promptSubmitting = false;
  controller.submittedPrompt = undefined;
}

function settleInterruptedSubmittedPrompt(controller: SessionController): void {
  const submitted = controller.submittedPrompt;
  if (!submitted) return;
  controller.promptSubmitting = false;
  if (submitted.accepted) {
    releaseSubmittedPrompt(controller);
  } else {
    recoverSubmittedPrompt(controller, true);
  }
}

function recoverSubmittedPrompt(
  controller: SessionController,
  uncertain = false,
): void {
  const submitted = controller.submittedPrompt;
  if (!submitted) return;
  controller.submittedPrompt = undefined;
  if (submitted.attachmentId)
    settleAttachmentSend(
      controller,
      submitted.attachmentId,
      uncertain ? 'unknown' : 'failed',
    );
  else restoreSubmittedDraft(controller, submitted.draft);
  if (submitted.optimisticId) {
    controller.messages = controller.messages.filter(
      (message) => message.id !== submitted.optimisticId,
    );
  }
}

function cancelPendingPrompt(
  controller: SessionController,
  message: string,
  publishError = true,
): void {
  const prompt = controller.pendingPrompt;
  if (!prompt) {
    if (publishError) setControllerError(controller, message);
    return;
  }
  controller.pendingPrompt = undefined;
  controller.promptSubmitting = false;
  setControllerLifecycle(
    controller,
    { starting: false, working: false },
    'pending_prompt_cancelled',
    prompt.telemetryContext,
  );
  controller.messages = controller.messages.filter(
    (message) => message.id !== prompt.optimisticId,
  );
  if (prompt.attachmentId)
    settleAttachmentSend(controller, prompt.attachmentId, 'failed');
  else restoreSubmittedDraft(controller, prompt.draft);
  if (publishError) setControllerError(controller, message);
}

export {
  confirmedAdmissionRequestIds,
  appendOptimisticPrompt,
  skillInvocation,
  invokesExtensionCommand,
  restoreSubmittedDraft,
  confirmSubmittedPrompt,
  releaseSubmittedPrompt,
  settleInterruptedSubmittedPrompt,
  recoverSubmittedPrompt,
  cancelPendingPrompt,
};
