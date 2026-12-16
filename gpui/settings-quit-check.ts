import assert from 'node:assert/strict';

import { withDriver } from './driver';

// Only the in-memory synthetic settings backend; never inherit a Pi scenario.
const env = { ...process.env };
delete env.TAU_GPUI_RUNTIME;
delete env.TAU_GPUI_SCENARIO;
let stage = 'launch';
const draft = 'Synthetic draft survives cancelled quit';

try {
  await withDriver(env, async (driver) => {
    const { run, expect } = driver;
    await expect('id:composer', { focused: true });
    await run(`type ${JSON.stringify(draft)}`);
    await run('key ctrl-,');
    await expect('id:settings-dialog role:dialog');
    await run('click id:settings-page-models');
    await expect('id:settings-model-0', { disabled: null });
    await run('click id:settings-models-available');
    await expect('id:settings-search');

    stage = 'failed settings write';
    await run('key f7');
    await run('click id:settings-model-0');
    await expect('role:alert within=settings-dialog');
    await run('key secondary-f');
    await expect('id:settings-search', { focused: true });
    await run('type Sample');
    await expect('id:settings-search', { value: 'Sample', focused: true });

    for (const shortcut of ['secondary-w', 'secondary-q']) {
      stage = `guard and keyboard cancellation: ${shortcut}`;
      await run(`key ${shortcut}`);
      await expect('id:quit-confirmation', { label: 'Quit Tau?' });
      await expect('id:quit-cancel', { focused: true });
      await expect('id:quit-confirm', { disabled: null });
      // Repeated close is not consent. Tab and Shift-Tab stay in the guard.
      await run(`key ${shortcut}`);
      await expect('id:quit-cancel', { focused: true });
      await run('key shift-tab');
      await expect('id:quit-confirm', { focused: true });
      await run('key tab');
      await expect('id:quit-cancel', { focused: true });
      await run('key escape');
      await expect('id:quit-confirmation', null);
      await expect('id:settings-search', { value: 'Sample', focused: true });
      await expect('role:alert within=settings-dialog');
      await expect('id:composer', { value: draft });
    }

    stage = 'mouse cancellation preserves input';
    await run('key secondary-w');
    await expect('id:quit-cancel', { focused: true });
    await run('click id:quit-cancel');
    await expect('id:quit-confirmation', null);
    await expect('id:settings-search', { value: 'Sample', focused: true });
    await expect('role:alert within=settings-dialog');
    await expect('id:composer', { value: draft });
  });
  stage = 'synthetic OAuth launch';
  let confirmation: Promise<boolean> | undefined;
  await withDriver(
    env,
    async ({ run, expect, until }) => {
      await expect('id:composer', { focused: true });
      await run('key ctrl-,');
      await expect('id:settings-dialog role:dialog');
      await until(async () => {
        const [action] = await run('find id:settings-provider-2');
        return !!action?.visible && action.disabled !== true;
      }, 'synthetic OAuth ready');
      await run('click id:settings-provider-2');
      await expect('id:settings-provider-input', { focused: true });
      await expect('id:settings-provider-submit', { disabled: true });
      await expect('role:alert within=settings-dialog', null);

      for (const shortcut of ['secondary-w', 'secondary-q']) {
        stage = `OAuth quit cancellation: ${shortcut}`;
        await run(`key ${shortcut}`);
        await expect('id:quit-confirmation', { label: 'Quit Tau?' });
        await expect('id:quit-cancel', { focused: true });
        await expect('id:quit-confirm', { disabled: null });
        await run('key escape');
        await expect('id:quit-confirmation', null);
        await expect('id:settings-provider-input', { focused: true });
        await expect('id:settings-provider-submit', { disabled: true });
        await expect('role:alert within=settings-dialog', null);
        await expect('id:feedback-dialog', null);
      }

      stage = 'confirm quit during waiting OAuth and ordered host shutdown';
      await run('key secondary-q');
      await expect('id:quit-confirmation', { label: 'Quit Tau?' });
      await expect('id:quit-cancel', { focused: true });
      await expect('id:quit-confirm', { disabled: null });
      await expect('id:settings-provider-input', null);
      await run('key tab');
      await expect('id:quit-confirm', { focused: true });
      // Confirmation may close stdout before its acknowledgement. The driver's
      // shortcut exit mode waits for code zero and no surviving host processes
      // without issuing its unguarded `quit` command. Repeated quit is not consent.
      confirmation = run('key enter').then(
        () => true,
        (error: unknown) =>
          error instanceof Error &&
          error.message === 'Window closed during key enter',
      );
    },
    30000,
    'shortcut',
  );
  assert(
    confirmation && (await confirmation),
    'OAuth quit confirmation failed',
  );
  console.log(
    'ok settings quit: failed draft, close guard, cancellation, OAuth focus and clean shutdown',
  );
} catch {
  console.error(`Settings quit check failed: ${stage}`);
  process.exitCode = 1;
}
