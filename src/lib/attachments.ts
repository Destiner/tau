import type { SessionController } from '../composables/state';

import { adoptAttachmentDraftStorage } from './attachment-store';
import type { QueueKind } from './pi/queue';

interface Attachment {
  id: string;
  name: string;
  size: number;
  blob?: Blob;
  pending?: boolean;
  error?: string;
  thumbnail?: string;
  image?: string;
  excerpt?: string;
}

interface AttachmentDraft {
  id: string;
  draft: string;
  files: Attachment[];
  uncertain?: boolean;
  dispatched?: boolean;
  queue?: QueueKind;
}

function hasContent(controller?: SessionController): boolean {
  return Boolean(controller?.draft.trim() || controller?.attachments.length);
}

function hasAttachmentWork(controller: SessionController): boolean {
  return Boolean(
    controller.attachments.length ||
    controller.attachmentSend ||
    controller.attachmentReviews.length,
  );
}

function canSubmitContent(controller?: SessionController): boolean {
  return Boolean(
    controller &&
    hasContent(controller) &&
    !controller.attachmentSend &&
    (!controller.attachmentError || controller.attachmentRetry) &&
    controller.attachments.every(
      (file) => file.blob && !file.pending && !file.error,
    ),
  );
}

const cancellations = new WeakMap<SessionController, AbortController>();

function beginAttachmentSend(
  controller: SessionController,
  queue?: QueueKind,
): AttachmentDraft {
  controller.attachmentSend = {
    id: crypto.randomUUID(),
    draft: controller.draft,
    files: controller.attachments,
    queue,
  };
  controller.draft = '';
  controller.attachments = [];
  controller.attachmentError = '';
  controller.attachmentRetry = undefined;
  cancellations.set(controller, new AbortController());
  return controller.attachmentSend;
}

function attachmentSignal(
  controller: SessionController,
): AbortSignal | undefined {
  return cancellations.get(controller)?.signal;
}

function cancelAttachmentSend(controller: SessionController): void {
  if (controller.attachmentSend?.dispatched) return;
  cancellations.get(controller)?.abort();
}

function settleAttachmentSend(
  controller: SessionController,
  id: string | undefined,
  outcome: 'accepted' | 'failed' | 'unknown',
): void {
  const submission = controller.attachmentSend;
  if (!submission || submission.id !== id) return;
  const cancelled = attachmentSignal(controller)?.aborted;
  cancellations.get(controller)?.abort();
  cancellations.delete(controller);
  controller.attachmentSend = undefined;
  if (outcome === 'accepted') return;
  if (
    outcome === 'unknown' ||
    controller.draft ||
    controller.attachments.length
  ) {
    controller.attachmentReviews.push({
      ...submission,
      uncertain: outcome === 'unknown',
    });
    return;
  }
  controller.draft = submission.draft;
  controller.attachments = submission.files;
  if (!cancelled) {
    controller.attachmentRetry = submission.queue ?? 'prompt';
    controller.attachmentError ||=
      'Files were not sent. Check the Pi connection and try again.';
  }
}

function restoreAttachmentReview(
  controller: SessionController,
  index: number,
): void {
  const review = controller.attachmentReviews[index];
  if (
    !review ||
    controller.attachmentSend ||
    controller.draft ||
    controller.attachments.length
  )
    return;
  controller.draft = review.draft;
  controller.attachments = review.files;
  controller.attachmentReviews.splice(index, 1);
  controller.attachmentError = '';
  controller.attachmentRetry = undefined;
}

function discardAttachmentReview(
  controller: SessionController,
  index: number,
): void {
  controller.attachmentReviews.splice(index, 1);
}

// An extension or another controller may already own a different draft. Never
// concatenate its text with the files of the previous one.
function setEditorDraft(controller: SessionController, text: string): void {
  if (controller.attachments.length && text !== controller.draft) {
    controller.attachmentReviews.push({
      id: crypto.randomUUID(),
      draft: controller.draft,
      files: controller.attachments,
    });
    controller.attachments = [];
    controller.attachmentError = '';
    controller.attachmentRetry = undefined;
  }
  controller.draft = text;
}

function moveAttachmentDrafts(
  source: SessionController,
  target: SessionController,
): void {
  if (source.attachments.length) {
    if (target.draft || target.attachments.length || target.attachmentSend) {
      target.attachmentReviews.push({
        id: crypto.randomUUID(),
        draft: source.draft,
        files: source.attachments,
      });
    } else {
      target.draft = source.draft;
      target.attachments = source.attachments;
    }
    source.draft = '';
    source.attachments = [];
  }
  target.attachmentReviews.push(...source.attachmentReviews);
  source.attachmentReviews = [];
  source.attachmentError = '';
  source.attachmentRetry = undefined;
  void adoptAttachmentDraftStorage(source, target).catch(() => undefined);
}

export type { Attachment, AttachmentDraft };
export {
  hasContent,
  hasAttachmentWork,
  canSubmitContent,
  beginAttachmentSend,
  attachmentSignal,
  cancelAttachmentSend,
  settleAttachmentSend,
  restoreAttachmentReview,
  discardAttachmentReview,
  setEditorDraft,
  moveAttachmentDrafts,
};
