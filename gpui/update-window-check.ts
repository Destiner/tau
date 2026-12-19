import assert from 'node:assert/strict';

import appVersion from '../src/lib/app-version';

import { withDriver, type Element } from './driver';

async function checkUpdatePopover(): Promise<void> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.TAU_GPUI_RUNTIME;
  delete env.TAU_GPUI_SCENARIO;
  delete env.TAU_GPUI_UPDATE_PROBE;
  let labelWidth: number;
  await withDriver(env, async ({ run, expect }) => {
    await expect('id:app-version role:label', { label: `v${appVersion}` });
    labelWidth = (await run('find id:app-version'))[0]!.bounds.width;
  });
  let footer: Element['bounds'] | undefined;
  for (const [phase, title, action, progress] of [
    ['ready', 'Update ready', 'Restart'],
    ['current', 'Tau is up to date', 'Check for Updates'],
    ['checking', 'Checking for updates', 'Checking…'],
    ['download', 'Downloading update', null, 'Download 42% complete'],
    ['verifying', 'Verifying update', null, 'Verifying update'],
    ['failed', 'Update failed', 'Retry'],
  ] as const) {
    const probe = { ...env, TAU_GPUI_UPDATE_PROBE: phase };
    await withDriver(probe, async ({ run, expect }) => {
      const bounds = async (id: string): Promise<Element['bounds']> =>
        (await run(`find id:${id}`))[0]!.bounds;
      await expect('id:composer', { focused: true });
      await expect('id:app-version', { label: `Tau version ${appVersion}` });
      await expect('id:app-update', null);
      await expect(
        'id:update-indicator',
        progress || phase === 'ready' ? { label: title } : null,
      );
      const trigger = await bounds('app-version');
      assert.equal(
        trigger.width,
        labelWidth,
        'No extra space for the update dot',
      );
      footer ??= trigger;
      assert.deepEqual(trigger, footer);
      const settings = await bounds('settings');
      await run('click id:app-version');
      await expect('id:update-panel', { label: 'Tau Update' });
      const panel = await bounds('update-panel');
      assert.equal(panel.width, 250);
      assert.equal(panel.y + panel.height, trigger.y - 5);
      assert.equal(
        panel.x,
        Math.max(8, trigger.x + trigger.width - panel.width),
      );
      assert.deepEqual(await bounds('app-version'), trigger);
      assert.deepEqual(await bounds('settings'), settings);
      assert((await run('find id:update-copy'))[0]?.label?.startsWith(title));
      await expect('id:update-progress', progress ? { label: progress } : null);
      await expect(
        'id:app-update',
        action
          ? { label: action, disabled: phase === 'checking' ? true : null }
          : null,
      );
      if (action) {
        const button = await bounds('app-update');
        assert.equal(button.x + button.width, panel.x + panel.width - 9);
      } else {
        assert.equal((await bounds('update-progress')).height, 3);
      }
      await run('key escape');
      await expect('id:update-panel', null);
      await expect('id:app-version', { focused: true });
      await run('key enter');
      await expect('id:update-panel');
      if (phase === 'ready') {
        await run('key tab');
        await expect('id:app-update', { focused: true });
        await run('key enter');
      } else {
        await run('key secondary-enter');
      }
      if (action && phase !== 'checking') {
        await expect('id:update-panel', null);
        await run('click id:app-version');
      }
      await expect('id:update-panel');
      await run('click id:composer');
      await expect('id:update-panel', null);
      await expect('id:composer', { focused: true });
    });
    console.log(`ok update popover: ${phase}`);
  }
}

if (import.meta.main) await checkUpdatePopover();

export default checkUpdatePopover;
