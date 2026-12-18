import { describe, expect, it, vi } from 'vitest';

import type { SessionController } from '../composables/state';

import {
  AttachmentDraftStore,
  flushAttachmentDrafts,
  installAttachmentDraftStorage,
  type AttachmentStorage,
  type DraftIdentity,
  type StoredAttachmentRecord,
} from './attachment-store';

const identity: DraftIdentity = {
  projectPath: '/project',
  connectionString: 'ssh example',
  workingDirectory: '/work',
  sessionId: 'saved',
  sessionPath: '/sessions/saved.jsonl',
  phantom: false,
};

function controller(): SessionController {
  return {
    draft: 'Original text',
    attachments: [
      {
        id: 'file',
        name: 'duplicate.png',
        size: 3,
        blob: new Blob([new Uint8Array([0, 1, 255])], { type: 'image/png' }),
        thumbnail: 'blob:preview',
        image: 'blob:full',
      },
    ],
    attachmentReviews: [],
    attachmentError: '',
  } as unknown as SessionController;
}

function memoryStorage(): AttachmentStorage & {
  records: Map<string, StoredAttachmentRecord>;
  content: Map<string, ArrayBuffer>;
} {
  const records = new Map<string, StoredAttachmentRecord>();
  const content = new Map<string, ArrayBuffer>();
  return {
    records,
    content,
    async read(): Promise<StoredAttachmentRecord[]> {
      return structuredClone([...records.values()]);
    },
    async bytes(key): Promise<ArrayBuffer | undefined> {
      return content.get(key);
    },
    async commit(id, record, bytes, superseded = []): Promise<void> {
      const previous = records.get(id);
      const keys = (value?: StoredAttachmentRecord): string[] =>
        value
          ? [
              value.composer,
              ...value.reviews,
              ...(value.send ? [value.send] : []),
            ]
              .flatMap((draft) => draft.files)
              .flatMap((file) => (file.blobKey ? [file.blobKey] : []))
          : [];
      for (const obsolete of superseded) {
        if (obsolete === id) continue;
        for (const key of keys(records.get(obsolete))) content.delete(key);
        records.delete(obsolete);
      }
      const next = keys(record);
      for (const key of keys(previous))
        if (!next.includes(key)) content.delete(key);
      for (const key of next)
        if (!content.has(key)) content.set(key, bytes.get(key)!);
      if (record) records.set(id, structuredClone(record));
      else records.delete(id);
    },
  };
}

describe('attachment draft storage', () => {
  it('recovers exact bytes, text, order and original ids without previews', async () => {
    const backend = memoryStorage();
    const store = new AttachmentDraftStore(backend);
    const source = controller();
    source.attachments.push({ ...source.attachments[0]!, id: 'second' });
    await store.save(source, identity);
    const [restored] = await new AttachmentDraftStore(backend).restore();
    expect(restored!.composer.draft).toBe('Original text');
    expect(restored!.composer.files.map((file) => file.id)).toEqual([
      'file',
      'second',
    ]);
    expect([
      ...new Uint8Array(await restored!.composer.files[0]!.blob!.arrayBuffer()),
    ]).toEqual([0, 1, 255]);
    expect(restored!.composer.files[0]).toMatchObject({
      name: 'duplicate.png',
      size: 3,
    });
    expect(restored!.composer.files[0]).not.toHaveProperty('pending');
    expect(JSON.stringify([...backend.records.values()])).not.toContain(
      'blob:preview',
    );
    expect(JSON.stringify([...backend.records.values()])).not.toContain(
      'blob:full',
    );
  });

  it('isolates interrupted sends for manual uncertain review alongside newer work', async () => {
    const store = new AttachmentDraftStore(memoryStorage());
    const source = controller();
    source.attachmentSend = {
      id: 'sending',
      draft: 'Older send',
      files: source.attachments,
      dispatched: true,
    };
    source.attachments = [];
    source.draft = 'New typing';
    await store.save(source, identity);
    const [restored] = await store.restore();
    expect(restored!.composer.draft).toBe('New typing');
    expect(restored!.reviews).toMatchObject([
      { id: 'sending', draft: 'Older send', uncertain: true },
    ]);
    expect(restored!.record.send).not.toHaveProperty('dispatched');
  });

  it('captures state before awaits and serializes newer edits after a slow blob read', async () => {
    const backend = memoryStorage();
    const store = new AttachmentDraftStore(backend);
    const source = controller();
    let release!: (buffer: ArrayBuffer) => void;
    const read = vi
      .spyOn(source.attachments[0]!.blob!, 'arrayBuffer')
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      );
    const first = store.save(source, identity);
    source.draft = 'New text';
    const second = store.save(source, identity);
    release(new Uint8Array([0, 1, 255]).buffer);
    await Promise.all([first, second]);
    expect((await store.restore())[0]!.composer.draft).toBe('New text');
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('does not reread blobs on keystrokes and clears bytes after acceptance or removal', async () => {
    const backend = memoryStorage();
    const store = new AttachmentDraftStore(backend);
    const source = controller();
    const read = vi.spyOn(source.attachments[0]!.blob!, 'arrayBuffer');
    await store.save(source, identity);
    source.draft = 'Edited';
    await store.save(source, identity);
    expect(read).toHaveBeenCalledTimes(1);
    source.attachments = [];
    await store.save(source, identity);
    expect(backend.records.size).toBe(0);
    expect(backend.content.size).toBe(0);
  });

  it('keeps reviews until explicit discard', async () => {
    const backend = memoryStorage();
    const store = new AttachmentDraftStore(backend);
    const source = controller();
    source.attachmentReviews = [
      {
        id: 'review',
        draft: source.draft,
        files: source.attachments,
        uncertain: true,
      },
    ];
    source.attachments = [];
    await store.save(source, identity);
    expect((await store.restore())[0]!.reviews[0]!.uncertain).toBe(true);
    source.attachmentReviews = [];
    await store.save(source, identity);
    expect(backend.records.size).toBe(0);
    expect(backend.content.size).toBe(0);
  });

  it('rebinds a phantom record atomically when its controller receives a saved identity', async () => {
    const backend = memoryStorage();
    const store = new AttachmentDraftStore(backend);
    const source = controller();
    await store.save(source, {
      ...identity,
      phantom: true,
      sessionPath: '',
      sessionId: 'phantom',
    });
    await store.save(source, identity);
    expect(backend.records.size).toBe(1);
    expect((await store.restore())[0]!.record.identity).toEqual(identity);
  });

  it('adopts a restored record without duplicating it', async () => {
    const backend = memoryStorage();
    const store = new AttachmentDraftStore(backend);
    await store.save(controller(), identity);
    const nextStore = new AttachmentDraftStore(backend);
    const [restored] = await nextStore.restore();
    const next = controller();
    nextStore.adopt(next, restored!.record.id);
    next.draft = 'Restored and edited';
    await nextStore.save(next, identity);
    expect(backend.records.size).toBe(1);
  });

  it('does not share blob ownership across controllers', async () => {
    const backend = memoryStorage();
    const store = new AttachmentDraftStore(backend);
    const first = controller();
    const second = controller();
    second.attachments = [...first.attachments];
    await store.save(first, identity);
    await store.save(second, { ...identity, sessionId: 'second' });
    first.attachments = [];
    await store.save(first, identity);
    expect((await store.restore())[0]!.composer.files[0]!.blob).toBeDefined();
  });

  it('never leaves an unavailable file pending', async () => {
    const backend = memoryStorage();
    const store = new AttachmentDraftStore(backend);
    const source = controller();
    source.attachments = [
      { id: 'pending', name: 'unfinished', size: 20, pending: true },
    ];
    await store.save(source, identity);
    const file = (await store.restore())[0]!.composer.files[0]!;
    expect(file.pending).toBeUndefined();
    expect(file.error).toContain('could not be recovered');
    expect(file.blob).toBeUndefined();
  });

  it('removes only the exact project and host, including records without live controllers', async () => {
    const backend = memoryStorage();
    const store = new AttachmentDraftStore(backend);
    await store.save(controller(), identity);
    await store.save(controller(), {
      ...identity,
      connectionString: 'other host',
    });
    await store.removeProject(
      identity.projectPath,
      identity.connectionString,
      identity.workingDirectory,
    );
    expect(backend.records.size).toBe(1);
    expect((await store.restore())[0]!.record.identity.connectionString).toBe(
      'other host',
    );
  });

  it('surfaces write failures without poisoning subsequent writes', async () => {
    const backend = memoryStorage();
    const commit = vi
      .spyOn(backend, 'commit')
      .mockRejectedValueOnce(new Error('private backend details'));
    const store = new AttachmentDraftStore(backend);
    const source = controller();
    await expect(store.save(source, identity)).rejects.toThrow();
    source.draft = 'Retry';
    await store.save(source, identity);
    expect(commit).toHaveBeenCalledTimes(2);
    expect((await store.restore())[0]!.composer.draft).toBe('Retry');
  });

  it('transfers adopted controller ownership without retaining duplicate records', async () => {
    const backend = memoryStorage();
    const store = new AttachmentDraftStore(backend);
    const source = controller();
    const target = controller();
    await store.save(source, identity);
    await store.save(target, identity);
    target.attachmentReviews.push({
      id: 'review',
      draft: source.draft,
      files: source.attachments,
    });
    await store.transfer(source, target);
    // Before the merged snapshot commits, both original snapshots remain recoverable.
    expect(backend.records.size).toBe(2);
    await store.save(target, identity);
    expect(backend.records.size).toBe(1);
    expect((await store.restore())[0]!.reviews).toHaveLength(1);
    target.attachments = [];
    target.attachmentReviews = [];
    await store.save(target, identity);
    expect(backend.content.size).toBe(0);
  });

  it('keeps a failed write visible to flush after reads and unrelated saves', async () => {
    const backend = memoryStorage();
    const store = new AttachmentDraftStore(backend);
    const source = controller();
    vi.spyOn(backend, 'commit').mockRejectedValueOnce(new Error('private'));
    await expect(store.save(source, identity)).rejects.toThrow(
      'Keep this window open',
    );
    await store.restore();
    await store.save(controller(), { ...identity, sessionId: 'unrelated' });
    await expect(store.flush()).rejects.toThrow('Keep this window open');
    source.draft = 'Retry with current work';
    await store.save(source, identity);
    await expect(store.flush()).resolves.toBeUndefined();
    expect(
      (await store.restore()).some(
        (entry) => entry.composer.draft === 'Retry with current work',
      ),
    ).toBe(true);
  });

  it('retires failed first writes only for the removed project', async () => {
    const backend = memoryStorage();
    const store = new AttachmentDraftStore(backend);
    vi.spyOn(backend, 'commit').mockRejectedValueOnce(new Error('private'));
    await expect(store.save(controller(), identity)).rejects.toThrow();
    expect(backend.records.size).toBe(0);
    const { projectPath, connectionString, workingDirectory } = identity;
    await store.removeProject(projectPath, connectionString, '/different');
    await expect(store.flush()).rejects.toThrow();
    await store.removeProject(projectPath, connectionString, workingDirectory);
    await expect(store.flush()).resolves.toBeUndefined();
  });

  it('allows a failed blob read to be retried without changing active work', async () => {
    const backend = memoryStorage();
    const store = new AttachmentDraftStore(backend);
    const source = controller();
    const read = vi
      .spyOn(source.attachments[0]!.blob!, 'arrayBuffer')
      .mockRejectedValueOnce(new Error('private'));
    await expect(store.save(source, identity)).rejects.toThrow();
    await expect(store.flush()).rejects.toThrow();
    expect(source.attachments).toHaveLength(1);
    await store.save(source, identity);
    await expect(store.flush()).resolves.toBeUndefined();
    expect(read).toHaveBeenCalledTimes(2);
    expect((await store.restore())[0]!.composer.files[0]!.blob).toBeDefined();
  });

  it('remembers a late failure even when an already queued unrelated write succeeds', async () => {
    const backend = memoryStorage();
    const store = new AttachmentDraftStore(backend);
    const source = controller();
    let fail!: (reason: Error) => void;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    vi.spyOn(backend, 'commit').mockImplementationOnce(() => {
      started();
      return new Promise<void>((_resolve, reject) => {
        fail = reject;
      });
    });
    const first = store.save(source, identity);
    const rejected = expect(first).rejects.toThrow('Keep this window open');
    await entered;
    const unrelated = store.save(controller(), {
      ...identity,
      sessionId: 'other',
    });
    fail(new Error('private'));
    await rejected;
    await unrelated;
    await expect(store.flush()).rejects.toThrow('Keep this window open');
    await store.save(source, identity);
    await expect(store.flush()).resolves.toBeUndefined();
  });

  it('rejects isolated shutdown until a failed background write is recovered', async () => {
    const backend = memoryStorage();
    const installed = installAttachmentDraftStorage(backend);
    const source = controller();
    try {
      vi.spyOn(backend, 'commit').mockRejectedValueOnce(new Error('private'));
      await expect(installed.store.save(source, identity)).rejects.toThrow();
      // A successful queued read must not turn shutdown into a false success.
      await installed.store.restore();
      await expect(installed.stop()).rejects.toThrow('Keep this window open');
      source.draft = 'Still editable';
      await installed.store.save(source, identity);
      await expect(installed.stop()).resolves.toBeUndefined();
      expect([...backend.records.values()][0]!.composer.draft).toBe(
        'Still editable',
      );
    } finally {
      vi.restoreAllMocks();
      await installed.store.save(source, identity);
      await installed.stop();
    }
  });

  it('preserves both snapshots after failed migration and commits a current retry', async () => {
    const backend = memoryStorage();
    const store = new AttachmentDraftStore(backend);
    const source = controller();
    const target = controller();
    await store.save(source, identity);
    target.draft = 'Target work';
    await store.save(target, identity);
    target.attachmentReviews.push({
      id: 'moved',
      draft: source.draft,
      files: source.attachments,
    });
    source.attachments = [];
    source.draft = '';
    await store.transfer(source, target);
    vi.spyOn(backend, 'commit').mockRejectedValueOnce(new Error('private'));
    await expect(store.save(target, identity)).rejects.toThrow();
    await store.save(source, identity);
    expect(backend.records.size).toBe(2);
    await expect(store.flush()).rejects.toThrow();
    expect(target.draft).toBe('Target work');
    expect(target.attachmentReviews).toHaveLength(1);
    target.draft = 'Edited while storage failed';
    await store.save(target, identity);
    await expect(store.flush()).resolves.toBeUndefined();
    expect(backend.records.size).toBe(1);
    expect((await store.restore())[0]!.composer.draft).toBe(
      'Edited while storage failed',
    );
    expect((await store.restore())[0]!.reviews).toHaveLength(1);
  });

  it('does not let a reused source delete recovery records inherited by its target', async () => {
    const backend = memoryStorage();
    const store = new AttachmentDraftStore(backend);
    const source = controller();
    const target = controller();
    await store.save(source, identity);
    const oldId = [...backend.records.keys()][0]!;
    store.adopt(source, 'synthetic-recovery');
    await store.transfer(source, target);
    vi.spyOn(backend, 'commit').mockRejectedValueOnce(new Error('private'));
    await expect(store.save(target, identity)).rejects.toThrow();
    source.draft = 'New session work';
    await store.save(source, { ...identity, sessionId: 'new-session' });
    expect(backend.records.has(oldId)).toBe(true);
    await expect(store.flush()).rejects.toThrow();
    await store.save(target, identity);
    expect(backend.records.has(oldId)).toBe(false);
    expect(
      (await store.restore()).map((entry) => entry.composer.draft).sort(),
    ).toEqual(['New session work', 'Original text']);
    await expect(store.flush()).resolves.toBeUndefined();
  });

  it('keeps same-controller transfer and same-record adoption idempotent', async () => {
    const backend = memoryStorage();
    const store = new AttachmentDraftStore(backend);
    const source = controller();
    await store.save(source, identity);
    const id = [...backend.records.keys()][0]!;
    store.adopt(source, id);
    await store.transfer(source, source);
    source.draft = 'Current';
    await store.save(source, identity);
    expect([...backend.records.keys()]).toEqual([id]);
    expect((await store.restore())[0]!.composer.draft).toBe('Current');
    expect(backend.content.size).toBe(1);
  });

  it('revokes stale owners when recovery maps an existing record to another controller', async () => {
    const backend = memoryStorage();
    const store = new AttachmentDraftStore(backend);
    const source = controller();
    const target = controller();
    await store.save(source, identity);
    const id = [...backend.records.keys()][0]!;
    source.attachments = [];
    const staleDeletion = store.save(source, identity);
    store.adopt(target, id);
    target.draft = 'Recovered active work';
    await staleDeletion;
    expect(backend.records.has(id)).toBe(true);
    await store.save(target, identity);
    await store.save(source, identity);
    expect(backend.records.size).toBe(1);
    expect((await store.restore())[0]!.composer.draft).toBe(
      'Recovered active work',
    );
  });

  it('never deletes a superseded record that recovery has mapped to an active owner', async () => {
    const backend = memoryStorage();
    const store = new AttachmentDraftStore(backend);
    const source = controller();
    const recovered = controller();
    await store.save(source, identity);
    const id = [...backend.records.keys()][0]!;
    store.adopt(source, 'synthetic-recovery');
    store.adopt(recovered, id);
    await store.save(source, identity);
    recovered.draft = 'Recovered separately';
    await store.save(recovered, identity);
    expect(backend.records.size).toBe(2);
    expect(
      (await store.restore()).find((entry) => entry.record.id === id)!.composer
        .draft,
    ).toBe('Recovered separately');
  });

  it('rejects truncated recovered bytes rather than silently sending them', async () => {
    const backend = memoryStorage();
    const store = new AttachmentDraftStore(backend);
    await store.save(controller(), identity);
    const key = [...backend.content.keys()][0]!;
    backend.content.set(key, new ArrayBuffer(1));
    const file = (await store.restore())[0]!.composer.files[0]!;
    expect(file.blob).toBeUndefined();
    expect(file.error).toContain('could not be recovered');
  });

  it('does nothing on flush when durable storage is disabled in tests', async () => {
    await expect(flushAttachmentDrafts(controller())).resolves.toBeUndefined();
  });
});
