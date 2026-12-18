import assert from 'node:assert/strict';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Draft } from './drafts';
import { withDriver } from './driver';
import { withIsolatedPi } from './isolated-pi';

const turn = 'Keep this stream open';
const queued = 'Review this message before delivery';
const draft = 'Do not submit this local draft';
let stage = 'launch';
let calls = 0;
let cancelled = false;

try {
  await withIsolatedPi(
    async (prompt, write, signal) => {
      calls++;
      assert.equal(prompt, turn);
      write('Stream started');
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', () => resolve(), { once: true });
      });
      cancelled = true;
    },
    async ({ env, launches }) => {
      const file = join(
        env.TAU_GPUI_TEST_ROOT!,
        'workspace/tau/gpui-drafts.json',
      );
      const resume = { ...env, TAU_GPUI_RESUME: '1' };
      await withDriver(
        env,
        async ({ expect, run, until }) => {
          await expect('id:composer', { focused: true });
          stage = 'competing instance';
          await withDriver(resume, async (second) => {
            await second.expect('id:feedback-dialog', {
              label: 'Session Host Stopped',
            });
            await second.expect('id:composer', null);
            await second.run('click id:restart-host');
            await second.expect('id:restart-host');
            assert.equal((await launches()).length, 1);
          });
          stage = 'interrupt queued work';
          await run('click id:composer');
          await run(`type ${turn}`);
          await expect('id:send', { disabled: null });
          await run('key enter');
          await expect('role:paragraph label:"Stream started"');
          await run(`type ${queued}`);
          await expect('id:send', { label: 'Queue Message', disabled: null });
          await run('key enter');
          await expect(`role:button label:"Steering: ${queued}"`);
          await run(`type ${draft}`);
          await expect('id:composer', { value: draft });
          stage = 'private committed checkpoint';
          await until(async () => {
            const { records } = JSON.parse(await readFile(file, 'utf8')) as {
              records: Draft[];
            };
            return records.some(
              (record) =>
                record.draft === draft && record.uncertain.includes(queued),
            );
          }, 'durable draft and queued work');
          assert.equal((await stat(file)).mode & 0o777, 0o600);
          stage = 'native SIGKILL and direct-child exit';
        },
        60000,
        true,
      );
      stage = 'corrupt checkpoint refused';
      const original = await readFile(file);
      await writeFile(file, '{');
      await withDriver(
        resume,
        async ({ expect, run, until }) => {
          await expect('id:feedback-dialog', { label: 'Session Host Stopped' });
          await expect('id:composer', null);
          await expect('id:restart-host');
          assert.equal(await readFile(file, 'utf8'), '{');
          assert.equal((await launches()).length, 1);
          await until(async () => cancelled, 'dead stream closed');
          stage = 'restore after explicit repair';
          await writeFile(file, original);
          await run('click id:restart-host');
          await expect('id:composer', { value: draft });
          await expect('id:review-queue');
          await run('click id:review-queue');
          await until(
            async () =>
              (await run('find role:button label:"Restore Draft"')).some(
                (e) => e.disabled === true,
              ),
            'recovered messages cannot overwrite a newer draft',
          );
          assert.equal(calls, 1);
        },
        45000,
      );
      assert.equal(calls, 1);
    },
  );
  console.log(
    'ok native crash: exclusive ownership, process exit, corrupt checkpoint protection, draft and queued work, no replay',
  );
} catch {
  console.error('Native crash check failed: ' + stage);
  process.exitCode = 1;
}
