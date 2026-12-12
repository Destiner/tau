import type { Attachment } from './attachments';
import { classifyFilePreview } from './file-preview';

function fileType(name: string): string {
  return name.match(/\.([a-z0-9]{1,4})$/i)?.[1]?.toUpperCase() ?? 'FILE';
}

function scaledImage(bitmap: ImageBitmap, limit: number): string {
  const scale = Math.min(1, limit / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const context = canvas.getContext('2d');
  if (!context) return '';
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL();
}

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
    const mime = file.blob.type || kind.mediaType;
    if (!/^image\/(png|jpeg|webp|gif|avif|bmp)$/i.test(mime)) return {};
    const bitmap = await createImageBitmap(file.blob);
    try {
      return {
        thumbnail: scaledImage(bitmap, 336),
        image: scaledImage(bitmap, 2400),
      };
    } finally {
      bitmap.close();
    }
  } catch {
    // Preview support never changes the original file's sendability.
    return {};
  }
}

export { decodeAttachmentPreview, fileType };
