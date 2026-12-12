import type { Locator, Page } from '@playwright/test';

import {
  attachmentBinary,
  attachmentPngBase64,
  attachmentText,
} from '../support/pi-scenario/attachments';

import { expect, test } from './fixtures';

test.use({ pausedClock: true });

interface DroppedFile {
  name: string;
  bytes: number[];
  type: string;
}

async function dropFiles(target: Locator, files: DroppedFile[]): Promise<void> {
  await target.evaluate((element, inputs) => {
    const transfer = new DataTransfer();
    for (const input of inputs)
      transfer.items.add(
        new File([new Uint8Array(input.bytes)], input.name, {
          type: input.type,
        }),
      );
    for (const type of ['dragenter', 'dragover', 'drop'])
      element.dispatchEvent(
        new DragEvent(type, {
          bubbles: true,
          cancelable: true,
          dataTransfer: transfer,
        }),
      );
  }, files);
}

function transferFiles(): DroppedFile[] {
  return [
    {
      name: 'synthetic data.bin',
      bytes: Array.from(attachmentBinary()),
      type: 'application/octet-stream',
    },
    { name: 'synthetic data.bin', bytes: [], type: 'application/octet-stream' },
  ];
}

function image(name: string): DroppedFile {
  return {
    name,
    bytes: Array.from(Buffer.from(attachmentPngBase64, 'base64')),
    type: 'image/png',
  };
}

async function waitForUpload(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(() => window.__TAU_PI_SCENARIO__?.attachments()?.pending),
    )
    .toBe(true);
  const snapshot = await page.evaluate(() =>
    window.__TAU_PI_SCENARIO__?.attachments(),
  );
  expect(snapshot).toMatchObject({
    discoveries: 1,
    chunks: 2,
    bytes: 262149,
    prompts: 0,
  });
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByLabel('Transcript')).not.toContainText('tau-internal');
}

async function releaseUpload(page: Page): Promise<void> {
  await page.evaluate(() => window.__TAU_PI_SCENARIO__?.releaseAttachments());
}

async function expectAdmission(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(() => window.__TAU_PI_SCENARIO__?.attachments()?.prompts),
    )
    .toBe(1);
}

test('draft images support paste, mixed removal, keyboard preview and focus return without sending', async ({
  page,
}) => {
  await page.goto('/?test-scenario=attachments-intake');
  const composer = page.getByRole('textbox', { name: 'Message Pi' });
  await composer.fill('Keep this text');
  await dropFiles(composer, [
    image('synthetic-one.png'),
    { name: 'synthetic-note.txt', bytes: [65, 0, 66], type: 'text/plain' },
  ]);
  await composer.focus();
  await composer.evaluate((element, input) => {
    const transfer = new DataTransfer();
    transfer.items.add(
      new File([new Uint8Array(input.bytes)], input.name, { type: input.type }),
    );
    element.dispatchEvent(
      new ClipboardEvent('paste', {
        clipboardData: transfer,
        bubbles: true,
        cancelable: true,
      }),
    );
  }, image('synthetic-two.png'));
  const preview = page.getByRole('button', {
    name: 'Preview synthetic-one.png',
    exact: true,
  });
  await expect(preview).toBeVisible();
  await expect(
    page.getByRole('button', {
      name: 'Preview synthetic-two.png',
      exact: true,
    }),
  ).toBeVisible();
  await page
    .getByRole('button', { name: 'Remove synthetic-note.txt', exact: true })
    .click();
  await expect(
    page.getByRole('button', {
      name: 'Remove synthetic-note.txt',
      exact: true,
    }),
  ).toHaveCount(0);
  await preview.click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('dialog')).toContainText('synthetic-two.png');
  await page.keyboard.press('ArrowLeft');
  await expect(page.getByRole('dialog')).toContainText('synthetic-one.png');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(preview).toBeFocused();
  await expect(composer).toHaveValue('Keep this text');
  await expect(
    page.getByRole('button', { name: 'Send Message', exact: true }),
  ).toBeEnabled();
});

test('outside file drops and canceled drags do not attach or navigate', async ({
  page,
}) => {
  await page.goto('/?test-scenario=attachments-intake');
  const composer = page.getByRole('textbox', { name: 'Message Pi' });
  await expect(composer).toBeVisible();
  await dropFiles(
    page.getByRole('complementary', { name: 'Projects and Sessions' }),
    [image('synthetic-outside.png')],
  );
  await expect(
    page.getByRole('button', {
      name: 'Remove synthetic-outside.png',
      exact: true,
    }),
  ).toHaveCount(0);
  await composer.evaluate((element) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['synthetic'], 'synthetic-canceled.txt'));
    element.dispatchEvent(
      new DragEvent('dragenter', { bubbles: true, dataTransfer: transfer }),
    );
    element.dispatchEvent(
      new DragEvent('dragleave', { bubbles: true, dataTransfer: transfer }),
    );
    window.dispatchEvent(new Event('blur'));
  });
  await expect(
    page.getByRole('button', {
      name: 'Remove synthetic-canceled.txt',
      exact: true,
    }),
  ).toHaveCount(0);
  await expect(composer).toHaveValue('');
  await expect(page).toHaveURL(/test-scenario=attachments-intake/);
});

test('too many files are rejected as one selection without partially attaching them', async ({
  page,
}) => {
  await page.goto('/?test-scenario=attachments-intake');
  const composer = page.getByRole('textbox', { name: 'Message Pi' });
  await dropFiles(
    composer,
    Array.from({ length: 9 }, (_, index) => ({
      name: `synthetic-${index}.txt`,
      bytes: [65],
      type: 'text/plain',
    })),
  );
  await expect(
    page.getByText('Attach up to 8 files at a time.', { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: /^Remove synthetic-/ }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Send Message', exact: true }),
  ).not.toBeVisible();
  await expect(composer).toHaveValue('');
});

for (const scenario of [
  'attachments-local',
  'attachments-ssh',
  'attachments-file-only',
  'attachments-command',
] as const) {
  test(`${scenario}: sends byte-exact binary and empty duplicate-name files only after explicit admission`, async ({
    page,
  }) => {
    await page.goto(`/?test-scenario=${scenario}`);
    const composer = page.getByRole('textbox', { name: 'Message Pi' });
    const send = page.getByRole('button', {
      name: 'Send Message',
      exact: true,
    });
    await dropFiles(composer, transferFiles());
    await expect(
      page.getByRole('button', {
        name: 'Remove synthetic data.bin',
        exact: true,
      }),
    ).toHaveCount(2);
    await composer.fill(attachmentText(scenario));
    await composer.press('Escape');
    await expect(send).toBeEnabled();
    await send.click();
    await waitForUpload(page);
    expect(
      await page.evaluate(
        (remote) =>
          window.__TAU_PI_SCENARIO__?.nativeInvocationCount(
            remote ? 'start_pi_remote' : 'start_pi',
          ),
        scenario === 'attachments-ssh',
      ),
    ).toBe(1);
    expect(
      await page.evaluate(
        (remote) =>
          window.__TAU_PI_SCENARIO__?.nativeInvocationCount(
            remote ? 'start_pi' : 'start_pi_remote',
          ),
        scenario === 'attachments-ssh',
      ),
    ).toBe(0);
    await expect(page.getByText('Sending…', { exact: true })).toBeVisible();
    await expect(send).not.toBeVisible();
    await composer.press('Enter');
    await releaseUpload(page);
    await expectAdmission(page);
    await expect(
      page.getByRole('button', {
        name: 'Remove synthetic data.bin',
        exact: true,
      }),
    ).toHaveCount(0);
    const snapshot = await page.evaluate(() =>
      window.__TAU_PI_SCENARIO__?.attachments(),
    );
    expect(snapshot?.files.map((file) => file.name)).toEqual([
      '1-synthetic_data.bin',
      '2-synthetic_data.bin',
    ]);
    expect(
      snapshot?.files.every((file) =>
        file.path.startsWith(
          scenario === 'attachments-ssh' ? '/remote/tmp/' : '/tmp/',
        ),
      ),
    ).toBe(true);
    const expectedSuffix = `Attached files:\n${snapshot!.files.map((file) => file.path).join('\n')}`;
    expect(snapshot?.wire).toBe(
      (attachmentText(scenario)
        ? attachmentText(scenario) +
          (scenario === 'attachments-command' ? ' ' : '\n\n')
        : '') + expectedSuffix,
    );
    await expect(page.getByLabel('Transcript')).not.toContainText(
      'tau-internal',
    );
    await expect(page.getByLabel('Transcript')).not.toContainText(
      '/tmp/tau-attachments',
    );
    await expect(composer).toHaveValue('');
  });
}

test('attachment command completion clears its hint and waits for an explicit send', async ({
  page,
}) => {
  await page.goto('/?test-scenario=attachments-command');
  const composer = page.getByRole('textbox', { name: 'Message Pi' });
  await dropFiles(composer, transferFiles());
  await composer.fill('/synthetic');
  await composer.press('Enter');
  await expect(
    page.getByText(
      'Complete the command with Tab, then send your attachments.',
      {
        exact: true,
      },
    ),
  ).toBeVisible();
  await composer.press('Tab');
  await expect(composer).toHaveValue('/synthetic ');
  await expect(
    page.getByRole('button', { name: 'Send Message', exact: true }),
  ).toBeEnabled();
  expect(
    await page.evaluate(() => window.__TAU_PI_SCENARIO__?.attachments()),
  ).toMatchObject({ discoveries: 0, prompts: 0 });
  await composer.press('Enter');
  await waitForUpload(page);
  await releaseUpload(page);
  await expectAdmission(page);
  await expect(composer).toHaveValue('');
});

for (const scenario of [
  'attachments-missing-helper',
  'attachments-collision',
  'attachments-wrong-provenance',
  'attachments-bad-status',
  'attachments-helper-rejected',
] as const) {
  test(`${scenario}: fails closed without dispatching the real prompt`, async ({
    page,
  }) => {
    await page.goto(`/?test-scenario=${scenario}`);
    const composer = page.getByRole('textbox', { name: 'Message Pi' });
    await dropFiles(composer, transferFiles());
    await composer.fill(attachmentText(scenario));
    await page
      .getByRole('button', { name: 'Send Message', exact: true })
      .click();
    if (
      scenario === 'attachments-bad-status' ||
      scenario === 'attachments-helper-rejected'
    ) {
      await waitForUpload(page);
      await releaseUpload(page);
    }
    await expect(page.getByText('Sending…', { exact: true })).toHaveCount(0);
    await expect
      .poll(() =>
        page.evaluate(
          () => window.__TAU_PI_SCENARIO__?.attachments()?.discoveries,
        ),
      )
      .toBe(1);
    await expect(composer).toHaveValue(attachmentText(scenario));
    await expect(
      page.getByRole('button', {
        name: 'Remove synthetic data.bin',
        exact: true,
      }),
    ).toHaveCount(2);
    expect(
      await page.evaluate(
        () => window.__TAU_PI_SCENARIO__?.attachments()?.prompts,
      ),
    ).toBe(0);
    await expect(page.getByLabel('Transcript')).not.toContainText(
      'Attached files:',
    );
  });
}

test('rejected admission preserves original files and a newer editable draft without automatic replay', async ({
  page,
}) => {
  await page.goto('/?test-scenario=attachments-rejected');
  const composer = page.getByRole('textbox', { name: 'Message Pi' });
  await dropFiles(composer, transferFiles());
  await composer.fill(attachmentText('attachments-rejected'));
  await page.getByRole('button', { name: 'Send Message', exact: true }).click();
  await waitForUpload(page);
  await composer.fill('Keep this newer synthetic draft');
  await releaseUpload(page);
  await expectAdmission(page);
  await expect(composer).toHaveValue('Keep this newer synthetic draft');
  await expect(
    page.getByRole('button', { name: 'Restore', exact: true }),
  ).toBeVisible();
  await expect(page.getByLabel('Transcript')).not.toContainText(
    'SYNTHETIC_ADMISSION_FAILURE',
  );
});

for (const scenario of [
  'attachments-steer',
  'attachments-follow-up',
] as const) {
  test(`${scenario}: discovers the helper afresh and stages before queueing`, async ({
    page,
  }) => {
    await page.goto(`/?test-scenario=${scenario}`);
    const composer = page.getByRole('textbox', { name: 'Message Pi' });
    await expect(
      page.getByRole('button', { name: 'Stop Pi', exact: true }),
    ).toBeVisible();
    await dropFiles(composer, transferFiles());
    await composer.fill(attachmentText(scenario));
    await composer.press(
      scenario === 'attachments-steer' ? 'Enter' : 'ControlOrMeta+Enter',
    );
    await waitForUpload(page);
    await releaseUpload(page);
    await expectAdmission(page);
    await expect(composer).toHaveValue('');
    await expect(
      page.getByRole('button', {
        name: 'Remove synthetic data.bin',
        exact: true,
      }),
    ).toHaveCount(0);
  });
}

test('cancellation restores the full draft and ignores late staging success', async ({
  page,
}) => {
  await page.goto('/?test-scenario=attachments-cancel');
  const composer = page.getByRole('textbox', { name: 'Message Pi' });
  await dropFiles(composer, transferFiles());
  await composer.fill('Keep my original draft');
  await composer.press('Enter');
  await waitForUpload(page);
  await page.getByRole('button', { name: 'Cancel Upload' }).click();
  await expect(composer).toHaveValue('Keep my original draft');
  await releaseUpload(page);
  await expect(
    page.getByRole('button', { name: 'Remove synthetic data.bin' }),
  ).toHaveCount(2);
  await expect(
    page.getByRole('button', { name: 'Send Message' }),
  ).toBeEnabled();
});

test('switching chats during upload keeps delivery in the original conversation', async ({
  page,
}) => {
  await page.goto('/?test-scenario=attachments-navigation');
  const composer = page.getByRole('textbox', { name: 'Message Pi' });
  await dropFiles(page.getByLabel('Transcript'), transferFiles());
  await composer.fill(attachmentText('attachments-navigation'));
  await page.getByRole('button', { name: 'Send Message', exact: true }).click();
  await waitForUpload(page);
  await page
    .getByRole('complementary', { name: 'Projects and Sessions' })
    .getByRole('button', { name: /^(?:Unread )?Backup(?: |$)/ })
    .click();
  await expect(composer).toHaveValue('');
  await composer.fill('Separate draft');
  await releaseUpload(page);
  await expectAdmission(page);
  await expect(composer).toHaveValue('Separate draft');
  await expect(
    page.getByRole('button', {
      name: 'Remove synthetic data.bin',
      exact: true,
    }),
  ).toHaveCount(0);
  await expect(page.getByLabel('Transcript')).not.toContainText(
    'synthetic data.bin',
  );
});
