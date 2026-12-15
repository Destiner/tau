import assert from 'node:assert/strict';
import { join } from 'node:path';

import { withDriver } from './driver';
import { withIsolatedPi } from './isolated-pi';
import { withLoopback } from './loopback';

const prompt = 'Remote dialog canary';
const reply = 'The isolated remote directory is connected.';
let submissions = 0;

// Explicit opt-in window canary; only withLoopback's private host and synthetic model are used.
async function main(): Promise<void> {
  await withIsolatedPi(
    async (text, write) => {
      assert.equal(text, prompt, 'Unexpected synthetic prompt');
      submissions += 1;
      assert.equal(submissions, 1, 'Duplicate remote submission');
      write(reply);
    },
    async (profile) => {
      await withDriver(
        { ...profile.env, TAU_GPUI_LOOPBACK: '0' },
        async ({ run, expect }) => {
          await expect('id:composer', { focused: true });
          await expect('id:open-remote', null);
          await expect('id:open-project', { disabled: null });
          await run('click id:open-project');
          await expect('id:open-project-menu', null);
          await expect('id:workspace-dialog');
          await run('key escape');
          await expect('id:workspace-dialog', null);
          await expect('id:open-project', { focused: true });
          await expect('id:open-remote', null);
        },
      );
      await withLoopback(profile, async (ssh) => {
        assert.equal(ssh.env.TAU_GPUI_LOOPBACK, '1');
        const root = ssh.env.TAU_GPUI_TEST_ROOT;
        assert(root);
        const path = join(root, 'remote/project');
        await withDriver(
          { ...ssh.env, TAU_GPUI_RESUME: '1', TAU_GPUI_LOOPBACK_SEED: '0' },
          async ({ run, expect, until }) => {
            const openMenu = async (): Promise<void> => {
              await expect('id:open-project', { disabled: null });
              await expect('id:open-remote', null);
              await run('click id:open-project');
              await expect('id:open-project-menu', { focused: true });
              await expect('id:open-local', { disabled: null });
              await expect('id:open-remote', { disabled: null });
              const [menu] = await run('find id:open-project-menu');
              assert.equal(menu?.bounds.width, 176, 'Vue project menu width');
            };
            const openRemote = async (): Promise<void> => {
              await openMenu();
              await run('click id:open-remote');
              await expect('id:open-project-menu', null);
              await expect('id:open-remote', null);
              await expect('id:remote-dialog', { label: 'SSH Connection' });
            };
            await openMenu();
            await run('key escape');
            await expect('id:open-project-menu', null);
            await expect('id:open-project', { focused: true });
            await run('key down');
            await expect('id:open-project-menu', { focused: true });
            await run('key end');
            await run('key up');
            await run('key down');
            await run('key enter');
            await expect('id:open-project-menu', null);
            await expect('id:remote-connection-destination', { focused: true });
            await run('key escape');
            await expect('id:remote-dialog', null);
            await expect('id:open-project', { focused: true });

            await openMenu();
            await run('click id:open-local');
            await expect('id:open-project-menu', null);
            await expect('id:workspace-dialog');
            await run('key escape');
            await expect('id:workspace-dialog', null);
            await expect('id:open-project', { focused: true });
            await run('key secondary-o');
            await expect('id:open-project-menu', null);
            await expect('id:workspace-dialog');
            await run('key escape');
            await expect('id:workspace-dialog', null);
            await expect('id:open-project', { focused: true });

            await openRemote();
            await expect('id:remote-connection-destination', {
              value: '',
              focused: true,
            });
            await run('type untrusted-host');
            await run('key enter');
            await expect('id:remote-connection-error', {
              label: 'Use tau-loopback for the isolated SSH connection.',
            });
            await expect('id:remote-connection-destination', {
              value: 'untrusted-host',
              focused: true,
            });
            await run('key escape');
            await expect('id:remote-dialog', null);
            await expect('id:open-project', { focused: true });
            await expect('id:open-remote', null);

            await openRemote();
            await expect('id:remote-connection-destination', {
              value: '',
              focused: true,
            });
            await run('type tau-loopback');
            await run('key enter');
            await expect('id:remote-dialog', {
              label: 'Choose Remote Working Directory',
            });
            await expect('id:remote-directory-filter', {
              value: '',
              focused: true,
            });
            await expect('id:remote-directory-option-0', {
              label: `Select ${path}`,
            });
            await expect('id:remote-directory-option-1', null);
            await run('type no-match');
            await expect('id:remote-directory-option-0', null);
            await run('key enter');
            await expect('id:remote-dialog');
            await run('key secondary-a');
            await run('key backspace');
            await expect('id:remote-directory-option-0', {
              label: `Select ${path}`,
            });
            await run('key secondary-enter');
            await expect('id:remote-dialog', null);
            await expect('id:open-project', { focused: true });
            await expect('id:open-remote', null);
            await expect('id:composer', { value: '' });
            await run('click id:composer');
            await run(`type ${prompt}`);
            await expect('id:send', { disabled: null });
            await run('key enter');
            await until(
              async () =>
                (await run('find role:paragraph')).some(
                  (item) => item.label.trim() === reply,
                ),
              'remote model reply',
            );
            assert.equal(submissions, 1);
            assert(
              (await ssh.launches()).length > 0,
              'Real remote Pi must have launched',
            );

            await openRemote();
            await expect('id:remote-connection-destination', { focused: true });
            await expect('role:button label:"tau-loopback"');
            await run('key down');
            await expect('role:button label:"tau-loopback"', { focused: true });
            await run('key up');
            await expect('id:remote-connection-destination', { focused: true });
            await run('click role:button label:"Forget tau-loopback"');
            await expect('role:button label:"tau-loopback"', null);
            await run('key escape');
            await expect('id:remote-dialog', null);
            await expect('id:open-project', { focused: true });
            await expect('id:open-remote', null);

            await run('key secondary-k');
            await expect('id:search', { focused: true });
            await run('type Rename Project');
            await run('key enter');
            await expect('id:project-rename-name', { focused: true });
            await expect('id:open-project', { disabled: true });
            await expect('id:open-remote', null);
            await run('key secondary-o');
            await expect('id:open-project-menu', null);
            await expect('id:project-rename-name', { focused: true });
            await run('key escape');
            await expect('id:project-rename-name', null);
            await expect('id:open-project', { disabled: null });
          },
          90000,
        );
      });
    },
  );
  console.log('GPUI remote dialog loopback canary passed');
}

await main();
