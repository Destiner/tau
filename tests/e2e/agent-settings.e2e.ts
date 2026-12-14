import type { Locator, Page } from '@playwright/test';

import { expect, test } from './fixtures';
import { releaseGate, waitForGate } from './pi-scenario-gates';

const dialog = (page: Page): Locator =>
  page.getByRole('dialog', { name: 'Settings', exact: true });
const composer = (page: Page): Locator =>
  page.getByRole('textbox', { name: 'Message Pi' });
const section = (page: Page, name: string): Locator =>
  dialog(page).getByRole('region', { name, exact: true });
const mod = async (page: Page, key: string): Promise<string> =>
  `${(await page.evaluate(() => /Mac|iPhone|iPad/.test(navigator.platform))) ? 'Meta' : 'Control'}+${key}`;
const calls = (page: Page): Promise<Window['__tauSettingsMock']['calls']> =>
  page.evaluate(() => window.__tauSettingsMock.calls);

async function open(page: Page): Promise<void> {
  await page.keyboard.press(await mod(page, ','));
  await expect(dialog(page)).toBeVisible();
  await expect(
    dialog(page).getByRole('button', { name: 'Providers', exact: true }),
  ).toBeFocused();
}
async function tab(page: Page, name: string): Promise<void> {
  await dialog(page)
    .getByRole('navigation')
    .getByRole('button', { name, exact: true })
    .click();
  await expect(
    section(page, name).getByRole('heading', { name, exact: true }),
  ).toBeVisible();
}
async function nativeSettings(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const internals = (
      window as unknown as {
        __TAURI_INTERNALS__: {
          invoke: (command: string, args: unknown) => Promise<unknown>;
        };
      }
    ).__TAURI_INTERNALS__;
    await internals.invoke('plugin:event|emit', {
      event: 'tau://settings',
      payload: null,
    });
  });
}

test.beforeEach(async ({ agentSettings }) => {
  void agentSettings;
});

test.describe('desktop agent settings', () => {
  test.skip(process.env.TAURI_ENV_PLATFORM === 'ios', 'Desktop settings only');

  for (const entry of ['home', 'workspace', 'ssh'] as const) {
    test(`${entry} opens the same local settings from the button, shortcut, palette, and native menu`, async ({
      page,
    }) => {
      await page.addInitScript((entry) => {
        window.__tauSettingsMock.home = entry === 'home';
        window.__tauSettingsMock.remote = entry === 'ssh';
      }, entry);
      await page.goto('/');
      const trigger = page.getByRole('button', {
        name: 'Settings',
        exact: true,
      });
      await expect(trigger).toBeVisible();
      for (const method of ['button', 'shortcut', 'palette', 'native']) {
        await trigger.focus();
        if (method === 'button') await trigger.press('Enter');
        if (method === 'shortcut')
          await page.keyboard.press(await mod(page, ','));
        if (method === 'palette') {
          await page.keyboard.press(await mod(page, 'k'));
          await page
            .getByRole('dialog', { name: 'Command Palette' })
            .getByRole('option', { name: /^Settings/ })
            .click();
        }
        if (method === 'native') await nativeSettings(page);
        await expect(dialog(page)).toBeVisible();
        await expect(
          dialog(page).getByRole('button', { name: 'Providers', exact: true }),
        ).toBeFocused();
        await expect(
          section(page, 'Providers').getByText('Sample AI', { exact: true }),
        ).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(dialog(page)).toBeHidden();
        if (method === 'palette') {
          if (entry === 'home')
            await expect(
              page.getByRole('button', {
                name: 'Open Local Project',
                exact: true,
              }),
            ).toBeFocused();
          else await expect(composer(page)).toBeFocused();
        } else await expect(trigger).toBeFocused();
      }
      const reads = (await calls(page)).filter((call) => call.kind === 'read');
      expect(reads).toHaveLength(4);
      expect(await page.evaluate(() => window.__tauSettingsMock.claims)).toBe(
        1,
      );
      expect(new Set(reads.map((call) => call.ownerId)).size).toBe(1);
      expect(new Set(reads.map((call) => call.settingsId)).size).toBe(4);
      for (const read of reads) expect(read.settingsId).not.toBe(read.ownerId);
      for (const call of reads) {
        expect(call.args.filter((key) => key !== 'telemetryContext')).toEqual([
          'ownerId',
          'request',
          'settingsId',
        ]);
        expect(call.fields).toEqual(['kind']);
      }
    });
  }

  test('settings bridge rejects an unclaimed owner and cross-open auth identities', async ({
    page,
  }) => {
    await page.goto('/');
    await open(page);
    const provider = dialog(page).locator('[data-provider-id="account"]');
    await provider
      .getByRole('button', { name: 'Sign In', exact: true })
      .click();
    await expect(provider.getByLabel('Authorization Code')).toBeVisible();
    const rejected = await page.evaluate(async () => {
      const internals = (
        window as unknown as {
          __TAURI_INTERNALS__: {
            invoke: (command: string, args: unknown) => Promise<unknown>;
          };
        }
      ).__TAURI_INTERNALS__;
      const login = window.__tauSettingsMock.calls.find(
        (call) => call.kind === 'providerLogin',
      )!;
      const attempts = [
        { ownerId: login.settingsId, settingsId: login.settingsId },
        { ownerId: login.ownerId, settingsId: 'another-open' },
        {
          ownerId: login.ownerId,
          settingsId: login.settingsId,
          operationId: 'another-operation',
        },
      ];
      return Promise.all(
        attempts.map(async (args) => {
          try {
            await internals.invoke('agent_settings_auth_poll', args);
            return false;
          } catch {
            return true;
          }
        }),
      );
    });
    expect(rejected).toEqual([true, true, true]);
  });

  test('masked API key saves and removes inline; Escape dismisses the editor before the dialog and restores the draft', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(composer(page)).toBeEnabled();
    await composer(page).fill('Keep this unsent draft');
    await open(page);
    const provider = dialog(page).locator('[data-provider-id="sample"]');
    await provider.getByRole('button', { name: 'Use API Key' }).click();
    const key = provider.getByLabel('API Key', { exact: true });
    await expect(key).toBeFocused();
    await expect(key).toHaveAttribute('type', 'password');
    await key.fill('synthetic-not-a-credential');
    await page.keyboard.press('Escape');
    await expect(key).toHaveCount(0);
    await expect(dialog(page)).toBeVisible();
    await expect(
      provider.getByRole('button', { name: 'Use API Key' }),
    ).toBeFocused();
    await provider.getByRole('button', { name: 'Use API Key' }).click();
    await key.fill('synthetic-not-a-credential');
    await provider.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(key).toHaveCount(0);
    await expect(provider.getByText('API key', { exact: true })).toBeVisible();
    await provider.getByRole('button', { name: 'Remove', exact: true }).click();
    const confirmation = provider.getByRole('group', {
      name: 'Confirm Removal',
    });
    await expect(confirmation).toBeVisible();
    await confirmation.getByRole('button', { name: 'No', exact: true }).click();
    await expect(provider.getByText('API key', { exact: true })).toBeVisible();
    await provider.getByRole('button', { name: 'Remove', exact: true }).click();
    await confirmation
      .getByRole('button', { name: 'Yes', exact: true })
      .click();
    await expect(
      provider.getByText('Not connected', { exact: true }),
    ).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(composer(page)).toBeFocused();
    await expect(composer(page)).toHaveValue('Keep this unsent draft');
    expect(
      (await calls(page))
        .filter((call) => call.kind && call.kind !== 'read')
        .map((call) => call.kind),
    ).toEqual(['providerLogin', 'providerLogout']);
  });

  test('OAuth uses private polling and masked answers, then signs out; Escape cancels only authorization', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(composer(page)).toBeEnabled();
    await open(page);
    const provider = dialog(page).locator('[data-provider-id="account"]');
    await provider
      .getByRole('button', { name: 'Sign In', exact: true })
      .click();
    const code = provider.getByLabel('Authorization Code');
    await expect(code).toHaveAttribute('type', 'password');
    await code.fill('synthetic-answer');
    await provider.getByRole('button', { name: 'Continue' }).click();
    await expect(provider.getByText('Account', { exact: true })).toBeVisible();
    await provider.getByRole('button', { name: 'Sign Out' }).click();
    await provider
      .getByRole('group', { name: 'Confirm Removal' })
      .getByRole('button', { name: 'Yes', exact: true })
      .click();
    await provider
      .getByRole('button', { name: 'Sign In', exact: true })
      .click();
    await expect(code).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(code).toHaveCount(0);
    await expect(dialog(page)).toBeVisible();
    const commands = (await calls(page)).map((call) => call.command);
    expect(commands).toContain('agent_settings_auth_poll');
    expect(commands).toContain('agent_settings_auth_reply');
    expect(commands).toContain('agent_settings_cancel');
  });

  test('the full virtual model catalogue autosaves a shortlist without changing the current model or composer draft', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      window.__tauSettingsMock.snapshot.models[600] = {
        key: 'team-gateway/gamma',
        provider: 'team-gateway',
        id: 'gamma',
        name: 'Gamma',
      };
    });
    await page.goto('/?test-scenario=palette-settings');
    await expect(composer(page)).toBeEnabled();
    await composer(page).fill('Draft survives shortlist changes');
    const current = page.getByRole('combobox', { name: 'Model', exact: true });
    await expect(current).toHaveText('Beta Shared');
    await open(page);
    await tab(page, 'Models');
    const models = section(page, 'Models');
    await models.getByRole('tab', { name: 'Available', exact: true }).click();
    await expect(models.getByRole('checkbox').first()).toBeVisible();
    expect(await models.getByRole('checkbox').count()).toBeLessThan(80);
    await models.getByRole('checkbox').first().focus();
    await page.keyboard.press('End');
    await expect(
      models.getByRole('checkbox', {
        name: 'Add Gamma · team-gateway',
        exact: true,
      }),
    ).toBeFocused();
    const search = models.getByRole('searchbox', { name: 'Search Models' });
    await search.fill('Gamma');
    const last = models.getByRole('checkbox', {
      name: 'Add Gamma · team-gateway',
      exact: true,
    });
    await last.check();
    await expect
      .poll(async () =>
        (await calls(page))
          .filter((call) => call.kind === 'setModels')
          .map((call) => call.models),
      )
      .toEqual([['team-gateway/gamma']]);
    await expect(
      models.getByRole('checkbox', {
        name: 'Remove Gamma · team-gateway',
      }),
    ).toBeChecked();
    await models.getByRole('tab', { name: 'Shortlist' }).click();
    await expect(models.getByText('Gamma', { exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog(page)).toBeHidden();
    await expect(current).toHaveText('Beta Shared');
    await expect(composer(page)).toHaveValue(
      'Draft survives shortlist changes',
    );
    await current.click();
    const picker = page.getByRole('dialog', { name: 'Models', exact: true });
    await expect(picker.getByRole('option')).toHaveText(['Gamma']);
    await page.keyboard.press('Escape');
    await open(page);
    await tab(page, 'Models');
    await expect(
      section(page, 'Models').getByText('Gamma', { exact: true }),
    ).toBeVisible();
  });

  test('MCP checkboxes persist, eligible HTTP auth works, provider auth routes to Providers, and stdio has no fake sign-in', async ({
    page,
  }) => {
    await page.goto('/');
    await open(page);
    await tab(page, 'MCPs');
    const mcps = section(page, 'MCPs');
    const local = mcps.locator('.server').filter({ hasText: 'Local Tools' });
    await expect(
      local.getByText('stdio · Sign-in unavailable', { exact: true }),
    ).toBeVisible();
    await expect(local.getByRole('button')).toHaveCount(0);
    const checkbox = local.getByRole('checkbox', {
      name: 'Enable Local Tools',
    });
    await checkbox.uncheck();
    await expect(checkbox).not.toBeChecked();
    const web = mcps.locator('.server').filter({ hasText: 'Web Tools' });
    await web.getByRole('button', { name: 'Sign In', exact: true }).click();
    await web.getByLabel('Authorization Code').fill('synthetic-answer');
    await web.getByRole('button', { name: 'Continue' }).click();
    await expect(web.getByRole('button', { name: 'Sign Out' })).toBeVisible();
    await web.getByRole('button', { name: 'Sign Out' }).click();
    await web
      .getByRole('group', { name: 'Confirm Sign Out' })
      .getByRole('button', { name: 'Yes', exact: true })
      .click();
    await expect(
      web.getByRole('button', { name: 'Sign In', exact: true }),
    ).toBeVisible();
    await mcps.getByRole('button', { name: 'Manage Account' }).click();
    await expect(
      section(page, 'Providers').getByRole('heading', { name: 'Providers' }),
    ).toBeVisible();
    await expect(
      dialog(page)
        .locator('[data-provider-id="sample"]')
        .getByRole('button', { name: 'Use API Key' }),
    ).toBeFocused();
    expect(
      (await calls(page))
        .filter((call) => call.kind === 'mcpLogin')
        .map((call) => call.server),
    ).toEqual(['web']);
  });

  test('packages disclose extensions, persist toggles, update only eligible packages and confirm removal without install', async ({
    page,
  }) => {
    await page.goto('/');
    await open(page);
    await tab(page, 'Packages');
    const packages = section(page, 'Packages');
    await expect(packages.getByRole('button', { name: /Install/ })).toHaveCount(
      0,
    );
    await expect(packages.getByRole('checkbox')).toHaveCount(0);
    await packages
      .getByRole('button', { name: 'Sample Tools', exact: true })
      .click();
    const review = packages.getByRole('checkbox', {
      name: 'Sample Tools: Review',
    });
    await expect(review).toBeChecked();
    await review.uncheck();
    await expect(review).not.toBeChecked();
    const confirmation = packages.getByRole('group', {
      name: 'Confirm Update',
    });
    for (const name of ['Update', 'Update All']) {
      await packages.getByRole('button', { name, exact: true }).click();
      await expect(confirmation).toContainText(
        'Sample Tools (npm:sample-tools)',
      );
      await confirmation
        .getByRole('button', { name: 'No', exact: true })
        .click();
      await expect(confirmation).toHaveCount(0);
      await expect(
        packages.getByText('npm:sample-tools · 1.0.0', { exact: true }),
      ).toBeVisible();
      expect(
        (await calls(page)).filter((call) => call.kind === 'updatePackages'),
      ).toHaveLength(0);
    }
    await packages.getByRole('button', { name: 'Update', exact: true }).click();
    await confirmation
      .getByRole('button', { name: 'Yes', exact: true })
      .click();
    await expect(
      packages.getByText('npm:sample-tools · 1.1.0', { exact: true }),
    ).toBeVisible();
    await packages
      .getByRole('button', { name: 'Update All', exact: true })
      .click();
    await expect(confirmation).toContainText('Sample Tools (npm:sample-tools)');
    await confirmation
      .getByRole('button', { name: 'Yes', exact: true })
      .click();
    await expect(
      packages.getByText('npm:sample-tools · 1.1.0', { exact: true }),
    ).toBeVisible();
    expect(
      (await calls(page))
        .filter((call) => call.kind === 'updatePackages')
        .map((call) => call.packages),
    ).toEqual([['tools'], ['tools']]);
    for (const name of ['Pinned Tools', 'Local Extensions', 'Missing Tools']) {
      await packages.getByRole('button', { name, exact: true }).click();
    }
    await expect(
      packages.getByRole('button', { name: 'Update', exact: true }),
    ).toHaveCount(1);
    const item = packages.locator('.package').filter({
      has: page.getByRole('button', { name: 'Sample Tools', exact: true }),
    });
    await item.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(
      item.getByRole('group', { name: 'Confirm Removal' }),
    ).toContainText('Local source files are never deleted.');
    await item.getByRole('button', { name: 'No', exact: true }).click();
    await item.getByRole('button', { name: 'Remove', exact: true }).click();
    await item.getByRole('button', { name: 'Yes', exact: true }).click();
    await expect(
      packages.getByRole('button', { name: 'Sample Tools', exact: true }),
    ).toHaveCount(0);
  });

  test('read failures retry in place and late reads from a closed owner never replace reopened settings', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      window.__tauSettingsMock.failRead = true;
    });
    await page.goto('/');
    await open(page);
    await expect(dialog(page).getByRole('alert')).toHaveText(
      'Pi is unavailable. Install Pi or set TAU_PI_PATH to its launcher, then try again.Retry',
    );
    await page.evaluate(() => {
      window.__tauSettingsMock.failRead = false;
      window.__tauSettingsMock.delayRead = true;
    });
    await dialog(page)
      .getByRole('button', { name: 'Retry', exact: true })
      .click();
    await expect(dialog(page).getByRole('status')).toHaveText(
      'Loading settings…',
    );
    await page.keyboard.press('Escape');
    await expect(dialog(page)).toBeHidden();
    await page.evaluate(() => {
      window.__tauSettingsMock.delayRead = false;
      window.__tauSettingsMock.snapshot.providers[0]!.name = 'Fresh Provider';
    });
    await open(page);
    await expect(
      section(page, 'Providers').getByText('Fresh Provider', { exact: true }),
    ).toBeVisible();
    await page.evaluate(() => window.__tauSettingsMock.releaseReads());
    await expect(
      section(page, 'Providers').getByText('Fresh Provider', { exact: true }),
    ).toBeVisible();
    await expect(
      section(page, 'Providers').getByText('Sample AI', { exact: true }),
    ).toHaveCount(0);
  });

  test('mutation failure keeps the masked draft inline, permits retry, and delayed completion cannot overwrite a reopened owner', async ({
    page,
  }) => {
    await page.goto('/');
    await open(page);
    const provider = dialog(page).locator('[data-provider-id="sample"]');
    await provider.getByRole('button', { name: 'Use API Key' }).click();
    const key = provider.getByLabel('API Key', { exact: true });
    await key.fill('synthetic-not-a-credential');
    await page.evaluate(() => {
      window.__tauSettingsMock.failMutation = true;
    });
    await provider.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(provider.getByRole('alert')).toContainText(
      'The connection could not be changed. Try again.',
    );
    await expect(key).toHaveValue('synthetic-not-a-credential');
    await page.evaluate(() => {
      window.__tauSettingsMock.failMutation = false;
      window.__tauSettingsMock.delayMutation = true;
    });
    await provider.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(
      provider.getByRole('button', { name: 'Save', exact: true }),
    ).toBeDisabled();
    await dialog(page).getByRole('button', { name: 'Close Settings' }).click();
    await expect(dialog(page).getByRole('alert')).toContainText(
      'Discard unsaved changes and close?',
    );
    await dialog(page)
      .getByRole('button', { name: 'Yes', exact: true })
      .click();
    await expect(dialog(page)).toBeHidden();
    await open(page);
    await expect(
      provider.getByText('Not connected', { exact: true }),
    ).toBeVisible();
    await page.evaluate(() => window.__tauSettingsMock.releaseMutation());
    await expect(
      provider.getByText('Not connected', { exact: true }),
    ).toBeVisible();
    await expect(key).toHaveCount(0);
  });

  for (const colorScheme of ['light', 'dark'] as const) {
    test(`${colorScheme} narrow desktop keeps all settings pages and close control inside the dialog`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme });
      await page.setViewportSize({ width: 430, height: 650 });
      await page.goto('/');
      await open(page);
      for (const name of ['Providers', 'Models', 'MCPs', 'Packages']) {
        await tab(page, name);
        await expect(
          dialog(page).getByRole('button', { name: 'Close Settings' }),
        ).toBeInViewport();
        expect(
          await dialog(page).evaluate(
            (element) => element.scrollWidth <= element.clientWidth,
          ),
        ).toBe(true);
        await expect(
          section(page, name).getByRole('heading', { name, exact: true }),
        ).toBeInViewport();
      }
      await page.keyboard.press('Escape');
      await expect(dialog(page)).toBeHidden();
    });
  }

  test.describe('active Pi focus ownership', () => {
    test.use({ pausedClock: true });

    test('streaming and compaction continue behind Settings without stealing modal focus or losing the draft', async ({
      page,
    }) => {
      await page.goto('/?test-scenario=reload-busy');
      await waitForGate(page, 'before-streaming');
      await composer(page).fill('Draft while streaming');
      await releaseGate(page, 'before-streaming');
      await waitForGate(page, 'streaming');
      await open(page);
      const providers = dialog(page).getByRole('button', {
        name: 'Providers',
        exact: true,
      });
      await releaseGate(page, 'streaming');
      await waitForGate(page, 'compacting');
      await expect(providers).toBeFocused();
      await releaseGate(page, 'compacting');
      await expect(providers).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(composer(page)).toHaveValue('Draft while streaming');
      await expect(composer(page)).toBeFocused();
    });

    test('an extension prompt arriving behind Settings neither steals focus nor becomes its restoration target', async ({
      page,
    }) => {
      await page.goto(
        '/?test-scenario=saved-session-extension-select-while-typing',
      );
      await waitForGate(page, 'before-extension-select');
      await composer(page).fill('Draft before the extension prompt');
      await open(page);
      await releaseGate(page, 'before-extension-select');
      await expect(
        dialog(page).getByRole('button', { name: 'Providers', exact: true }),
      ).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(dialog(page)).toBeHidden();
      await expect.soft
        .poll(
          () =>
            page.evaluate(() => {
              const active = document.activeElement;
              return (
                active instanceof HTMLElement &&
                active !== document.body &&
                active.isConnected &&
                !active.closest('.extension-prompt')
              );
            }),
          {
            message:
              'Settings must restore focus to a valid app control, not body or the nonmodal prompt',
          },
        )
        .toBe(true);
      const prompt = page
        .getByLabel('Transcript')
        .getByRole('dialog', { name: 'Which release label should we use?' });
      await expect(prompt).toBeVisible();
      await prompt.getByRole('option', { name: 'minor', exact: true }).click();
      await expect(prompt).toHaveCount(0);
      await expect(composer(page)).toHaveValue(
        'Draft before the extension prompt',
      );
    });
  });
});

test('iOS exposes no desktop Settings entry or native/shortcut handler', async ({
  page,
}) => {
  test.skip(
    process.env.TAURI_ENV_PLATFORM !== 'ios',
    'Requires the iOS frontend target',
  );
  await page.goto('/?test-scenario=empty-workspace');
  await expect(
    page.getByRole('button', { name: 'Open Remote Project', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Settings', exact: true }),
  ).toHaveCount(0);
  await page.keyboard.press(await mod(page, ','));
  await nativeSettings(page);
  await expect(dialog(page)).toHaveCount(0);
  await page.keyboard.press(await mod(page, 'k'));
  const palette = page.getByRole('dialog', { name: 'Command Palette' });
  await expect(palette).toBeVisible();
  await expect(palette.getByRole('option', { name: /^Settings/ })).toHaveCount(
    0,
  );
  await page.keyboard.press('Escape');
  expect(await calls(page)).toEqual([]);
});
