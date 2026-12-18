import { isTauri } from '@tauri-apps/api/core';
import { watch, type WatchStopHandle } from 'vue';

import type { ProjectSummary, SessionController } from '../composables/state';

import type { Attachment, AttachmentDraft } from './attachments';

interface DraftIdentity {
  projectPath: string;
  connectionString: string;
  workingDirectory: string;
  sessionId: string;
  sessionPath: string;
  phantom: boolean;
}

interface StoredFile {
  id: string;
  name: string;
  size: number;
  type: string;
  blobKey?: string;
  error?: string;
}

interface StoredDraft {
  id: string;
  draft: string;
  files: StoredFile[];
  uncertain?: boolean;
}

interface StoredAttachmentRecord {
  id: string;
  identity: DraftIdentity;
  composer: StoredDraft;
  reviews: StoredDraft[];
  send?: StoredDraft;
}

interface AttachmentStorage {
  read(): Promise<StoredAttachmentRecord[]>;
  bytes(key: string): Promise<ArrayBuffer | undefined>;
  commit(
    id: string,
    record: StoredAttachmentRecord | undefined,
    bytes: Map<string, ArrayBuffer>,
    superseded?: string[],
  ): Promise<void>;
}

const storageError =
  'Attachments could not be saved for restart recovery. Keep this window open and try again.';

function fileKeys(record?: StoredAttachmentRecord): Set<string> {
  return new Set(
    record
      ? [
          record.composer,
          ...record.reviews,
          ...(record.send ? [record.send] : []),
        ]
          .flatMap((draft) => draft.files)
          .flatMap((file) => (file.blobKey ? [file.blobKey] : []))
      : [],
  );
}

function request<T>(operation: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    operation.onsuccess = (): void => resolve(operation.result);
    operation.onerror = (): void => reject(new Error(storageError));
  });
}

function completed(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = (): void => resolve();
    transaction.onerror = transaction.onabort = (): void =>
      reject(new Error(storageError));
  });
}

function indexedDbStorage(): AttachmentStorage {
  let database: Promise<IDBDatabase> | undefined;
  function open(): Promise<IDBDatabase> {
    database ??= new Promise((resolve, reject) => {
      const operation = indexedDB.open('tau-attachment-drafts-v1', 1);
      operation.onupgradeneeded = (): void => {
        operation.result.createObjectStore('drafts', { keyPath: 'id' });
        operation.result.createObjectStore('bytes');
      };
      operation.onsuccess = (): void => {
        operation.result.onversionchange = (): void => operation.result.close();
        resolve(operation.result);
      };
      operation.onerror = operation.onblocked = (): void =>
        reject(new Error(storageError));
    });
    return database;
  }
  return {
    async read(): Promise<StoredAttachmentRecord[]> {
      const db = await open();
      return request(db.transaction('drafts').objectStore('drafts').getAll());
    },
    async bytes(key): Promise<ArrayBuffer | undefined> {
      const db = await open();
      return request(db.transaction('bytes').objectStore('bytes').get(key));
    },
    async commit(id, record, bytes, superseded = []): Promise<void> {
      const db = await open();
      const transaction = db.transaction(['drafts', 'bytes'], 'readwrite');
      const done = completed(transaction);
      const drafts = transaction.objectStore('drafts');
      const blobs = transaction.objectStore('bytes');
      for (const obsoleteId of superseded) {
        if (obsoleteId === id) continue;
        const obsolete = drafts.get(obsoleteId) as IDBRequest<
          StoredAttachmentRecord | undefined
        >;
        obsolete.onsuccess = (): void => {
          for (const key of fileKeys(obsolete.result)) blobs.delete(key);
          drafts.delete(obsoleteId);
        };
      }
      const previous = drafts.get(id) as IDBRequest<
        StoredAttachmentRecord | undefined
      >;
      previous.onsuccess = (): void => {
        const oldKeys = fileKeys(previous.result);
        const nextKeys = fileKeys(record);
        for (const key of oldKeys) if (!nextKeys.has(key)) blobs.delete(key);
        for (const key of nextKeys) {
          if (!oldKeys.has(key)) blobs.put(bytes.get(key), key);
        }
        if (record) drafts.put(record);
        else drafts.delete(id);
      };
      await done;
    },
  };
}

class AttachmentDraftStore {
  private tail: Promise<void> = Promise.resolve();
  private owners = new WeakMap<SessionController, string>();
  private holders = new Map<string, WeakRef<SessionController>>();
  private failedWrites = new Map<string, DraftIdentity>();
  private superseded = new WeakMap<SessionController, Set<string>>();
  private blobs = new WeakMap<
    Blob,
    { key: string; bytes: Promise<ArrayBuffer> }
  >();

  private readonly storage: AttachmentStorage;

  constructor(storage: AttachmentStorage) {
    this.storage = storage;
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.tail.catch(() => undefined).then(operation);
    this.tail = next.then(() => undefined);
    // A failed background write must not become an unhandled rejection.
    void this.tail.catch(() => undefined);
    return next;
  }

  save(controller: SessionController, identity: DraftIdentity): Promise<void> {
    let id = this.owners.get(controller);
    if (
      !id &&
      !controller.attachments?.length &&
      !controller.attachmentReviews?.length &&
      !controller.attachmentSend
    )
      return Promise.resolve();
    if (!id) {
      id = crypto.randomUUID();
      this.owners.set(controller, id);
      this.holders.set(id, new WeakRef(controller));
    }
    const superseded = [...(this.superseded.get(controller) ?? [])];
    const buffers = new Map<string, Promise<ArrayBuffer>>();
    const capture = (draft: AttachmentDraft): StoredDraft => ({
      id: draft.id,
      draft: draft.draft,
      uncertain: draft.uncertain,
      files: draft.files.map((file) => {
        let blobKey: string | undefined;
        if (file.blob) {
          let blob = this.blobs.get(file.blob);
          if (!blob) {
            const source = file.blob;
            blob = { key: crypto.randomUUID(), bytes: source.arrayBuffer() };
            void blob.bytes.catch(() => this.blobs.delete(source));
            this.blobs.set(source, blob);
          }
          blobKey = `${id}:${blob.key}`;
          buffers.set(blobKey, blob.bytes);
        }
        return {
          id: file.id,
          name: file.name,
          size: file.size,
          type: file.blob?.type ?? '',
          blobKey,
          error: file.error,
        };
      }),
    });
    const record: StoredAttachmentRecord = {
      id,
      identity: { ...identity },
      composer: capture({
        id,
        draft: controller.draft,
        files: controller.attachments ?? [],
      }),
      reviews: (controller.attachmentReviews ?? []).map(capture),
      send: controller.attachmentSend
        ? capture(controller.attachmentSend)
        : undefined,
    };
    const hasFiles =
      record.composer.files.length || record.reviews.length || record.send;
    return this.enqueue(async () => {
      // Ownership can change while a captured snapshot waits behind another write.
      const current = (): boolean =>
        this.owners.get(controller) === record.id &&
        this.holders.get(record.id)?.deref() === controller;
      if (!current()) return;
      try {
        const bytes = new Map<string, ArrayBuffer>();
        for (const [key, buffer] of buffers) bytes.set(key, await buffer);
        if (!current()) return;
        const obsoleteIds = superseded.filter((obsolete) => {
          const holder = this.holders.get(obsolete)?.deref();
          return !holder || this.owners.get(holder) !== obsolete;
        });
        await this.storage.commit(
          record.id,
          hasFiles ? record : undefined,
          bytes,
          obsoleteIds,
        );
        this.failedWrites.delete(record.id);
        for (const obsolete of obsoleteIds) {
          this.failedWrites.delete(obsolete);
          this.holders.delete(obsolete);
          this.superseded.get(controller)?.delete(obsolete);
        }
      } catch {
        this.failedWrites.set(record.id, record.identity);
        throw new Error(storageError);
      }
    });
  }

  async flush(): Promise<void> {
    await this.tail;
    // A successful read or unrelated write must not hide an unsaved draft.
    if (this.failedWrites.size) throw new Error(storageError);
  }

  async restore(): Promise<
    {
      record: StoredAttachmentRecord;
      composer: AttachmentDraft;
      reviews: AttachmentDraft[];
    }[]
  > {
    return this.enqueue(async () => {
      const records = await this.storage.read();
      return Promise.all(
        records.map(async (record) => {
          const hydrate = async (
            draft: StoredDraft,
          ): Promise<AttachmentDraft> => ({
            id: draft.id,
            draft: draft.draft,
            uncertain: draft.uncertain,
            files: await Promise.all(
              draft.files.map(async (file): Promise<Attachment> => {
                const bytes = file.blobKey
                  ? await this.storage.bytes(file.blobKey)
                  : undefined;
                const valid =
                  bytes instanceof ArrayBuffer &&
                  bytes.byteLength === file.size;
                return {
                  id: file.id,
                  name: file.name,
                  size: file.size,
                  blob: valid
                    ? new Blob([bytes], { type: file.type })
                    : undefined,
                  error:
                    file.error ??
                    (valid
                      ? undefined
                      : 'This file could not be recovered. Remove it and attach it again.'),
                };
              }),
            ),
          });
          const reviews = await Promise.all(record.reviews.map(hydrate));
          if (record.send)
            reviews.push({ ...(await hydrate(record.send)), uncertain: true });
          return { record, composer: await hydrate(record.composer), reviews };
        }),
      );
    });
  }

  adopt(controller: SessionController, id: string): void {
    const candidate = this.holders.get(id)?.deref();
    const holder =
      candidate && this.owners.get(candidate) === id ? candidate : undefined;
    const obsolete = new Set([
      ...(this.superseded.get(controller) ?? []),
      ...(holder ? (this.superseded.get(holder) ?? []) : []),
    ]);
    if (holder && holder !== controller) {
      this.owners.delete(holder);
      this.superseded.delete(holder);
    }
    const previous = this.owners.get(controller);
    if (previous && previous !== id) obsolete.add(previous);
    obsolete.delete(id);
    this.superseded.set(controller, obsolete);
    this.owners.set(controller, id);
    this.holders.set(id, new WeakRef(controller));
  }

  transfer(
    source: SessionController,
    target: SessionController,
  ): Promise<void> {
    const sourceId = this.owners.get(source);
    const targetId = this.owners.get(target);
    if (!sourceId || source === target) return Promise.resolve();
    this.owners.set(target, sourceId);
    this.holders.set(sourceId, new WeakRef(target));
    this.owners.delete(source);
    const obsolete = new Set([
      ...(this.superseded.get(source) ?? []),
      ...(this.superseded.get(target) ?? []),
    ]);
    if (targetId && targetId !== sourceId) obsolete.add(targetId);
    obsolete.delete(sourceId);
    this.superseded.set(target, obsolete);
    // The source may be reused for a new session; it must not delete the
    // destination's recovery records when its next draft is saved.
    this.superseded.delete(source);
    return Promise.resolve();
  }

  removeProject(
    projectPath: string,
    connectionString: string,
    workingDirectory: string,
  ): Promise<void> {
    return this.enqueue(async () => {
      const matches = (identity: DraftIdentity): boolean =>
        identity.projectPath === projectPath &&
        identity.connectionString === connectionString &&
        identity.workingDirectory === workingDirectory;
      for (const record of await this.storage.read()) {
        if (matches(record.identity))
          await this.storage.commit(record.id, undefined, new Map());
      }
      // The first write may have failed before there was a record to delete.
      for (const [id, identity] of this.failedWrites) {
        if (matches(identity)) this.failedWrites.delete(id);
      }
    });
  }
}

let activeStore: AttachmentDraftStore | undefined;
let stopWatching: WatchStopHandle | undefined;
let identityFor:
  | ((controller: SessionController) => DraftIdentity | undefined)
  | undefined;
let observedControllers: (() => SessionController[]) | undefined;

function installAttachmentDraftStorage(storage: AttachmentStorage): {
  store: AttachmentDraftStore;
  stop: () => Promise<void>;
} {
  if (activeStore || stopWatching || observedControllers)
    throw new Error('Attachment draft storage is already active.');
  const store = new AttachmentDraftStore(storage);
  activeStore = store;
  return {
    store,
    async stop(): Promise<void> {
      if (activeStore !== store) return;
      stopWatching?.();
      stopWatching = undefined;
      const writes = await Promise.allSettled(
        (observedControllers?.() ?? []).map(flushAttachmentDrafts),
      );
      await store.flush();
      if (writes.some((result) => result.status === 'rejected'))
        throw new Error(storageError);
      if (activeStore === store) {
        activeStore = undefined;
        observedControllers = undefined;
        identityFor = undefined;
      }
    },
  };
}

function enableAttachmentDraftStore(): AttachmentDraftStore | undefined {
  // Browser fixtures and disposable native development must never reuse drafts.
  if (!import.meta.env?.DEV && isTauri() && typeof indexedDB !== 'undefined') {
    activeStore ??= new AttachmentDraftStore(indexedDbStorage());
  }
  return activeStore;
}

function observeAttachmentDrafts(
  controllers: () => SessionController[],
  identity: (controller: SessionController) => DraftIdentity | undefined,
): void {
  stopWatching?.();
  identityFor = identity;
  observedControllers = controllers;
  if (!activeStore) return;
  stopWatching = watch(
    () =>
      controllers()
        .filter((controller) => !controller.disposed)
        .map((controller) => ({
          controller,
          identity: identity(controller),
          draft:
            controller.attachments.length ||
            controller.attachmentSend ||
            controller.attachmentReviews.length
              ? controller.draft
              : '',
          files: (controller.attachments ?? []).map(fileState),
          reviews: (controller.attachmentReviews ?? []).map(draftState),
          send: controller.attachmentSend
            ? draftState(controller.attachmentSend)
            : undefined,
        })),
    (current, previous) => {
      for (const entry of current) {
        const old = previous?.find(
          (item) => item.controller === entry.controller,
        );
        // Blob identity is compared separately; previews never participate.
        if (
          old &&
          JSON.stringify(withoutBlobs(entry)) ===
            JSON.stringify(withoutBlobs(old)) &&
          blobsOf(entry).length === blobsOf(old).length &&
          blobsOf(entry).every((blob, index) => blob === blobsOf(old)[index])
        )
          continue;
        if (entry.identity)
          void activeStore?.save(entry.controller, entry.identity).catch(() => {
            if (!entry.controller.disposed)
              entry.controller.attachmentError = storageError;
          });
      }
    },
    { immediate: true },
  );
}

function fileState(
  file: Attachment,
): Pick<Attachment, 'id' | 'name' | 'size' | 'blob' | 'error' | 'pending'> {
  return {
    id: file.id,
    name: file.name,
    size: file.size,
    blob: file.blob,
    error: file.error,
    pending: file.pending,
  };
}
function draftState(draft: AttachmentDraft): AttachmentDraft {
  return {
    id: draft.id,
    draft: draft.draft,
    files: draft.files.map(fileState),
    uncertain: draft.uncertain,
    dispatched: draft.dispatched,
  };
}
type ObservedEntry = {
  controller: SessionController;
  identity: DraftIdentity | undefined;
  draft: string;
  files: Attachment[];
  reviews: AttachmentDraft[];
  send: AttachmentDraft | undefined;
};
function withoutBlobs(entry: ObservedEntry): unknown {
  return { ...entry, controller: undefined };
}
function blobsOf(entry: ObservedEntry): (Blob | undefined)[] {
  return [
    ...entry.files,
    ...entry.reviews.flatMap((draft) => draft.files),
    ...(entry.send?.files ?? []),
  ].map((file) => file.blob);
}

async function flushAttachmentDrafts(
  controller: SessionController,
): Promise<void> {
  const identity = identityFor?.(controller);
  if (!activeStore || !identity) return;
  try {
    await activeStore.save(controller, identity);
  } catch {
    controller.attachmentError = storageError;
    throw new Error(storageError);
  }
}

async function removeProjectAttachmentDrafts(
  project: ProjectSummary,
): Promise<void> {
  await activeStore?.removeProject(
    project.path,
    project.connectionString ?? '',
    project.workingDirectory,
  );
}

async function adoptAttachmentDraftStorage(
  source: SessionController,
  target: SessionController,
): Promise<void> {
  await activeStore?.transfer(source, target);
  await flushAttachmentDrafts(target);
}

function stopAttachmentDraftObservation(): void {
  stopWatching?.();
  stopWatching = undefined;
  for (const controller of observedControllers?.() ?? []) {
    if (!controller.disposed)
      void flushAttachmentDrafts(controller).catch(() => undefined);
  }
  observedControllers = undefined;
}

export {
  AttachmentDraftStore,
  enableAttachmentDraftStore,
  installAttachmentDraftStorage,
  observeAttachmentDrafts,
  flushAttachmentDrafts,
  stopAttachmentDraftObservation,
  removeProjectAttachmentDrafts,
  adoptAttachmentDraftStorage,
};
export type { AttachmentStorage, DraftIdentity, StoredAttachmentRecord };
