import {
  createController,
  createPhantomSession,
  draftTitle,
  nextControllerKey,
  sessionTitleMarkdown,
  setActiveSessionView,
  state,
  type ProjectSummary,
  type SessionController,
  type SessionSummary,
} from '../src/composables/state';
import { parseAttachmentReferences } from '../src/lib/attachment-references';
import { hasAttachmentWork } from '../src/lib/attachments';
import { visibleQueue } from '../src/lib/pi/queue';

interface Draft {
  owner: string;
  project: string;
  session: string;
  path: string;
  phantom: boolean;
  active: boolean;
  draft: string;
  failed: string[];
  uncertain: string[];
}

type RecoverySessionIdentity = Pick<Draft, 'session' | 'path' | 'phantom'>;

// Recovery identity is durable; live phantom IDs and controller keys are not.
const recoveryAliases = new WeakMap<
  SessionController,
  RecoverySessionIdentity
>();

function recoverySessionIdentity(
  controller: SessionController,
): RecoverySessionIdentity {
  if (!controller.phantom) recoveryAliases.delete(controller);
  return (
    recoveryAliases.get(controller) ?? {
      session: controller.sessionId,
      path: controller.sessionPath || '',
      phantom: controller.phantom,
    }
  );
}

const reviewMessage =
  'Recovered messages need review. Some may already have been submitted or delivered; delivery is uncertain. Nothing was resent.';

function uncertainDrafts(controller: SessionController): string[] {
  const result: string[] = [];
  const pending = controller.pendingPrompt;
  const submitted = controller.submittedPrompt;
  if (pending) result.push(pending.draft);
  if (submitted && (!pending || submitted.requestId !== pending.stateRequestId))
    result.push(submitted.draft);
  const queue = visibleQueue(controller.queue, controller.queueSubmissions);
  for (const item of controller.queueSubmissions) {
    if (!item.attachmentId) continue;
    // Before staging, visibleQueue omits this submission. Afterwards replace
    // only its occurrence, not identical messages already in either lane.
    if (item.text !== item.draft.trim()) {
      const lane = item.kind === 'steer' ? queue.steering : queue.followUp;
      const index = lane.lastIndexOf(item.text);
      if (index >= 0) lane.splice(index, 1);
    }
    result.push(item.draft);
  }
  const send = controller.attachmentSend;
  if (
    send &&
    pending?.attachmentId !== send.id &&
    submitted?.attachmentId !== send.id &&
    !controller.queueSubmissions.some((item) => item.attachmentId === send.id)
  )
    result.push(send.draft);
  result.push(...queue.steering, ...queue.followUp);
  return result
    .map((text) => parseAttachmentReferences(text)?.text ?? text)
    .filter((text) => text.length > 0);
}

function captureDrafts(): Draft[] {
  return state.controllers.flatMap((controller) => {
    const record: Draft = {
      owner: controller.key,
      project: controller.projectPath,
      ...recoverySessionIdentity(controller),
      active: controller.key === state.activeControllerKey,
      draft: controller.draft,
      failed: [...controller.queueFailedDrafts],
      uncertain: uncertainDrafts(controller),
    };
    // A checkpoint can race the clearing of a submitted editor. Matching text
    // is not proof of a new edit; keep it review-only instead of executable.
    if (record.uncertain.some((text) => text.trim() === record.draft.trim()))
      record.draft = '';
    // Disposed owners can still hold late edits. Do not silently discard them.
    return record.active ||
      record.draft ||
      record.failed.length ||
      record.uncertain.length ||
      hasAttachmentWork(controller)
      ? [record]
      : [];
  });
}

function fail(): never {
  // Content-free, and deliberately fatal to checkpoint replacement. The caller
  // must retain the original startup records when restoration is rejected.
  throw new Error(
    'Draft recovery blocked: retain checkpoint for explicit review.',
  );
}

function identity(value: unknown, empty = false): value is string {
  return (
    typeof value === 'string' &&
    (empty || value.length > 0) &&
    !/\p{Cc}/u.test(value)
  );
}

function valid(record: Draft): boolean {
  return Boolean(
    record &&
    identity(record.owner) &&
    identity(record.project) &&
    identity(record.session) &&
    identity(record.path, true) &&
    typeof record.phantom === 'boolean' &&
    typeof record.active === 'boolean' &&
    typeof record.draft === 'string' &&
    Array.isArray(record.failed) &&
    record.failed.every((text) => typeof text === 'string') &&
    Array.isArray(record.uncertain) &&
    record.uncertain.every((text) => typeof text === 'string') &&
    (!record.phantom || !record.path),
  );
}

function incompatible(controller: SessionController): boolean {
  return Boolean(
    controller.disposed ||
    controller.draft ||
    controller.queueFailedDrafts.length ||
    uncertainDrafts(controller).length ||
    hasAttachmentWork(controller) ||
    controller.starting ||
    controller.working ||
    controller.streaming ||
    controller.stopping ||
    controller.syncing ||
    controller.compacting ||
    controller.compactionReconciliationPending ||
    controller.recoveringRuntime ||
    controller.connectingRemote ||
    controller.queueSubmissions.length ||
    controller.promptSubmitting ||
    controller.queuePreparing ||
    controller.queueClearing ||
    controller.pendingPrompt ||
    controller.submittedPrompt ||
    controller.reload ||
    state.extensionDialogs.some(
      (dialog) => dialog.controllerKey === controller.key,
    ),
  );
}

// Startup only, after workspace/controller initialization and before projection.
// Validate the entire batch before changing shared state. No RPC, file access,
// runtime setup, attachment hydration, or automatic message replay occurs here.
function restoreDrafts(records: Draft[]): Map<Draft, SessionController> {
  const restored = new Map<Draft, SessionController>();
  if (!Array.isArray(records) || !state.workspace) fail();
  const owners = new Set<string>();
  const identities = new Set<string>();
  const paths = new Set<string>();
  let active = false;
  const plans: {
    record: Draft;
    project: ProjectSummary;
    session?: SessionSummary;
    controller?: SessionController;
  }[] = [];
  for (const record of records) {
    if (!valid(record)) fail();
    const key = JSON.stringify([record.project, record.session]);
    const path = JSON.stringify([record.project, record.path]);
    if (
      (record.path && paths.has(path)) ||
      owners.has(record.owner) ||
      identities.has(key) ||
      (active && record.active)
    )
      fail();
    paths.add(path);
    owners.add(record.owner);
    identities.add(key);
    active ||= record.active;
    const projects = state.workspace.projects.filter(
      (project) => project.path === record.project,
    );
    // Native input journals can retain an empty active association across
    // intentional removal. Attachment owners are validated separately first.
    if (
      !projects.length &&
      record.active &&
      !record.draft &&
      !record.failed.length &&
      !record.uncertain.length
    )
      continue;
    if (
      projects.length !== 1 ||
      state.removingProjectPaths.includes(record.project)
    )
      fail();
    const project = projects[0]!;
    const sessions = [
      ...project.sessions,
      ...state.ephemeralSessions.filter(
        (session) => session.projectPath === project.path,
      ),
    ];
    const matches = sessions.filter((session) => session.id === record.session);
    const controllers = state.controllers.filter(
      (controller) =>
        controller.projectPath === project.path &&
        controller.sessionId === record.session,
    );
    if (
      matches.some(
        (session) =>
          session.path !== record.path ||
          ('phantom' in session && session.phantom === true) !== record.phantom,
      ) ||
      controllers.some(
        (controller) =>
          controller.sessionPath !== record.path ||
          controller.phantom !== record.phantom,
      )
    )
      fail();
    if (
      record.path &&
      (sessions.some(
        (session) =>
          session.path === record.path && session.id !== record.session,
      ) ||
        state.controllers.some(
          (controller) =>
            controller.projectPath === project.path &&
            controller.sessionPath === record.path &&
            controller.sessionId !== record.session,
        ))
    )
      fail();
    if (controllers.length > 1 || matches.length > 1) fail();
    if (record.phantom) {
      // Old phantom identities and controller keys are never adopted by a new host.
      if (controllers.some(incompatible)) fail();
      plans.push({ record, project });
    } else if (matches.length === 1) {
      const controller = controllers[0];
      if (controller && incompatible(controller)) fail();
      plans.push({ record, project, session: matches[0]!, controller });
    } else {
      // An in-flight session may not have reached the registry. Preserve its work
      // in a separate review-only phantom, never in another saved session.
      if (controllers.length) fail();
      plans.push({ record, project });
    }
  }
  for (const plan of plans) {
    const { record, project } = plan;
    let { session, controller } = plan;
    if (!session) {
      const key = nextControllerKey();
      const phantom = createPhantomSession(project.path, key);
      phantom.selected = false;
      state.ephemeralSessions.push(phantom);
      session = phantom;
      controller = createController(project, session, key);
      // Missing saved identity is ambiguous, including its formerly unsent draft.
      if (!record.phantom && record.draft)
        controller.queueFailedDrafts.push(record.draft);
    } else if (!controller) {
      controller = createController(project, session, nextControllerKey());
    }
    if (!controller) fail();
    if (controller.phantom)
      recoveryAliases.set(controller, {
        session: record.session,
        path: record.path,
        phantom: record.phantom,
      });
    if (
      (record.phantom || plan.session) &&
      !record.uncertain.some((text) => text.trim() === record.draft.trim())
    )
      controller.draft = record.draft;
    if (controller.phantom && controller.draft) {
      session.title = draftTitle(controller.draft);
      session.titleMarkdown = sessionTitleMarkdown(controller.draft);
    }
    for (const text of record.failed) controller.queueFailedDrafts.push(text);
    for (const text of record.uncertain)
      controller.queueFailedDrafts.push(text);
    if (controller.queueFailedDrafts.length)
      controller.queueFeedback = reviewMessage;
    restored.set(record, controller);
    if (record.active) setActiveSessionView(project, session, controller);
  }
  return restored;
}

export {
  type Draft,
  captureDrafts,
  recoverySessionIdentity,
  restoreDrafts,
  valid as validDraft,
};
