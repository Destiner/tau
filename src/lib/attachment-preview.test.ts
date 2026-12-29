import { describe, expect, it } from 'vitest';

import decodeAttachmentPreview from './attachment-preview';
import type { Attachment } from './attachments';

function file(name: string, text = ''): Attachment {
  const blob = new Blob([text]);
  return { id: 'preview', name, size: blob.size, blob };
}

describe('attachment previews', () => {
  it('bounds text excerpts without mutating the original blob', async () => {
    const original = file('note.txt', 'a'.repeat(4000));
    expect((await decodeAttachmentPreview(original)).excerpt).toHaveLength(
      2048,
    );
    expect(await original.blob!.text()).toHaveLength(4000);
  });

  it('does not preview active content, binary text or images', async () => {
    expect(
      await decodeAttachmentPreview(file('picture.svg', '<svg/>')),
    ).not.toHaveProperty('image');
    expect(await decodeAttachmentPreview(file('note.txt', 'a\0b'))).toEqual({});
    expect(await decodeAttachmentPreview(file('picture.png'))).toEqual({});
  });
});
