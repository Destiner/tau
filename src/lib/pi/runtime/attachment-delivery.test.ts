import { invoke } from '@tauri-apps/api/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createController,
  state,
  type SessionController,
} from '../../../composables/state';
import {
  beginAttachmentSend,
  canSubmitContent,
  restoreAttachmentReview,
  setEditorDraft,
} from '../../attachments';

import { preserveReplacedAttachments } from './attachment-delivery';
import { stageAttachments } from './attachment-transfer';
import { dispatchPendingPrompt, sendPhantomMessage } from './delivery';
import { handleRpc } from './events';
import { restoreSubmittedDraft } from './prompts';
import { submitQueuedMessage } from './queue';
import { materializePendingSession } from './registration';
import { failPendingSetup } from './setup';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async () => undefined),
}));
vi.mock('./attachment-transfer', () => ({
  stageAttachments: vi.fn(),
  handleAttachmentFrame: (): boolean => false,
}));
vi.mock('../../telemetry', () => ({
  invokeTraced: vi.fn(async () => undefined),
  recordControllerTransition: vi.fn(),
  recordRpcResponseAnomaly: vi.fn(),
  startRpcSpan: vi.fn(() => ({ context: undefined, end: vi.fn() })),
}));

const suffix =
  'Attached files:\n/tmp/tau-attachments-123-abcdef/174d5663-bd47-4758-90ac-9f7e14e70a54/1-test.txt';
const blob = new Blob(['a']);
let controller: SessionController;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.mocked(stageAttachments).mockResolvedValue(suffix);
  const session = {
    id: 'one',
    path: '/project/one.jsonl',
    title: 'First',
    selected: true,
    lastActive: '',
    lastUserMessageAt: 0,
    sortAt: 0,
    archived: false,
  };
  const project = {
    path: '/project',
    name: 'Project',
    workingDirectory: '/project',
    sessions: [session],
    selected: true,
    collapsed: false,
  };
  state.workspace = {
    activeProjectPath: project.path,
    piPath: '/pi',
    projects: [project],
  };
  controller = createController(project, session, 'attachment');
  controller.generation = 2;
  controller.ready = true;
  controller.commands = [{ name: 'implement', source: 'extension' }];
  controller.attachments = [{ id: 'file', name: 'test.txt', size: 1, blob }];
});

afterEach(() => {
  state.workspace = null;
  state.controllers = [];
  state.ephemeralSessions = [];
  vi.useRealTimers();
});

async function firstPrompt(draft: string): Promise<void> {
  controller.phantom = true;
  controller.draft = draft;
  beginAttachmentSend(controller);
  await sendPhantomMessage(
    controller,
    draft.trim(),
    draft,
    draft.startsWith('/'),
  );
  expect(stageAttachments).not.toHaveBeenCalled();
  materializePendingSession(controller, 'one', '/project/one.jsonl');
}

describe('attachment delivery ownership', () => {
  it.each(['newer', 'older', ''])(
    'keeps rejected text independent of a newer attachment draft with caption %j',
    (caption) => {
      controller.draft = caption;
      const files = controller.attachments;
      restoreSubmittedDraft(controller, 'older');
      expect(controller.draft).toBe('older');
      expect(controller.attachments).toEqual([]);
      expect(controller.attachmentReviews).toEqual([
        { id: expect.any(String), draft: caption, files },
      ]);
      expect(controller.attachmentReviews[0]!.files[0]!.blob).toBe(blob);
      controller.draft = '';
      restoreAttachmentReview(controller, 0);
      expect(controller.draft).toBe(caption);
      expect(controller.attachments).toBe(files);
      expect(controller.attachmentReviews).toEqual([]);
    },
  );

  it('preserves existing text-only recovery behavior', () => {
    controller.attachments = [];
    controller.draft = 'newer';
    restoreSubmittedDraft(controller, 'older');
    expect(controller.draft).toBe('older\n\nnewer');
    expect(controller.attachmentReviews).toEqual([]);
  });
  it.each([
    ['/implement', `/implement ${suffix}`],
    ['/implement review this', `/implement review this\n\n${suffix}`],
    ['', suffix],
  ])(
    'stages a first prompt %j after adoption and waits for admission',
    async (draft, wire) => {
      await firstPrompt(draft);
      await dispatchPendingPrompt(controller);
      expect(stageAttachments).toHaveBeenCalledOnce();
      expect(vi.mocked(invoke).mock.calls.at(-1)?.[1]).toMatchObject({
        generation: 2,
        request: { type: 'prompt', message: wire },
      });
      expect(controller.messages).toHaveLength(draft ? 0 : 1);
      expect(controller.attachmentSend?.files[0]?.blob).toBe(blob);
      await handleRpc(controller, {
        type: 'response',
        command: 'prompt',
        id: controller.submittedPrompt!.requestId,
        success: true,
      });
      expect(controller.attachmentSend).toBeUndefined();
      expect(controller.attachments).toHaveLength(0);
      expect(controller.attachmentReviews).toHaveLength(0);
    },
  );

  it('preserves a file-only draft if initial model preparation fails', async () => {
    expect(canSubmitContent(controller)).toBe(true);
    await firstPrompt('');
    controller.pendingPrompt!.settingsRequestId = 'initial-model';
    expect(failPendingSetup(controller, false)).toBe(true);
    expect(stageAttachments).not.toHaveBeenCalled();
    expect(controller.attachments[0]?.blob).toBe(blob);
    expect(controller.attachmentSend).toBeUndefined();
  });

  it('keeps an uncertain send with its predecessor through replacement', async () => {
    await firstPrompt('Original');
    await dispatchPendingPrompt(controller);
    preserveReplacedAttachments(controller);
    controller.sessionId = 'next';
    const outgoing = state.controllers.find(
      (item) => item.sessionId === 'one',
    )!;
    expect(controller.attachmentReviews).toEqual([]);
    expect(controller.attachments).toEqual([]);
    expect(outgoing.attachmentReviews[0]?.uncertain).toBe(true);
    restoreAttachmentReview(outgoing, 0);
    expect(outgoing.draft).toBe('Original');
    expect(outgoing.attachments[0]?.blob).toBe(blob);
  });

  it('requires review rather than replay after an unanswered prompt', async () => {
    await firstPrompt('Original');
    await dispatchPendingPrompt(controller);
    const id = controller.submittedPrompt!.requestId;
    controller.draft = 'Newer';
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(controller.attachmentReviews[0]?.uncertain).toBe(true);
    await handleRpc(controller, {
      type: 'response',
      command: 'prompt',
      id,
      success: true,
    });
    expect(controller.draft).toBe('Newer');
    expect(controller.attachmentReviews[0]?.files[0]?.blob).toBe(blob);
    expect(stageAttachments).toHaveBeenCalledOnce();
  });

  it('keeps extension editor text separate from previously selected files', () => {
    controller.draft = 'Original';
    setEditorDraft(controller, 'Extension text');
    expect(controller.draft).toBe('Extension text');
    expect(controller.attachments).toEqual([]);
    expect(controller.attachmentReviews[0]?.draft).toBe('Original');
    expect(controller.attachmentReviews[0]?.files[0]?.blob).toBe(blob);
  });

  it('does not turn a stale follow-up into an ordinary prompt when streaming ends', async () => {
    controller.streaming = true;
    controller.queueSteeringMode = 'all';
    controller.queueFollowUpMode = 'one-at-a-time';
    vi.mocked(stageAttachments).mockImplementationOnce(async () => {
      controller.streaming = false;
      return suffix;
    });
    await submitQueuedMessage(controller, '', 'followUp');
    expect(stageAttachments).toHaveBeenCalledOnce();
    expect(invoke).not.toHaveBeenCalled();
    expect(controller.attachments[0]?.blob).toBe(blob);
    expect(controller.queueSubmissions).toEqual([]);
    expect(controller.attachmentRetry).toBe('followUp');
  });
});
