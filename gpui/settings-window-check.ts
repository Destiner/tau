import assert from 'node:assert/strict';

import { withDriver, type Driver, type Element } from './driver';

// Standalone, in-memory fixture only. Never inherit an isolated/real Pi scenario.
const env = { ...process.env };
delete env.TAU_GPUI_RUNTIME;
delete env.TAU_GPUI_SCENARIO;
const draft = 'Keep this synthetic settings draft';
let stage = 'launch';

const button = (label: string, within = 'settings-dialog'): string =>
  `role:button label:${JSON.stringify(label)} within=${within}`;

async function enabled(driver: Driver, selector: string): Promise<void> {
  await driver.until(async () => {
    const elements = await driver.run(`find ${selector}`);
    return (
      elements.length === 1 &&
      elements[0]!.visible &&
      elements[0]!.disabled !== true
    );
  }, `${selector} enabled`);
}

async function press(driver: Driver, selector: string): Promise<void> {
  await enabled(driver, selector);
  await driver.run(`click ${selector}`);
}

// Discover by accessible name rather than depending on private action IDs.
async function namedButton(
  driver: Driver,
  name: RegExp,
  within = 'settings-dialog',
): Promise<string> {
  let label = '';
  await driver.until(async () => {
    const matches = (
      await driver.run(`find role:button within=${within}`)
    ).filter((element) => element.visible && name.test(element.label));
    if (matches.length !== 1) return false;
    label = matches[0]!.label;
    return true;
  }, `unique accessible action ${name.source}`);
  return button(label, within);
}

async function page(driver: Driver, name: string): Promise<void> {
  await press(driver, `id:settings-page-${name}`);
  await driver.expect('id:settings-error', null);
}

async function search(driver: Driver, query: string): Promise<void> {
  await driver.run('key secondary-f');
  await driver.expect('id:settings-search', { focused: true });
  await driver.run(`type ${JSON.stringify(query)}`);
  await driver.expect('id:settings-search', { value: query });
}

async function dismissConfirmation(driver: Driver): Promise<void> {
  await driver.expect('id:settings-confirm');
  await driver.expect('id:settings-cancel', { label: 'No', focused: true });
  await driver.run('key shift-tab');
  await driver.expect('id:settings-confirm', { focused: true });
  await driver.run('key tab');
  await driver.expect('id:settings-cancel', { label: 'No', focused: true });
  await driver.run('key escape');
  await driver.expect('id:settings-confirm', null);
  await driver.expect('id:settings-dialog');
}

async function confirm(driver: Driver): Promise<void> {
  await press(driver, 'id:settings-confirm');
  await driver.expect('id:settings-confirm', null);
}

async function modelPosition(driver: Driver, name: string): Promise<Element> {
  const selector = await namedButton(
    driver,
    new RegExp(`^Remove ${name}(?:\\b| ·)`),
  );
  const [element] = await driver.run(`find ${selector}`);
  assert(element);
  return element;
}

async function main(): Promise<void> {
  await withDriver(
    env,
    async (driver) => {
      const { run, expect } = driver;
      await expect('id:composer', { focused: true });
      await run(`type ${JSON.stringify(draft)}`);
      await run('key ctrl-,');
      await expect('id:settings-dialog role:dialog');
      await expect('id:settings-page-providers', { focused: true });

      stage = 'provider capabilities and confirmation';
      await expect('id:settings-provider-0');
      await expect('id:settings-provider-0', { label: 'Sign In' });
      await press(driver, 'id:settings-provider-0');
      const signOut = 'id:settings-provider-0 label:"Sign Out"';
      await press(driver, signOut);
      await dismissConfirmation(driver);
      await expect(signOut, { focused: true });
      await press(driver, signOut);
      await confirm(driver);
      await expect('id:settings-provider-0', { label: 'Sign In' });

      stage = 'model search, keyboard tabs and reorder';
      await page(driver, 'models');
      await press(driver, 'id:settings-models-shortlist');
      await run('key right');
      await expect('id:settings-models-available', { focused: true });
      await search(driver, 'Model 03');
      await expect('id:settings-model-0');
      await expect('id:settings-model-1', null);
      await run('key down');
      await expect('id:settings-model-0', { focused: true });
      await press(driver, 'id:settings-model-0');
      await press(driver, 'id:settings-models-available');
      await run('key home');
      await expect('id:settings-models-shortlist', { focused: true });
      // The third shortlist row is the freshly added synthetic model.
      await expect('id:settings-model-2', {
        label: 'Remove Sample Model 03 · sample',
      });
      await press(
        driver,
        'id:settings-model-up-2 label:"Move Sample Model 03 · sample up"',
      );
      await driver.until(async () => {
        const second = await modelPosition(driver, 'Sample Model 03');
        const third = await modelPosition(driver, 'Sample Model 02');
        return second.bounds.y < third.bounds.y;
      }, 'shortlist order saved');

      stage = 'write failure retains retryable draft';
      await run('key f7');
      await press(
        driver,
        await namedButton(driver, /^Remove Sample Model 03(?:\b| ·)/),
      );
      // Operation-specific feedback is local to Settings, not an app fallback.
      await expect('role:alert within=settings-dialog');
      await expect('id:settings-dialog');
      await run('key escape');
      await dismissConfirmation(driver);
      await expect('id:composer', { value: draft });
      await press(driver, await namedButton(driver, /^Save Changes$/));
      await expect('role:alert within=settings-dialog', null);
      await expect('id:settings-error', null);

      stage = 'read failure and explicit recovery';
      await run('key f6');
      await expect('id:settings-error');
      await press(driver, await namedButton(driver, /^(?:Retry|Check State)$/));
      await expect('id:settings-error', null);

      stage = 'preserved rules, reset cancellation and confirmation';
      await run('key f8');
      await expect('id:settings-preserved-rules role:status');
      await expect('id:settings-model-0', { disabled: true });
      await expect('id:settings-models-reset');
      await press(driver, 'id:settings-models-reset');
      await dismissConfirmation(driver);
      await expect('id:settings-models-reset', { focused: true });
      await press(driver, 'id:settings-models-reset');
      await confirm(driver);
      await expect('id:settings-model-0', null);
      await expect('id:settings-preserved-rules', null);
      await expect('role:alert within=settings-dialog', null);

      stage = 'MCP capabilities';
      await page(driver, 'mcps');
      await expect('id:settings-mcp-0');
      await expect('id:settings-mcp-0', { label: 'Disable' });
      await press(driver, 'id:settings-mcp-0');
      await expect('id:settings-mcp-0', { label: 'Enable' });
      await press(driver, 'id:settings-mcp-0');
      await expect('id:settings-mcp-0', { label: 'Disable' });
      await press(driver, 'id:settings-mcp-auth-0 label:"Sign In"');
      const mcpSignOut = 'id:settings-mcp-auth-0 label:"Sign Out"';
      await press(driver, mcpSignOut);
      await dismissConfirmation(driver);
      await expect(mcpSignOut, { focused: true });
      await press(driver, mcpSignOut);
      await confirm(driver);

      stage = 'package update and remove confirmations';
      await page(driver, 'packages');
      await expect('id:settings-package-0');
      await expect('id:settings-package-1', { disabled: true });
      await expect('id:settings-extension-0-0', { label: 'Disable' });
      await press(driver, 'id:settings-extension-0-0');
      await expect('id:settings-extension-0-0', { label: 'Enable' });
      await press(driver, 'id:settings-extension-0-0');
      await expect('id:settings-extension-0-0', { label: 'Disable' });
      const update = 'id:settings-package-0 label:"Update"';
      await press(driver, update);
      await dismissConfirmation(driver);
      await expect(update, { focused: true });
      await press(driver, update);
      await confirm(driver);
      const remove = 'id:settings-package-remove-0 label:"Remove"';
      await press(driver, remove);
      await dismissConfirmation(driver);
      await expect(remove, { focused: true });
      await press(driver, remove);
      await confirm(driver);
      await expect('id:settings-package-1', null);
      await expect('id:settings-package-0', { disabled: true });

      stage = 'dark narrow window and Escape focus restoration';
      await run('appearance dark');
      await run('resize 640 475');
      await page(driver, 'models');
      await press(driver, 'id:settings-models-available');
      await search(driver, 'no-synthetic-model-matches');
      await expect('id:settings-model-0', null);
      await run('key escape');
      await expect('id:settings-dialog', null);
      await expect('id:composer', { value: draft, focused: true });
      await run('key ctrl-,');
      await expect('id:settings-dialog role:dialog');
      await expect('id:settings-page-providers', { focused: true });
      await expect('id:settings-search', null);
      await page(driver, 'models');
      await press(driver, 'id:settings-models-available');
      await expect('id:settings-search', { value: '' });
      await run('key escape');
      await expect('id:settings-dialog', null);
      await expect('id:composer', { value: draft, focused: true });
    },
    120000,
  );
}

try {
  await main();
  console.log(
    'ok settings window: sandbox capabilities, keyboard, confirmations, failures and draft focus',
  );
} catch {
  console.error(`Settings window check failed: ${stage}`);
  process.exitCode = 1;
}
