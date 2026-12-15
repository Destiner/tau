import assert from 'node:assert/strict';
import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';

import { withDriver, type Driver } from './driver';
import { withIsolatedPi } from './isolated-pi';

const fixtureModel = 'tau-replay/tau-live';
const draft = 'Preserve this settings review draft';

// The native helper needs the bundled entry, not the isolated RPC launcher.
if (process.env.TAU_GPUI_PI_ENTRY) {
  process.env.TAU_PI_PATH = process.env.TAU_GPUI_PI_ENTRY;
}

async function openModels({ run, expect }: Driver): Promise<void> {
  // Kit 1.0.0 accepts literal punctuation in key tokens (not "comma").
  await run('key ctrl-,');
  await expect('id:settings-dialog');
  await run('click id:settings-page-models');
  await expect('id:settings-models-shortlist');
  await expect('id:settings-error', null);
}

async function closeSettings({ run, expect }: Driver): Promise<void> {
  await run('click id:settings-close');
  await expect('id:settings-dialog', null);
  await expect('id:composer', { value: draft, focused: true });
}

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

async function fixtureToggle(driver: Driver): Promise<void> {
  const { run, expect } = driver;
  await run('click id:settings-models-available');
  await expect('id:settings-search');
  await run('click id:settings-search');
  await run('key secondary-a');
  // Pi also returns its built-in catalogue. Never toggle its first global row.
  await run('type tau-live');
  await expect('id:settings-search', { value: 'tau-live' });
  await enabled(driver, 'id:settings-model-0');
  await run('click id:settings-model-0');
}

await withIsolatedPi(
  async () => {
    assert.fail('Opening or saving Settings must never submit a model request');
  },
  async ({ env }) => {
    const root = env.TAU_GPUI_TEST_ROOT;
    const agent = env.PI_CODING_AGENT_DIR;
    assert(root && agent && isAbsolute(root) && isAbsolute(agent));
    const scoped = relative(await realpath(root), await realpath(agent));
    assert(scoped && !scoped.startsWith('..') && !isAbsolute(scoped));
    const settingsPath = join(agent, 'settings.json');
    const readSettings = async (): Promise<Record<string, unknown>> => {
      const value: unknown = JSON.parse(await readFile(settingsPath, 'utf8'));
      assert(value && typeof value === 'object' && !Array.isArray(value));
      const settings = value as Record<string, unknown>;
      assert(Array.isArray(settings.enabledModels));
      assert(
        settings.enabledModels.every(
          (item: unknown) => typeof item === 'string',
        ),
      );
      return settings;
    };
    const initial = await readSettings();
    assert.deepEqual(initial.enabledModels, [fixtureModel]);
    const persisted = async (
      driver: Driver,
      models: string[],
    ): Promise<void> => {
      await driver.until(async () => {
        const settings = await readSettings();
        return (
          JSON.stringify(settings.enabledModels) === JSON.stringify(models)
        );
      }, 'Isolated Pi model scope persisted');
      assert.deepEqual(await readSettings(), {
        ...initial,
        enabledModels: models,
      });
      await driver.expect('id:settings-error', null);
    };
    const shortlist = async (
      driver: Driver,
      populated: boolean,
    ): Promise<void> => {
      await driver.run('click id:settings-models-shortlist');
      await driver.expect('id:settings-model-0', populated ? {} : null);
    };

    await withDriver(
      env,
      async (driver) => {
        await driver.expect('id:composer', { focused: true });
        await driver.run(`type ${draft}`);
        await openModels(driver);
        await shortlist(driver, true);
        await fixtureToggle(driver);
        await persisted(driver, []);
        await shortlist(driver, false);
        await fixtureToggle(driver);
        await persisted(driver, [fixtureModel]);
        await shortlist(driver, true);
        await closeSettings(driver);
        // A new settings owner must read the saved helper state, not a retained draft.
        await openModels(driver);
        await shortlist(driver, true);
        await closeSettings(driver);
      },
      60000,
    );

    env.TAU_GPUI_RESUME = '1';
    await withDriver(
      env,
      async (driver) => {
        await driver.expect('id:composer', { value: draft, focused: true });
        await openModels(driver);
        await shortlist(driver, true);
        await enabled(driver, 'id:settings-models-reset');
        await driver.run('click id:settings-models-reset');
        await driver.expect('id:settings-confirm');
        await driver.run('key escape');
        await driver.expect('id:settings-confirm', null);
        await driver.expect('id:settings-dialog');
        await persisted(driver, [fixtureModel]);
        await shortlist(driver, true);
        await driver.run('click id:settings-models-reset');
        await driver.expect('id:settings-confirm');
        await driver.run('click id:settings-confirm');
        await driver.expect('id:settings-confirm', null);
        await persisted(driver, []);
        await shortlist(driver, false);
        await closeSettings(driver);
      },
      60000,
    );

    await withDriver(
      env,
      async (driver) => {
        await driver.expect('id:composer', { value: draft, focused: true });
        await openModels(driver);
        await shortlist(driver, false);
        await persisted(driver, []);
        await driver.run('key escape');
        await driver.expect('id:settings-dialog', null);
        await driver.expect('id:composer', { value: draft, focused: true });
      },
      60000,
    );
  },
);
console.log(
  'settings real Pi checks passed: save, cancel reset, reset, cold reopen and draft focus',
);
