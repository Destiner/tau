import assert from 'node:assert/strict';

import checkCommands from './command-check';
import { withDriver, type Driver } from './driver';

async function checkSettingsTrigger(
  { run, expect }: Driver,
  firstRun: boolean,
): Promise<void> {
  await expect('id:settings role:button', { label: 'Settings' });
  await run('move id:settings');
  await expect('id:tooltip', { label: 'Settings' });
  await expect('id:tooltip-shortcut', {
    label:
      process.platform === 'darwin' || process.env.TAU_GPUI_MAC_PREVIEW === '1'
        ? '⌘,'
        : 'Ctrl+,',
  });
  const [gear] = await run('find id:settings');
  const [tip] = await run('find id:tooltip');
  assert(gear && tip);
  assert.equal(gear.bounds.width, firstRun ? 24 : 28);
  assert.equal(gear.bounds.width, gear.bounds.height);
  assert.equal(
    firstRun
      ? tip.bounds.y - gear.bounds.y - gear.bounds.height
      : gear.bounds.y - tip.bounds.y - tip.bounds.height,
    6,
  );
  await run('click id:settings');
  await expect('id:settings-dialog role:dialog');
  await expect('id:settings-page-providers', { focused: true });
  await run('key escape');
  await expect('id:settings-dialog', null);
  await expect('id:settings', { focused: true });
}

// Standalone native-driver canary. Always use the in-memory sandbox, never
// inherit an isolated Pi runtime, attachment probe, or loopback SSH fixture.
await checkCommands(async (scenario, check) => {
  const env = { ...process.env };
  delete env.TAU_GPUI_RUNTIME;
  delete env.TAU_GPUI_TEST_ROOT;
  delete env.TAU_GPUI_ATTACHMENT_PROBE;
  delete env.TAU_GPUI_LOOPBACK;
  if (scenario) env.TAU_GPUI_SCENARIO = scenario;
  else delete env.TAU_GPUI_SCENARIO;
  await withDriver(env, async (driver) => {
    await check(driver);
    if (!scenario) {
      const [composer] = await driver.run('find id:composer');
      assert(composer);
      await checkSettingsTrigger(driver, false);
      await driver.expect('id:composer', { value: composer.value });
    }
  });
  if (!scenario) {
    await withDriver(
      { ...env, TAU_GPUI_SCENARIO: 'empty-workspace' },
      async (driver) => {
        await driver.expect('id:empty-workspace');
        await driver.expect('id:workspace-dialog');
        await driver.expect('id:settings', { disabled: true });
        await driver.run('key escape');
        await driver.expect('id:workspace-dialog', null);
        await driver.expect('id:composer', null);
        await checkSettingsTrigger(driver, true);
        await driver.expect('id:workspace-dialog', null);
      },
    );
  }
});
console.log('ok native commands');
