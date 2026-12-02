import { expect, test } from './fixtures';

const fixtureUrl = '/?fixture=model-selector';

test('groups, filters, and traverses models in rendered order', async ({
  page,
}) => {
  await page.goto(fixtureUrl);

  const trigger = page.getByRole('combobox', { name: 'Model', exact: true });
  await expect(trigger).toHaveText('GPT-5.6 Sol');
  await trigger.hover();
  const tooltip = page.locator('.ui-tooltip:visible');
  await expect(tooltip).toHaveCount(1);
  await expect(tooltip).toHaveText('Model');
  const triggerBox = (await trigger.boundingBox())!;
  await trigger.click();
  await expect(tooltip).toHaveCount(0);
  const popup = page.getByRole('dialog', { name: 'Models' });
  const popupBox = (await popup.boundingBox())!;
  expect(Math.abs(popupBox.x - triggerBox.x)).toBeLessThan(12);
  expect(popupBox.y + popupBox.height).toBeLessThanOrEqual(triggerBox.y);

  const search = page.getByRole('searchbox', { name: 'Search Models' });
  await expect(search).toBeFocused();
  await expect(page.getByText('OpenAI Codex', { exact: true })).toBeVisible();
  await expect(page.getByText('OpenRouter', { exact: true })).toBeVisible();
  await expect(page.getByText('Pi Claude', { exact: true })).toBeVisible();
  await expect(page.getByRole('option').allTextContents()).resolves.toEqual([
    'GPT-5.6 Sol',
    'GPT-6 Astra',
    'DeepSeek V4 Flash',
    'Claude Fable 5',
    'Claude Opus 5',
  ]);

  await expect(page.locator('.ui-select-option[data-cursor]')).toHaveText(
    'GPT-5.6 Sol',
  );
  await search.press('ArrowDown');
  await expect(page.locator('.ui-select-option[data-cursor]')).toHaveText(
    'GPT-6 Astra',
  );

  await search.fill('a');
  await expect(page.getByRole('option')).toHaveText([
    'GPT-6 Astra',
    'DeepSeek V4 Flash',
    'Claude Fable 5',
    'Claude Opus 5',
  ]);
  await search.fill('openai-codex');
  await expect(page.getByText('No matching models')).toBeVisible();
  await search.fill('astra');
  await expect(page.getByRole('option')).toHaveText('GPT-6 Astra');
  await search.press('Enter');

  await expect(trigger).toHaveText('GPT-6 Astra');
  await expect(search).toHaveCount(0);
  await trigger.click();
  await expect(search).toHaveValue('');
  await expect(page.getByRole('option')).toHaveCount(5);
});

for (const colorScheme of ['light', 'dark'] as const) {
  test(`provider heading covers scrolling rows and gives way at the next provider in ${colorScheme} mode`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme });
    await page.setViewportSize({ width: 900, height: 440 });
    await page.goto(`${fixtureUrl}&overflow`);
    const trigger = page.getByRole('combobox', { name: 'Model', exact: true });
    const list = page.getByRole('listbox', { name: 'Models' });
    const search = page.getByRole('searchbox', { name: 'Search Models' });
    const first = list.getByText('Anthropic', { exact: true });
    const next = list.getByText('OpenAI', { exact: true });

    async function scrollTo(top: number): Promise<void> {
      await list.evaluate((element, top) => {
        element.scrollTop = top;
      }, top);
    }

    function hitsAcrossHeading(): Promise<(string | undefined)[]> {
      return list.evaluate((element) => {
        const bounds = element.getBoundingClientRect();
        const row = element
          .querySelector('[role="option"]')!
          .getBoundingClientRect();
        return [row.left + 1, row.right - 1].map((x) =>
          document.elementFromPoint(x, bounds.top + 4)?.textContent?.trim(),
        );
      });
    }

    async function expectRevealed(name: string): Promise<void> {
      const option = list.getByRole('option', { name, exact: true });
      await expect(search).toHaveAttribute(
        'aria-activedescendant',
        (await option.getAttribute('id'))!,
      );
      await expect
        .poll(() =>
          option.evaluate((element) => {
            const bounds = element.getBoundingClientRect();
            return (
              document.elementFromPoint(bounds.left + 25, bounds.top + 3) ===
              element
            );
          }),
        )
        .toBe(true);
    }

    await trigger.click();
    await expect(search).toBeFocused();
    const height = (await first.boundingBox())!.height;
    await scrollTo(height + 4); // Put the applied model's stripe under the heading.
    await expect.poll(hitsAcrossHeading).toEqual(['Anthropic', 'Anthropic']);
    const panelColor = await page
      .getByRole('dialog', { name: 'Models' })
      .evaluate((element) => getComputedStyle(element).backgroundColor);
    expect(panelColor).toMatch(/^rgb\(/);
    await expect(first).toHaveCSS('background-color', panelColor);

    const boundary = await list
      .getByRole('group', { name: 'OpenAI', exact: true })
      .evaluate(
        (group) => group.previousElementSibling!.getBoundingClientRect().height,
      );
    await scrollTo(boundary - Math.floor(height / 2));
    await expect
      .poll(async () => {
        const outgoing = (await first.boundingBox())!;
        const incoming = (await next.boundingBox())!;
        const top = (await list.boundingBox())!.y;
        return (
          outgoing.y < top &&
          incoming.y > top &&
          outgoing.y + outgoing.height <= incoming.y
        );
      })
      .toBe(true);
    await scrollTo(boundary + 6);
    await expect.poll(hitsAcrossHeading).toEqual(['OpenAI', 'OpenAI']);

    const current = list.getByRole('option', { name: 'GPT 3', exact: true });
    await current.hover();
    await expectRevealed('GPT 3');
    await expect(current).toHaveAttribute('aria-selected', 'false');
    await current.click();
    await expect(trigger).toHaveText('GPT 3');
    await trigger.click();
    await expectRevealed('GPT 3');
    await expect(current).toHaveAttribute('aria-selected', 'true');
    for (const name of ['GPT 2', 'GPT 1', 'Claude 20']) {
      await search.press('ArrowUp');
      await expectRevealed(name);
    }
    await expect(current).toHaveAttribute('aria-selected', 'true');
    await search.press('Enter');
    await expect(trigger).toHaveText('Claude 20');
  });
}
