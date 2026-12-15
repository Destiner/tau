import assert from 'node:assert/strict';

import type { Driver } from './driver';

const command = (label: string): string =>
  `role:button label:${JSON.stringify(label)} within=results`;

export default async function checkCommands(
  withWindow: (
    scenario: string,
    check: (driver: Driver) => Promise<void>,
  ) => Promise<void>,
): Promise<void> {
  await withWindow('', async ({ run, expect }) => {
    const draft = 'Keep this synthetic command draft';
    await expect('id:composer', { focused: true });
    await run(`type ${draft}`);
    // App shortcuts require exactly the advertised modifier, not a superset.
    for (const key of ['secondary-shift-k', 'secondary-alt-k']) {
      await run(`key ${key}`);
      await expect('id:palette', null);
      await expect('id:composer', { focused: true, value: draft });
    }
    const open = async (): Promise<void> => {
      await run('key secondary-k');
      await expect('id:palette', { label: 'Command Palette' });
      await expect('id:search', { focused: true, value: '' });
    };
    const search = async (query: string): Promise<void> => {
      await run('key secondary-a');
      await run(`type ${query}`);
      await expect('id:search', { focused: true, value: query });
    };
    const restored = async (): Promise<void> => {
      await expect('id:palette', null);
      await expect('id:composer', { focused: true, value: draft });
    };

    await open();
    for (const label of [
      'New Session',
      'Open Project',
      'Switch Session…',
      'Switch Project…',
      'Remove Project',
      'Settings',
    ]) {
      await expect(command(label));
    }
    await expect('id:command-shortcut-open-project');
    await search('Settings');
    await expect('id:command-shortcut-settings');
    // Ctrl+K on Linux / Cmd+K on macOS toggles without losing the origin.
    await run('key secondary-k');
    await restored();

    await open();
    await search('opprj');
    await expect(command('Open Project'));
    await expect(command('Remove Project'), null);
    await run('key escape');
    await restored();

    // Opening a page must not dispatch the first matching session.
    await open();
    await search('sws');
    await expect(command('Switch Session…'));
    await run('key enter');
    await expect('id:palette', { label: 'Switch Session' });
    await expect('id:search', { focused: true, value: '' });
    await run('key backspace');
    await expect('id:palette', { label: 'Command Palette' });
    await expect('id:search', { focused: true, value: 'sws' });
    await run('key escape');
    await restored();

    // Keyboard and mouse share the same guarded action path. Cancel every
    // modal: the canary never removes a project or opens a real destination.
    for (const [label, keyboard] of [
      ['Settings', true],
      ['Remove Project', false],
      ['Open Project', true],
    ] as const) {
      await open();
      await search(label);
      await expect(command(label));
      if (keyboard) await run('key enter');
      else await run(`click ${command(label)}`);
      await expect('id:palette', null);
      const dialog =
        label === 'Settings' ? 'id:settings-dialog' : 'id:workspace-dialog';
      await expect(dialog);
      // Global actions cannot replace an owning modal or mutate its session.
      for (const key of [
        'secondary-k',
        'secondary-p',
        'secondary-o',
        'secondary-,',
      ]) {
        await run(`key ${key}`);
        await expect(dialog);
        await expect('id:palette', null);
        await expect('id:composer', { value: draft });
      }
      await run('key escape');
      await restored();
    }
    assert.equal((await run('find id:composer')).length, 1);
  });
}
