import { expect, test } from './fixtures';

for (const [role, id] of [
  ['user', 'fixture-user-0'],
  ['assistant', 'fixture-assistant-1'],
] as const) {
  test(`copies raw ${role} Markdown from below the message`, async ({
    page,
    browserName,
  }) => {
    const source = `**${role}** and [a link](https://example.com)  \n\n\`\`\`ts\n  const value = 1;\n\`\`\`\n`;
    await page.addInitScript((failFirst) => {
      const writes: string[] = [];
      window.__TAU_CLIPBOARD_WRITES__ = writes;
      window.__TAURI_INTERNALS__ = {
        transformCallback: (callback): unknown => callback,
        invoke: async (command, payload): Promise<null> => {
          if (command === 'plugin:clipboard-manager|write_text') {
            writes.push(payload!.text!);
            if (failFirst && writes.length === 1)
              throw new Error('Clipboard unavailable');
          }
          return null;
        },
      };
    }, role === 'assistant');
    await page.goto('/?fixture=long-transcript&count=2');
    const row = page.locator(`[data-message-id="${id}"]`);
    await expect(row).toBeVisible();
    await page.evaluate(
      ({ id, source }) =>
        window.__TAU_TRANSCRIPT_FIXTURE__!.updateMessage(id, source),
      { id, source },
    );
    const markdown = row.locator('.transcript-markdown');
    const copy = row.getByRole('button', { name: 'Copy Message' });
    const action = row.locator('.message-copy');
    await expect(markdown.getByRole('link', { name: 'a link' })).toBeVisible();
    await page.mouse.move(0, 0);
    await expect(action).toHaveCSS('opacity', '0');
    const resting = await row.boundingBox();
    await markdown.hover();
    await expect(action).toHaveCSS('opacity', '1');
    expect(await row.boundingBox()).toEqual(resting);
    const prose = (await markdown.boundingBox())!;
    const button = (await copy.boundingBox())!;
    expect(button.y - prose.y - prose.height).toBeCloseTo(4);
    const icon = copy.locator('svg');
    await expect(icon).toHaveCSS('width', '12px');
    await expect(icon).toHaveCSS('height', '12px');
    expect((await icon.boundingBox())!.x - prose.x).toBeCloseTo(12);

    if (role === 'assistant') {
      await page.mouse.move(0, 0);
      await markdown.getByRole('button', { name: 'Copy Code' }).focus();
      // macOS WebKit's Option+Tab includes buttons in sequential navigation.
      await page.keyboard.press(
        browserName === 'webkit' && process.platform === 'darwin'
          ? 'Alt+Tab'
          : 'Tab',
      );
      await expect(copy).toBeFocused();
      await expect(action).toHaveCSS('opacity', '1');
      await page.keyboard.press('Enter');
      await expect(row.getByRole('status')).toHaveText(
        'Couldn’t copy message. Try again.',
      );
    }
    await copy.click();
    await expect(
      row.getByRole('button', { name: 'Copied', exact: true }),
    ).toBeVisible();
    expect(await page.evaluate(() => window.__TAU_CLIPBOARD_WRITES__)).toEqual(
      role === 'user' ? [source] : [source, source],
    );
    expect(await row.boundingBox()).toEqual(resting);
  });
}
