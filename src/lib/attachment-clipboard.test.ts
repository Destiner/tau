import { afterEach, describe, expect, it, vi } from 'vitest';

import readClipboardImages from './attachment-clipboard';

afterEach(() => vi.unstubAllGlobals());

describe('explicit clipboard image paste', () => {
  it('chooses one image representation per item and preserves order', async () => {
    const getType = vi.fn().mockResolvedValue(new Blob(['png']));
    vi.stubGlobal('navigator', {
      clipboard: {
        read: vi.fn().mockResolvedValue([
          { types: ['text/plain', 'image/png', 'image/jpeg'], getType },
          { types: ['text/plain'], getType },
          { types: ['image/png'], getType },
        ]),
      },
    });
    const files = await readClipboardImages();
    expect(files).toHaveLength(2);
    expect(getType.mock.calls).toEqual([['image/png'], ['image/png']]);
    expect(files.every((file) => file.type === 'image/png')).toBe(true);
  });

  it('leaves normal text paste alone when image reading is unsupported', async () => {
    vi.stubGlobal('navigator', { clipboard: {} });
    expect(await readClipboardImages()).toEqual([]);
  });
});
