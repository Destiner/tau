import { expect, test } from './fixtures';

// Run with TAURI_ENV_PLATFORM=ios so Playwright builds the iOS frontend variant.
test.use({ hasTouch: true, viewport: { width: 402, height: 874 } });

test('loads the iOS workspace without desktop integrations and keeps remote dialog focus', async ({
  page,
}) => {
  test.skip(
    process.env.TAURI_ENV_PLATFORM !== 'ios',
    'Requires the iOS frontend target',
  );
  await page.clock.install();
  await page.goto('/?test-scenario=empty-workspace&ownership-delay=3000');
  await expect(
    page.getByRole('status', { name: 'Loading workspace' }),
  ).toBeVisible();
  await page.clock.fastForward(3_000);

  const remote = page.getByRole('button', { name: 'Open Remote Project' });
  await expect(page.locator('.first-run-version-number')).toHaveText(
    /\d+\.\d+\.\d+/,
  );
  await expect(page.getByRole('status')).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Open Local Project' }),
  ).toHaveCount(0);
  await expect(remote).toBeFocused();
  await expect(page.getByRole('tooltip')).toHaveCount(0);

  const dialog = page.getByRole('dialog', { name: 'SSH Connection' });
  const input = dialog.getByRole('textbox', { name: 'SSH Connection String' });
  // Exercise the first tap before another control changes focus or hover state.
  await remote.tap();
  await expect(input).toBeFocused();
  await expect(input).toHaveCSS('font-size', '16px');
  await dialog.getByRole('button', { name: 'Cancel' }).tap();
  await expect(dialog).toHaveCount(0);
  await expect(remote).toBeFocused();

  await page
    .locator('.first-run-titlebar')
    .dispatchEvent('mousedown', { button: 0, detail: 1 });
  await page
    .locator('.first-run-titlebar')
    .dispatchEvent('dblclick', { button: 0, detail: 2 });
  const projectMenu = page.getByRole('button', {
    name: 'Open Project',
    exact: true,
  });
  await projectMenu.tap();
  await expect(
    page.getByRole('menuitem', { name: 'Open Remote Project' }),
  ).toBeVisible();
  await expect(
    page.getByRole('menuitem', { name: 'Open Local Project' }),
  ).toHaveCount(0);
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'Open Command Palette' }).tap();
  const palette = page.getByRole('dialog', { name: 'Command Palette' });
  await expect(
    palette.getByRole('option', { name: /Open Remote Project/ }),
  ).toBeVisible();
  await expect(
    palette.getByRole('option', { name: /Open Local Project|Quit Tau|Update/ }),
  ).toHaveCount(0);
  await page.keyboard.press('Escape');

  await remote.tap();
  await input.fill('ssh build.example');
  await input.press('Enter');
  await expect(dialog.getByRole('alert')).toHaveText(
    'Remote connections are unavailable in this version of Tau for iOS.',
  );
  await expect(input).toHaveValue('ssh build.example');
  await dialog.getByRole('button', { name: 'Cancel' }).tap();
  await expect(remote).toBeFocused();

  for (const [command, count] of Object.entries({
    claim_pi_frontend: 1,
    load_workspace: 1,
    probe_remote_project: 1,
    pending_quit_request: 0,
    set_check_for_updates_menu_enabled: 0,
    get_dismissed_update_version: 0,
    update_snapshot: 0,
    'plugin:window|show': 0,
    'plugin:dialog|open': 0,
  })) {
    expect(
      await page.evaluate(
        (name) => window.__TAU_PI_SCENARIO__?.nativeInvocationCount(name),
        command,
      ),
      command,
    ).toBe(count);
  }
});
