import type { Locator, Page } from '@playwright/test';

import { archivedReply } from '../support/pi-scenario/archived-sessions-review';
import {
  firstPrompt,
  firstReply,
  interruptedPrompt,
  interruptedReply,
  iosRemoteChild,
  iosRemoteHome,
  iosRemoteProjectName,
  iosRemoteRoot,
  iosSshOtherDestination,
  iosSshOtherFingerprint,
  iosSshSavedSetup,
  mainReply,
  newRemoteSession,
  savedReply,
} from '../support/pi-scenario/ios-remote-project';

import { expect, pauseClock, test } from './fixtures';
import { releaseGate, waitForGate } from './pi-scenario-gates';

// Run with TAURI_ENV_PLATFORM=ios so Playwright builds the iOS frontend variant.
test.use({ hasTouch: true, viewport: { width: 402, height: 874 } });
test.skip(
  process.env.TAURI_ENV_PLATFORM !== 'ios',
  'Requires the iOS frontend target',
);

const { connectionString: destination, hostFingerprint: fingerprint } =
  iosSshSavedSetup;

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

async function setVisibleViewport(
  page: Page,
  height: number,
  offsetTop = 0,
  event: 'resize' | 'scroll' = 'resize',
): Promise<void> {
  // Model WKWebView changing the visible area without resizing the layout viewport.
  // This is a geometry regression, not software-keyboard emulation.
  await page.evaluate(
    ({ height, offsetTop, event }) => {
      const viewport = window.visualViewport!;
      Object.defineProperties(viewport, {
        height: { configurable: true, value: height },
        offsetTop: { configurable: true, value: offsetTop },
      });
      viewport.dispatchEvent(new Event(event));
    },
    { height, offsetTop, event },
  );
}

async function expectHittable(
  locator: Locator,
  {
    minHeight = 0,
    minWidth = 0,
  }: { minHeight?: number; minWidth?: number } = {},
): Promise<void> {
  await expect
    .poll(() =>
      locator.evaluate(
        (element, { minHeight, minWidth }) => {
          const viewport = window.visualViewport!;
          const { top, bottom, left, right, width, height } =
            element.getBoundingClientRect();
          const hit = document.elementFromPoint(
            left + width / 2,
            top + height / 2,
          );
          return {
            fits:
              top >= viewport.offsetTop - 1 &&
              bottom <= viewport.offsetTop + viewport.height + 1 &&
              left >= viewport.offsetLeft - 1 &&
              right <= viewport.offsetLeft + viewport.width + 1,
            sized: height >= minHeight && width >= minWidth,
            hittable: element.contains(hit),
          };
        },
        { minHeight, minWidth },
      ),
    )
    .toEqual({ fits: true, sized: true, hittable: true });
}

async function expectInactivePane(pane: Locator): Promise<void> {
  await expect(pane).toHaveCount(1);
  await expect(pane).toBeHidden();
  await expect
    .poll(() =>
      pane.evaluate((element) => ({
        inert: Boolean(element.closest('[inert]')),
        focused: element.contains(document.activeElement),
      })),
    )
    .toEqual({ inert: true, focused: false });
}

async function expectFollowingEnd(transcript: Locator): Promise<void> {
  await expect
    .poll(() =>
      transcript.evaluate(
        (element) =>
          element.scrollHeight - element.clientHeight - element.scrollTop,
      ),
    )
    .toBeLessThan(3);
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
  const connect = dialog.getByRole('button', { name: 'Connect', exact: true });
  const alert = dialog.getByRole('alert');
  // Exercise the first tap before another control changes focus or hover state.
  await remote.tap();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('');
  await expect(dialog.getByRole('textbox')).toHaveCount(1);
  await expect(
    dialog.getByRole('button', { name: 'Copy Public Key' }),
  ).toHaveCount(0);
  await expect(
    dialog.getByRole('button', { name: 'Trust and Connect' }),
  ).toHaveCount(0);

  await connect.tap();
  await expect(alert).toHaveText('Enter an SSH connection string.');
  expect(await nativeCount(page, 'ios_ssh_host')).toBe(0);
  await input.fill('build.example');
  await connect.tap();
  await expect(alert).toContainText('user@host');
  expect(await nativeCount(page, 'probe_remote_project')).toBe(0);

  await input.fill(destination);
  await input.press('Enter');
  await expect(dialog.getByText(fingerprint, { exact: true })).toBeVisible();
  await expect(dialog.getByRole('textbox')).toHaveCount(1);
  await expect(
    dialog.getByRole('button', { name: 'Copy Public Key' }),
  ).toHaveCount(0);
  expect(await nativeCount(page, 'probe_remote_project')).toBe(0);
  await dialog.getByRole('button', { name: 'Trust and Connect' }).tap();
  const result = page.getByRole('dialog', {
    name: 'Choose Remote Working Directory',
  });
  await expect(
    result.getByRole('option', {
      name: `Select ${iosRemoteHome}`,
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    result.getByRole('option', { name: iosRemoteProjectName, exact: true }),
  ).toBeVisible();
  await expect(
    result.getByRole('textbox', { name: 'Filter Remote Directories' }),
  ).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(result).toHaveCount(0);
  await expect(remote).toBeFocused();

  await remote.tap();
  await expect(input).toHaveValue(destination);
  await expect(dialog.getByText(fingerprint, { exact: true })).toHaveCount(0);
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
    ios_ssh_host: 2,
    ios_ssh_public_key: 0,
    probe_remote_project: 1,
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
  await pauseClock(page);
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
  const remoteProject = sidebar
    .locator('.project-select')
    .filter({ hasText: iosRemoteProjectName });
  const composer = page.getByRole('textbox', { name: 'Message Pi' });
  const transcript = page.getByLabel('Transcript');
  const send = page.getByRole('button', { name: 'Send Message' });
  const back = page.getByRole('button', { name: 'Back to Sessions' });
  const conversation = page.locator('.session-pane');
  const main = sidebar.locator(
    '[data-session-id="session-main"] .session-select',
  );
  const backup = sidebar.locator(
    '[data-session-id="session-backup"] .session-select',
  );
  const openProject = page.getByRole('button', {
    name: 'Open Project',
    exact: true,
  });
  const openRemote = page.getByRole('menuitem', {
    name: 'Open Remote Project',
  });
  const connect = setup.getByRole('button', { name: 'Connect', exact: true });
  const filter = picker.getByRole('textbox', {
    name: 'Filter Remote Directories',
  });

  const firstOpen = page.getByRole('button', { name: 'Open Remote Project' });
  await expectHittable(firstOpen, { minHeight: 44 });
  await firstOpen.tap();
  const connectionString = setup.getByRole('textbox', {
    name: 'SSH Connection String',
  });
  await expect(connectionString).toHaveValue(destination);
  await expect(connectionString).toBeFocused();
  await setVisibleViewport(page, 510, 40);
  await page.clock.runFor(50);
  await expectHittable(connectionString);
  await expectHittable(connect, { minHeight: 44 });
  await connect.tap();
  await expect(filter).toBeFocused();
  await expectHittable(filter);
  const browseProject = picker.getByRole('option', {
    name: iosRemoteProjectName,
    exact: true,
  });
  await expectHittable(browseProject, { minHeight: 44 });
  await browseProject.tap();
  await expectHittable(selectRoot, { minHeight: 44 });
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
  await setVisibleViewport(page, 874);
  await page.clock.runFor(50);
  await expect(transcript).toContainText(mainReply);
  await expectInactivePane(sidebar);
  await expectHittable(conversation, { minWidth: 380 });
  await expect(composer).not.toBeFocused();
  await expectHittable(back, { minHeight: 44, minWidth: 44 });

  const model = page.getByRole('combobox', { name: 'Model', exact: true });
  const effort = page.getByRole('combobox', { name: 'Thinking Effort' });
  await expect(send).toHaveCSS('height', '22px');
  await expect(send).toHaveCSS('width', '22px');
  await expect(model).toHaveCSS('height', '22px');
  await model.tap();
  const search = page.getByRole('searchbox', { name: 'Search Models' });
  await expect(search).toHaveCSS('height', '28px');
  const modelRow = page
    .getByRole('listbox', { name: 'Models' })
    .getByRole('option')
    .first();
  await expectHittable(modelRow);
  expect((await modelRow.boundingBox())!.height).toBeLessThan(44);
  await search.press('Escape');
  await effort.tap();
  await expect(page.getByRole('option').first()).toHaveCSS('height', '24px');
  await page.keyboard.press('Escape');

  const layoutHeight = await page.evaluate(() => window.innerHeight);
  await composer.tap();
  await expect(composer).toBeFocused();
  await setVisibleViewport(page, 410);
  await page.clock.runFor(100);
  await expectHittable(composer);
  await expectHittable(send);
  await expectFollowingEnd(transcript);
  const sendY = (await send.boundingBox())!.y;
  await setVisibleViewport(page, 410, 64, 'scroll');
  await page.clock.runFor(100);
  await expect
    .poll(async () => Math.abs((await send.boundingBox())!.y - sendY - 64))
    .toBeLessThan(2);
  await expectHittable(send);
  expect(await page.evaluate(() => window.innerHeight)).toBe(layoutHeight);

  await transcript.evaluate((element) => {
    element.scrollTop = 1200;
    element.dispatchEvent(new Event('scroll'));
  });
  await page.clock.runFor(350);
  const anchor = await transcript.evaluate((element) => {
    const top = element.getBoundingClientRect().top;
    const row = [...element.querySelectorAll('[data-index]')].find(
      (item) => item.getBoundingClientRect().top >= top,
    )!;
    return {
      index: row.getAttribute('data-index'),
      offset: row.getBoundingClientRect().top - top,
    };
  });
  const anchoredRow = transcript.locator(`[data-index="${anchor.index}"]`);
  const expectReaderAnchor = (): Promise<void> =>
    expect
      .poll(() =>
        anchoredRow.evaluate(
          (row, offset) =>
            Math.abs(
              row.getBoundingClientRect().top -
                row.closest('.transcript')!.getBoundingClientRect().top -
                offset,
            ),
          anchor.offset,
        ),
      )
      .toBeLessThan(3);
  await setVisibleViewport(page, 874);
  await page.clock.runFor(100);
  await expectHittable(send);
  await expectReaderAnchor();

  const mainDraft = 'Keep this draft with Main\nSecond line of the Main draft';
  await composer.fill(mainDraft);
  const activeWrites = await nativeCount(page, 'set_active_session');
  await back.tap();
  await expectInactivePane(conversation);
  await expectHittable(sidebar, { minWidth: 380 });
  await expect
    .poll(() =>
      sidebar.evaluate((element) => element.contains(document.activeElement)),
    )
    .toBe(true);
  expect(await nativeCount(page, 'set_active_session')).toBe(activeWrites);
  await expect(main).toHaveAttribute('aria-current', 'page');
  await expectHittable(main, { minHeight: 44 });
  const mainBox = (await main.boundingBox())!;
  await main.tap({ position: { x: mainBox.width - 8, y: mainBox.height / 2 } });
  await expectInactivePane(sidebar);
  await expect(composer).toHaveValue(mainDraft);
  await expect(composer).not.toBeFocused();
  await page.clock.runFor(100);
  await expectReaderAnchor();
  expect(await nativeCount(page, 'start_pi_remote')).toBe(1);

  await back.tap();
  await openProject.tap();
  await openRemote.tap();
  await setup.getByRole('button', { name: 'Cancel' }).tap();
  await expect(openProject).toBeFocused();
  await expectInactivePane(conversation);
  await openProject.tap();
  await openRemote.tap();
  await connect.tap();
  await browseProject.tap();
  await selectRoot.tap();
  await expect(picker).toHaveCount(0);
  await expectInactivePane(sidebar);
  await expect(back).toBeFocused();
  await expect(composer).not.toBeFocused();
  await back.tap();
  await expect(remoteProject).toHaveCount(1);
  await expect(main).toHaveCount(1);
  await expect(sidebar.getByRole('button', { name: /^Backup\b/ })).toHaveCount(
    1,
  );
  expect(await nativeCount(page, 'list_remote_directories')).toBe(4);
  expect(await nativeCount(page, 'import_remote_project')).toBe(2);
  expect(await nativeCount(page, 'start_pi_remote')).toBe(1);

  await expectHittable(remoteProject, { minHeight: 44 });
  await remoteProject.tap();
  await expect(remoteProject).toHaveAttribute('aria-expanded', 'false');
  await expectInactivePane(conversation);
  await remoteProject.tap();
  await expect(remoteProject).toHaveAttribute('aria-expanded', 'true');
  const create = sidebar.getByRole('button', {
    name: `New Session in ${iosRemoteProjectName}`,
  });
  await expectHittable(create, { minHeight: 44, minWidth: 44 });
  await create.tap();
  await expectInactivePane(sidebar);
  const newSessionHeading = page.getByRole('heading', { name: 'New Session' });
  await expect(newSessionHeading).toBeVisible();

  await back.tap();
  await expectInactivePane(conversation);
  const newRow = sidebar.locator('.session-row.selected .session-select');
  await expect(newRow).toBeFocused();
  await expect(page.locator('.session-tooltip:visible')).toHaveCount(0);
  await expect(backup.getByText('Backup', { exact: true })).toBeVisible();
  await expectHittable(backup, { minHeight: 44 });
  await newRow.tap();
  await expect(newSessionHeading).toBeVisible();
  await expect(composer).not.toBeFocused();
  await composer.tap();
  await composer.fill('A long unsent draft\n'.repeat(32));
  await setVisibleViewport(page, 360, 32);
  await page.clock.runFor(100);
  await expect(composer).toBeFocused();
  await expectHittable(composer);
  expect(
    await composer.evaluate(
      (element) => element.scrollHeight > element.clientHeight,
    ),
  ).toBe(true);
  await expectHittable(send);
  const [firstLine, secondLine] = firstPrompt.split('\n') as [string, string];
  await composer.fill(firstLine);
  await expect(send).toBeEnabled();
  await composer.press('Enter');
  await expect(composer).toHaveValue(`${firstLine}\n`);
  expect(await promptCount(page)).toBe(0);
  await page.keyboard.insertText(secondLine);
  await expect(composer).toHaveValue(firstPrompt);
  await send.tap();
  await setVisibleViewport(page, 874);
  await page.clock.runFor(50);
  await waitForGate(page, 'ios-remote-tool-running');
  for (const line of firstPrompt.split('\n')) {
    await expect(transcript).toContainText(line);
  }
  const tool = transcript.getByRole('button', { name: /^bash\b/ });
  await expect(tool.getByText('pwd', { exact: true })).toBeVisible();
  await expect(tool.getByRole('status', { name: 'Running' })).toBeVisible();
  await expectHittable(tool);
  expect((await tool.boundingBox())!.height).toBeLessThan(44);
  await tool.tap();
  await expect(tool).toHaveAttribute('aria-expanded', 'true');
  await back.tap();
  await expectInactivePane(conversation);
  await releaseGate(page, 'ios-remote-tool-running');
  await page.clock.runFor(3_200);
  await expectInactivePane(conversation);
  expect(await promptCount(page)).toBe(1);
  const firstRow = sidebar.locator(
    `[data-session-id="${newRemoteSession.sessionId}"] .session-select`,
  );
  await expect(firstRow).toHaveAttribute('aria-current', 'page');
  await firstRow.tap();
  await expect(transcript).toContainText(firstReply);
  await expect(composer).toBeEnabled();
  await expect(composer).not.toBeFocused();
  await expectFollowingEnd(transcript);
  await expect(
    page.getByRole('button', { name: 'Stop', exact: true }),
  ).toHaveCount(0);
  await back.tap();

  await backup.tap();
  await expectInactivePane(sidebar);
  await expect(backup).toHaveAttribute('aria-current', 'page');
  await expect(transcript).toContainText(savedReply);
  await expect(transcript).not.toContainText(firstReply);
  await expect(composer).toHaveValue('');
  await composer.tap();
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

  await back.tap();
  await firstRow.tap();
  await expect(transcript).toContainText(firstReply);
  await expect(reconnect).toHaveCount(0);
  await expect(composer).toHaveValue('');
  await back.tap();
  await backup.tap();
  await expect(reconnect).toBeEnabled();
  await expect(transcript).toContainText(interruptedReply);
  expect(await nativeCount(page, 'start_pi_remote')).toBe(3);
  expect(await promptCount(page)).toBe(2);

  await expectHittable(reconnect, { minHeight: 44 });
  await reconnect.tap();
  await expect(reconnect).toHaveCount(0);
  await expect(composer).toHaveValue(draft);
  await expect(composer).not.toBeFocused();
  await expect(transcript).toContainText(interruptedReply);
  await expect(transcript).toContainText(savedReply);
  expect(await nativeCount(page, 'start_pi_remote')).toBe(4);

  await composer.fill('/relo');
  const commands = page.getByRole('listbox', { name: 'Commands' });
  await expect(
    commands.getByRole('option', { name: /^\/reload\b/ }),
  ).toBeVisible();
  await composer.press('Enter');
  await expect(composer).toHaveValue('/relo\n');
  await expect(commands).toHaveCount(0);
  expect(await promptCount(page)).toBe(2);
  await expectNoDesktopCalls(page);
});

test('mocked iOS IPC: sidebar commands reveal their pane and archived rows open without restoring', async ({
  page,
}) => {
  await page.goto('/?test-scenario=archived-sessions-review');
  const conversation = page.locator('.session-pane');
  const sidebar = page.getByLabel('Projects and Sessions');
  const main = sidebar.getByRole('button', { name: /^Main\b/ });
  const archive = sidebar.locator('.archived-list');
  const showArchive = sidebar.getByRole('button', {
    name: 'Show Archived Sessions',
  });
  const openArchived = archive.getByRole('button', {
    name: 'Open Older archived work',
  });
  const palette = page.getByRole('dialog', { name: 'Command Palette' });
  const composer = page.getByRole('textbox', { name: 'Message Pi' });

  async function chooseSidebarCommand(name: string): Promise<void> {
    await expectInactivePane(sidebar);
    await conversation
      .getByRole('button', { name: 'Open Command Palette' })
      .tap();
    await palette.getByRole('combobox').fill(name);
    await palette.getByRole('option').filter({ hasText: name }).tap();
    await expectInactivePane(conversation);
  }

  async function scrollToOlderWork(): Promise<void> {
    await expect(archive).toBeVisible();
    await archive.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    await openArchived.scrollIntoViewIfNeeded();
  }

  await expect(composer).toBeEnabled();
  await chooseSidebarCommand('Focus Sidebar');
  await expect(main).toBeFocused();
  await main.tap();

  await chooseSidebarCommand('Show Archived Sessions');
  await expect(
    sidebar.getByRole('button', { name: 'Show Sessions' }),
  ).toBeFocused();
  await scrollToOlderWork();
  const unarchive = archive.getByRole('button', {
    name: 'Unarchive Older archived work',
  });
  await expect(unarchive).toHaveCSS('opacity', '1');
  await expectHittable(unarchive, { minHeight: 44, minWidth: 44 });
  await expectHittable(openArchived, { minHeight: 44 });
  const openBounds = (await openArchived.boundingBox())!;
  await openArchived.tap({
    position: { x: openBounds.width - 2, y: openBounds.height / 2 },
  });
  await expectInactivePane(sidebar);
  await expect(page.getByLabel('Transcript')).toContainText(archivedReply);
  expect(await nativeCount(page, 'unarchive_session')).toBe(0);

  await chooseSidebarCommand('Show Active Sessions');
  await expect(main).toBeVisible();
  await expect(archive).toHaveCount(0);
  await showArchive.tap();
  await scrollToOlderWork();
  await unarchive.tap();
  await expect(openArchived).toHaveCount(0);
  expect(await nativeCount(page, 'unarchive_session')).toBe(1);
  await expectInactivePane(conversation);
  await expectNoDesktopCalls(page);
});

test('mocked iOS IPC: retries the original startup without editing setup or resending', async ({
  page,
}) => {
  await page.goto('/?test-scenario=remote-phantom-prompt-process-exit');
  const composer = page.getByRole('textbox', { name: 'Message Pi' });
  const sidebar = page.getByLabel('Projects and Sessions');
  await expect(composer).toBeEnabled();
  await expectInactivePane(sidebar);
  await expect(composer).not.toBeFocused();
  await page.setViewportSize({ width: 740, height: 390 });
  const back = page.getByRole('button', { name: 'Back to Sessions' });
  await expectHittable(back, { minHeight: 44, minWidth: 44 });
  await back.tap();
  await expectInactivePane(page.locator('.session-pane'));
  await sidebar.getByRole('button', { name: /^New Session in / }).tap();
  const draft = 'Keep this remote first prompt';
  await expect(composer).not.toBeFocused();
  await composer.tap();
  const send = page.getByRole('button', { name: 'Send Message' });
  const longDraft = 'A long unsent draft\n'.repeat(32);
  await composer.fill(longDraft);
  await setVisibleViewport(page, 120);
  await expectHittable(composer, { minHeight: 44 });
  await expectHittable(send);
  expect(
    await composer.evaluate(
      (element) => element.scrollHeight > element.clientHeight,
    ),
  ).toBe(true);
  await setVisibleViewport(page, 390);
  await expect(composer).toHaveValue(longDraft);
  await expectHittable(send);
  await composer.fill(draft);
  await setVisibleViewport(page, 120);
  await expectHittable(send);
  await send.tap();
  await setVisibleViewport(page, 390);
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

  const retry = dialog.getByRole('button', { name: 'Retry', exact: true });
  await expectHittable(retry, { minHeight: 44 });
  await retry.tap();
  await expect(dialog).toHaveCount(0);
  await expect(back).toBeFocused();
  await expect(composer).toBeEnabled();
  await expect(composer).not.toBeFocused();
  await expect(composer).toHaveValue(draft);
  await expect(
    page.getByRole('button', { name: 'Send Message' }),
  ).toBeEnabled();
  expect(await nativeCount(page, 'start_pi_remote')).toBe(3);
  expect(await nativeCount(page, 'ios_ssh_setup')).toBe(0);
  expect(await nativeCount(page, 'ios_ssh_host')).toBe(0);
  expect(await nativeCount(page, 'probe_remote_project')).toBe(0);
  expect(await nativeCount(page, 'import_remote_project')).toBe(0);
  expect(await promptCount(page)).toBe(0);
  await expectNoDesktopCalls(page);
});

test('opens the remote home directly for a saved host and sanitizes probe failures', async ({
  page,
}) => {
  await page.clock.install();
  await page.goto(
    '/?test-scenario=empty-workspace&ios-ssh-setup=saved&ios-ssh-failure=probe',
  );
  await page.getByRole('button', { name: 'Open Remote Project' }).tap();
  const dialog = page.getByRole('dialog', { name: 'SSH Connection' });
  const input = dialog.getByRole('textbox', { name: 'SSH Connection String' });
  const connect = dialog.getByRole('button', { name: 'Connect', exact: true });
  const alert = dialog.getByRole('alert');
  await expect(input).toHaveValue(destination);
  await expect(dialog.getByRole('textbox')).toHaveCount(1);
  await connect.tap();
  await expect.poll(() => nativeCount(page, 'probe_remote_project')).toBe(1);
  await expect(
    dialog.getByRole('button', { name: 'Checking…' }),
  ).toBeDisabled();
  await expect(input).not.toBeEditable();
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeDisabled();
  await dialog.locator('form').dispatchEvent('submit');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  expect(await nativeCount(page, 'ios_ssh_host')).toBe(1);
  expect(await nativeCount(page, 'probe_remote_project')).toBe(1);
  await page.clock.fastForward(5_000);
  await expect(alert).toHaveText(
    'Could not connect to the remote host. Check the SSH connection and try again.',
  );
  await connect.tap();
  await expect(alert).toContainText(/directory listing.*too large/i);
  await expect(input).toHaveValue(destination);
  await connect.tap();
  const picker = page.getByRole('dialog', {
    name: 'Choose Remote Working Directory',
  });
  await expect(
    picker.getByRole('option', {
      name: `Select ${iosRemoteHome}`,
      exact: true,
    }),
  ).toBeVisible();
  expect(await nativeCount(page, 'probe_remote_project')).toBe(3);
  expect(await nativeCount(page, 'ios_ssh_public_key')).toBe(0);
});

test('offers key copy only after authentication fails and retries the same destination', async ({
  page,
}) => {
  await page.goto('/?test-scenario=empty-workspace&ios-ssh-failure=auth');
  await page.getByRole('button', { name: 'Open Remote Project' }).tap();
  const dialog = page.getByRole('dialog', { name: 'SSH Connection' });
  const input = dialog.getByRole('textbox', { name: 'SSH Connection String' });
  const copy = dialog.getByRole('button', { name: 'Copy Public Key' });
  const retry = dialog.getByRole('button', { name: 'Retry', exact: true });
  await input.fill(destination);
  await dialog.getByRole('button', { name: 'Connect', exact: true }).tap();
  await dialog.getByRole('button', { name: 'Trust and Connect' }).tap();
  await expect(dialog.getByRole('alert')).toContainText('authorized_keys');
  await expect(
    dialog.getByRole('button', { name: /^(Trust and )?Connect$/ }),
  ).toHaveCount(0);
  await expect(input).toHaveValue(destination);
  await copy.tap();
  await expect(dialog.getByRole('status')).toHaveText('Public key copied.');
  expect(await nativeCount(page, 'ios_ssh_public_key')).toBe(1);
  expect(await nativeCount(page, 'plugin:clipboard-manager|write_text')).toBe(
    1,
  );
  expect(await nativeCount(page, 'probe_remote_project')).toBe(1);
  await retry.tap();
  await expect(
    page.getByRole('dialog', { name: 'Choose Remote Working Directory' }),
  ).toBeVisible();
  expect(await nativeCount(page, 'ios_ssh_host')).toBe(1);
  expect(await nativeCount(page, 'probe_remote_project')).toBe(2);
});

test('blocks a changed key without offering to re-trust it', async ({
  page,
}) => {
  await page.goto(
    '/?test-scenario=empty-workspace&ios-ssh-setup=saved&ios-ssh-failure=changed-key',
  );
  await page.getByRole('button', { name: 'Open Remote Project' }).tap();
  const dialog = page.getByRole('dialog', { name: 'SSH Connection' });
  const input = dialog.getByRole('textbox', { name: 'SSH Connection String' });
  await expect(input).toHaveValue(destination);
  await dialog.getByRole('button', { name: 'Connect', exact: true }).tap();
  await expect(dialog.getByRole('alert')).toContainText(/host key/i);
  await expect(
    dialog.getByRole('button', {
      name: /Trust and Connect|Copy Public Key|Retry/,
    }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('dialog', { name: 'Choose Remote Working Directory' }),
  ).toHaveCount(0);
  expect(await nativeCount(page, 'ios_ssh_host')).toBe(1);
  expect(await nativeCount(page, 'probe_remote_project')).toBe(1);
  expect(await nativeCount(page, 'list_remote_directories')).toBe(0);
});

test('invalidates an unconfirmed fingerprint when the SSH port is edited', async ({
  page,
}) => {
  await page.goto('/?test-scenario=empty-workspace');
  await page.getByRole('button', { name: 'Open Remote Project' }).tap();
  const dialog = page.getByRole('dialog', { name: 'SSH Connection' });
  const input = dialog.getByRole('textbox', { name: 'SSH Connection String' });
  const connect = dialog.getByRole('button', { name: 'Connect', exact: true });
  const trust = dialog.getByRole('button', { name: 'Trust and Connect' });
  await input.fill(destination);
  await connect.tap();
  await expect(dialog.getByText(fingerprint, { exact: true })).toBeVisible();
  await expect(trust).toBeVisible();

  await input.fill(iosSshOtherDestination);
  await expect(dialog.getByText(fingerprint, { exact: true })).toHaveCount(0);
  await expect(trust).toHaveCount(0);
  await connect.tap();
  await expect(
    dialog.getByText(iosSshOtherFingerprint, { exact: true }),
  ).toBeVisible();
  expect(await nativeCount(page, 'ios_ssh_host')).toBe(2);
  expect(await nativeCount(page, 'probe_remote_project')).toBe(0);
  await trust.tap();
  await expect(
    page.getByRole('dialog', { name: 'Choose Remote Working Directory' }),
  ).toBeVisible();
  expect(await nativeCount(page, 'probe_remote_project')).toBe(1);
});

test('a late saved setup does not overwrite edits', async ({ page }) => {
  await page.clock.install();
  await page.goto('/?test-scenario=empty-workspace&ios-ssh-setup=delayed');
  await page.getByRole('button', { name: 'Open Remote Project' }).tap();
  const dialog = page.getByRole('dialog', { name: 'SSH Connection' });
  await expect(dialog.getByRole('status')).toHaveText(
    'Loading saved SSH destination…',
  );
  const input = dialog.getByRole('textbox', { name: 'SSH Connection String' });
  await input.fill('me@somewhere.example');
  await page.clock.fastForward(5_000);
  await expect(dialog.getByRole('status')).toHaveCount(0);
  await expect(input).toHaveValue('me@somewhere.example');
  await expect(dialog.getByRole('textbox')).toHaveCount(1);
  await expect(input).toBeFocused();
});
