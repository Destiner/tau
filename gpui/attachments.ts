import { isAbsolute, join, relative, sep } from 'node:path';

import { computed, shallowRef, type ComputedRef } from '@vue/reactivity';

import type { SessionController } from '../src/composables/state';
import type useTau from '../src/composables/useTau';
import {
  intakeAttachments,
  safeAttachmentName,
} from '../src/lib/attachment-input';
import { attachmentReferences } from '../src/lib/attachment-references';
import {
  canSubmitContent,
  cancelAttachmentSend,
  discardAttachmentReview,
  restoreAttachmentReview,
  type Attachment,
  type AttachmentDraft,
} from '../src/lib/attachments';
import { watch } from '../src/lib/observation';

import { attachmentDraftLimits } from './attachment-drafts';
import {
  isolatedAttachmentProfile,
  pastedAttachmentFiles,
  productionAttachmentProfile,
  selectedAttachmentFiles,
  type PastedAttachment,
} from './attachments/files';
import {
  attachmentExcerpt,
  pendingAttachmentPreview,
  previewAttachment,
  type AttachmentPreview,
} from './attachments/preview';

type Tau = ReturnType<typeof useTau>;
type AttachmentsAction = {
  type: 'attachments';
  target: string;
  owner?: string;
  op:
    | 'add'
    | 'paste'
    | 'remove'
    | 'cancel'
    | 'retry'
    | 'restore'
    | 'discard'
    | 'dismissError'
    | 'preview'
    | 'closePreview';
  id?: string;
  paths?: string[];
  pasted?: PastedAttachment[];
  revision?: string;
};

interface AttachmentFileView {
  id: string;
  name: string;
  size: number;
  pending: boolean;
  error: string;
  excerpt?: string;
}
interface AttachmentReviewView {
  id: string;
  draft: string;
  files: AttachmentFileView[];
  uncertain: boolean;
  canRestore: boolean;
}
interface AttachmentsView {
  owner: string;
  target: string;
  revision: string;
  files: AttachmentFileView[];
  reviews: AttachmentReviewView[];
  sending: {
    id: string;
    dispatched: boolean;
    files: AttachmentFileView[];
    canCancel: boolean;
  } | null;
  error: string;
  reading: boolean;
  canAttach: boolean;
  canSend: boolean;
  canRetry: boolean;
  unsupported: string;
  preview: AttachmentPreview | null;
}
interface AttachmentSendFields {
  target: string;
  owner?: string;
  text: string;
  attachmentRevision: string;
  followUp?: boolean;
}

function attachmentTarget(controller: SessionController | undefined): string {
  return controller
    ? JSON.stringify([
        controller.key,
        controller.generation,
        controller.sessionId,
      ])
    : '';
}
function attachmentFileView(file: Attachment): AttachmentFileView {
  return {
    id: file.id,
    name: safeAttachmentName(file.name),
    size: file.size,
    pending: !!file.pending,
    error: file.error ? 'Unreadable' : '',
  };
}

// A transport-neutral projection for recovery verification; it neither reads
// paths nor turns recovered metadata into permission to send missing bytes.
function attachmentDraftProjection(controller: SessionController): {
  draft: string;
  files: AttachmentFileView[];
  sending: {
    id: string;
    draft: string;
    files: AttachmentFileView[];
    uncertain: boolean;
    dispatched: boolean;
    queue: string;
  } | null;
  reviews: {
    id: string;
    draft: string;
    files: AttachmentFileView[];
    uncertain: boolean;
    dispatched: boolean;
    queue: string;
  }[];
} {
  const project = (
    draft: AttachmentDraft,
  ): NonNullable<ReturnType<typeof attachmentDraftProjection>['sending']> => ({
    id: draft.id,
    draft: draft.draft,
    files: draft.files.map(attachmentFileView),
    uncertain: !!draft.uncertain,
    dispatched: !!draft.dispatched,
    queue: draft.queue ?? '',
  });
  return {
    draft: controller.draft,
    files: controller.attachments.map(attachmentFileView),
    sending: controller.attachmentSend
      ? project(controller.attachmentSend)
      : null,
    reviews: controller.attachmentReviews.map(project),
  };
}

const pendingSelections = new WeakSet<SessionController>();
const blobs = new WeakMap<Blob, number>();
const revisions = new WeakMap<
  SessionController,
  { signature: string; token: string }
>();
let serial = 0;
function attachmentDraftRevision(
  controller: SessionController | undefined,
): string {
  if (!controller) return '';
  const signature = JSON.stringify([
    controller.attachments.map((file) => {
      if (file.blob && !blobs.has(file.blob)) blobs.set(file.blob, ++serial);
      return [
        file.id,
        file.name,
        file.size,
        !!file.pending,
        !!file.error,
        file.blob ? blobs.get(file.blob) : 0,
      ];
    }),
    controller.attachmentSend?.id,
    controller.attachmentSend?.dispatched,
    controller.attachmentError,
    controller.attachmentRetry,
    controller.attachmentReviews.map((review) => review.id),
  ]);
  let revision = revisions.get(controller);
  if (!revision || revision.signature !== signature) {
    revision = { signature, token: `attachments-${++serial}` };
    revisions.set(controller, revision);
  }
  return revision.token;
}

function attachmentSendingSupported(tau: Tau, native: boolean): boolean {
  const root = process.env.TAU_GPUI_TEST_ROOT;
  const project = tau.activeProject.value;
  // Shared Pi discovery/transfer verifies helper support for both local and SSH.
  if (productionAttachmentProfile(native)) return !!project;
  if (
    !isolatedAttachmentProfile(native) ||
    !root ||
    !isAbsolute(root) ||
    !project
  )
    return false;
  if (project.connectionString)
    return (
      process.env.TAU_GPUI_LOOPBACK === '1' &&
      project.connectionString === 'tau-loopback' &&
      project.workingDirectory === join(root, 'remote/project')
    );
  const projects = join(root, 'workspace/tau/projects');
  const rel = relative(projects, project.workingDirectory);
  return (
    isAbsolute(project.workingDirectory) &&
    !isAbsolute(rel) &&
    rel !== '..' &&
    !rel.startsWith(`..${sep}`)
  );
}

function validAttachmentBytes(files: Attachment[]): boolean {
  // Recovered metadata is not sufficient: verify the exact private snapshots
  // against the shared intake's file/count/aggregate limits before admission.
  return (
    files.length <= 8 &&
    new Set(files.map((file) => file.id)).size === files.length &&
    files.every(
      (file) =>
        Number.isSafeInteger(file.size) &&
        file.size >= 0 &&
        file.size <= 16 * 1024 ** 2 &&
        file.blob?.size === file.size,
    ) &&
    files.reduce((total, file) => total + file.size, 0) <= 32 * 1024 ** 2
  );
}

function attachmentRecoveryCapacity(controller: SessionController): boolean {
  // A composer becomes either a send or a review, never both. Reserve its slot
  // before intake/send; at capacity existing reviews remain explicitly actionable.
  return (
    controller.attachmentReviews.length + (controller.attachmentSend ? 1 : 0) <
    attachmentDraftLimits.maxRecoveryDrafts
  );
}

function attachmentCanSend(tau: Tau, native: boolean): boolean {
  const controller = tau.activeController.value;
  return (
    !!controller &&
    !controller.disposed &&
    !pendingSelections.has(controller) &&
    (!controller.attachments.length ||
      (attachmentRecoveryCapacity(controller) &&
        attachmentSendingSupported(tau, native))) &&
    tau.canDraft.value &&
    !tau.activeExtensionDialog.value &&
    canSubmitContent(controller) &&
    validAttachmentBytes(controller.attachments) &&
    (controller.streaming
      ? tau.canQueue.value && !tau.extensionCommandDraft.value
      : tau.canCompose.value)
  );
}

function revalidateAttachmentSend(
  tau: Tau,
  native: boolean,
  fields: AttachmentSendFields,
): boolean {
  const controller = tau.activeController.value;
  return (
    !!controller &&
    !controller.disposed &&
    fields.target === attachmentTarget(controller) &&
    (!fields.owner || fields.owner === controller.key) &&
    fields.text === controller.draft &&
    fields.attachmentRevision === attachmentDraftRevision(controller) &&
    (!fields.followUp || tau.canQueue.value) &&
    attachmentCanSend(tau, native)
  );
}

function transcriptAttachments(
  text: string,
  controllerKey?: string,
): { display: string; files: AttachmentFileView[] } | undefined {
  const references = attachmentReferences(text, controllerKey);
  if (!references) return;
  return {
    display: references.text,
    files: references.files.map(attachmentFileView),
  };
}

function createAttachments(
  tau: Tau,
  native: boolean,
): {
  view: ComputedRef<AttachmentsView>;
  dispatch(action: AttachmentsAction): Promise<void>;
  pendingAttachmentReads(path: string): boolean;
  validateSend(fields: AttachmentSendFields): boolean;
  dispose(): void;
} {
  const reading = shallowRef<SessionController>();
  const preview = shallowRef<{
    controller: SessionController;
    target: string;
    value: AttachmentPreview;
  }>();
  let disposed = false;
  const draftExcerpts = shallowRef(new Map<Attachment, string>());
  const stopExcerpts = watch(
    () => {
      const controller = tau.activeController.value;
      return {
        controller,
        target: attachmentTarget(controller),
        disposed: !!controller?.disposed,
        files:
          controller?.attachments.map((file) => ({
            file,
            blob: file.blob,
            name: file.name,
            size: file.size,
            pending: file.pending,
            error: file.error,
          })) ?? [],
      };
    },
    async ({ controller, target, files }, _, onCleanup) => {
      let current = true;
      onCleanup(() => {
        current = false;
      });
      if (draftExcerpts.value.size) draftExcerpts.value = new Map();
      if (disposed || controller?.disposed || !files.length) return;
      const values = await Promise.all(
        files.map(
          async ({ file }) => [file, await attachmentExcerpt(file)] as const,
        ),
      );
      if (
        current &&
        !disposed &&
        !controller?.disposed &&
        controller === tau.activeController.value &&
        target === attachmentTarget(controller)
      )
        draftExcerpts.value = new Map(values);
    },
    { immediate: true, flush: 'sync' },
  );
  let readSequence = 0;
  let previewSequence = 0;
  const selected = (controller: SessionController, target: string): boolean =>
    !disposed &&
    tau.activeController.value === controller &&
    !controller.disposed &&
    attachmentTarget(controller) === target;
  const stopWatching = watch(
    () => attachmentTarget(tau.activeController.value),
    () => {
      ++readSequence;
      ++previewSequence;
      if (reading.value) pendingSelections.delete(reading.value);
      reading.value = undefined;
      preview.value = undefined;
    },
    { flush: 'sync' },
  );
  const view = computed<AttachmentsView>(() => {
    const controller = tau.activeController.value;
    const supported = attachmentSendingSupported(tau, native);
    const hasFiles = !!controller?.attachments.length;
    return {
      owner: controller?.key ?? '',
      target: attachmentTarget(controller),
      revision: attachmentDraftRevision(controller),
      files:
        controller?.attachments.map((file) => ({
          ...attachmentFileView(file),
          excerpt: draftExcerpts.value.get(file) ?? '',
        })) ?? [],
      reviews:
        controller?.attachmentReviews.map((review) => ({
          id: review.id,
          draft: review.draft,
          files: review.files.map(attachmentFileView),
          uncertain: !!review.uncertain,
          canRestore:
            !controller.attachmentSend &&
            !controller.draft &&
            !controller.attachments.length,
        })) ?? [],
      sending: controller?.attachmentSend
        ? {
            id: controller.attachmentSend.id,
            dispatched: !!controller.attachmentSend.dispatched,
            files: controller.attachmentSend.files.map(attachmentFileView),
            canCancel: !controller.attachmentSend.dispatched,
          }
        : null,
      error:
        controller?.attachmentError ||
        (controller && !attachmentRecoveryCapacity(controller)
          ? 'Attachment recovery is full. Restore or discard a review, then retry.'
          : '') ||
        (controller?.attachments.some(
          (file) =>
            !file.pending && (!file.blob || file.blob.size !== file.size),
        )
          ? 'Attachment bytes are unavailable. Remove these files and attach them again.'
          : ''),
      reading: !!controller && reading.value === controller,
      canAttach:
        !!controller &&
        !disposed &&
        !controller.disposed &&
        !pendingSelections.has(controller) &&
        attachmentRecoveryCapacity(controller) &&
        (process.env.TAU_GPUI_RUNTIME === 'isolated' ||
          productionAttachmentProfile(native)) &&
        tau.canDraft.value &&
        !tau.activeExtensionDialog.value &&
        reading.value !== controller,
      canSend: !disposed && attachmentCanSend(tau, native),
      canRetry:
        !disposed &&
        !!controller?.attachmentRetry &&
        hasFiles &&
        supported &&
        attachmentCanSend(tau, native),
      unsupported:
        hasFiles && !supported
          ? 'Sending attachments is unavailable in this project.'
          : '',
      preview:
        preview.value &&
        controller === preview.value.controller &&
        attachmentTarget(controller) === preview.value.target
          ? preview.value.value
          : null,
    };
  });

  async function dispatch(action: AttachmentsAction): Promise<void> {
    const controller = tau.activeController.value;
    if (
      !controller ||
      !selected(controller, action.target) ||
      (action.owner && action.owner !== controller.key)
    )
      return;
    if (action.op === 'closePreview') {
      if (action.id && preview.value?.value.id !== action.id) return;
      ++previewSequence;
      preview.value = undefined;
      return;
    }
    if (action.op === 'preview') {
      if (tau.activeExtensionDialog.value) return;
      const file = controller.attachments.find((item) => item.id === action.id);
      if (!file) return;
      const sequence = ++previewSequence;
      preview.value = {
        controller,
        target: action.target,
        value: pendingAttachmentPreview(file),
      };
      try {
        const value = await previewAttachment(file);
        if (
          sequence === previewSequence &&
          selected(controller, action.target) &&
          controller.attachments.includes(file)
        )
          preview.value = { controller, target: action.target, value };
      } catch {
        if (sequence === previewSequence && selected(controller, action.target))
          preview.value = {
            controller,
            target: action.target,
            value: {
              ...pendingAttachmentPreview(file),
              loading: false,
              error: 'This file could not be previewed.',
            },
          };
      }
      return;
    }
    if (tau.activeExtensionDialog.value || !tau.canDraft.value) return;
    if (action.op === 'cancel') {
      if (action.id === controller.attachmentSend?.id)
        cancelAttachmentSend(controller);
      return;
    }
    if (action.op === 'dismissError') {
      controller.attachmentError = '';
      controller.attachmentRetry = undefined;
      return;
    }
    if (action.op === 'remove') {
      if (!controller.attachments.some((file) => file.id === action.id)) return;
      controller.attachments = controller.attachments.filter(
        (file) => file.id !== action.id,
      );
      controller.attachmentError = '';
      controller.attachmentRetry = undefined;
      if (preview.value?.value.id === action.id) {
        ++previewSequence;
        preview.value = undefined;
      }
      return;
    }
    if (action.op === 'restore' || action.op === 'discard') {
      const index = controller.attachmentReviews.findIndex(
        (review) => review.id === action.id,
      );
      if (index < 0) return;
      if (action.op === 'restore') restoreAttachmentReview(controller, index);
      else discardAttachmentReview(controller, index);
      return;
    }
    if (action.op === 'retry') {
      const intent = controller.attachmentRetry;
      if (
        !intent ||
        !view.value.canRetry ||
        action.revision !== view.value.revision ||
        !revalidateAttachmentSend(tau, native, {
          target: action.target,
          owner: action.owner,
          text: controller.draft,
          attachmentRevision: action.revision,
        })
      )
        return;
      if ((intent !== 'prompt') !== controller.streaming) {
        controller.attachmentError =
          'Pi’s state changed. Dismiss this notice and send when ready.';
        controller.attachmentRetry = undefined;
        return;
      }
      await tau.sendMessage(intent === 'followUp' ? 'followUp' : 'steer');
      return;
    }
    if (
      (action.op !== 'add' && action.op !== 'paste') ||
      (!native && process.env.TAU_GPUI_RUNTIME !== 'isolated') ||
      (action.revision !== undefined &&
        action.revision !== attachmentDraftRevision(controller)) ||
      !attachmentRecoveryCapacity(controller) ||
      !view.value.canAttach
    )
      return;
    const sequence = ++readSequence;
    const revision = attachmentDraftRevision(controller);
    reading.value = controller;
    pendingSelections.add(controller);
    try {
      const files =
        action.op === 'paste'
          ? pastedAttachmentFiles(action.pasted ?? [], controller.attachments)
          : await selectedAttachmentFiles(
              native,
              action.paths ?? [],
              controller.attachments,
            );
      if (!selected(controller, action.target) || sequence !== readSequence)
        return;
      // Selection reads can finish after another operation fills recovery.
      // Reject before intake installs entries; never drop admitted bytes later.
      if (!attachmentRecoveryCapacity(controller)) return;
      if (revision !== attachmentDraftRevision(controller)) {
        controller.attachmentError =
          'The attachment selection changed. Choose the files again.';
        return;
      }
      await intakeAttachments(controller, files);
    } catch {
      if (selected(controller, action.target) && sequence === readSequence)
        controller.attachmentError =
          action.op === 'paste'
            ? 'Images could not be pasted. Choose up to 8 images, 16 MiB each and 32 MiB total.'
            : productionAttachmentProfile(native)
              ? 'Files could not be attached. Choose up to 8 regular files, 16 MiB each and 32 MiB total. Symlinks are not supported.'
              : 'Files could not be attached. Choose regular files inside the isolated projects folder, up to 16 MiB each and 32 MiB total.';
    } finally {
      if (sequence === readSequence) {
        pendingSelections.delete(controller);
        reading.value = undefined;
      }
    }
  }

  return {
    view,
    dispatch,
    pendingAttachmentReads: (path) => reading.value?.projectPath === path,
    validateSend: (fields) =>
      !disposed && revalidateAttachmentSend(tau, native, fields),
    dispose: (): void => {
      disposed = true;
      stopWatching();
      stopExcerpts();
      draftExcerpts.value = new Map();
      ++readSequence;
      ++previewSequence;
      if (reading.value) pendingSelections.delete(reading.value);
      reading.value = undefined;
      preview.value = undefined;
    },
  };
}

export {
  createAttachments,
  attachmentTarget,
  attachmentFileView,
  attachmentDraftProjection,
  attachmentDraftRevision,
  attachmentRecoveryCapacity,
  revalidateAttachmentSend,
  transcriptAttachments,
};
export type {
  AttachmentsAction,
  AttachmentsView,
  AttachmentFileView,
  AttachmentReviewView,
  AttachmentSendFields,
  AttachmentPreview,
  PastedAttachment,
};
