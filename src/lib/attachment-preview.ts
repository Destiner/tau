import type { Attachment } from './attachments';
import { classifyFilePreview } from './file-preview';

async function decodeAttachmentPreview(
  file: Attachment,
): Promise<Partial<Attachment>> {
  if (!file.blob) return {};
  try {
    const kind = classifyFilePreview(file.name);
    if (kind.kind === 'text' || file.blob.type.startsWith('text/')) {
      const bytes = await file.blob.slice(0, 2048).arrayBuffer();
      const excerpt = new TextDecoder().decode(bytes, {
        stream: file.size > 2048,
      });
      return excerpt.includes('\0') || excerpt.includes('\uFFFD')
        ? {}
        : { excerpt: excerpt.trim() };
    }
    return {};
  } catch {
    // A failed excerpt must not affect the original file's sendability.
    return {};
  }
}

export default decodeAttachmentPreview;
