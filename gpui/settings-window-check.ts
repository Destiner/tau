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

async function dismissConfirmation(
  driver: Driver,
  label = 'No',
): Promise<void> {
  await driver.expect('id:settings-confirm');
  await driver.expect('id:settings-cancel', { label, focused: true });
  await driver.run('key shift-tab');
  await driver.expect('id:settings-confirm', { focused: true });
  await driver.run('key tab');
  await driver.expect('id:settings-cancel', { label, focused: true });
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

async function checked(
  driver: Driver,
  id: string,
  value: boolean,
): Promise<void> {
  await driver.until(
    async () => {
      const [element] = await driver.run(
        'find id:settings-' + id + ' role:checkbox',
      );
      return (
        !!element?.visible &&
        element.disabled !== true &&
        (element as Element & { checked: boolean }).checked === value
      );
    },
    id + ' checked=' + value,
  );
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
      await expect('id:settings-provider-heading-0', { label: 'Configured' });
      await expect('id:settings-provider-heading-1', {
        label: 'Other Providers',
      });
      await expect('id:settings-provider-name-0', { label: 'Environment AI' });
      await expect('id:settings-provider-0', null);
      await expect('id:settings-provider-key-1', {
        label: 'Use API Key',
        disabled: null,
      });
      await expect('id:settings-provider-1', { label: 'Sign In' });
      const [nav] = await run('find id:settings-page-providers');
      assert.equal(nav?.bounds.height, 24);
      await press(driver, 'id:settings-provider-1');
      await expect('id:settings-provider-name-0', { label: 'Sample AI' });
      const signOut = 'id:settings-provider-0 label:"Sign Out"';
      await expect(signOut, { focused: true });
      await expect('id:settings-provider-heading-1', null);
      await expect('id:settings-provider-heading-2', {
        label: 'Other Providers',
      });
      await expect('id:settings-provider-key-0', null);
      await press(driver, signOut);
      await expect('id:settings-account-confirmation role:group', {
        label: 'Confirm Removal',
      });
      await dismissConfirmation(driver);
      await expect(signOut, { focused: true });
      await press(driver, signOut);
      await confirm(driver);
      await expect('id:settings-provider-1', {
        label: 'Sign In',
        focused: true,
      });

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
      await run('click 5 5');
      await expect('id:settings-close-confirmation role:alert');
      await expect('id:settings-dialog', { label: 'Settings' });
      await dismissConfirmation(driver);
      await expect('role:alert within=settings-dialog');
      await run('key escape');
      await dismissConfirmation(driver);
      await expect('id:composer', { value: draft });
      await press(driver, await namedButton(driver, /^Retry$/));
      await expect('role:alert within=settings-dialog', null);
      await expect('id:settings-error', null);

      stage = 'read failure and explicit recovery';
      await run('key f6');
      await expect('id:settings-error');
      await press(driver, await namedButton(driver, /^Retry$/));
      await expect('id:settings-error', null);

      stage = 'preserved rules reorder without a destructive reset';
      await run('key f8');
      await expect('id:settings-model-down-0', {
        label: 'Move sample/*:high · Not in catalogue down',
        disabled: null,
      });
      await expect('id:settings-models-reset', null);
      await expect('id:settings-model-0', null);
      await press(driver, 'id:settings-model-down-0');
      await expect('id:settings-model-up-1', {
        label: 'Move sample/*:high · Not in catalogue up',
      });
      await press(driver, 'id:settings-models-available');
      await expect('id:settings-search', { value: 'Model 03' });
      await checked(driver, 'model-0', false);
      await press(driver, 'id:settings-model-0');
      await checked(driver, 'model-0', true);
      await press(driver, 'id:settings-models-shortlist');
      await expect('id:settings-model-2', {
        label: 'Remove Sample Model 03 · sample',
      });
      await expect('id:settings-model-1', null);
      await expect('role:alert within=settings-dialog', null);

      stage = 'MCP capabilities';
      await page(driver, 'mcps');
      // The hover owner needs its own persistent identity, even on checked rows.
      await expect('id:settings-mcp-0 within=settings-mcp-row-0', {
        label: 'Enable Sample Tools',
      });
      await expect('id:settings-mcp-2 within=settings-mcp-row-2');
      await run('move id:settings-mcp-row-0');
      await run('move id:settings-mcp-row-2');
      await checked(driver, 'mcp-0', true);
      await press(driver, 'id:settings-mcp-0');
      await checked(driver, 'mcp-0', false);
      await press(driver, 'id:settings-mcp-0');
      await checked(driver, 'mcp-0', true);
      await expect('id:settings-mcp-auth-1', null);
      await press(driver, 'id:settings-mcp-auth-0 label:"Sign In"');
      const mcpSignOut = 'id:settings-mcp-auth-0 label:"Sign Out"';
      await press(driver, mcpSignOut);
      await expect('id:settings-account-confirmation role:group', {
        label: 'Confirm Sign Out',
      });
      await dismissConfirmation(driver);
      await expect(mcpSignOut, { focused: true });
      await press(driver, mcpSignOut);
      await confirm(driver);

      stage = 'provider-backed MCP opens its account';
      await press(driver, 'id:settings-mcp-provider-2 label:"Manage Account"');
      await expect('id:settings-provider-1', {
        label: 'Sign In',
        focused: true,
      });

      stage = 'individual extension rows and stable disclosures';
      await page(driver, 'packages');
      await checked(driver, 'extension-0', true);
      await checked(driver, 'extension-1', true);
      await press(driver, 'id:settings-extension-0');
      await checked(driver, 'extension-0', false);
      await checked(driver, 'extension-1', true);
      await expect('id:settings-extension-2', null);
      await press(driver, 'id:settings-package-2');
      await expect('id:settings-package-remove-2');
      await expect('id:settings-package-update-2', null);
      await press(driver, 'id:settings-package-2');
      await press(driver, 'id:settings-package-4');
      await expect('id:settings-package-remove-4', null);
      await expect('id:settings-package-update-4', null);
      await search(driver, 'aliases');
      await expect('id:settings-package-1', { label: 'aliases from Global' });
      await checked(driver, 'extension-0', false);
      await checked(driver, 'extension-1', true);
      await press(driver, 'id:settings-extension-0');
      await checked(driver, 'extension-0', true);
      await checked(driver, 'extension-1', true);
      await search(driver, 'tasks');
      await expect('id:settings-package-1', null);
      const disclosure = 'id:settings-package-0';
      const [before] = await run('find ' + disclosure);
      assert(before);
      await press(driver, disclosure);
      const update = 'id:settings-package-update-0 label:"Update Source"';
      await expect(update);
      const [after] = await run('find ' + disclosure);
      assert.deepEqual(before.bounds, after?.bounds);

      stage = 'shared source confirmation includes hidden siblings';
      const prompt = async (
        label: 'Confirm Update' | 'Confirm Removal',
      ): Promise<void> => {
        await expect('id:settings-dialog role:dialog', { label: 'Settings' });
        await expect('id:settings-source-confirmation role:group', { label });
        await expect('id:settings-source-0', {
          label: 'npm:sample-extensions',
        });
        await expect('id:settings-source-extensions-0', {
          label: 'Review, tasks',
        });
        await expect('id:settings-package-update-all', { disabled: true });
        await expect('id:settings-search', { value: 'tasks', disabled: true });
        await expect('id:settings-source-warning');
        const [warning] = await run('find id:settings-source-warning');
        assert(warning);
        assert.match(
          warning.label,
          label === 'Confirm Update'
            ? /third-party code/
            : /Local source files are never deleted/,
        );
      };
      await press(driver, update);
      await prompt('Confirm Update');
      await expect('id:settings-source-1', null);
      await dismissConfirmation(driver, 'Cancel');
      await expect(update, { focused: true });
      await press(driver, 'id:settings-package-update-all');
      await prompt('Confirm Update');
      await expect('id:settings-source-1', {
        label: 'git:github.com/example/tools',
      });
      await expect('id:settings-source-extensions-1', { label: 'aliases' });
      await expect('id:settings-source-2', null);
      await confirm(driver);
      await expect(disclosure, {
        label: 'tasks from npm:Sample Extensions · 1.0.1',
      });
      const remove = 'id:settings-package-remove-0 label:"Remove Source"';
      await press(driver, remove);
      await prompt('Confirm Removal');
      await expect('id:settings-source-1', null);
      await dismissConfirmation(driver, 'Cancel');
      await expect(remove, { focused: true });
      await press(driver, remove);
      await confirm(driver);
      await expect('id:settings-empty', { label: 'No matching packages.' });
      await expect('id:settings-search', { value: 'tasks', focused: true });
      await run('key secondary-a backspace');
      await expect('id:settings-package-0', {
        label: 'Pinned Extensions from npm · 1.0.0 · Pinned',
      });
      await expect('id:settings-package-1', {
        label: 'aliases from example/tools · 1.0.1',
      });
      await expect('id:settings-package-2', { label: 'aliases from Global' });
      await expect('id:settings-package-3', null);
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
      const [compact] = await run('find id:settings-navigation');
      assert.equal(compact?.bounds.height, 37);
      await press(driver, 'id:settings-models-available');
      await expect('id:settings-search', { value: '' });
      await run('click 5 5');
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
} catch (cause) {
  throw new Error(`Settings window check failed: ${stage}`, { cause });
}
