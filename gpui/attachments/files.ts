import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { selectionError } from '../../src/lib/attachment-input';
import type { Attachment } from '../../src/lib/attachments';
import { classifyFilePreview } from '../../src/lib/file-preview';
import { readFileSnapshot } from '../files';

const FILE_LIMIT = 16 * 1024 ** 2;
const TOTAL_LIMIT = 32 * 1024 ** 2;

function isolatedAttachmentProfile(native: boolean): boolean {
  return native && process.env.TAU_GPUI_RUNTIME === 'isolated';
}

// Share the preview broker's descriptor walk, inode validation and deadline.
async function selectedFile(
  testRoot: string,
  root: string,
  path: string,
  limit: number,
): Promise<File> {
  const rel = relative(root, path);
  const parts = rel.split(sep);
  if (
    !isAbsolute(path) ||
    parts.length < 2 ||
    parts.some((part) => !part || part === '.' || part === '..') ||
    isAbsolute(rel) ||
    path !== join(root, rel)
  )
    throw new Error('selection');
  const project = join(root, parts[0]!);
  const snapshot = await readFileSnapshot(testRoot, project, path, limit);
  if (snapshot.truncated) throw new Error('selection');
  return new File([new Uint8Array(snapshot.bytes)], basename(path), {
    type: classifyFilePreview(basename(path)).mediaType,
  });
}

function existingBytes(existing: Attachment[]): number {
  if (
    !Array.isArray(existing) ||
    existing.length > 8 ||
    existing.some(
      (file) =>
        !Number.isSafeInteger(file.size) ||
        file.size < 0 ||
        file.size > FILE_LIMIT,
    )
  )
    throw new Error('selection');
  const total = existing.reduce((sum, file) => sum + file.size, 0);
  if (total > TOTAL_LIMIT) throw new Error('selection');
  return total;
}

async function selectedAttachmentFiles(
  native: boolean,
  paths: string[],
  existing: Attachment[],
): Promise<File[]> {
  const testRoot = process.env.TAU_GPUI_TEST_ROOT;
  if (
    process.platform !== 'linux' ||
    !isolatedAttachmentProfile(native) ||
    !testRoot ||
    !isAbsolute(testRoot) ||
    resolve(testRoot) !== testRoot ||
    testRoot === '/' ||
    !Array.isArray(paths) ||
    paths.length < 1 ||
    paths.length > 8 ||
    paths.some(
      (path) =>
        typeof path !== 'string' || path.length > 4096 || path.includes('\0'),
    )
  )
    throw new Error('selection');
  const root = join(testRoot, 'workspace/tau/projects');
  const files: File[] = [];
  let total = existingBytes(existing);
  for (const path of paths) {
    if (existing.length + files.length >= 8) throw new Error('selection');
    const remaining = Math.min(FILE_LIMIT, TOTAL_LIMIT - total);
    const file = await selectedFile(
      testRoot,
      root,
      path,
      Math.max(1, remaining),
    );
    total += file.size;
    if (total > TOTAL_LIMIT) throw new Error('selection');
    files.push(file);
  }
  if (selectionError(existing, files)) throw new Error('selection');
  return files;
}

interface PastedAttachment {
  name: string;
  mime: string;
  base64: string;
}

function pastedAttachmentFiles(
  pasted: PastedAttachment[],
  existing: Attachment[],
): File[] {
  if (
    !Array.isArray(pasted) ||
    !pasted.length ||
    pasted.length + existing.length > 8
  )
    throw new Error('paste');
  let total = existingBytes(existing);
  const files = pasted.map((item) => {
    if (
      !item ||
      typeof item.name !== 'string' ||
      item.name.length > 240 ||
      !/^image\/(?:png|jpeg|webp|gif|avif|bmp)$/.test(item.mime) ||
      typeof item.base64 !== 'string' ||
      item.base64.length > Math.ceil(FILE_LIMIT / 3) * 4 ||
      !item.base64.length ||
      item.base64.length % 4 !== 0 ||
      /[^A-Za-z0-9+/=]/.test(item.base64)
    )
      throw new Error('paste');
    const size =
      (item.base64.length / 4) * 3 -
      (item.base64.endsWith('==') ? 2 : item.base64.endsWith('=') ? 1 : 0);
    if (size < 1 || size > FILE_LIMIT || total + size > TOTAL_LIMIT)
      throw new Error('paste');
    const bytes = Buffer.from(item.base64, 'base64');
    if (bytes.toString('base64') !== item.base64) throw new Error('paste');
    total += bytes.length;
    if (!bytes.length || bytes.length > FILE_LIMIT || total > TOTAL_LIMIT)
      throw new Error('paste');
    return new File([bytes], item.name, { type: item.mime });
  });
  if (selectionError(existing, files)) throw new Error('paste');
  return files;
}

export {
  isolatedAttachmentProfile,
  selectedAttachmentFiles,
  pastedAttachmentFiles,
};
export type { PastedAttachment };
