import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { withDriver } from './driver';
import { withIsolatedPi } from './isolated-pi';

// Standalone: run from gpui with the same isolated Pi environment as real-pi-check.
await withIsolatedPi(
  async (): Promise<void> => {
    assert.fail('Workspace navigation must not submit a prompt');
  },
  async ({ env }): Promise<void> => {
    // Let Rust create and secure its private workspace before adding a choice.
    await withDriver(env, async ({ expect }) => {
      await expect('id:composer', { focused: true });
    });
    env.TAU_GPUI_RESUME = '1';
    const folder = join(
      env.TAU_GPUI_TEST_ROOT!,
      'workspace',
      'tau',
      'projects',
      'workspace-canary',
    );
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await writeFile(join(folder, 'keep.txt'), 'Synthetic project file\n', {
      mode: 0o600,
    });
    await withDriver(env, async ({ run, expect }) => {
      const choice =
        'role:button label:"workspace-canary" within=workspace-content';
      const open = async (): Promise<void> => {
        await run('key secondary-o');
        await expect('id:workspace-dialog');
        await expect(choice, { disabled: null });
        await run(`click ${choice}`);
        await expect('id:workspace-dialog', null);
        await expect('id:composer', { focused: true, disabled: null });
      };
      const remove = async (): Promise<void> => {
        await run('key secondary-k');
        await expect('id:search', { focused: true });
        await run('type Remove Project');
        await run('key enter');
        await expect('id:workspace-dialog', { label: 'Remove Project' });
      };
      await expect('id:composer', { focused: true });
      // The empty-workspace first-run modal is equivalent to the shortcut entry.
      const first = await run('find id:workspace-dialog');
      if (first.length) {
        await run('key escape');
        await expect('id:workspace-dialog', null);
      }
      await open();
      await run('type Preserve this synthetic draft');
      await remove();
      await expect('id:workspace-submit', { disabled: true });
      await expect('id:workspace-error', {
        label:
          'This project has unsent drafts, attachments, or active work. Finish or save that work before removing it.',
      });
      await run('key escape');
      await expect('id:composer', {
        focused: true,
        value: 'Preserve this synthetic draft',
      });
      await run('key secondary-a');
      await run('key backspace');
      await remove();
      await expect('id:workspace-submit', { disabled: null });
      await run('click id:workspace-submit');
      // Removing the last project may immediately reveal the first-run chooser.
      await expect('id:workspace-submit', null);
      assert.equal(
        await readFile(join(folder, 'keep.txt'), 'utf8'),
        'Synthetic project file\n',
      );
      if ((await run('find id:workspace-dialog')).length)
        await run('key escape');
      // App Settings does not require a selected session or editable model.
      await expect('id:composer', null);
      await run('click id:settings');
      await expect('id:settings-page-models');
      await run('key escape');
      await expect('id:settings-dialog', null);
      await open();
      await expect('id:composer', { value: '' });
      assert.equal(
        await readFile(join(folder, 'keep.txt'), 'utf8'),
        'Synthetic project file\n',
      );
    });
  },
);
