import type { Page } from '@playwright/test';

import {
  firstPrompt,
  firstReply,
  interruptedPrompt,
  interruptedReply,
  iosRemoteChild,
  iosRemoteProjectName,
  iosRemoteRoot,
  iosSshSavedSetup,
  mainReply,
  newRemoteSession,
  savedReply,
} from '../support/pi-scenario/ios-remote-project';

import { expect, test } from './fixtures';
import { releaseGate, waitForGate } from './pi-scenario-gates';

// Run with TAURI_ENV_PLATFORM=ios so Playwright builds the iOS frontend variant.
test.use({ hasTouch: true, viewport: { width: 402, height: 874 } });
test.skip(
  process.env.TAURI_ENV_PLATFORM !== 'ios',
  'Requires the iOS frontend target',
);

const {
  connectionString: destination,
  hostFingerprint: fingerprint,
  workingDirectory: directory,
} = iosSshSavedSetup;
const wrongFingerprint = `SHA256:${'B'.repeat(42)}A`;

function nativeCount(page: Page, command: string): Promise<number> {
  return page.evaluate(
    (name) => window.__TAU_PI_SCENARIO__!.nativeInvocationCount(name),
    command,
  );
}

function promptCount(page: Page): Promise<number> {
  return page.evaluate(
    () =>
      window
        .__TAU_PI_SCENARIO__!.timeline()
        .filter(
          (entry) =>
            entry.kind === 'request' && entry.request.type === 'prompt',
        ).length,
  );
}

async function expectNoDesktopCalls(page: Page): Promise<void> {
  for (const command of [
    'start_pi',
    'import_project',
    'read_model_scope',
    'pending_quit_request',
    'set_check_for_updates_menu_enabled',
    'get_dismissed_update_version',
    'update_snapshot',
    'plugin:window|show',
    'plugin:dialog|open',
  ]) {
    expect(await nativeCount(page, command), command).toBe(0);
  }
}

test('mocked iOS IPC: loads without desktop integrations and keeps remote dialog focus', async ({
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
  const result = page.getByRole('dialog', {
    name: 'Choose Remote Working Directory',
  });
  await expect(
    result.getByRole('option', {
      name: `Select ${iosRemoteRoot}`,
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    result.getByRole('option', { name: 'src', exact: true }),
  ).toBeVisible();
  await expect(
    result.getByRole('textbox', { name: 'Filter Remote Directories' }),
  ).toBeFocused();
  await page.keyboard.press('Escape');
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
    start_pi_remote: 0,
  })) {
    expect(await nativeCount(page, command), command).toBe(count);
  }
  await expectNoDesktopCalls(page);
});

test('mocked iOS IPC: browses and opens one remote project, sends a tool turn, and reconnects explicitly', async ({
  page,
}) => {
  const time = new Date('2026-01-02T12:00:00Z');
  await page.clock.install({ time });
  await page.clock.pauseAt(time);
  await page.goto('/?test-scenario=ios-remote-project');
  const setup = page.getByRole('dialog', { name: 'SSH Connection' });
  const picker = page.getByRole('dialog', {
    name: 'Choose Remote Working Directory',
  });
  const selectRoot = picker.getByRole('option', {
    name: `Select ${iosRemoteRoot}`,
    exact: true,
  });
  const sidebar = page.getByLabel('Projects and Sessions');
  const remoteProject = sidebar.getByRole('button', {
    name: iosRemoteProjectName,
    exact: true,
  });
  const composer = page.getByRole('textbox', { name: 'Message Pi' });
  const transcript = page.getByLabel('Transcript');
  const send = page.getByRole('button', { name: 'Send Message' });

  await page.getByRole('button', { name: 'Open Remote Project' }).tap();
  await expect(
    setup.getByRole('textbox', { name: 'Host Fingerprint' }),
  ).toHaveValue(fingerprint);
  await setup.getByRole('button', { name: 'Connect', exact: true }).tap();
  await expect(selectRoot).toBeVisible();
  await picker.getByRole('option', { name: 'src', exact: true }).tap();
  await expect(
    picker.getByRole('option', {
      name: `Select ${iosRemoteChild}`,
      exact: true,
    }),
  ).toBeVisible();
  await picker.getByRole('option', { name: 'Go Back', exact: true }).tap();
  await expect(selectRoot).toBeVisible();
  expect(await nativeCount(page, 'import_remote_project')).toBe(0);
  await selectRoot.tap();
  await expect(picker).toHaveCount(0);
  await expect(remoteProject).toBeVisible();
  await expect(transcript).toContainText(mainReply);

  await page.getByRole('button', { name: 'Open Project', exact: true }).tap();
  await page.getByRole('menuitem', { name: 'Open Remote Project' }).tap();
  await setup.getByRole('button', { name: 'Connect', exact: true }).tap();
  await selectRoot.tap();
  await expect(picker).toHaveCount(0);
  await expect(remoteProject).toHaveCount(1);
  await expect(sidebar.getByRole('button', { name: /^Main\b/ })).toHaveCount(1);
  await expect(sidebar.getByRole('button', { name: /^Backup\b/ })).toHaveCount(
    1,
  );
  expect(await nativeCount(page, 'list_remote_directories')).toBe(2);
  expect(await nativeCount(page, 'import_remote_project')).toBe(2);
  expect(await nativeCount(page, 'start_pi_remote')).toBe(1);

  await page.getByRole('button', { name: 'New Session', exact: true }).tap();
  await expect(
    page.getByRole('heading', { name: 'New Session' }),
  ).toBeVisible();
  await composer.fill(firstPrompt);
  await expect(send).toBeEnabled();
  expect(await promptCount(page)).toBe(0);
  await send.tap();
  await waitForGate(page, 'ios-remote-tool-running');
  await expect(transcript).toContainText(firstPrompt);
  const tool = transcript.getByRole('button', { name: /^bash\b/ });
  await expect(tool.getByText('pwd', { exact: true })).toBeVisible();
  await expect(tool.getByRole('status', { name: 'Running' })).toBeVisible();
  await releaseGate(page, 'ios-remote-tool-running');
  await expect(transcript).toContainText(firstReply);
  await expect(composer).toBeEnabled();
  const firstRow = sidebar.locator(
    `[data-session-id="${newRemoteSession.sessionId}"] .session-select`,
  );
  await expect(firstRow).toHaveAttribute('aria-current', 'page');
  await expect(
    page.getByRole('button', { name: 'Stop', exact: true }),
  ).toHaveCount(0);
  await page.clock.runFor(3_200);

  const backup = sidebar.locator(
    '[data-session-id="session-backup"] .session-select',
  );
  await backup.tap();
  await expect(backup).toHaveAttribute('aria-current', 'page');
  await expect(transcript).toContainText(savedReply);
  await expect(transcript).not.toContainText(firstReply);
  await composer.fill(interruptedPrompt);
  await send.tap();
  await waitForGate(page, 'before-ios-remote-process-failure');
  await expect(transcript).toContainText(interruptedReply);
  const draft = 'Keep my next remote request unsent';
  await composer.fill(draft);

  const reconnect = page.getByRole('button', {
    name: 'Reconnect',
    exact: true,
  });
  await releaseGate(page, 'before-ios-remote-process-failure');
  await waitForGate(page, 'after-ios-remote-bridge-error');
  await expect(reconnect).toBeDisabled();
  await releaseGate(page, 'after-ios-remote-bridge-error');
  await waitForGate(page, 'after-ios-remote-process-exit');
  await expect(reconnect).toBeEnabled();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(transcript).toContainText(interruptedReply);
  await releaseGate(page, 'after-ios-remote-process-exit');

  await firstRow.tap();
  await expect(transcript).toContainText(firstReply);
  await expect(reconnect).toHaveCount(0);
  await backup.tap();
  await expect(reconnect).toBeEnabled();
  await expect(transcript).toContainText(interruptedReply);
  expect(await nativeCount(page, 'start_pi_remote')).toBe(3);
  expect(await promptCount(page)).toBe(2);

  await reconnect.tap();
  await expect(reconnect).toHaveCount(0);
  await expect(composer).toHaveValue(draft);
  await expect(transcript).toContainText(interruptedReply);
  await expect(transcript).toContainText(savedReply);
  expect(await nativeCount(page, 'start_pi_remote')).toBe(4);
  expect(await promptCount(page)).toBe(2);
  await expectNoDesktopCalls(page);
});

test('mocked iOS IPC: retries the original startup without editing setup or resending', async ({
  page,
}) => {
  await page.goto('/?test-scenario=remote-phantom-prompt-process-exit');
  const composer = page.getByRole('textbox', { name: 'Message Pi' });
  await expect(composer).toBeEnabled();
  await page.getByRole('button', { name: 'New Session', exact: true }).tap();
  const draft = 'Keep this remote first prompt';
  await composer.fill(draft);
  await page.getByRole('button', { name: 'Send Message' }).tap();
  const dialog = page.getByRole('dialog');
  await waitForGate(page, 'before-remote-phantom-prompt-process-failure');
  await releaseGate(page, 'before-remote-phantom-prompt-process-failure');
  await waitForGate(page, 'after-remote-phantom-prompt-bridge-error');
  await expect(dialog.getByRole('alert')).toHaveText(
    'The remote Pi connection failed. Check the connection and try again.',
  );
  await releaseGate(page, 'after-remote-phantom-prompt-bridge-error');
  await waitForGate(page, 'after-remote-phantom-prompt-process-exit');
  await expect(dialog.getByRole('alert')).toHaveText(
    'The remote Pi process stopped unexpectedly. Check the connection and try again.',
  );
  await expect(
    dialog.locator(
      'input:not([readonly]), textarea:not([readonly]), [contenteditable="true"]',
    ),
  ).toHaveCount(0);
  await expect(
    dialog.getByRole('button', { name: 'Copy Public Key' }),
  ).toHaveCount(0);
  await expect(
    dialog.getByRole('button', { name: 'Connect', exact: true }),
  ).toHaveCount(0);
  expect(await nativeCount(page, 'start_pi_remote')).toBe(2);
  await releaseGate(page, 'after-remote-phantom-prompt-process-exit');

  await dialog.getByRole('button', { name: 'Retry', exact: true }).tap();
  await expect(dialog).toHaveCount(0);
  await expect(composer).toBeEnabled();
  await expect(composer).toHaveValue(draft);
  await expect(
    page.getByRole('button', { name: 'Send Message' }),
  ).toBeEnabled();
  expect(await nativeCount(page, 'start_pi_remote')).toBe(3);
  expect(await nativeCount(page, 'ios_ssh_setup')).toBe(0);
  expect(await nativeCount(page, 'probe_remote_project')).toBe(0);
  expect(await nativeCount(page, 'import_remote_project')).toBe(0);
  expect(await promptCount(page)).toBe(0);
  await expectNoDesktopCalls(page);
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
