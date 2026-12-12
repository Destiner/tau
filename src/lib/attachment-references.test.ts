import { describe, expect, it } from 'vitest';

import type { SessionController } from '../composables/state';

import {
  attachmentReferences,
  displayAttachmentText,
  parseAttachmentReferences,
  rememberAttachmentPreviews,
} from './attachment-references';
import type { Attachment } from './attachments';
import { TranscriptSearchIndex } from './transcript-search';

const batch = 'aabbccdd-1234-4abc-9abc-123456789abc';
const root = `/tmp/tau-attachments-123-abcDEF/${batch}`;
const suffix = `Attached files:\n${root}/1-photo.png\n${root}/2-notes.txt`;
const owner = (key = 'one'): SessionController =>
  ({ key, runtimeId: `runtime-${key}`, generation: 1 }) as SessionController;
const files: Attachment[] = [
  {
    id: 'draft-1',
    name: 'My photo.png',
    size: 42,
    thumbnail: 'data:image/png;base64,aGVsbG8=',
    image: 'large-image',
    blob: new Blob(['secret']),
  },
  { id: 'draft-2', name: 'notes.txt', size: 17, excerpt: 'Small note' },
];

describe('attachment reference presentation', () => {
  it('parses only a complete final batch and preserves editable text', () => {
    expect(
      parseAttachmentReferences(`Look at this\n\n${suffix}`),
    ).toMatchObject({
      text: 'Look at this',
      suffix,
      files: [{ name: '1-photo.png' }, { name: '2-notes.txt' }],
    });
    expect(parseAttachmentReferences(`/implement ${suffix}`)?.text).toBe(
      '/implement',
    );
    expect(parseAttachmentReferences(`/custom:task ${suffix}`)?.text).toBe(
      '/custom:task',
    );
    expect(
      parseAttachmentReferences(
        suffix.replaceAll('/tmp/', '/private/tmp with spaces/'),
      ),
    ).toBeDefined();
    expect(
      parseAttachmentReferences(`/implement fix it\n\n${suffix}`)?.text,
    ).toBe('/implement fix it');
    expect(parseAttachmentReferences(suffix)?.text).toBe('');
    expect(displayAttachmentText(suffix)).toBe('1-photo.png, 2-notes.txt');
    expect(displayAttachmentText(`Question\n\n${suffix}`)).toBe(
      'Question\n\n1-photo.png, 2-notes.txt',
    );
  });

  it.each([
    `Normal prose ${suffix}`,
    `${suffix}\n`,
    `${suffix}\nmore prose`,
    suffix.replace('2-notes', '1-notes'),
    suffix.replace('2-notes.txt', '2-file with spaces.txt'),
    suffix.replace('2-notes.txt', '2-file\u0000.txt'),
    suffix.replace('/2-notes', '/../2-notes'),
    suffix.replace('/2-notes.txt', '/2-' + 'a'.repeat(128)),
    suffix.replace(`${root}/2-`, `/different/${batch}/2-`),
    suffix.replaceAll(batch, batch.toUpperCase()),
    `Attached files:\nrelative/${batch}/1-test.txt`,
    `Attached files:\n/tmp/other-root/${batch}/1-test.txt`,
    `Attached files:\nhttps://example.com/${batch}/1-test.txt`,
    `Attached files:\n/tmp/../${batch}/1-test.txt`,
    `Attached files:\n${Array.from({ length: 9 }, (_, index) => `${root}/${index + 1}-x.txt`).join('\n')}`,
  ])('leaves unrelated or malformed content unchanged: %s', (message) => {
    expect(parseAttachmentReferences(message)).toBeUndefined();
    expect(displayAttachmentText(message)).toBe(message);
  });

  it('retains bounded previews but no original bytes or full-size image', () => {
    const controller = owner();
    rememberAttachmentPreviews(controller, suffix, files);
    const shown = attachmentReferences(suffix, controller.key)!.files;
    expect(shown[0]).toMatchObject({
      name: 'My photo.png',
      thumbnail: files[0]!.thumbnail,
      size: 42,
    });
    expect(shown[0]).not.toHaveProperty('blob');
    expect(shown[0]).not.toHaveProperty('image');
    expect(shown[1]?.excerpt).toBe('Small note');
    expect(files[0]!.blob).toBeDefined();
    expect(attachmentReferences(suffix, 'different')!.files[0]!.name).toBe(
      '1-photo.png',
    );
    expect(attachmentReferences(suffix)!.files[0]!.name).toBe('1-photo.png');
    controller.generation++;
    expect(
      attachmentReferences(suffix, controller.key)!.files[0]!.thumbnail,
    ).toBeUndefined();
  });

  it('does not use stale-runtime previews or active/external image sources', () => {
    const controller = owner('unsafe-preview');
    rememberAttachmentPreviews(controller, suffix, [
      { ...files[0]!, thumbnail: 'https://example.com/image.png' },
      { ...files[1]!, excerpt: 'a'.repeat(4000) },
    ]);
    const shown = attachmentReferences(suffix, controller.key)!.files;
    expect(shown[0]!.thumbnail).toBeUndefined();
    expect(shown[1]!.excerpt).toHaveLength(2048);
    controller.runtimeId = 'replaced';
    expect(
      attachmentReferences(suffix, controller.key)!.files[1]!.excerpt,
    ).toBeUndefined();
  });

  it('ignores mismatched manifests and evicts old batches', () => {
    const controller = owner('bounded');
    rememberAttachmentPreviews(controller, suffix, files.slice(0, 1));
    expect(attachmentReferences(suffix, controller.key)!.files[0]!.name).toBe(
      '1-photo.png',
    );
    rememberAttachmentPreviews(controller, suffix, files);
    for (let index = 0; index < 65; index++) {
      const next = suffix.replaceAll(
        batch,
        `aabbccdd-1234-4abc-9abc-${String(index).padStart(12, '0')}`,
      );
      rememberAttachmentPreviews(controller, next, files);
    }
    expect(
      attachmentReferences(suffix, controller.key)!.files[0]!.thumbnail,
    ).toBeUndefined();
  });

  it('removes attachment paths from user search without changing assistant text', () => {
    const index = new TranscriptSearchIndex((text) => text);
    index.update([
      { id: 'user', kind: 'user', text: `A question\n\n${suffix}` },
      { id: 'assistant', kind: 'assistant', text: 'An ordinary /tmp/path' },
    ]);
    expect(index.search('tau-attachments')).toEqual([]);
    expect(index.search('question')).toHaveLength(1);
    expect(index.search('/tmp/path')).toHaveLength(1);
  });
});
