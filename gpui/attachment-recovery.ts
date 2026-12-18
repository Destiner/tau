import { state } from '../src/composables/state';
import { attachmentIdentity } from '../src/composables/useTau/attachment-recovery';
import {
  observeAttachmentDrafts,
  type AttachmentDraftStore,
} from '../src/lib/attachment-store';
import type { AttachmentDraft } from '../src/lib/attachments';

import {
  attachmentDraftLimits,
  openAttachmentDrafts,
} from './attachment-drafts';
import {
  recoverySessionIdentity,
  restoreDrafts,
  validDraft,
  type Draft,
} from './drafts';

type Recovered = Awaited<ReturnType<AttachmentDraftStore['restore']>>[number];

function blocked(): never {
  throw new Error(
    'Attachment recovery blocked. Retain the checkpoints for review.',
  );
}

function consumeUncertain(draft: Draft, text: string): boolean {
  const index = draft.uncertain.findIndex(
    (item) => item.trim() === text.trim(),
  );
  if (index < 0) return false;
  draft.uncertain.splice(index, 1);
  return true;
}

// Native text may have advanced beyond the last file checkpoint. Never pair
// files with different text, or make a possibly submitted draft executable.
function reconcile(
  draft: Draft,
  { composer, reviews }: Recovered,
  missingSession: boolean,
  hasJournal: boolean,
): AttachmentDraft['files'] {
  for (const review of reviews) {
    if (!review.uncertain) continue;
    consumeUncertain(draft, review.draft);
    if (draft.draft.trim() === review.draft.trim() && !composer.files.length)
      draft.draft = '';
  }
  if (!composer.files.length) return [];
  const interrupted = consumeUncertain(draft, composer.draft);
  if (
    missingSession ||
    interrupted ||
    composer.uncertain ||
    (hasJournal && draft.draft !== composer.draft)
  ) {
    // The composer ID is the store owner and is reserved for future saves.
    reviews.unshift({ ...composer, id: crypto.randomUUID(), uncertain: true });
    if (draft.draft === composer.draft) draft.draft = '';
    return [];
  }
  draft.draft = composer.draft;
  return composer.files;
}

function restore(
  records: Draft[],
  recovered: Recovered[],
  store: AttachmentDraftStore,
): void {
  if (!Array.isArray(records) || !records.every(validDraft)) blocked();
  const drafts = structuredClone(records);
  const claimed = new Set<Draft>();
  const plans = recovered.map((entry) => {
    const { record, composer, reviews } = entry;
    const identity = record.identity;
    const project = state.workspace?.projects.find(
      (item) => item.path === identity.projectPath,
    );
    if (
      !project ||
      (project.connectionString ?? '') !== identity.connectionString ||
      project.workingDirectory !== identity.workingDirectory
    )
      blocked();
    let draft = drafts.find(
      (item) =>
        item.project === identity.projectPath &&
        item.session === identity.sessionId,
    );
    const hasJournal = Boolean(draft);
    if (!draft) {
      // The native journal omits empty rows, including files without text.
      draft = {
        owner: record.id,
        project: identity.projectPath,
        session: identity.sessionId,
        path: identity.sessionPath,
        phantom: identity.phantom,
        active: false,
        draft: composer.draft,
        failed: [],
        uncertain: [],
      };
      drafts.push(draft);
    }
    if (
      claimed.has(draft) ||
      draft.path !== identity.sessionPath ||
      draft.phantom !== identity.phantom
    )
      blocked();
    claimed.add(draft);
    const missingSession =
      !identity.phantom &&
      !project.sessions.some(
        (session) =>
          session.id === identity.sessionId &&
          session.path === identity.sessionPath,
      );
    if (
      missingSession &&
      state.ephemeralSessions.some(
        (session) =>
          session.projectPath === identity.projectPath &&
          session.id === identity.sessionId,
      )
    )
      blocked();
    const files = reconcile(draft, entry, missingSession, hasJournal);
    if (
      reviews.length + (files.length ? 1 : 0) >
      attachmentDraftLimits.maxRecoveryDrafts
    )
      blocked();
    return { draft, files, reviews, id: record.id };
  });

  // restoreDrafts validates every target before creating even one controller.
  // Its exact mapping survives phantom recreation and changed controller keys.
  const owners = restoreDrafts(drafts);
  for (const { draft, files, reviews, id } of plans) {
    const controller = owners.get(draft)!;
    store.adopt(controller, id);
    controller.attachments = files;
    controller.attachmentReviews = reviews;
  }
}

export default async function recoverAttachments(
  records: Draft[],
  settled: () => Promise<void> = async () => undefined,
): Promise<{ stop: () => Promise<void> }> {
  const workspace = state.workspace;
  if (
    !workspace ||
    !(
      process.env.TAU_GPUI_RUNTIME === 'app' ||
      (process.platform === 'linux' &&
        process.env.TAU_GPUI_RUNTIME === 'isolated')
    )
  )
    blocked();
  const installed = await openAttachmentDrafts().catch(() => blocked());
  try {
    const recovered = await installed.store.restore();
    if (
      process.env.TAU_GPUI_RUNTIME === 'isolated' ||
      records.length ||
      recovered.length
    )
      await settled();
    if (state.workspace !== workspace) blocked();
    restore(records, recovered, installed.store);
    observeAttachmentDrafts(
      () => state.controllers,
      (controller) => {
        const identity = attachmentIdentity(controller);
        if (!identity) return;
        const recovery = recoverySessionIdentity(controller);
        return {
          ...identity,
          sessionId: recovery.session,
          sessionPath: recovery.path,
          phantom: recovery.phantom,
        };
      },
    );
    await installed.store.flush();
    return { stop: installed.stop };
  } catch {
    await installed.stop().catch(() => undefined);
    blocked();
  }
}
