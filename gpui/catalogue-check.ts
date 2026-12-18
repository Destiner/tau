import assert from 'node:assert/strict';

import { withDriver, type Driver, type Element } from './driver';

// A separate window using only the in-memory synthetic settings service.
const env = { ...process.env };
delete env.TAU_GPUI_RUNTIME;
delete env.TAU_GPUI_SCENARIO;
let stage = 'launch';

type Checkbox = Element & { checked?: boolean | null };
const model = (index: number): string => `id:settings-model-${index}`;

async function checked(
  driver: Driver,
  index: number,
  value: boolean,
): Promise<void> {
  await driver.until(async () => {
    const elements = (await driver.run(
      `find ${model(index)} role:checkbox`,
    )) as Checkbox[];
    return (
      elements.length === 1 &&
      elements[0]!.visible &&
      elements[0]!.checked === value &&
      elements[0]!.disabled !== true
    );
  }, `model ${index} checked=${value}`);
}

async function click(driver: Driver, selector: string): Promise<void> {
  await driver.expect(selector, { disabled: null });
  await driver.run(`click ${selector}`);
}

try {
  await withDriver(
    env,
    async (driver) => {
      const { run, expect } = driver;
      await expect('id:composer', { focused: true });
      await run('key ctrl-,');
      await expect('id:settings-dialog role:dialog');
      await click(driver, 'id:settings-page-models');
      await expect('id:settings-models-reset', null);
      await click(driver, 'id:settings-models-available');
      await run('key secondary-f');
      await expect('id:settings-search', { focused: true });

      stage = 'search-to-first and native checked activation';
      await run('key down');
      await expect(model(0), {
        focused: true,
        label: 'Remove Sample Model 01 · sample',
      });
      await checked(driver, 0, true);

      stage = 'compact row geometry and shared checkbox alignment';
      const [firstRow] = await run(`find ${model(0)}`);
      const [firstBox] = await run('find id:settings-model-checkbox-0');
      const [firstIdentity] = await run('find id:settings-model-identity-0');
      const [initialPort] = await run('find id:settings-catalogue');
      assert(firstRow && firstBox && firstIdentity && initialPort);
      assert.equal(firstRow.bounds.height, 30);
      assert.equal(firstBox.bounds.width, 14);
      assert.equal(firstBox.bounds.height, 14);
      assert.equal(firstBox.bounds.x - firstRow.bounds.x, 10);
      assert.equal(
        firstIdentity.bounds.x - firstBox.bounds.x - firstBox.bounds.width,
        12,
      );
      assert.equal(firstBox.bounds.y - firstRow.bounds.y, 8);
      assert(
        initialPort.bounds.height >= 100 && initialPort.bounds.height <= 360,
      );

      stage = 'native checked activation';
      await run('key space');
      await checked(driver, 0, false);
      await expect(model(0), {
        focused: true,
        label: 'Add Sample Model 01 · sample',
      });
      await run('key enter');
      await checked(driver, 0, true);
      await expect(model(0), { focused: true });

      stage = 'offscreen End, arrows and Home';
      await run('key end');
      await expect(model(23), {
        focused: true,
        label: 'Add Sample Model 24 · sample',
      });
      await expect(model(0), null);
      const [port] = await run('find id:settings-catalogue');
      const [last] = await run(`find ${model(23)}`);
      assert(port && last);
      assert(port.bounds.height > 0 && port.bounds.height <= 360);
      assert.equal(last.bounds.height, 30);
      const [penultimate] = await run(`find ${model(22)}`);
      assert(penultimate);
      assert.equal(last.bounds.y - penultimate.bounds.y, 30);
      assert(last.bounds.y >= port.bounds.y - 1);
      assert(
        last.bounds.y + last.bounds.height <=
          port.bounds.y + port.bounds.height + 1,
      );
      const visible = await run('find role:checkbox within=settings-catalogue');
      assert(visible.length > 0 && visible.length < 24);
      await run('key tab');
      await expect('id:settings-close', { focused: true });
      await run('key shift-tab');
      await expect(model(23), { focused: true });
      await run('key up');
      await expect(model(22), { focused: true });
      await run('key home');
      await expect(model(0), { focused: true });
      await run('key down');
      await expect(model(1), { focused: true });
      await run('key shift-tab');
      await expect(model(0), { focused: true });
      await run('key shift-tab');
      await expect('id:settings-search', { focused: true });
      await run('key tab');
      await expect(model(0), { focused: true });

      stage = 'wheel virtualization retains keyboard path';
      await run(
        `scroll ${port.bounds.x + port.bounds.width / 2} ${port.bounds.y + port.bounds.height / 2} 0 -900`,
      );
      await expect(model(23));
      await expect(model(0), null);
      // Logical focus and activation survive the first model's visual row leaving.
      await run('key space');
      await expect(model(23), { disabled: null });
      await run('key down');
      await expect(model(1), { focused: true });
      await run('key home');
      await expect(model(0), { focused: true });
      await checked(driver, 0, false);
      await run('key space');
      await checked(driver, 0, true);

      stage = 'search identity, click and empty result';
      await run('key secondary-f');
      await run('type "Model 24"');
      await expect(model(0), { label: 'Add Sample Model 24 · sample' });
      await expect(model(1), null);
      await run('key down');
      await expect(model(0), { focused: true });
      await click(driver, model(0));
      await checked(driver, 0, true);
      await expect(model(0), {
        focused: true,
        label: 'Remove Sample Model 24 · sample',
      });
      await run('key secondary-f');
      await run('type "no-synthetic-model-matches"');
      await expect(model(0), null);
      await expect('id:settings-empty role:status');
      await expect('id:settings-search', { focused: true });

      stage =
        'last model remains visible above the compact dialog edge on save failure';
      await run('resize 640 420');
      await run('key secondary-a backspace');
      await expect(model(0), { disabled: null });
      await run('key f7');
      await click(driver, model(0));
      await expect('role:alert within=settings-dialog');
      await run('key secondary-f');
      await expect('id:settings-search', { focused: true });
      await run('key down');
      await expect(model(0), { focused: true });
      await run('key end');
      await expect(model(23), { focused: true });
      const [dialog] = await run('find id:settings-dialog');
      const [compact] = await run('find id:settings-catalogue');
      const [bottom] = await run('find ' + model(23));
      assert(dialog && compact && bottom);
      const edge = compact.bounds.y + compact.bounds.height;
      assert(edge <= dialog.bounds.y + dialog.bounds.height - 12);
      assert(bottom.bounds.y + bottom.bounds.height <= edge + 1);
      await click(driver, 'role:button label:"Retry" within=settings-dialog');
      await expect('role:alert within=settings-dialog', null);
      await run('key escape');
      await expect('id:settings-dialog', null);
      await expect('id:composer', { focused: true });
    },
    90000,
  );
  console.log(
    'ok catalogue: virtual keyboard, checked state, scroll and focus',
  );
} catch {
  console.error(`Catalogue window check failed: ${stage}`);
  process.exitCode = 1;
}
