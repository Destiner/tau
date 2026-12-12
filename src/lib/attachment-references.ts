import type { SessionController } from '../composables/state';

import type { Attachment } from './attachments';

interface AttachmentReferences {
  text: string;
  suffix: string;
  files: Attachment[];
}

const marker = 'Attached files:\n';
const uuid =
  '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const filePath = new RegExp(
  `^(/(?:[^/\\x00-\\x1f\\x7f]+/)*tau-attachments-[0-9]+-[a-zA-Z0-9]+/)(${uuid})/([a-zA-Z0-9._-]{1,128})$`,
);

// This is presentation only: a history reference never authorizes a file read.
function parseAttachmentReferences(
  message: string,
): AttachmentReferences | undefined {
  const start = message.lastIndexOf(marker);
  if (start < 0) return;
  const prefix = message.slice(0, start);
  if (prefix && !prefix.endsWith('\n\n') && !/^\/\S+ $/.test(prefix)) return;
  const paths = message.slice(start + marker.length).split('\n');
  if (!paths.length || paths.length > 8) return;
  let batchPath: string | undefined;
  const files: Attachment[] = [];
  for (const [index, path] of paths.entries()) {
    if (path.length > 4096) return;
    const match = path.match(filePath);
    if (!match) return;
    const [, root, batch, name] = match;
    if (
      !root ||
      !batch ||
      !name ||
      !name.startsWith(`${index + 1}-`) ||
      name.length <= `${index + 1}-`.length
    )
      return;
    if (root.split('/').some((part) => part === '.' || part === '..')) return;
    const parent = `${root}${batch}`;
    if (batchPath && batchPath !== parent) return;
    batchPath = parent;
    files.push({ id: `${batch}-${index}`, name, size: 0 });
  }
  return { text: prefix.trimEnd(), suffix: message.slice(start), files };
}

function displayAttachmentText(message: string): string {
  const references = parseAttachmentReferences(message);
  if (!references) return message;
  const names = references.files.map((file) => file.name).join(', ');
  return references.text ? `${references.text}\n\n${names}` : names;
}

interface PreviewBatch {
  owner: WeakRef<SessionController>;
  runtimeId: string;
  generation: number;
  files: Attachment[];
  bytes: number;
}

const previews = new Map<string, PreviewBatch>();
const maxBytes = 4 * 1024 * 1024;
let previewBytes = 0;

function forget(suffix: string): void {
  previewBytes -= previews.get(suffix)?.bytes ?? 0;
  previews.delete(suffix);
}

function prune(): void {
  for (const [suffix, batch] of previews) {
    const owner = batch.owner.deref();
    if (
      !owner ||
      owner.disposed ||
      owner.runtimeId !== batch.runtimeId ||
      owner.generation !== batch.generation
    )
      forget(suffix);
  }
}

function rememberAttachmentPreviews(
  controller: SessionController,
  suffix: string,
  files: Attachment[],
): void {
  const references = parseAttachmentReferences(suffix);
  if (
    !references ||
    references.text ||
    references.files.length !== files.length
  )
    return;
  prune();
  forget(suffix);
  const snapshots = references.files.map((reference, index): Attachment => {
    const file = files[index]!;
    const thumbnail =
      file.thumbnail &&
      /^data:image\/(?:png|jpeg|webp);base64,[a-zA-Z0-9+/=]+$/.test(
        file.thumbnail,
      ) &&
      file.thumbnail.length <= 512 * 1024
        ? file.thumbnail
        : undefined;
    return {
      id: reference.id,
      name: file.name.slice(0, 512),
      size: file.size,
      thumbnail,
      excerpt: file.excerpt?.slice(0, 2048),
    };
  });
  const bytes = snapshots.reduce(
    (total, file) =>
      total +
      2 *
        (file.name.length +
          (file.thumbnail?.length ?? 0) +
          (file.excerpt?.length ?? 0)),
    0,
  );
  if (bytes > maxBytes) return;
  previews.set(suffix, {
    owner: new WeakRef(controller),
    runtimeId: controller.runtimeId,
    generation: controller.generation,
    files: snapshots,
    bytes,
  });
  previewBytes += bytes;
  while (previews.size > 64 || previewBytes > maxBytes)
    forget(previews.keys().next().value!);
}

function attachmentReferences(
  message: string,
  controllerKey?: string,
): AttachmentReferences | undefined {
  const references = parseAttachmentReferences(message);
  if (!references) return;
  prune();
  const batch = previews.get(references.suffix);
  if (controllerKey && batch?.owner.deref()?.key === controllerKey)
    return { ...references, files: batch.files };
  return references;
}

export {
  attachmentReferences,
  displayAttachmentText,
  parseAttachmentReferences,
  rememberAttachmentPreviews,
};
export type { AttachmentReferences };
