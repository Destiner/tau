import {
  enableAttachmentDraftStore,
  observeAttachmentDrafts,
  type DraftIdentity,
} from '../../lib/attachment-store';
import {
  createController,
  createPhantomSession,
  ensureController,
  nextControllerKey,
  state,
  type ProjectSummary,
  type SessionController,
} from '../state';

function attachmentIdentity(
  controller: SessionController,
): DraftIdentity | undefined {
  if (
    controller.disposed ||
    state.removingProjectPaths.includes(controller.projectPath)
  )
    return;
  const project = state.workspace?.projects.find(
    (item) => item.path === controller.projectPath,
  );
  if (!project) return;
  return {
    projectPath: project.path,
    connectionString: project.connectionString ?? '',
    workingDirectory: project.workingDirectory,
    sessionId: controller.sessionId,
    sessionPath: controller.sessionPath,
    phantom: controller.phantom,
  };
}

async function restoreAttachmentDrafts(
  isCurrent: () => boolean,
): Promise<void> {
  const store = enableAttachmentDraftStore();
  if (!store) return;
  const recovered = await store.restore();
  if (!isCurrent()) return;
  for (const { record, composer, reviews } of recovered) {
    const identity = record.identity;
    const project = state.workspace?.projects.find(
      (item) =>
        item.path === identity.projectPath &&
        (item.connectionString ?? '') === identity.connectionString &&
        item.workingDirectory === identity.workingDirectory,
    );
    // A missing project or changed host is never an invitation to rebind bytes.
    if (!project) continue;
    const session = !identity.phantom
      ? project.sessions.find(
          (item) =>
            item.id === identity.sessionId &&
            item.path === identity.sessionPath,
        )
      : undefined;
    const controller = session
      ? ensureController(project, session)
      : recoveredPhantom(project);
    store.adopt(controller, record.id);
    controller.attachments ??= [];
    controller.attachmentReviews ??= [];
    if (
      !controller.draft &&
      !controller.attachments.length &&
      !controller.attachmentSend
    ) {
      controller.draft = composer.draft;
      controller.attachments = composer.files;
    } else if (composer.files.length) {
      controller.attachmentReviews.push(composer);
    }
    controller.attachmentReviews.push(...reviews);
    // Saved identities that disappeared recover separately, never into another chat.
    if (!identity.phantom && !session && composer.files.length) {
      controller.attachmentReviews.unshift({ ...composer, uncertain: true });
      controller.draft = '';
      controller.attachments = [];
    }
  }
  observeAttachmentDrafts(() => state.controllers, attachmentIdentity);
}

function recoveredPhantom(project: ProjectSummary): SessionController {
  const key = nextControllerKey();
  const session = createPhantomSession(project.path, key);
  session.selected = false;
  state.ephemeralSessions.push(session);
  return createController(project, session, key);
}

export { attachmentIdentity, restoreAttachmentDrafts };
