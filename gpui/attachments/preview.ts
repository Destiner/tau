import { decodeAttachmentPreview } from '../../src/lib/attachment-preview';
import type { Attachment } from '../../src/lib/attachments';
import {
  classifyFilePreview,
  TEXT_PREVIEW_LIMIT,
} from '../../src/lib/file-preview';

interface AttachmentPreview {
  id: string;
  name: string;
  size: number;
  kind: 'text' | 'image' | 'unavailable';
  text: string;
  dataUrl: string;
  truncated: boolean;
  loading: boolean;
  error: string;
}

const excerpts = new WeakMap<Blob, Promise<string>>();

function attachmentExcerpt(file: Attachment): Promise<string> {
  const blob = file.blob;
  if (
    !blob ||
    file.pending ||
    file.error ||
    !Number.isSafeInteger(file.size) ||
    file.size < 0 ||
    file.size > 16 * 1024 ** 2 ||
    blob.size !== file.size ||
    (classifyFilePreview(file.name).kind !== 'text' &&
      !blob.type.startsWith('text/'))
  )
    return Promise.resolve('');
  let excerpt = excerpts.get(blob);
  if (!excerpt) {
    // The shared decoder reads at most 2 KiB; image decoding is never entered.
    excerpt = decodeAttachmentPreview(file).then(
      (value) => value.excerpt ?? '',
    );
    excerpts.set(blob, excerpt);
  }
  return excerpt;
}

function pendingAttachmentPreview(file: Attachment): AttachmentPreview {
  return {
    id: file.id,
    name: file.name,
    size: file.size,
    kind: 'unavailable',
    text: '',
    dataUrl: '',
    truncated: false,
    loading: true,
    error: '',
  };
}

// Only the intake's private Blob is a capability; names and transcript paths
// never authorize reads. Do not execute HTML, Markdown, PDFs or SVG content.
async function previewAttachment(file: Attachment): Promise<AttachmentPreview> {
  const result = { ...pendingAttachmentPreview(file), loading: false };
  if (!file.blob || file.pending || file.error || file.blob.size !== file.size)
    return {
      ...result,
      error: 'This attachment is unavailable. Remove it and attach it again.',
    };
  const classification = classifyFilePreview(file.name);
  if (classification.kind === 'text' || file.blob.type.startsWith('text/')) {
    const bytes = await file.blob.slice(0, TEXT_PREVIEW_LIMIT).arrayBuffer();
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes, {
      stream: file.size > TEXT_PREVIEW_LIMIT,
    });
    if (text.includes('\0')) return result;
    return {
      ...result,
      kind: 'text',
      text,
      truncated: file.size > TEXT_PREVIEW_LIMIT,
    };
  }
  const mime = file.blob.type || classification.mediaType;
  if (
    /^image\/(?:png|jpeg|webp|gif|avif|bmp)$/.test(mime) &&
    file.size <= 2 * 1024 ** 2
  ) {
    const bytes = await file.blob.arrayBuffer();
    return {
      ...result,
      kind: 'image',
      dataUrl: `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`,
    };
  }
  return result;
}

export { attachmentExcerpt, pendingAttachmentPreview, previewAttachment };
export type { AttachmentPreview };
