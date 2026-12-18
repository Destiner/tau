import { constants, type Stats } from 'node:fs';
import {
  lstat,
  open,
  realpath,
  rename,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';

import {
  installAttachmentDraftStorage,
  type AttachmentStorage,
  type DraftIdentity,
  type StoredAttachmentRecord,
} from '../src/lib/attachment-store';
import { invoke } from '../src/lib/native-transport';

const failure =
  'Attachment recovery is blocked. Keep this window open and retain the recovery file for review.';
const fileName = 'gpui-attachment-drafts-v1.json';
const maxSerializedBytes = 48 * 1024 ** 2;
const maxRawBytes = 32 * 1024 ** 2;
const maxFileBytes = 16 * 1024 ** 2;
const maxText = 1024 ** 2;
const maxRecords = 128;
// Legacy checkpoints admitted 128 reviews, a send and a file-bearing composer.
// Budget all three together so promotion on recovery never needs another slot.
const maxRecoveryDrafts = 130;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const openProfiles = new Set<string>();

interface Snapshot {
  records: StoredAttachmentRecord[];
  bytes: Map<string, ArrayBuffer>;
}

function blocked(): never {
  throw new Error(failure);
}
function object(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}
function fields(value: Record<string, unknown>, names: string[]): void {
  if (Object.keys(value).some((name) => !names.includes(name))) blocked();
}
function text(value: unknown, limit: number, empty = true): value is string {
  return (
    typeof value === 'string' &&
    value.length <= limit &&
    (empty || value.length > 0)
  );
}
function identifier(value: unknown, empty = false): value is string {
  return text(value, 16384, empty) && !/\p{Cc}/u.test(value);
}
function sameProject(a: DraftIdentity, b: DraftIdentity): boolean {
  return (
    a.projectPath === b.projectPath &&
    a.connectionString === b.connectionString &&
    a.workingDirectory === b.workingDirectory
  );
}

// Validate the entire checkpoint before exposing even one entry or replacing it.
function validate(
  records: unknown,
  bytes: Map<string, ArrayBuffer>,
): asserts records is StoredAttachmentRecord[] {
  if (!Array.isArray(records) || records.length > maxRecords) blocked();
  const owners = new Set<string>();
  const references = new Set<string>();
  let total = 0;
  let characters = 0;
  for (const record of records) {
    if (!object(record)) blocked();
    fields(record, ['id', 'identity', 'composer', 'reviews', 'send']);
    if (
      typeof record.id !== 'string' ||
      !uuid.test(record.id) ||
      owners.has(record.id)
    )
      blocked();
    owners.add(record.id);
    const identity = record.identity;
    if (!object(identity)) blocked();
    fields(identity, [
      'projectPath',
      'connectionString',
      'workingDirectory',
      'sessionId',
      'sessionPath',
      'phantom',
    ]);
    if (
      !identifier(identity.projectPath) ||
      !identifier(identity.connectionString, true) ||
      !identifier(identity.workingDirectory) ||
      !identifier(identity.sessionId) ||
      !identifier(identity.sessionPath, true) ||
      typeof identity.phantom !== 'boolean' ||
      (identity.phantom && identity.sessionPath !== '')
    )
      blocked();
    if (
      !object(record.composer) ||
      record.composer.id !== record.id ||
      !Array.isArray(record.reviews) ||
      record.reviews.length +
        (record.send === undefined ? 0 : 1) +
        (Array.isArray(record.composer.files) && record.composer.files.length
          ? 1
          : 0) >
        maxRecoveryDrafts
    )
      blocked();
    const draftIds = new Set<string>();
    for (const draft of [
      record.composer,
      ...record.reviews,
      ...(record.send === undefined ? [] : [record.send]),
    ]) {
      if (!object(draft)) blocked();
      fields(draft, ['id', 'draft', 'files', 'uncertain']);
      if (
        !identifier(draft.id) ||
        draftIds.has(draft.id) ||
        !text(draft.draft, maxText) ||
        (draft.uncertain !== undefined &&
          typeof draft.uncertain !== 'boolean') ||
        !Array.isArray(draft.files) ||
        draft.files.length > 8
      )
        blocked();
      draftIds.add(draft.id);
      characters += draft.draft.length;
      if (characters > 4 * maxText) blocked();
      const fileIds = new Set<string>();
      let draftBytes = 0;
      for (const file of draft.files) {
        if (!object(file)) blocked();
        fields(file, ['id', 'name', 'size', 'type', 'blobKey', 'error']);
        if (
          !identifier(file.id) ||
          fileIds.has(file.id) ||
          !text(file.name, 4096, false) ||
          !text(file.type, 256) ||
          typeof file.size !== 'number' ||
          !Number.isSafeInteger(file.size) ||
          file.size < 0 ||
          file.size > maxFileBytes ||
          (file.error !== undefined && !text(file.error, 4096))
        )
          blocked();
        fileIds.add(file.id);
        characters +=
          file.name.length +
          file.type.length +
          (typeof file.error === 'string' ? file.error.length : 0);
        if (characters > 4 * maxText) blocked();
        draftBytes += file.size;
        if (draftBytes > maxRawBytes) blocked();
        if (file.blobKey !== undefined) {
          if (
            typeof file.blobKey !== 'string' ||
            !file.blobKey.startsWith(`${record.id}:`) ||
            !uuid.test(file.blobKey.slice(record.id.length + 1))
          )
            blocked();
          const buffer = bytes.get(file.blobKey);
          if (
            !(buffer instanceof ArrayBuffer) ||
            buffer.byteLength !== file.size
          )
            blocked();
          if (!references.has(file.blobKey)) total += buffer.byteLength;
          references.add(file.blobKey);
        }
      }
    }
  }
  if (
    total > maxRawBytes ||
    references.size > 4096 ||
    bytes.size !== references.size ||
    [...bytes.keys()].some((key) => !references.has(key))
  )
    blocked();
}

function keys(record: StoredAttachmentRecord): string[] {
  return [
    record.composer,
    ...record.reviews,
    ...(record.send ? [record.send] : []),
  ].flatMap((draft) =>
    draft.files.flatMap((file) => (file.blobKey ? [file.blobKey] : [])),
  );
}
function sameFile(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}
function privateOwner(stat: Stats, directory: boolean): void {
  if (
    process.getuid === undefined ||
    stat.uid !== process.getuid() ||
    (stat.mode & (directory ? 0o022 : 0o077)) !== 0
  )
    blocked();
}
function missing(error: unknown): boolean {
  return object(error) && error.code === 'ENOENT';
}

class GpuiAttachmentStorage implements AttachmentStorage {
  private tail: Promise<void> = Promise.resolve();
  private cache: Snapshot | undefined;
  private closed = false;
  private closing = false;

  private readonly root: string;
  private readonly directories: {
    path: string;
    stat: Stats;
    handle: FileHandle;
  }[];

  private nativeScope = '';
  private nativeRevision = '';
  private readonly native: boolean;

  private constructor(
    root: string,
    directories: GpuiAttachmentStorage['directories'],
    native = false,
  ) {
    this.native = native;
    this.root = root;
    this.directories = directories;
  }

  static async openApp(): Promise<GpuiAttachmentStorage> {
    if (process.env.TAU_GPUI_RUNTIME !== 'app') blocked();
    const storage = new GpuiAttachmentStorage('', [], true);
    try {
      await storage.load();
      return storage;
    } catch {
      blocked();
    }
  }

  static async open(): Promise<GpuiAttachmentStorage> {
    const root = process.env.TAU_GPUI_TEST_ROOT;
    if (
      process.platform !== 'linux' ||
      process.env.TAU_GPUI_RUNTIME !== 'isolated' ||
      !root ||
      !isAbsolute(root) ||
      !basename(root).startsWith('tau-gpui-real-pi-')
    )
      blocked();
    if (openProfiles.has(root)) blocked();
    openProfiles.add(root);
    const directories: { path: string; stat: Stats; handle: FileHandle }[] = [];
    try {
      // Never create, chmod or discover a profile. Native initialization and its
      // single workspace lease must precede this explicitly opted-in adapter.
      for (const path of [
        root,
        join(root, 'workspace'),
        join(root, 'workspace', 'tau'),
      ]) {
        const stat = await lstat(path);
        if (
          !stat.isDirectory() ||
          stat.isSymbolicLink() ||
          (await realpath(path)) !== path
        )
          blocked();
        privateOwner(stat, true);
        if (path !== join(root, 'workspace') && (stat.mode & 0o077) !== 0)
          blocked();
        const handle = await open(
          path,
          constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
        );
        directories.push({ path, stat, handle });
        if (!sameFile(stat, await handle.stat())) blocked();
      }
      const storage = new GpuiAttachmentStorage(root, directories);
      await storage.load();
      return storage;
    } catch {
      await Promise.allSettled(directories.map(({ handle }) => handle.close()));
      openProfiles.delete(root);
      blocked();
    }
  }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closing || this.closed) return Promise.reject(new Error(failure));
    const next = this.tail
      .catch(() => undefined)
      .then(async () => {
        if (this.closed) blocked();
        try {
          return await operation();
        } catch {
          blocked();
        }
      });
    this.tail = next.then(() => undefined);
    void this.tail.catch(() => undefined);
    return next;
  }

  private async checkDirectories(): Promise<void> {
    if (this.native) return;
    for (const { path, stat, handle } of this.directories) {
      const current = await lstat(path);
      if (
        !current.isDirectory() ||
        current.isSymbolicLink() ||
        !sameFile(stat, current) ||
        !sameFile(stat, await handle.stat()) ||
        (await realpath(path)) !== path
      )
        blocked();
      privateOwner(current, true);
      if (path !== join(this.root, 'workspace') && (current.mode & 0o077) !== 0)
        blocked();
    }
  }

  private filePath(name: string): string {
    // Linux's directory descriptor anchors every read/write/rename even if a
    // path is swapped concurrently. Other platforms fail closed for now.
    if (process.platform !== 'linux') blocked();
    return `/proc/self/fd/${this.directories[this.directories.length - 1]!.handle.fd}/${name}`;
  }

  private async load(): Promise<Snapshot> {
    if (this.native) {
      let offset = 0;
      let size: number | undefined;
      let revision: string | undefined;
      let scope: string | undefined;
      const chunks: Buffer[] = [];
      do {
        const reply = await invoke<unknown>('gpui_attachment_store', {
          op: 'read',
          offset,
          ...(revision === undefined ? {} : { revision }),
        });
        if (
          !object(reply) ||
          typeof reply.scope !== 'string' ||
          typeof reply.revision !== 'string' ||
          typeof reply.size !== 'number' ||
          !Number.isSafeInteger(reply.size) ||
          reply.size < 0 ||
          reply.size > maxSerializedBytes ||
          typeof reply.data !== 'string' ||
          reply.data.length > Math.ceil(1024 ** 2 / 3) * 4
        )
          blocked();
        if (
          size !== undefined &&
          (size !== reply.size ||
            scope !== reply.scope ||
            revision !== reply.revision)
        )
          blocked();
        size = reply.size;
        revision = reply.revision;
        scope = reply.scope;
        const chunk = Buffer.from(reply.data, 'base64');
        if (
          chunk.toString('base64') !== reply.data ||
          chunk.length > 1024 ** 2 ||
          offset + chunk.length > size ||
          (!chunk.length && offset < size)
        )
          blocked();
        chunks.push(chunk);
        offset += chunk.length;
      } while (offset < size);
      this.nativeScope = scope;
      this.nativeRevision = revision;
      if (!size) {
        // Only an absent file is an empty store; a truncated checkpoint is corruption.
        if (revision !== '') blocked();
        return { records: [], bytes: new Map() };
      }
      return this.decode(Buffer.concat(chunks, size), scope);
    }
    await this.checkDirectories();
    const path = this.filePath(fileName);
    let stat: Stats;
    try {
      stat = await lstat(path);
    } catch (error) {
      if (missing(error)) return { records: [], bytes: new Map() };
      blocked();
    }
    privateOwner(stat, false);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.nlink !== 1 ||
      stat.size > maxSerializedBytes
    )
      blocked();
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if (!sameFile(stat, await handle.stat())) blocked();
      const buffer = Buffer.alloc(stat.size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const result = await handle.read(
          buffer,
          offset,
          buffer.length - offset,
          offset,
        );
        if (result.bytesRead === 0) break;
        offset += result.bytesRead;
      }
      if (offset !== stat.size || (await handle.stat()).size !== stat.size)
        blocked();
      const scope = this.directories[this.directories.length - 1]!.stat;
      const snapshot = this.decode(
        buffer.subarray(0, offset),
        JSON.stringify([this.root, scope.dev, scope.ino]),
      );
      await this.checkDirectories();
      return snapshot;
    } finally {
      await handle.close();
    }
  }

  private decode(buffer: Buffer, scope: string): Snapshot {
    const raw: unknown = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(buffer),
    );
    if (!object(raw)) blocked();
    fields(raw, ['version', 'scope', 'records', 'bytes']);
    if (
      raw.version !== 1 ||
      raw.scope !== scope ||
      !Array.isArray(raw.bytes) ||
      raw.bytes.length > 4096
    )
      blocked();
    const bytes = new Map<string, ArrayBuffer>();
    let total = 0;
    for (const entry of raw.bytes) {
      if (
        !Array.isArray(entry) ||
        entry.length !== 2 ||
        typeof entry[0] !== 'string' ||
        typeof entry[1] !== 'string' ||
        bytes.has(entry[0]) ||
        entry[1].length > Math.ceil(maxFileBytes / 3) * 4
      )
        blocked();
      const decoded = Buffer.from(entry[1], 'base64');
      if (decoded.toString('base64') !== entry[1]) blocked();
      total += decoded.byteLength;
      if (total > maxRawBytes) blocked();
      bytes.set(entry[0], Uint8Array.from(decoded).buffer);
    }
    validate(raw.records, bytes);
    return { records: raw.records, bytes };
  }

  private async writeNative(serialized: Buffer): Promise<void> {
    const revision = this.nativeRevision;
    const reply = await invoke<unknown>('gpui_attachment_store', {
      op: 'begin',
    });
    if (
      !object(reply) ||
      typeof reply.token !== 'string' ||
      !uuid.test(reply.token)
    )
      blocked();
    const token = reply.token;
    try {
      // Base64 and JSON framing stay far below the bridge's 32 MiB frame limit.
      for (let offset = 0; offset < serialized.length; offset += 1024 ** 2) {
        await invoke('gpui_attachment_store', {
          op: 'append',
          token,
          data: serialized
            .subarray(offset, offset + 1024 ** 2)
            .toString('base64'),
        });
      }
      await invoke('gpui_attachment_store', { op: 'commit', token, revision });
    } catch {
      await invoke('gpui_attachment_store', { op: 'abort', token }).catch(
        () => undefined,
      );
      blocked();
    }
  }

  read(): Promise<StoredAttachmentRecord[]> {
    return this.serial(async () => {
      this.cache = await this.load();
      return structuredClone(this.cache.records);
    });
  }

  bytes(key: string): Promise<ArrayBuffer | undefined> {
    return this.serial(async () => {
      await this.checkDirectories();
      this.cache ??= await this.load();
      return this.cache.bytes.get(key)?.slice(0);
    });
  }

  commit(
    id: string,
    record: StoredAttachmentRecord | undefined,
    buffers: Map<string, ArrayBuffer>,
    superseded: string[] = [],
  ): Promise<void> {
    // Capture before the first await: controller edits must not mutate a queued write.
    let total = 0;
    if (
      buffers.size > 4096 ||
      [...buffers.values()].some((value) => {
        if (!(value instanceof ArrayBuffer)) return true;
        total += value.byteLength;
        return value.byteLength > maxFileBytes || total > maxRawBytes;
      })
    )
      return Promise.reject(new Error(failure));
    const nextRecord =
      record === undefined ? undefined : structuredClone(record);
    // The shared delivery path awaits this commit before staging or dispatch.
    // A crash anywhere after preparation must recover as review, not a retry.
    if (nextRecord?.send) nextRecord.send.uncertain = true;
    const nextBuffers = new Map(
      [...buffers].map(([key, value]) => [key, value.slice(0)]),
    );
    const obsolete = [...superseded];
    return this.serial(async () => {
      if (
        !uuid.test(id) ||
        (nextRecord && nextRecord.id !== id) ||
        obsolete.length > maxRecords ||
        obsolete.some((key) => !uuid.test(key))
      )
        blocked();
      const snapshot = await this.load();
      const previous = snapshot.records.find((item) => item.id === id);
      if (
        nextRecord &&
        previous &&
        !sameProject(previous.identity, nextRecord.identity)
      )
        blocked();
      for (const old of snapshot.records.filter(
        (item) => obsolete.includes(item.id) && item.id !== id,
      )) {
        if (!nextRecord || !sameProject(old.identity, nextRecord.identity))
          blocked();
      }
      const removed = new Set([id, ...obsolete]);
      const records = snapshot.records.filter((item) => !removed.has(item.id));
      if (nextRecord) records.push(nextRecord);
      const bytes = new Map<string, ArrayBuffer>();
      for (const item of records) {
        for (const key of keys(item)) {
          const value =
            item.id === id
              ? (nextBuffers.get(key) ?? snapshot.bytes.get(key))
              : snapshot.bytes.get(key);
          if (value) bytes.set(key, value);
        }
      }
      validate(records, bytes);
      const scope = this.native
        ? this.nativeScope
        : JSON.stringify([
            this.root,
            this.directories[this.directories.length - 1]!.stat.dev,
            this.directories[this.directories.length - 1]!.stat.ino,
          ]);
      const serialized = Buffer.from(
        JSON.stringify({
          version: 1,
          scope,
          records,
          bytes: [...bytes].map(([key, value]) => [
            key,
            Buffer.from(value).toString('base64'),
          ]),
        }),
      );
      if (serialized.byteLength > maxSerializedBytes) blocked();
      if (this.native) {
        await this.writeNative(serialized);
        this.cache = { records, bytes };
        return;
      }
      await this.checkDirectories();
      const temporary = this.filePath(`${fileName}.${crypto.randomUUID()}.tmp`);
      const handle = await open(
        temporary,
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_EXCL |
          constants.O_NOFOLLOW,
        0o600,
      );
      let renamed = false;
      try {
        await handle.writeFile(serialized);
        await handle.sync();
        await this.checkDirectories();
        // Recheck corruption and unsafe destination substitutions, never heal them.
        await this.load();
        await rename(temporary, this.filePath(fileName));
        renamed = true;
        await this.directories[this.directories.length - 1]!.handle.sync();
        this.cache = { records, bytes };
      } finally {
        await handle.close();
        if (!renamed) await unlink(temporary).catch(() => undefined);
      }
    });
  }

  async close(): Promise<void> {
    this.closing = true;
    await this.tail.catch(() => undefined);
    if (this.closed) return;
    this.closed = true;
    this.cache = undefined;
    const results = await Promise.allSettled(
      this.directories.map(({ handle }) => handle.close()),
    );
    openProfiles.delete(this.root);
    if (results.some((result) => result.status === 'rejected')) blocked();
  }
}

async function openAttachmentDrafts(): Promise<{
  store: ReturnType<typeof installAttachmentDraftStorage>['store'];
  stop: () => Promise<void>;
}> {
  const storage =
    process.env.TAU_GPUI_RUNTIME === 'app'
      ? await GpuiAttachmentStorage.openApp()
      : await GpuiAttachmentStorage.open();
  let installed: ReturnType<typeof installAttachmentDraftStorage>;
  try {
    installed = installAttachmentDraftStorage(storage);
  } catch {
    await storage.close();
    blocked();
  }
  return {
    store: installed.store,
    async stop(): Promise<void> {
      try {
        await installed.stop();
      } finally {
        await storage.close();
      }
    },
  };
}

const attachmentDraftLimits = Object.freeze({
  maxSerializedBytes,
  maxRawBytes,
  maxFileBytes,
  maxRecords,
  maxRecoveryDrafts,
});
export { GpuiAttachmentStorage, openAttachmentDrafts, attachmentDraftLimits };
