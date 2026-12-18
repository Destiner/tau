import assert from 'node:assert/strict';

import type { Driver, Element } from './driver';

export default async function checkOptions(
  withWindow: (
    scenario: string,
    check: (driver: Driver) => Promise<void>,
  ) => Promise<void>,
): Promise<void> {
  const row = (label: string): string =>
    `role:button label:${JSON.stringify(label)} within=results`;
  const bounds = async (
    driver: Driver,
    selector: string,
  ): Promise<Element['bounds']> => {
    await driver.expect(selector);
    return (await driver.run(`find ${selector}`))[0]!.bounds;
  };
  const height = async (
    driver: Driver,
    label: string,
    expected: number,
  ): Promise<void> => {
    assert.equal((await bounds(driver, row(label))).height, expected, label);
  };
  const filter = async (driver: Driver, query: string): Promise<void> => {
    await driver.expect('id:search', { focused: true });
    await driver.run('key secondary-a');
    await driver.run(`type ${query}`);
    await driver.expect('id:search', { value: query, focused: true });
  };
  const page = async (driver: Driver, title: string): Promise<void> => {
    await driver.run('key secondary-k');
    await filter(driver, title);
    await driver.run('key enter');
    await driver.expect('id:palette', { label: title });
    await driver.expect('id:search', { value: '', focused: true });
  };

  await withWindow('command-list-scrolling', async (driver) => {
    const { run, expect } = driver;
    await expect('id:composer', { focused: true });
    await run('type /scroll-command-');
    await expect('id:command-menu');
    const command = (index: number): string =>
      `label:"/scroll-command-${String(index).padStart(2, '0')}"`;
    assert(
      (await bounds(driver, command(0))).height >
        (await bounds(driver, command(1))).height,
      'Descriptions must retain mixed-height slash rows',
    );
    const revealed = async (index: number): Promise<void> => {
      // Offscreen rows need not be exposed by the driver: inspect only the
      // candidate after navigation, and require its whole row inside the menu.
      await driver.until(async () => {
        const [item] = await run(`find ${command(index)}`);
        const [menu] = await run('find id:command-menu');
        return (
          !!item?.visible &&
          !!menu &&
          item.bounds.y >= menu.bounds.y - 1 &&
          item.bounds.y + item.bounds.height <=
            menu.bounds.y + menu.bounds.height + 1
        );
      }, `Slash candidate ${index} is fully revealed`);
      await expect('id:composer', { focused: true });
    };
    for (let index = 1; index < 18; index++) {
      await run('key down');
      await revealed(index);
    }
    for (let index = 16; index >= 0; index--) {
      await run('key up');
      await revealed(index);
    }
    const menu = await bounds(driver, 'id:command-menu');
    await run(`scroll ${menu.x + 2} ${menu.y + menu.height / 2} 0 -900`);
    await run('key up');
    await revealed(0);
    await run('key down down down');
    await revealed(3);
    await run('key tab');
    await expect('id:command-menu', null);
    await expect('id:composer', {
      value: '/scroll-command-03 ',
      focused: true,
    });
    await expect('id:send', { label: 'Send Message', disabled: null });
    await expect('id:stop', null);
    await expect('role:paragraph label:"/scroll-command-03"', null);
    await expect('id:extension-error', null);
  });

  await withWindow('palette-settings', async (driver) => {
    const { run, expect } = driver;
    await expect('id:composer', { focused: true });
    await run('type Preserve my options draft');
    await expect('id:model', { label: 'Beta Shared' });
    await expect('id:effort', { label: 'High' });
    await run('click id:model');
    // The shared .ui-menu-item rule wins in the built Vue app.
    await height(driver, 'Beta Shared', 24);
    await filter(driver, 'Alpha');
    await expect(row('Alpha Shared'));
    await expect(row('Beta Shared'), null);
    await filter(driver, 'zzzz-no-model');
    await expect(row('Alpha Shared'), null);
    await run('key enter');
    await expect('id:palette', { label: 'Choose Model' });
    await run('key escape');
    await expect('id:model', { label: 'Beta Shared' });
    await run('click id:composer');
    await page(driver, 'Choose Model');
    await height(driver, 'Beta Shared', 28);
    await filter(driver, 'OpenAI Codex');
    await expect(row('Beta Shared'));
    await expect(row('Delta'));
    await expect(row('Alpha Shared'), null);
    await expect(row('Gamma'), null);
    await run('key escape');
    await expect('id:composer', {
      value: 'Preserve my options draft',
      focused: true,
    });
    await run('click id:effort');
    await expect('id:search', null);
    await height(driver, 'High', 24);
    const trigger = await bounds(driver, 'id:effort');
    const popup = await bounds(driver, 'id:palette');
    assert.equal(popup.x, trigger.x);
    assert.equal(popup.y + popup.height + 5, trigger.y);
    assert(popup.width >= trigger.width && popup.width <= trigger.width + 4);
    await run('key up escape');
    await expect('id:effort', { label: 'High' });
    await run('click id:composer');
    await page(driver, 'Choose Thinking Effort');
    await height(driver, 'High', 28);
    await filter(driver, 'Low');
    await expect(row('Low'));
    await expect(row('High'), null);
    await run('key escape');
    await expect('id:effort', { label: 'High' });
    await expect('id:composer', {
      value: 'Preserve my options draft',
      focused: true,
    });
  });

  await withWindow('palette-settings-confirm', async (driver) => {
    const { run, expect } = driver;
    await expect('id:composer', { focused: true });
    await run('type Keep draft through confirmations');
    await page(driver, 'Choose Model');
    await filter(driver, 'Alpha /shared');
    await expect(row('Alpha Shared'));
    await expect(row('Beta Shared'), null);
    await run('key enter');
    await expect('id:palette', null);
    await expect('id:model', { label: 'Alpha Shared' });
    await expect('id:composer', { focused: true });
    await run('key secondary-shift-m');
    await expect('id:search', { focused: true, value: '' });
    await expect(row('Alpha Shared'));
    await run('key down escape');
    await expect('id:model', { label: 'Alpha Shared' });
    await run('click id:effort');
    await run(`click ${row('Off')}`);
    await expect('id:palette', null);
    await expect('id:effort', { label: 'Off' });
    await run('click id:composer');
    await run('key secondary-shift-e');
    await expect('id:search', { focused: true, value: '' });
    await height(driver, 'Off', 28);
    await run('key down escape');
    await expect('id:effort', { label: 'Off' });
    await expect('id:composer', {
      value: 'Keep draft through confirmations',
      focused: true,
    });
  });
}
