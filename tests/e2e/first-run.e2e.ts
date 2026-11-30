import { expect, test } from './fixtures';

const scenarioUrl = '/?test-scenario=empty-workspace';

test('prepares Pi then offers and navigates both project actions in the empty workspace', async ({
  page,
}) => {
  test.skip(
    process.env.TAURI_ENV_PLATFORM === 'ios',
    'Desktop-target public actions',
  );
  await test.step('shows preparation feedback while ownership is pending', async () => {
    await page.clock.install();
    await page.goto(`${scenarioUrl}&ownership-delay=3000`);
    await expect(page.locator('.first-run-preparing')).toContainText(
      'Preparing Pi',
    );
    await expect(
      page.getByRole('button', { name: 'Open Local Project' }),
    ).toHaveCount(0);
    const localProject = page.getByRole('button', {
      name: 'Open Local Project',
    });
    await page.clock.fastForward(3_000);
    await expect(localProject).toBeVisible();
    await expect(localProject).toBeFocused();
    await expect(page.locator('.first-run-preparing')).toHaveCount(0);
    for (const command of [
      'plugin:window|show',
      'update_snapshot',
      'set_check_for_updates_menu_enabled',
      'pending_quit_request',
    ]) {
      expect(
        await page.evaluate(
          (name) => window.__TAU_PI_SCENARIO__?.nativeInvocationCount(name),
          command,
        ),
        command,
      ).toBe(1);
    }
    await localProject.click();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await page.getByRole('button', { name: 'Open Remote Project' }).click();
    await expect(
      page.getByRole('dialog', { name: 'SSH Connection' }),
    ).toBeVisible();
  });

  await test.step('returns to home after closing remote project', async () => {
    await page.keyboard.press('Escape');
    await expect(
      page.getByRole('dialog', { name: 'SSH Connection' }),
    ).toHaveCount(0);
    await page.mouse.move(0, 0);
    await expect(page.locator('.first-run-version')).toBeVisible();
    await expect(page.getByText('Open a project', { exact: true })).toHaveCount(
      0,
    );
    await expect(
      page.getByText('Choose a local folder or connect over SSH.'),
    ).toHaveCount(0);
    await expect(page.getByLabel('Projects and Sessions')).toHaveCount(0);
    await expect(page.locator('.session-header')).toHaveCount(0);
    await expect(page.getByRole('textbox', { name: 'Message Pi' })).toHaveCount(
      0,
    );
    const remoteProject = page.getByRole('button', {
      name: 'Open Remote Project',
    });
    await remoteProject.click();
    const dialog = page.getByRole('dialog', { name: 'SSH Connection' });
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(remoteProject).toBeFocused();
  });
});
