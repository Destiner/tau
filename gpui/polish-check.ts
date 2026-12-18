import assert from 'node:assert/strict';

import type { Driver } from './driver';

export default async function checkPolish(
  withWindow: (
    scenario: string,
    check: (driver: Driver) => Promise<void>,
  ) => Promise<void>,
): Promise<void> {
  await withWindow('', async ({ run, expect }) => {
    await expect('id:composer', { focused: true });
    await run('type Draft survives project menus');
    // Target the visible project label, not a synthetic context-menu trigger.
    await run('click role:button label:notes right');
    await expect('id:projects-dialog', { label: 'Project Actions' });
    await expect('id:project-action-new', { label: 'New Session' });
    await expect('id:project-action-rename', { label: 'Rename Project…' });
    await expect('id:project-action-toggle', null);
    await expect('id:session-title', { label: 'Workspace overview' });
    await expect('id:project-rename-name', null);
    await run('key escape');
    await expect('id:projects-dialog', null);
    await expect('role:button label:notes', { focused: true });
    await expect('id:composer', { value: 'Draft survives project menus' });
    await run('key shift-f10');
    await expect('id:project-action-rename');
    await run('key escape');
    await run('click id:composer');
    await run('click role:button label:notes right');
    await run('key down down enter');
    await expect('id:projects-dialog', { label: 'Rename Project' });
    await expect('id:project-rename-name', { value: 'notes', focused: true });
    await expect('id:session-title', { label: 'Workspace overview' });
    await run('key tab');
    await expect('id:project-rename-cancel', { focused: true });
    await expect('id:tooltip', { label: 'Cancel' });
    await run('key tab');
    await expect('id:project-rename-submit', { focused: true });
    await expect('id:tooltip', { label: 'Rename' });
    await run('key tab');
    await expect('id:project-rename-name', { focused: true });
    await expect('id:tooltip', null);
    await run('key shift-tab');
    await expect('id:project-rename-submit', { focused: true });
    await run('key shift-tab');
    await expect('id:project-rename-cancel', { focused: true });
    await run('key shift-tab');
    await expect('id:project-rename-name', { focused: true });

    // HTML maxlength counts UTF-16 units. Grow through paste as well as typing.
    const piece = '1234567890123🧪';
    const limit = piece.repeat(16);
    await run('key secondary-a');
    await run(`type ${piece}`);
    for (let count = 2; count <= 16; count *= 2) {
      await run('key secondary-a secondary-c right secondary-v');
      await expect('id:project-rename-name', { value: piece.repeat(count) });
    }
    await run('type x');
    await expect('id:project-rename-name', { value: limit });
    await run('key escape');
    await expect('id:projects-dialog', null);
    await expect('role:button label:notes');
    await expect('id:composer', {
      value: 'Draft survives project menus',
      focused: true,
    });
    // As in Vue, cancelling preserves the per-project draft without committing it.
    await run('click role:button label:notes right');
    await run('key down down enter');
    await expect('id:project-rename-name', { value: limit, focused: true });
    await run('key backspace enter');
    await expect('id:project-rename-submit', { label: 'Retry' });
    await run('move id:project-rename-submit');
    await expect('id:tooltip', { label: 'Retry' });
    await run('move id:project-rename-name');
    await run('type Cancelled project name');
    await expect('id:project-rename-submit', { label: 'Rename' });
    await run('key tab tab escape');
    await expect('id:projects-dialog', null);
    await expect('role:button label:notes');
    await expect('id:composer', {
      value: 'Draft survives project menus',
      focused: true,
    });

    await run('click role:button label:notes right');
    await run('click id:project-action-rename');
    await expect('id:project-rename-name', { focused: true });
    await run('type Inbox');
    await run('key tab');
    await expect('id:project-rename-cancel', { focused: true });
    await run('key secondary-enter');
    await expect('id:projects-dialog', null);
    await expect('role:button label:Inbox');
    await expect('id:composer', {
      value: 'Draft survives project menus',
      focused: true,
    });
  });

  await withWindow('', async ({ run, expect }) => {
    const row = 'role:button label:"Navigation review"';
    const archiveRow = 'role:button label:"Open Navigation review"';
    const restore = 'role:button label:"Unarchive Navigation review"';
    const draft = { value: 'Draft stays in Workspace overview', focused: true };
    await expect('id:composer', { focused: true });
    await run(`type ${draft.value}`);
    await run(`click ${row} right`);
    await expect('id:projects-dialog', { label: 'Session Actions' });
    await expect('id:project-action-read', { label: 'Mark as Unread' });
    await expect('id:project-action-archive', { label: 'Archive Session' });
    await expect('id:project-action-rename', null);
    await expect('id:session-name-input', null);
    await expect('id:session-title', { label: 'Workspace overview' });
    await run('key escape');
    await expect('id:projects-dialog', null);
    await expect(row, { focused: true });
    await expect('id:composer', { value: draft.value });
    await run('click id:composer');

    // Read state belongs to the right-clicked sibling, not the active session.
    await run(`click ${row} right`);
    await run('key down enter');
    await expect('id:projects-dialog', null);
    await expect('id:session-title', { label: 'Workspace overview' });
    await expect('id:composer', { value: draft.value });
    await expect(row, { focused: true });
    await run(`click ${row} right`);
    await expect('id:project-action-read', { label: 'Mark as Read' });
    await run('key down enter');
    await expect('id:projects-dialog', null);
    await run(`click ${row} right`);
    await expect('id:project-action-read', { label: 'Mark as Unread' });
    await run('key down down enter');
    await expect('id:projects-dialog', null);
    await expect(row, null);
    await expect('role:button label:"Workspace overview"');
    await expect('id:session-title', { label: 'Workspace overview' });
    await expect('id:composer', draft);

    await run('click id:show-archive');
    await expect(archiveRow);
    await run(`move ${archiveRow}`);
    await expect(restore);
    await run(`click ${restore}`);
    await expect(archiveRow, null);
    await expect('id:session-title', { label: 'Workspace overview' });
    await run('key secondary-shift-h');
    await expect(row);
    await expect('id:composer', { value: draft.value });
    await run(`click ${row}`);
    await expect('id:composer', { value: '', focused: true });
    await run('click role:button label:"Workspace overview"');
    await expect('id:composer', draft);
  });

  await withWindow('', async ({ run, expect }) => {
    const draft = 'Keep this selection λ ✨';
    await expect('id:composer', { focused: true });
    await run('type ' + draft);
    await run('key secondary-a');
    await run('click id:composer right');
    await expect('id:text-action-cut', { disabled: null });
    await expect('id:text-action-copy', { disabled: null });
    await run('key down enter');
    await expect('id:composer', { value: '', focused: true });
    await run('click id:composer right');
    await expect('id:text-action-cut', { disabled: true });
    await expect('id:text-action-copy', { disabled: true });
    await run('key down enter');
    await expect('id:composer', { value: draft, focused: true });
    await run('click role:button label:notes right');
    await run('click id:project-action-rename');
    await expect('id:project-rename-name', { focused: true });
    await run('click id:project-rename-name right');
    await expect('id:text-action-copy', { disabled: null });
    await run('click id:text-action-paste');
    await expect('id:project-rename-name', { value: draft, focused: true });
    await run('click id:project-rename-name right');
    await run('key escape');
    await expect('id:text-menu', null);
    await expect('id:project-rename-name', { value: draft, focused: true });
    await run('click 312 370');
    await expect('id:projects-dialog', null);
    await expect('role:button label:notes');
    await expect('id:composer', { value: draft, focused: true });
  });

  await withWindow('', async ({ run, expect }) => {
    await expect('id:composer', { focused: true });
    await run('type Draft under command palette');
    await run('key secondary-k');
    await expect('id:search', { focused: true });
    for (const label of ['Focus Composer', 'Quit Tau']) {
      await run('key secondary-a');
      await run(`type ${label}`);
      const selector = `role:button label:"${label}"`;
      await expect(selector);
      const [palette] = await run('find id:palette');
      const [row] = await run(`find ${selector}`);
      assert.equal(palette!.bounds.width, 490);
      assert.equal(row!.bounds.height, 28);
      // The panel has a one-pixel border and six-pixel results padding.
      assert.equal(row!.bounds.width, palette!.bounds.width - 14);
      assert.equal(row!.bounds.x, palette!.bounds.x + 7);
    }
    await run('key escape');
    await expect('id:composer', {
      value: 'Draft under command palette',
      focused: true,
    });
  });

  await withWindow(
    'saved-session-steering-boundary',
    async ({ run, expect }) => {
      const tool = 'role:button label:wait';
      await expect('id:composer', { focused: true });
      await run('type Hold the tool turn');
      await run('key enter');
      await expect(tool, { disabled: null });
      await expect('id:tool-status', { label: 'Running' });
      await expect('id:activity-details', null);
      const [before] = await run(`find ${tool}`);
      await run(`move ${tool}`);
      await expect('id:tool-status', { label: 'Running' });
      await expect('id:tooltip', null);
      assert.deepEqual((await run(`find ${tool}`))[0]!.bounds, before!.bounds);
      await run(`click ${tool}`);
      await expect('id:activity-details');
      await expect('id:tool-status', { label: 'Running' });
      await run(`click ${tool}`);
      await expect('id:activity-details', null);

      // Use the existing deterministic gates; no wall-clock tool completion.
      await run('click id:composer');
      await run('key f8');
      for (const suffix of ['one', 'two', 'three']) {
        await run(`type Steering message ${suffix}`);
        await run('key enter');
        await expect(
          `role:button label:"Steering: Steering message ${suffix}"`,
        );
      }
      await run('type Draft while tool finishes');
      await run(`move ${tool}`);
      await run(`click ${tool}`);
      await expect('id:activity-details');
      await run('key f8');
      await expect('id:tool-status', null);
      await expect('id:activity-details');
      await run(`click ${tool}`);
      await expect('id:activity-details', null);
      await run('click id:composer');
      await expect('id:composer', {
        value: 'Draft while tool finishes',
        focused: true,
      });
    },
  );
}
