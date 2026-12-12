import { beforeEach, describe, expect, it, vi } from 'vitest';

import textFieldItems from './text-menu';

const { readText } = vi.hoisted(() => ({ readText: vi.fn() }));
vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({
  readText,
  writeText: vi.fn(),
}));

function field(): HTMLTextAreaElement {
  return {
    value: 'ab',
    selectionStart: 1,
    selectionEnd: 1,
    isConnected: true,
    disabled: false,
    readOnly: false,
    dispatchEvent: vi.fn(),
    focus: vi.fn(),
    setSelectionRange: vi.fn(),
  } as unknown as HTMLTextAreaElement;
}
const flush = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 0));
};
beforeEach(() => {
  readText.mockReset();
});

describe('composer context paste', () => {
  it('lets attachment paste consume the action without duplicating text', async () => {
    const input = field();
    textFieldItems(
      () => input,
      async () => true,
    ).find((item) => item.label === 'Paste')!.run!();
    await flush();
    expect(readText).not.toHaveBeenCalled();
    expect(input.value).toBe('ab');
  });

  it('inserts plain text at the captured caret', async () => {
    const input = field();
    readText.mockResolvedValue('text');
    textFieldItems(
      () => input,
      async () => false,
    ).find((item) => item.label === 'Paste')!.run!();
    await flush();
    expect(input.value).toBe('atextb');
    expect(input.setSelectionRange).toHaveBeenCalledWith(5, 5);
  });

  it('does not paste into another session even when its text is identical', async () => {
    const input = field();
    let sameSession = true;
    let resolve!: (value: string) => void;
    readText.mockImplementation(
      () =>
        new Promise<string>((done) => {
          resolve = done;
        }),
    );
    textFieldItems(
      () => input,
      undefined,
      () => sameSession,
    ).find((item) => item.label === 'Paste')!.run!();
    sameSession = false;
    resolve('old session text');
    await flush();
    expect(input.value).toBe('ab');
  });

  it('does not replace newer typing when clipboard reading completes late', async () => {
    const input = field();
    let resolve!: (value: string) => void;
    readText.mockImplementation(
      () =>
        new Promise<string>((done) => {
          resolve = done;
        }),
    );
    textFieldItems(() => input).find((item) => item.label === 'Paste')!.run!();
    input.value = 'newer';
    resolve('old');
    await flush();
    expect(input.value).toBe('newer');
  });
});
