import { expect, test } from './fixtures';

// Run with TAURI_ENV_PLATFORM=ios so Playwright builds the iOS frontend variant.
test.use({ hasTouch: true, viewport: { width: 402, height: 874 } });
test.skip(
  process.env.TAURI_ENV_PLATFORM !== 'ios',
  'Requires the iOS frontend target',
);

const destination = 'dev@build.example -p 2222';
const fingerprint = `SHA256:${'A'.repeat(43)}`;
const wrongFingerprint = `SHA256:${'B'.repeat(42)}A`;
const directory = '/home/dev/Project Space';

test('loads the iOS workspace without desktop integrations and keeps remote dialog focus', async ({
  page,
}) => {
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
  const pin = dialog.getByRole('textbox', { name: 'Host Fingerprint' });
  const path = dialog.getByRole('textbox', { name: 'Remote Directory' });
  const connect = dialog.getByRole('button', { name: 'Connect', exact: true });
  const alert = dialog.getByRole('alert');
  // Exercise the first tap before another control changes focus or hover state.
  await remote.tap();
  await expect(input).toBeFocused();
  await dialog.getByRole('button', { name: 'Copy Public Key' }).tap();
  await expect(dialog.getByRole('status')).toHaveText('Public key copied.');

  await connect.tap();
  await expect(alert).toHaveText('Enter an SSH connection string.');
  await input.fill(destination);
  await pin.fill('not a fingerprint');
  await connect.tap();
  await expect(alert).toHaveText(
    'Enter the host’s Ed25519 SHA256 fingerprint.',
  );
  await pin.fill(wrongFingerprint);
  await path.fill('relative/path');
  await connect.tap();
  await expect(alert).toHaveText('Enter an absolute remote directory path.');
  expect(
    await page.evaluate(() =>
      window.__TAU_PI_SCENARIO__?.nativeInvocationCount('probe_remote_project'),
    ),
  ).toBe(0);

  await path.fill(directory);
  await connect.tap();
  const checking = dialog.getByRole('button', { name: 'Checking…' });
  await expect(checking).toBeDisabled();
  await expect(input).not.toBeEditable();
  await expect(pin).not.toBeEditable();
  await expect(path).not.toBeEditable();
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeDisabled();
  await dialog.locator('form').dispatchEvent('submit');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  expect(
    await page.evaluate(() =>
      window.__TAU_PI_SCENARIO__?.nativeInvocationCount('probe_remote_project'),
    ),
  ).toBe(1);
  await page.clock.fastForward(5_000);
  await expect(alert).toHaveText(/The host key could not be verified/);
  await expect(input).toHaveValue(destination);
  await expect(pin).toHaveValue(wrongFingerprint);
  await expect(path).toHaveValue(directory);

  await pin.fill(fingerprint);
  await path.press('Enter');
  await expect(alert).toHaveText(
    'Could not connect to the remote host. Check the SSH connection and try again.',
  );
  await connect.tap();
  await expect(alert).toHaveText(
    'This remote directory listing is too large. Enter a narrower directory path and try again.',
  );
  await expect(path).toHaveValue(directory);
  await connect.tap();
  const result = page.getByRole('dialog', { name: 'Remote Working Directory' });
  await expect(
    result.getByText('/srv/Project Space', { exact: true }),
  ).toBeVisible();
  await expect(
    result
      .getByRole('list', { name: 'Remote subdirectories' })
      .getByRole('listitem'),
  ).toHaveText('src');
  await expect(result.getByRole('textbox')).toHaveCount(0);
  await expect(result.getByRole('button')).toHaveCount(1);
  const close = result.getByRole('button', { name: 'Close' });
  await expect(close).toBeFocused();
  await close.tap();
  await expect(result).toHaveCount(0);
  await expect(remote).toBeFocused();

  await remote.tap();
  await expect(input).toHaveValue(destination);
  await expect(pin).toHaveValue(fingerprint);
  await expect(path).toHaveValue(directory);
  await dialog.getByRole('button', { name: 'Cancel' }).tap();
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

  for (const [command, count] of Object.entries({
    claim_pi_frontend: 1,
    load_workspace: 1,
    ios_ssh_setup: 1,
    ios_ssh_public_key: 1,
    'plugin:clipboard-manager|write_text': 1,
    probe_remote_project: 4,
    list_remote_directories: 0,
    import_remote_project: 0,
    start_pi: 0,
    start_pi_remote: 0,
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

test('prefills the saved SSH setup in a fresh dialog', async ({ page }) => {
  await page.goto('/?test-scenario=empty-workspace&ios-ssh-setup=saved');
  const open = page.getByRole('button', { name: 'Open Remote Project' });
  await open.tap();
  const dialog = page.getByRole('dialog', { name: 'SSH Connection' });
  await expect(
    dialog.getByRole('textbox', { name: 'SSH Connection String' }),
  ).toHaveValue(destination);
  await expect(
    dialog.getByRole('textbox', { name: 'Host Fingerprint' }),
  ).toHaveValue(fingerprint);
  await expect(
    dialog.getByRole('textbox', { name: 'Remote Directory' }),
  ).toHaveValue(directory);

  await dialog
    .getByRole('textbox', { name: 'SSH Connection String' })
    .fill('dev@build.example -p 2223');
  await expect(
    dialog.getByRole('textbox', { name: 'Host Fingerprint' }),
  ).toHaveValue('');
  await dialog.getByRole('button', { name: 'Connect', exact: true }).tap();
  await expect(dialog.getByRole('alert')).toHaveText(
    'Enter the host’s Ed25519 SHA256 fingerprint.',
  );
});

test('a late saved setup does not overwrite edits', async ({ page }) => {
  await page.clock.install();
  await page.goto('/?test-scenario=empty-workspace&ios-ssh-setup=delayed');
  await page.getByRole('button', { name: 'Open Remote Project' }).tap();
  const dialog = page.getByRole('dialog', { name: 'SSH Connection' });
  await expect(dialog.getByRole('status')).toHaveText(
    'Loading saved SSH setup…',
  );
  const input = dialog.getByRole('textbox', { name: 'SSH Connection String' });
  await input.fill('me@somewhere.example');
  await page.clock.fastForward(5_000);
  await expect(dialog.getByRole('status')).toHaveCount(0);
  await expect(input).toHaveValue('me@somewhere.example');
  await expect(
    dialog.getByRole('textbox', { name: 'Host Fingerprint' }),
  ).toHaveValue('');
  await expect(input).toBeFocused();
});
