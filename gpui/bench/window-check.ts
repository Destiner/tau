import assert from 'node:assert/strict';

import { withDriver } from '../driver';
import { withIsolatedPi } from '../isolated-pi';

import seed from './fixture';

await withIsolatedPi(
  async (): Promise<void> => {
    throw new Error('Unexpected submission');
  },
  async (profile) => {
    const { env } = await seed(profile, 'gpui', 'mixed');
    await withDriver(
      env,
      async ({ run, expect, until }) => {
        let checkpoint = 0;
        const composerFocus = async (): Promise<void> => {
          checkpoint++;
          try {
            await expect('id:composer', { focused: true });
          } catch (cause) {
            const fields = await run('find id:composer');
            const state = fields.map(({ visible, focused, disabled }) => ({
              visible,
              focused,
              disabled,
            }));
            throw new Error(
              `History focus checkpoint ${checkpoint}: ${JSON.stringify(state)}`,
              { cause },
            );
          }
        };
        const select = async (name: string): Promise<void> => {
          await expect(`role:button label:"${name}"`);
          await run(`click role:button label:"${name}"`);
          await expect('id:session-title', { label: name });
          await composerFocus();
        };
        const see = async (label: string, clearance = 0): Promise<number> => {
          let y = 0;
          await until(async () => {
            const port = (await run('find id:transcript-viewport'))[0]!.bounds;
            const paragraphs = await run('find role:paragraph');
            assert(
              paragraphs.length < 50,
              'History must not mount offscreen rows',
            );
            const row = paragraphs.find((p) => p.label === label);
            if (!row) return false;
            y = row.bounds.y - port.y;
            return y >= clearance && y + row.bounds.height <= port.height;
          }, 'Expected history row inside the viewport');
          return y;
        };
        const first = 'Check atlas history item 0001.';
        const middle = 'Atlas history item 1249 verified.';
        const last = 'Atlas history item 2500 verified.';
        await composerFocus();
        await select('History review');
        await see(last);
        await run('click role:button label:"thinking"');
        await expect('id:activity-details');
        await run('click id:composer');
        await run('type Read later');
        await expect('id:composer', { value: 'Read later' });
        await run('key secondary-f');
        await expect('id:find-input', { focused: true });
        await run('type Check atlas history item');
        await expect('id:find-count', { label: '1 / 2500' });
        await see(first, 65);
        await run('key shift-enter');
        await expect('id:find-count', { label: '2500 / 2500' });
        await see(last);
        await run('key secondary-a');
        await run('resize 900 1000');
        await run('type 1249 verified');
        await expect('id:find-count', { label: '1 / 1' });
        await see(middle, 65);
        await expect('id:activity-details', null);
        await run('key escape');
        await expect('id:jump-to-latest');
        const parked = await see(middle);
        await select('Navigation review');
        await expect('id:composer', { value: '' });
        await select('History review');
        await expect('id:composer', { value: 'Read later' });
        assert(Math.abs((await see(middle)) - parked) < 2);
        await run('resize 780 640');
        await see(middle);
        await run('click id:jump-to-latest');
        await expect('id:jump-to-latest', null);
        await see(last);
        await expect('id:activity-details');
        await run('click role:button label:"thinking"');
        await expect('id:activity-details', null);
        await run('scroll 520 370 0 500');
        await expect('id:jump-to-latest');
        await run('click id:jump-to-latest');
        await see(last);
        await expect('id:composer', { value: 'Read later' });
      },
      90000,
    );
  },
);
console.log(
  'ok virtual history: 5,000 messages, bounded rows, Find, switching, reflow and tail',
);
