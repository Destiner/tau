import {
  earlierPrompt,
  earlierReply,
  nextPrompt,
  prefix,
  suffix,
} from '../support/pi-scenario/saved-session-delayed-hydration';

import { expect, test } from './fixtures';
import { releaseGate, waitForGate } from './pi-scenario-gates';

test.use({ pausedClock: true });

test('preserves the newer user and live assistant through delayed settled hydration', async ({
  page,
}) => {
  await page.goto('/?test-scenario=saved-session-delayed-hydration');
  const composer = page.getByRole('textbox', { name: 'Message Pi' });
  const rows = page.locator(
    '.message.user .transcript-markdown, .message.assistant .transcript-markdown',
  );
  await expect(composer).toBeEnabled();
  await composer.fill(earlierPrompt);
  await composer.press('Enter');
  await waitForGate(page, 'earlier-streaming');
  await expect(
    page.getByText('Provisional earlier reply.', { exact: true }),
  ).toBeVisible();
  await page.clock.runFor(1);
  await releaseGate(page, 'earlier-streaming');

  await composer.fill(nextPrompt);
  const shortcut = (await page.evaluate(() =>
    /Mac|iPhone|iPad/.test(navigator.platform),
  ))
    ? 'Meta+Enter'
    : 'Control+Enter';
  await composer.press(shortcut);
  await waitForGate(page, 'before-earlier-history');
  await expect(rows).toHaveText([
    earlierPrompt,
    'Provisional earlier reply.',
    nextPrompt,
    prefix,
  ]);

  await releaseGate(page, 'before-earlier-history');
  await waitForGate(page, 'earlier-history-applied');
  await expect(rows).toHaveText([
    earlierPrompt,
    earlierReply,
    nextPrompt,
    prefix,
  ]);
  await expect(page.getByRole('button', { name: 'Stop Pi' })).toBeVisible();

  await releaseGate(page, 'earlier-history-applied');
  await waitForGate(page, 'suffix-visible');
  await expect(rows).toHaveText([
    earlierPrompt,
    earlierReply,
    nextPrompt,
    prefix + suffix,
  ]);

  await releaseGate(page, 'suffix-visible');
  await expect
    .poll(() => page.evaluate(() => window.__TAU_PI_SCENARIO__?.verify().ok))
    .toBe(true);
  await expect(rows).toHaveText([
    earlierPrompt,
    earlierReply,
    nextPrompt,
    prefix + suffix,
  ]);
  await expect(page.getByRole('button', { name: 'Stop Pi' })).toHaveCount(0);
  const send = page.getByRole('button', { name: 'Send Message' });
  await expect(composer).toHaveValue('');
  await expect(send).toBeDisabled();
  await composer.fill('Keep as an unsent draft');
  await expect(send).toBeEnabled();
});
