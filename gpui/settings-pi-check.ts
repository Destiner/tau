import assert from 'node:assert/strict';
import { readFile, realpath, rename, writeFile } from 'node:fs/promises';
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

async function fixtureToggle(
  driver: Driver,
  action: 'Add' | 'Remove',
): Promise<void> {
  const { run, expect } = driver;
  await run('click id:settings-models-available');
  await expect('id:settings-search');
  await run('click id:settings-search');
  await run('key secondary-a');
  // Pi also returns its built-in catalogue. Never toggle its first global row.
  await run('type tau-live');
  await expect('id:settings-search', { value: 'tau-live' });
  await expect('id:settings-model-0', {
    label: action + ' Tau Live · tau-replay',
  });
  await expect('id:settings-model-1', null);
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
      await driver.expect('id:settings-pending', null);
    };
    const shortlist = async (
      driver: Driver,
      models: readonly string[],
    ): Promise<void> => {
      await driver.run('click id:settings-models-shortlist');
      if (models.length === 0) {
        await driver.expect('id:settings-empty');
      }
      for (const [index, model] of models.entries()) {
        const identity =
          model === fixtureModel
            ? 'Tau Live · tau-replay'
            : `${model} · Not in catalogue`;
        await driver.expect(`id:settings-model-up-${index}`, {
          label: `Move ${identity} up`,
          disabled: index === 0 ? true : null,
        });
        await driver.expect(`id:settings-model-down-${index}`, {
          label: `Move ${identity} down`,
          disabled: index === models.length - 1 ? true : null,
        });
        await driver.expect(
          `id:settings-model-${index}`,
          model === fixtureModel
            ? { label: `Remove ${identity}`, disabled: null }
            : null,
        );
      }
      await driver.expect(`id:settings-model-${models.length}`, null);
      await driver.expect(`id:settings-model-up-${models.length}`, null);
      await driver.expect(`id:settings-model-down-${models.length}`, null);
      await driver.expect('id:settings-models-reset', null);
    };

    await withDriver(
      env,
      async (driver) => {
        await driver.expect('id:composer', { focused: true });
        await driver.run(`type ${draft}`);
        await openModels(driver);
        await shortlist(driver, [fixtureModel]);
        await fixtureToggle(driver, 'Remove');
        await persisted(driver, []);
        await shortlist(driver, []);
        await fixtureToggle(driver, 'Add');
        await persisted(driver, [fixtureModel]);
        await shortlist(driver, [fixtureModel]);
        await closeSettings(driver);
        // A new settings owner must read the saved helper state, not a retained draft.
        await openModels(driver);
        await shortlist(driver, [fixtureModel]);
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
        await shortlist(driver, [fixtureModel]);
        // Removing the final known model is the normal empty-scope flow.
        await driver.run('click id:settings-model-0');
        await persisted(driver, []);
        await shortlist(driver, []);
        await closeSettings(driver);
      },
      60000,
    );

    await withDriver(
      env,
      async (driver) => {
        await driver.expect('id:composer', { value: draft, focused: true });
        await openModels(driver);
        await shortlist(driver, []);
        await persisted(driver, []);
        await driver.run('key escape');
        await driver.expect('id:settings-dialog', null);
        await driver.expect('id:composer', { value: draft, focused: true });
      },
      60000,
    );

    // All native/Pi processes have exited. Seed only this disposable profile;
    // external changes must be read by a fresh settings owner, not a live cache.
    const preserved = ['tau-replay/*', 'tau-replay/tau-live:high', 'tau-live'];
    assert.equal(
      await realpath(settingsPath),
      join(await realpath(agent), 'settings.json'),
      'Settings fixture must be a direct file inside the isolated agent directory',
    );
    const seeded = [...preserved, fixtureModel];
    const seedPath = join(agent, 'seeded-settings.json');
    await writeFile(
      seedPath,
      JSON.stringify({ ...initial, enabledModels: seeded }),
      { flag: 'wx', mode: 0o600 },
    );
    await rename(seedPath, settingsPath);
    assert.deepEqual((await readSettings()).enabledModels, seeded);

    let reordered = [...seeded];
    await withDriver(
      env,
      async (driver) => {
        await driver.expect('id:composer', { value: draft, focused: true });
        await openModels(driver);
        await shortlist(driver, reordered);
        await persisted(driver, reordered);

        // Both directions must work for an unknown rule without normalizing it.
        await driver.run('click id:settings-model-down-0');
        reordered = [preserved[1]!, preserved[0]!, preserved[2]!, fixtureModel];
        await persisted(driver, reordered);
        await shortlist(driver, reordered);
        await driver.run('click id:settings-model-up-2');
        reordered = [preserved[1]!, preserved[2]!, preserved[0]!, fixtureModel];
        await persisted(driver, reordered);
        await shortlist(driver, reordered);

        await fixtureToggle(driver, 'Remove');
        const rulesOnly = reordered.slice(0, -1);
        await persisted(driver, rulesOnly);
        await shortlist(driver, rulesOnly);
        await fixtureToggle(driver, 'Add');
        await persisted(driver, reordered);
        await shortlist(driver, reordered);
        await closeSettings(driver);
        await openModels(driver);
        await shortlist(driver, reordered);
        await persisted(driver, reordered);
        await closeSettings(driver);
      },
      60000,
    );

    await withDriver(
      env,
      async (driver) => {
        await driver.expect('id:composer', { value: draft, focused: true });
        await openModels(driver);
        await shortlist(driver, reordered);
        await persisted(driver, reordered);
        await driver.run('key escape');
        await driver.expect('id:settings-dialog', null);
        await driver.expect('id:composer', { value: draft, focused: true });
      },
      60000,
    );
  },
);
console.log(
  'settings real Pi checks passed: save, last-model removal, preserved rules and aliases, reorder, cold reopen and draft focus',
);
