import { describe, expect, it } from 'vitest';

import {
  clipboardImages,
  droppedFiles,
  intakeAttachments,
  safeAttachmentName,
  selectionError,
} from './attachment-input';
import type { Attachment } from './attachments';

const target = (): { attachments: Attachment[]; attachmentError: string } => ({
  attachments: [] as Attachment[],
  attachmentError: '',
});
const source = (name = 'note.txt', content = 'hello'): File =>
  new File([content], name, { type: 'text/plain' });

describe('attachment intake', () => {
  it('snapshots ordered files with duplicate names and unique IDs', async () => {
    const controller = target();
    const work = intakeAttachments(controller, [
      source(),
      source('note.txt', 'second'),
    ]);
    expect(controller.attachments.every((file) => file.pending)).toBe(true);
    await work;
    expect(controller.attachments.map((file) => file.name)).toEqual([
      'note.txt',
      'note.txt',
    ]);
    expect(new Set(controller.attachments.map((file) => file.id)).size).toBe(2);
    expect(await controller.attachments[1]!.blob!.text()).toBe('second');
    expect(controller.attachments.every((file) => !file.pending)).toBe(true);
  });

  it('rejects the whole oversized selection before adding entries', async () => {
    const controller = target();
    await intakeAttachments(
      controller,
      Array.from({ length: 9 }, (): File => source()),
    );
    expect(controller.attachments).toHaveLength(0);
    expect(controller.attachmentError).toContain('8 files');
    expect(
      selectionError([], [{ size: 16 * 1024 ** 2 + 1 } as File]),
    ).toContain('16 MiB');
    expect(
      selectionError([{ size: 32 * 1024 ** 2 } as Attachment], [source()]),
    ).toContain('32 MiB');
  });

  it('does not publish a partial selection when any read fails', async () => {
    const controller = target();
    const bad = source();
    bad.arrayBuffer = async (): Promise<ArrayBuffer> => {
      throw new Error('private source details');
    };
    await intakeAttachments(controller, [source(), bad]);
    expect(
      controller.attachments.every(
        (file) => file.error && !file.blob && !file.pending,
      ),
    ).toBe(true);
    expect(controller.attachmentError).not.toContain('private');
  });

  it('validates actual bytes, not only declared sizes', async () => {
    const controller = target();
    const bad = source();
    bad.arrayBuffer = async (): Promise<ArrayBuffer> => new ArrayBuffer(1);
    await intakeAttachments(controller, [bad]);
    expect(controller.attachments[0]?.error).toBe('Unreadable');
  });

  it('does not resurrect removed entries or change a different controller', async () => {
    const first = target();
    const second = target();
    let release!: (bytes: ArrayBuffer) => void;
    const file = source();
    file.arrayBuffer = (): Promise<ArrayBuffer> =>
      new Promise((resolve) => {
        release = resolve;
      });
    const work = intakeAttachments(first, [file]);
    await Promise.resolve();
    first.attachments = [];
    release(new ArrayBuffer(5));
    await work;
    expect(first.attachments).toEqual([]);
    expect(second.attachments).toEqual([]);
  });

  it('finishes snapshotting entries moved to unsent review during intake', async () => {
    const controller = target();
    const work = intakeAttachments(controller, [source()]);
    const review = controller.attachments;
    controller.attachments = [];
    await work;
    expect(await review[0]?.blob?.text()).toBe('hello');
    expect(review[0]?.pending).toBe(false);
    expect(controller.attachments).toEqual([]);
  });

  it('strips directional controls, paths and line breaks from display names', () => {
    expect(safeAttachmentName('../a\n\u202e.txt')).toBe('..a.txt');
    expect(safeAttachmentName('')).toBe('Untitled');
  });
});

describe('desktop file representations', () => {
  it('uses image items once rather than duplicating the files representation', () => {
    const image = new File(['png'], 'screen.png', { type: 'image/png' });
    const data = {
      items: [
        { kind: 'file', type: 'image/png', getAsFile: (): File => image },
      ],
      files: [image],
    } as unknown as DataTransfer;
    expect(clipboardImages(data)).toEqual([image]);
    expect(
      clipboardImages({
        items: [],
        files: [source()],
      } as unknown as DataTransfer),
    ).toEqual([]);
  });

  it('rejects folders and unreadable drop items rather than sending a partial set', () => {
    const folder = {
      kind: 'file',
      webkitGetAsEntry: (): { isDirectory: boolean } => ({ isDirectory: true }),
    };
    expect(
      droppedFiles({
        items: [folder],
        files: [source()],
      } as unknown as DataTransfer),
    ).toBeUndefined();
    expect(
      droppedFiles({
        items: [{ kind: 'file' }],
        files: [],
      } as unknown as DataTransfer),
    ).toBeUndefined();
  });
});
