import { beforeEach, describe, expect, it, vi } from 'vitest';

import * as storage from '../../lib/attachment-store';
import type { AttachmentDraft } from '../../lib/attachments';
import { ensureController, state, type ProjectSummary } from '../state';

import { restoreAttachmentDrafts } from './attachment-recovery';

const savedSession = {
  id: 'saved',
  path: '/sessions/saved.jsonl',
  title: 'Saved',
  titleMarkdown: 'Saved',
  lastActive: 'now',
  lastUserMessageAt: 0,
  sortAt: 0,
  archived: false,
  selected: true,
};
let project: ProjectSummary;
const composer: AttachmentDraft = {
  id: 'draft',
  draft: 'Recovered text',
  files: [{ id: 'file', name: 'image.png', size: 3, blob: new Blob(['abc']) }],
};
function recovered(
  phantom = false,
): Awaited<ReturnType<storage.AttachmentDraftStore['restore']>>[number] {
  return {
    record: {
      id: 'owner',
      identity: {
        projectPath: project.path,
        connectionString: project.connectionString ?? '',
        workingDirectory: project.workingDirectory,
        sessionId: 'saved',
        sessionPath: savedSession.path,
        phantom,
      },
      composer: { id: 'draft', draft: 'Recovered text', files: [] },
      reviews: [],
    },
    composer: { ...composer, files: [...composer.files] },
    reviews: [],
  };
}
const restore = vi.fn<storage.AttachmentDraftStore['restore']>();
const adopt = vi.fn();

beforeEach(() => {
  vi.restoreAllMocks();
  restore.mockReset();
  adopt.mockReset();
  project = {
    path: 'remote-project',
    name: 'Project',
    workingDirectory: '/work',
    connectionString: 'ssh example',
    collapsed: false,
    selected: true,
    sessions: [{ ...savedSession }],
  };
  state.workspace = {
    activeProjectPath: project.path,
    piPath: '/pi',
    projects: [project],
  };
  state.controllers = [];
  state.ephemeralSessions = [];
  vi.spyOn(storage, 'enableAttachmentDraftStore').mockReturnValue({
    restore,
    adopt,
  } as unknown as storage.AttachmentDraftStore);
  vi.spyOn(storage, 'observeAttachmentDrafts').mockImplementation(
    () => undefined,
  );
});

describe('attachment recovery ownership', () => {
  it('restores into the exact saved session without sending', async () => {
    restore.mockResolvedValue([recovered()]);
    await restoreAttachmentDrafts(() => true);
    expect(state.controllers).toHaveLength(1);
    expect(state.controllers[0]).toMatchObject({
      sessionId: 'saved',
      draft: 'Recovered text',
      phantom: false,
    });
    expect(state.controllers[0]!.attachmentSend).toBeUndefined();
    expect(state.controllers[0]!.attachments[0]!.id).toBe('file');
    expect(adopt).toHaveBeenCalledWith(state.controllers[0], 'owner');
  });

  it('restores a phantom as an independent new phantom', async () => {
    restore.mockResolvedValue([recovered(true)]);
    await restoreAttachmentDrafts(() => true);
    expect(state.ephemeralSessions).toHaveLength(1);
    expect(state.controllers[0]!.phantom).toBe(true);
    expect(state.controllers[0]!.sessionId).not.toBe('saved');
    expect(state.controllers[0]!.attachments[0]!.blob).toBeDefined();
  });

  it('never binds a saved draft to a replacement conversation with the same id', async () => {
    project.sessions[0]!.path = '/sessions/replacement.jsonl';
    restore.mockResolvedValue([recovered()]);
    await restoreAttachmentDrafts(() => true);
    const controller = state.controllers[0]!;
    expect(controller.phantom).toBe(true);
    expect(controller.attachments).toEqual([]);
    expect(controller.draft).toBe('');
    expect(controller.attachmentReviews).toMatchObject([
      { draft: 'Recovered text', uncertain: true },
    ]);
  });

  it('does not restore into a different host or working directory', async () => {
    const host = recovered();
    host.record.identity.connectionString = 'ssh other';
    const directory = recovered();
    directory.record.identity.workingDirectory = '/elsewhere';
    restore.mockResolvedValue([host, directory]);
    await restoreAttachmentDrafts(() => true);
    expect(state.controllers).toEqual([]);
    expect(adopt).not.toHaveBeenCalled();
  });

  it('preserves newer text and places recovered work in manual review', async () => {
    const controller = ensureController(project, project.sessions[0]!);
    controller.draft = 'Newer text';
    restore.mockResolvedValue([recovered()]);
    await restoreAttachmentDrafts(() => true);
    expect(controller.draft).toBe('Newer text');
    expect(controller.attachments).toEqual([]);
    expect(controller.attachmentReviews).toMatchObject([
      { draft: 'Recovered text', files: [{ id: 'file' }] },
    ]);
  });

  it('drops late startup recovery after disposal', async () => {
    restore.mockResolvedValue([recovered()]);
    await restoreAttachmentDrafts(() => false);
    expect(state.controllers).toEqual([]);
    expect(storage.observeAttachmentDrafts).not.toHaveBeenCalled();
  });
});
