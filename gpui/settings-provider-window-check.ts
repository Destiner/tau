import assert from 'node:assert/strict';

import { withDriver, type Driver } from './driver';

// Disposable, in-memory settings only; never inherit a real-Pi scenario.
const env = { ...process.env };
delete env.TAU_GPUI_RUNTIME;
delete env.TAU_GPUI_SCENARIO;
const draft = 'Synthetic composer draft stays separate';
const keyValue = 'synthetic-disposable-key';
const codeValue = 'synthetic-disposable-code';
let stage = 'launch';

async function press(driver: Driver, selector: string): Promise<void> {
  await driver.until(async () => {
    const [element] = await driver.run(`find ${selector}`);
    return !!element?.visible && element.disabled !== true;
  }, 'provider control ready');
  await driver.run(`click ${selector}`);
}

// Provider rows move between groups after every account update.
async function providerAction(
  driver: Driver,
  name: string,
  kind: 'key' | 'account',
): Promise<string> {
  let selector = '';
  await driver.until(async () => {
    for (let index = 0; index < 3; index += 1) {
      const row = `find id:settings-provider-name-${index}`;
      const [element] = await driver.run(row);
      if (element?.visible && element.label === name) {
        selector = `id:settings-provider-${kind === 'key' ? 'key-' : ''}${index}`;
        const [action] = await driver.run('find ' + selector);
        if (!action?.visible || action.disabled === true) return false;
        // OAuth can move this provider between the name and action lookups.
        const [current] = await driver.run(row);
        return !!current?.visible && current.label === name;
      }
    }
    return false;
  }, 'named provider row');
  return selector;
}

async function masked(driver: Driver): Promise<void> {
  const [field] = await driver.run('find id:settings-provider-input');
  assert(!!field?.visible, 'Provider input is visible');
  assert(
    field.value === null || field.value === '',
    'Provider input is redacted',
  );
  // Boolean-only assertions deliberately avoid echoing values on failure.
  const exposed = JSON.stringify(field);
  assert(
    !exposed.includes(keyValue) && !exposed.includes(codeValue),
    'Provider input must not expose submitted text',
  );
  await driver.expect('id:composer', { value: draft });
}

async function enterSynthetic(driver: Driver, value: string): Promise<void> {
  await press(driver, 'id:settings-provider-input');
  // The driver includes commands in its errors; do not propagate typing errors.
  try {
    await driver.run(`type ${JSON.stringify(value)}`);
  } catch {
    throw new Error('Synthetic provider input failed');
  }
  await masked(driver);
}

async function remove(driver: Driver, name: string): Promise<void> {
  const action = await providerAction(driver, name, 'account');
  await press(driver, action);
  await driver.expect('id:settings-confirm');
  await press(driver, 'id:settings-cancel');
  await driver.expect('id:settings-confirm', null);
  await press(driver, await providerAction(driver, name, 'account'));
  await press(driver, 'id:settings-confirm');
  await driver.expect('id:settings-confirm', null);
}

async function openOAuth(driver: Driver): Promise<void> {
  await press(
    driver,
    await providerAction(driver, 'Synthetic OAuth', 'account'),
  );
  await driver.expect('id:settings-provider-input');
  await driver.expect('id:settings-provider-browser');
  await masked(driver);
}

try {
  await withDriver(
    env,
    async (driver) => {
      await driver.expect('id:composer', { focused: true });
      await driver.run(`type ${JSON.stringify(draft)}`);
      await driver.run('key ctrl-,');
      await driver.expect('id:settings-dialog');

      stage = 'only configured providers have status labels';
      await driver.expect('id:settings-provider-name-2', {
        label: 'Synthetic OAuth',
      });
      await driver.expect('id:settings-provider-status-0', {
        label: 'External',
      });
      await driver.expect('id:settings-provider-status-1', null);
      await driver.expect('id:settings-provider-status-2', null);
      await driver.expect(
        'role:button label:"Check State" within=settings-dialog',
        null,
      );

      stage = 'key cancellation and masked input';
      await press(driver, await providerAction(driver, 'Sample AI', 'key'));
      await enterSynthetic(driver, keyValue);
      await driver.run('key escape');
      await driver.expect('id:settings-provider-input', null);
      await driver.expect('id:settings-dialog');
      await driver.expect('id:composer', { value: draft });
      await press(driver, await providerAction(driver, 'Sample AI', 'key'));
      await masked(driver);
      await driver.expect('id:settings-provider-submit', { disabled: true });
      await press(driver, 'id:settings-provider-cancel');
      await driver.expect('id:settings-provider-input', null);

      stage = 'key submit and consecutive form updates';
      await press(driver, await providerAction(driver, 'Sample AI', 'key'));
      await enterSynthetic(driver, keyValue);
      await driver.run('key enter');
      await driver.expect('id:settings-provider-input', null);
      await driver.expect(
        await providerAction(driver, 'Sample AI', 'account'),
        {
          label: 'Remove',
        },
      );
      await remove(driver, 'Sample AI');
      await press(driver, await providerAction(driver, 'Sample AI', 'key'));
      await masked(driver);
      await driver.expect('id:settings-provider-submit', { disabled: true });
      await enterSynthetic(driver, keyValue);
      await press(driver, 'id:settings-provider-submit');
      await driver.expect('id:settings-provider-input', null);
      await remove(driver, 'Sample AI');

      stage = 'failed key submission requires fresh explicit input';
      await press(driver, await providerAction(driver, 'Sample AI', 'key'));
      await enterSynthetic(driver, keyValue);
      await driver.run('key f7');
      await press(driver, 'id:settings-provider-submit');
      await driver.expect('role:alert within=settings-dialog');
      await masked(driver);
      await driver.expect('id:settings-provider-submit', { disabled: true });
      await enterSynthetic(driver, keyValue);
      await press(driver, 'id:settings-provider-submit');
      await driver.expect('id:settings-provider-input', null);
      await remove(driver, 'Sample AI');

      stage = 'OAuth cancellation and restart';
      await openOAuth(driver);
      await enterSynthetic(driver, codeValue);
      await press(driver, 'id:settings-provider-cancel');
      await driver.expect('id:settings-provider-input', null);
      await openOAuth(driver);
      await driver.expect('id:settings-provider-submit', { disabled: true });
      await press(driver, 'id:settings-provider-browser');
      await enterSynthetic(driver, codeValue);
      await driver.run('key enter');
      await driver.expect('id:settings-provider-option-0', {
        label: 'Continue',
      });
      await driver.expect('id:settings-provider-option-1', {
        label: 'Cancel sign in',
      });
      await driver.expect('id:settings-provider-input', null);
      await press(driver, 'id:settings-provider-option-1');
      await driver.expect('id:settings-provider-option-1', null);
      await driver.expect('id:settings-provider-2', {
        label: 'Sign In',
        disabled: null,
      });
      await driver.expect('role:alert within=settings-dialog', null);
      await driver.expect('id:settings-check-2', null);

      stage = 'synthetic OAuth browser, input, select and completion';
      await openOAuth(driver);
      await press(driver, 'id:settings-provider-browser');
      await enterSynthetic(driver, codeValue);
      await press(driver, 'id:settings-provider-submit');
      await driver.expect('id:settings-provider-option-0');
      await press(driver, 'id:settings-provider-option-0');
      await driver.expect('id:settings-provider-option-0', null);
      stage = 'completed OAuth moves the provider to Configured';
      await driver.expect(
        await providerAction(driver, 'Synthetic OAuth', 'account'),
        { label: 'Sign Out' },
      );
      await driver.expect('id:settings-provider-input', null);
      await remove(driver, 'Synthetic OAuth');

      stage = 'no provider input spills into composer or reopened forms';
      await driver.run('key escape');
      await driver.expect('id:settings-dialog', null);
      await driver.expect('id:composer', { value: draft, focused: true });
      await driver.run('key ctrl-,');
      await press(driver, await providerAction(driver, 'Sample AI', 'key'));
      await masked(driver);
      await driver.expect('id:settings-provider-submit', { disabled: true });
      await driver.run('key escape');
      await driver.run('key escape');
      await driver.expect('id:composer', { value: draft, focused: true });
    },
    120000,
  );
  console.log(
    'ok provider window: synthetic forms, cancellation and isolation',
  );
} catch {
  // Never attach driver causes: commands can contain synthetic input values.
  throw new Error(`Provider window check failed: ${stage}`);
}
