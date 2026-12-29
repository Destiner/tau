import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, type FileHandle } from 'node:fs/promises';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from 'node:path';
import { inflateSync } from 'node:zlib';

import { computed, shallowRef, type ComputedRef } from '@vue/reactivity';

import type useTau from '../src/composables/useTau';
import { classifyFilePreview } from '../src/lib/file-preview';
import { invoke } from '../src/lib/native-transport';
import { watch } from '../src/lib/observation';

type Tau = ReturnType<typeof useTau>;
interface FileLink {
  label: string;
  path: string;
}
type FilesAction = {
  type: 'files';
  target: string;
  path: string;
  token: string;
  verb: 'open' | 'close' | 'retry';
};
interface Preview {
  token: string;
  target: string;
  path: string;
  filename: string;
  directory: string;
  status: 'loading' | 'text' | 'image' | 'unsupported' | 'error';
  text: string;
  image: string;
  width: number;
  height: number;
  truncated: boolean;
  error: string;
}
interface FilesView {
  enabled: boolean;
  preview: Preview | null;
}
interface Scope {
  target: string;
  root: string;
  project: string;
  runtime: 'app' | 'isolated';
}
interface Snapshot {
  bytes: Buffer;
  truncated: boolean;
}
const textLimit = 512 * 1024;
const imageLimit = 4 * 1024 * 1024;

function targetOf(tau: Tau): string {
  const c = tau.activeController.value;
  return c ? JSON.stringify([c.key, c.generation, c.sessionId]) : '';
}

function scopeOf(tau: Tau): Scope | undefined {
  const runtime = process.env.TAU_GPUI_RUNTIME;
  if (runtime !== 'isolated' && runtime !== 'app') return;
  const root = runtime === 'isolated' ? process.env.TAU_GPUI_TEST_ROOT : '';
  const project = tau.activeProject.value;
  const controller = tau.activeController.value;
  if (
    runtime === 'isolated' &&
    (!root || !isAbsolute(root) || resolve(root) !== root || root === '/')
  )
    return;
  if (
    !project ||
    project.connectionString ||
    !controller ||
    controller.disposed ||
    controller.projectPath !== project.path
  )
    return;
  const path = project.workingDirectory;
  // Explicit static inspection is not Pi execution trust.
  if (
    project.path !== path ||
    !isAbsolute(path) ||
    resolve(path) !== path ||
    path === '/' ||
    (runtime === 'isolated' &&
      dirname(path) !== join(root!, 'workspace', 'tau', 'projects'))
  )
    return;
  const target = targetOf(tau);
  return target
    ? { target, root: root ?? '', project: path, runtime }
    : undefined;
}

// Credentials and private runtime metadata are never file-preview candidates.
function safeComponents(path: string): boolean {
  return !path
    .split('/')
    .some(
      (part) =>
        part === '..' ||
        part === '.' ||
        !part ||
        /^(?:\.env.*|\.git(?:-credentials|config)?|\.bash_history|\.zsh_history|\.pi|\.ssh|\.aws|\.azure|\.gnupg|\.config|\.docker|\.kube|\.npmrc|\.netrc|\.pypirc|credentials(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|ed25519|ecdsa|dsa)(?:\..*)?)$/i.test(
          part,
        ) ||
        /\.(?:key|pem|p12|pfx|keystore)$/i.test(part),
    );
}

/** Lexical allowlist only; the reader separately pins and validates every inode. */
function previewPath(project: string, value: string): string | undefined {
  if (
    !value ||
    value.length > 4096 ||
    /[\p{Cc} \\%?#<>]/u.test(value) ||
    value.startsWith('//') ||
    /^[a-z][a-z\d+.-]*:/i.test(value)
  )
    return;
  const candidate = value.startsWith('./') ? value.slice(2) : value;
  const path = isAbsolute(candidate) ? candidate : join(project, candidate);
  const rel = relative(project, path);
  if (
    !rel ||
    isAbsolute(rel) ||
    rel.startsWith('../') ||
    resolve(path) !== path ||
    !safeComponents(rel)
  )
    return;
  // Reject lexical traversal, even if normalization would bring it back inside.
  if (candidate.split('/').some((part) => part === '..' || part === '.'))
    return;
  return path;
}

/** Conservative Markdown file links, never images, schemes or fenced source examples. */
function fileLinks(tau: Tau, text: string): FileLink[] {
  const scope = scopeOf(tau);
  if (!scope) return [];
  const source = text
    .slice(0, 512 * 1024)
    .replace(
      /(^|\n)\s*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n\s*\2[^\n]*(?=\n|$)|$)/g,
      '\n',
    )
    .replace(/(`+)[^\n]*?\1/g, ' ');
  const links: FileLink[] = [];
  const seen = new Set<string>();
  const pattern = /(!?)\[([^[\]\n]{1,240})\]\(([^\s()]{1,4096})\)/g;
  for (const match of source.matchAll(pattern)) {
    if (match[1] || (match.index > 0 && source[match.index - 1] === '\\'))
      continue;
    const path = previewPath(scope.project, match[3]!);
    if (!path || seen.has(path)) continue;
    links.push({ label: match[2]!, path });
    seen.add(path);
    if (links.length === 32) break;
  }
  return links;
}

function sameScope(a: Scope | undefined, b: Scope | undefined): boolean {
  return (
    !!a &&
    !!b &&
    a.target === b.target &&
    a.root === b.root &&
    a.project === b.project &&
    a.runtime === b.runtime
  );
}

/** Native broker owns filesystem access on the Mac; Bun only validates the bounded envelope. */
async function readNativeSnapshot(
  project: string,
  path: string,
  limit: number,
): Promise<Snapshot> {
  const result = await invoke<unknown>('gpui_file_preview', {
    project,
    path,
    limit,
  });
  if (!result || typeof result !== 'object')
    throw new Error('Preview unavailable');
  const snapshot = result as { bytes?: unknown; truncated?: unknown };
  if (
    typeof snapshot.bytes !== 'string' ||
    typeof snapshot.truncated !== 'boolean' ||
    snapshot.bytes.length > 4 * Math.ceil(limit / 3) ||
    snapshot.bytes.length % 4 !== 0 ||
    /[^A-Za-z0-9+/=]/.test(snapshot.bytes)
  )
    throw new Error('Preview unavailable');
  const bytes = Buffer.from(snapshot.bytes, 'base64');
  if (bytes.length > limit || bytes.toString('base64') !== snapshot.bytes)
    throw new Error('Preview unavailable');
  return { bytes, truncated: snapshot.truncated };
}

/**
 * Walk via pinned directory descriptors, never a path checked before opening.
 * NOFOLLOW applies to each single component; NONBLOCK rejects FIFOs without waiting.
 * Unsupported descriptor filesystems fail closed (there is no path-based fallback).
 */
async function readFileSnapshot(
  root: string,
  project: string,
  path: string,
  limit: number,
  signal?: AbortSignal,
  beforeValidate?: () => Promise<void>,
): Promise<Snapshot> {
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 16 * 1024 * 1024 ||
    !isAbsolute(root) ||
    resolve(root) !== root ||
    root === '/' ||
    dirname(project) !== join(root, 'workspace', 'tau', 'projects') ||
    !isAbsolute(path) ||
    resolve(path) !== path ||
    path.length > 4096 ||
    /[\p{Cc}\\]/u.test(path) ||
    !safeComponents(relative(project, path)) ||
    isAbsolute(relative(project, path))
  )
    throw new Error('Preview unavailable');
  const handles: FileHandle[] = [];
  const pins: { path: string; stat: BigIntStats }[] = [];
  const deadline = Date.now() + 1500;
  const checkTime = (): void => {
    if (signal?.aborted || Date.now() > deadline)
      throw new Error('Preview unavailable');
  };
  const stable = (a: BigIntStats, b: BigIntStats): boolean =>
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.mode === b.mode &&
    a.nlink === b.nlink &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs;
  try {
    // Linux O_PATH pins an inode without invoking a device driver's open method.
    // Other platforms fail closed until a device-safe native broker is available.
    if (
      process.platform !== 'linux' ||
      !constants.O_NOFOLLOW ||
      !constants.O_DIRECTORY ||
      !constants.O_NONBLOCK
    )
      throw new Error('Preview unavailable');
    const pathOnly = 0x200000;
    let directory = await open(
      '/',
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    handles.push(directory);
    const parts = path.slice(1).split('/');
    const rootDepth = root.slice(1).split('/').length;
    if (
      parts.length > 64 ||
      parts.some((part) => !part || part === '.' || part === '..')
    )
      throw new Error('Preview unavailable');
    for (let i = 0; i < parts.length; i++) {
      checkTime();
      const anchored = `/proc/self/fd/${directory.fd}/${parts[i]!}`;
      const last = i === parts.length - 1;
      const handle = await open(
        anchored,
        (last ? pathOnly : constants.O_RDONLY | constants.O_DIRECTORY) |
          constants.O_NOFOLLOW |
          constants.O_NONBLOCK,
      );
      handles.push(handle);
      const stat = await handle.stat({ bigint: true });
      if (last ? !stat.isFile() || stat.nlink !== 1n : !stat.isDirectory())
        throw new Error('Preview unavailable');
      if (
        i + 1 >= rootDepth &&
        (stat.uid !== BigInt(process.getuid!()) ||
          (stat.mode & (i + 1 === rootDepth ? 0o077n : 0o022n)) !== 0n)
      )
        throw new Error('Preview unavailable');
      pins.push({ path: anchored, stat });
      directory = handle;
    }
    checkTime();
    const pinned = directory;
    directory = await open(
      `/proc/self/fd/${pinned.fd}`,
      constants.O_RDONLY | constants.O_NONBLOCK,
    );
    handles.push(directory);
    const before = await directory.stat({ bigint: true });
    if (
      !stable(before, await pinned.stat({ bigint: true })) ||
      !before.isFile() ||
      before.nlink !== 1n
    )
      throw new Error('Preview unavailable');
    const bytes = Buffer.alloc(
      Number(before.size < BigInt(limit) ? before.size : BigInt(limit)) + 1,
    );
    let read = 0;
    while (read < bytes.length) {
      checkTime();
      const result = await directory.read(
        bytes,
        read,
        Math.min(65536, bytes.length - read),
        read,
      );
      if (!result.bytesRead) break;
      read += result.bytesRead;
    }
    if (beforeValidate) await beforeValidate();
    checkTime();
    const after = await directory.stat({ bigint: true });
    if (!stable(before, after) || !after.isFile() || after.nlink !== 1n)
      throw new Error('Preview unavailable');
    // Reject renamed ancestors, replacements, hardlinks and concurrent writes before publishing.
    for (const pin of pins) {
      checkTime();
      if (!stable(pin.stat, await lstat(pin.path, { bigint: true })))
        throw new Error('Preview unavailable');
    }
    return {
      bytes: bytes.subarray(0, Math.min(read, limit)),
      truncated: before.size > BigInt(limit) || read > limit,
    };
  } finally {
    await Promise.allSettled(handles.reverse().map((handle) => handle.close()));
  }
}

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Static 8-bit RGB/RGBA PNG only: no animation, external resources, SVG or decoder URLs. */
function decodePreviewPng(
  bytes: Buffer,
): { image: string; width: number; height: number } | undefined {
  if (
    bytes.length > imageLimit ||
    !bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
  )
    return;
  let offset = 8;
  let width = 0;
  let height = 0;
  let channels = 0;
  let ended = false;
  let dataEnded = false;
  const data: Buffer[] = [];
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > bytes.length) return;
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    if (
      !/^[A-Za-z]{4}$/.test(type) ||
      crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)
    )
      return;
    const body = bytes.subarray(offset + 8, end - 4);
    if (offset === 8 && type !== 'IHDR') return;
    if (type === 'IHDR') {
      if (width || length !== 13) return;
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      channels = body[9] === 6 ? 4 : body[9] === 2 ? 3 : 0;
      if (
        !width ||
        !height ||
        width > 2048 ||
        height > 2048 ||
        width * height > 1_048_576 ||
        body[8] !== 8 ||
        !channels ||
        body[10] !== 0 ||
        body[11] !== 0 ||
        body[12] !== 0
      )
        return;
    } else if (type === 'IDAT') {
      if (!width || dataEnded) return;
      data.push(body);
    } else if (type === 'IEND') {
      if (length || !data.length || end !== bytes.length) return;
      ended = true;
      break;
    } else {
      if (data.length) dataEnded = true;
      // Unknown critical chunks and animation are rejected, rather than partially decoded.
      if (
        type[0] === type[0]!.toUpperCase() ||
        ['acTL', 'fcTL', 'fdAT', 'tRNS'].includes(type)
      )
        return;
    }
    offset = end;
  }
  if (!ended) return;
  const stride = width * channels;
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(data), {
      maxOutputLength: (stride + 1) * height,
    });
  } catch {
    return;
  }
  if (raw.length !== (stride + 1) * height) return;
  const pixels = Buffer.alloc(width * height * 4);
  let previous = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    if (filter > 4) return;
    const row = Buffer.from(
      raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)),
    );
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? row[x - channels]! : 0;
      const above = previous[x]!;
      const corner = x >= channels ? previous[x - channels]! : 0;
      const estimate = left + above - corner;
      const a = Math.abs(estimate - left),
        b = Math.abs(estimate - above),
        c = Math.abs(estimate - corner);
      const predictor =
        filter === 1
          ? left
          : filter === 2
            ? above
            : filter === 3
              ? Math.floor((left + above) / 2)
              : filter === 4
                ? a <= b && a <= c
                  ? left
                  : b <= c
                    ? above
                    : corner
                : 0;
      row[x] = (row[x]! + predictor) & 255;
    }
    for (let x = 0; x < width; x++) {
      const out = (y * width + x) * 4;
      pixels[out] = row[x * channels]!;
      pixels[out + 1] = row[x * channels + 1]!;
      pixels[out + 2] = row[x * channels + 2]!;
      pixels[out + 3] = channels === 4 ? row[x * channels + 3]! : 255;
    }
    previous = row;
  }
  return { image: pixels.toString('hex'), width, height };
}

function createFiles(
  tau: Tau,
  native: boolean,
): {
  view: ComputedRef<FilesView>;
  dispatch(action: FilesAction): Promise<void>;
  dispose(): void;
} {
  const preview = shallowRef<Preview | null>(null);
  let serial = 0;
  let reader: Promise<Snapshot> | undefined;
  let abort: AbortController | undefined;
  const disposed = shallowRef(false);
  const scope = computed(() =>
    native && !disposed.value ? scopeOf(tau) : undefined,
  );
  const stop = watch(
    () => scope.value && JSON.stringify(scope.value),
    () => {
      serial++;
      abort?.abort();
      preview.value = null;
    },
    { flush: 'sync' },
  );
  const view = computed<FilesView>(() => ({
    enabled: !!scope.value,
    preview:
      scope.value && preview.value?.target === scope.value.target
        ? preview.value
        : null,
  }));
  async function dispatch(action: FilesAction): Promise<void> {
    const active = scope.value;
    if (
      disposed.value ||
      !active ||
      !action ||
      typeof action.target !== 'string' ||
      typeof action.path !== 'string' ||
      typeof action.token !== 'string' ||
      action.target !== active.target
    )
      return;
    if (action.verb === 'close') {
      if (
        preview.value?.token === action.token &&
        preview.value.path === action.path
      ) {
        serial++;
        abort?.abort();
        preview.value = null;
      }
      return;
    }
    if (action.verb !== 'open' && action.verb !== 'retry') return;
    if (
      action.verb === 'retry' &&
      (preview.value?.token !== action.token ||
        preview.value.path !== action.path ||
        preview.value.status !== 'error')
    )
      return;
    // The renderer returns the absolute projected path. Only the link itself
    // has Markdown spelling restrictions, not its trusted project prefix.
    const prefix = active.project + '/';
    const path = previewPath(
      active.project,
      action.path.startsWith(prefix)
        ? action.path.slice(prefix.length)
        : action.path,
    );
    if (!path || reader) return;
    if (action.verb === 'open') {
      // Only references currently present in assistant messages authorize a read.
      if (
        preview.value ||
        !tau.messages.value.some(
          (message) =>
            message.kind === 'assistant' &&
            fileLinks(tau, message.text).some((link) => link.path === path),
        )
      )
        return;
    }
    const request = ++serial;
    const current: Preview = {
      token: String(request),
      target: active.target,
      path,
      filename: basename(path),
      directory: relative(active.project, dirname(path)) || '.',
      status: 'loading',
      text: '',
      image: '',
      width: 0,
      height: 0,
      truncated: false,
      error: '',
    };
    preview.value = current;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const kind = classifyFilePreview(current.filename);
      let result: Partial<Preview>;
      if (
        (active.runtime === 'isolated' && process.platform !== 'linux') ||
        (kind.kind !== 'text' &&
          !(kind.kind === 'image' && kind.mediaType === 'image/png'))
      )
        result = { status: 'unsupported' };
      else {
        const cancellation = new AbortController();
        abort = cancellation;
        const limit = kind.kind === 'text' ? textLimit : imageLimit;
        const pending =
          active.runtime === 'app'
            ? readNativeSnapshot(active.project, path, limit)
            : readFileSnapshot(
                active.root,
                active.project,
                path,
                limit,
                cancellation.signal,
              );
        reader = pending;
        // Keep a single reader slot occupied until cleanup finishes, even after a UI timeout.
        void pending
          .finally(() => {
            if (reader === pending) reader = undefined;
          })
          .catch(() => {});
        const snapshot = await Promise.race([
          pending,
          new Promise<never>((_, reject) => {
            timeout = setTimeout(() => {
              cancellation.abort();
              reject(new Error('Preview unavailable'));
            }, 2000);
          }),
        ]);
        if (kind.kind === 'text') {
          // Streaming decode drops only an incomplete final UTF-8 sequence at the truncation boundary.
          const decoder = new TextDecoder('utf-8', { fatal: true });
          const text = decoder.decode(snapshot.bytes, {
            stream: snapshot.truncated,
          });
          result = text.includes('\0')
            ? { status: 'unsupported' }
            : { status: 'text', text, truncated: snapshot.truncated };
        } else {
          const image = snapshot.truncated
            ? undefined
            : decodePreviewPng(snapshot.bytes);
          result = image
            ? { status: 'image', ...image }
            : { status: 'unsupported' };
        }
      }
      if (
        request === serial &&
        sameScope(active, scopeOf(tau)) &&
        !disposed.value
      )
        preview.value = { ...current, ...result };
    } catch {
      if (
        request === serial &&
        sameScope(active, scopeOf(tau)) &&
        !disposed.value
      )
        preview.value = {
          ...current,
          status: 'error',
          error: 'Couldn’t preview this file. Try again.',
        };
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }
  return {
    view,
    dispatch,
    dispose(): void {
      disposed.value = true;
      serial++;
      abort?.abort();
      stop();
      preview.value = null;
    },
  };
}

export {
  type FileLink,
  type FilesAction,
  type FilesView,
  previewPath,
  fileLinks,
  readFileSnapshot,
  decodePreviewPng,
  createFiles,
};
