import { afterEach, describe, expect, it, vi } from 'vitest';

import { decodeAttachmentPreview, fileType } from './attachment-preview';
import type { Attachment } from './attachments';

function file(name: string, text = ''): Attachment {
  const blob = new Blob([text]);
  return { id: 'preview', name, size: blob.size, blob };
}

afterEach(() => vi.unstubAllGlobals());

describe('attachment previews', () => {
  it('bounds text excerpts without mutating the original blob', async () => {
    const original = file('note.txt', 'a'.repeat(4000));
    expect((await decodeAttachmentPreview(original)).excerpt).toHaveLength(
      2048,
    );
    expect(await original.blob!.text()).toHaveLength(4000);
  });

  it('does not preview active content, binary text or undecodable images', async () => {
    expect(
      await decodeAttachmentPreview(file('picture.svg', '<svg/>')),
    ).not.toHaveProperty('image');
    expect(await decodeAttachmentPreview(file('note.txt', 'a\0b'))).toEqual({});
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn().mockRejectedValue(new Error('invalid')),
    );
    expect(await decodeAttachmentPreview(file('picture.png'))).toEqual({});
  });

  it('releases decoded bitmaps even when canvas preview rendering fails', async () => {
    const close = vi.fn();
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn().mockResolvedValue({ width: 100, height: 100, close }),
    );
    vi.stubGlobal('document', {
      createElement: vi.fn(() => {
        throw new Error('canvas unavailable');
      }),
    });
    expect(await decodeAttachmentPreview(file('picture.png'))).toEqual({});
    expect(close).toHaveBeenCalledOnce();
  });

  it('uses a compact, safe fallback type label', () => {
    expect(fileType('source.ts')).toBe('TS');
    expect(fileType('unknown')).toBe('FILE');
  });
});
