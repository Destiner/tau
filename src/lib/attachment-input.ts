import type { Attachment } from './attachments';

const MAX_FILES = 8;
const MAX_FILE_BYTES = 16 * 1024 ** 2;
const MAX_TOTAL_BYTES = 32 * 1024 ** 2;
type AttachmentTarget = {
  attachments: Attachment[];
  attachmentError: string;
  attachmentRetry?: string;
};
let reads = Promise.resolve();

function selectionError(files: Attachment[], incoming: File[]): string {
  if (!incoming.length) return 'Drop individual files, not folders or links.';
  if (files.length + incoming.length > MAX_FILES)
    return 'Attach up to 8 files at a time.';
  if (incoming.some((file) => file.size > MAX_FILE_BYTES))
    return 'Choose files no larger than 16 MiB each.';
  if (
    files.reduce((sum, file) => sum + file.size, 0) +
      incoming.reduce((sum, file) => sum + file.size, 0) >
    MAX_TOTAL_BYTES
  )
    return 'Keep attachments under 32 MiB in total.';
  return '';
}

function safeAttachmentName(name: string): string {
  return (
    name
      // Strip control characters and path separators from display-only names.
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069/\\]/g, '')
      .slice(0, 240) || 'Untitled'
  );
}

function intakeAttachments(
  target: AttachmentTarget,
  incoming: File[],
): Promise<void> {
  target.attachmentRetry = undefined;
  const error = selectionError(target.attachments, incoming);
  if (error) {
    target.attachmentError = error;
    return Promise.resolve();
  }
  target.attachmentError = '';
  const start = target.attachments.length;
  target.attachments.push(
    ...incoming.map((file): Attachment => ({
      id: crypto.randomUUID(),
      name: safeAttachmentName(file.name),
      size: file.size,
      pending: true,
    })),
  );
  // Keep the reactive entries themselves: a review or previous session can
  // take ownership while the OS is still supplying bytes.
  const entries = target.attachments.slice(start);
  const task = reads.then(async () => {
    const snapshots = new Map<string, Blob>();
    try {
      for (const [index, source] of incoming.entries()) {
        const entry = entries[index]!;
        const bytes = await source.arrayBuffer();
        if (
          bytes.byteLength !== entry.size ||
          bytes.byteLength > MAX_FILE_BYTES
        )
          throw new Error('Invalid size');
        snapshots.set(entry.id, new Blob([bytes], { type: source.type }));
      }
      for (const entry of entries) {
        entry.blob = snapshots.get(entry.id);
        entry.pending = false;
      }
    } catch {
      if (entries.some((entry) => target.attachments.includes(entry)))
        target.attachmentError =
          'Files could not be read. Remove this selection and try again.';
      for (const entry of entries) {
        entry.pending = false;
        entry.error = 'Unreadable';
        entry.blob = undefined;
      }
    }
  });
  reads = task.catch(() => {});
  return task;
}

function clipboardImages(data: DataTransfer): File[] {
  // Items are authoritative: files can repeat the same clipboard representation.
  const items = Array.from(data.items ?? []).filter(
    (item) => item.kind === 'file' && item.type.startsWith('image/'),
  );
  if (items.length)
    return items
      .map((item) => item.getAsFile())
      .filter((file): file is File => !!file);
  return Array.from(data.files).filter((file) =>
    file.type.startsWith('image/'),
  );
}

function droppedFiles(data: DataTransfer): File[] | undefined {
  const items = Array.from(data.items ?? []).filter(
    (item) => item.kind === 'file',
  );
  if (
    items.some((item) => item.webkitGetAsEntry?.()?.isDirectory) ||
    items.length > data.files.length
  )
    return undefined;
  return Array.from(data.files);
}

export {
  clipboardImages,
  droppedFiles,
  intakeAttachments,
  safeAttachmentName,
  selectionError,
};
