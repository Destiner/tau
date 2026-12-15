import assert from 'node:assert/strict';

import type { Driver } from './driver';

export default async function checkTables(
  withWindow: (
    scenario: string,
    check: (driver: Driver) => Promise<void>,
  ) => Promise<void>,
): Promise<void> {
  await withWindow('', async ({ run, expect, until }) => {
    await expect('id:composer', { focused: true });
    await run('key secondary-n');
    const source = [
      '## Table Review',
      '',
      '| Name | State | Description |',
      '| :--- | :---: | ---: |',
      '| **Alpha** | `ready` | A wide synthetic description without external resources |',
      '| Beta | waiting | Another synthetic description for horizontal scrolling |',
      '',
      '- [x] First paragraph',
      '',
      '  Second paragraph with **emphasis**.',
      '',
      '- [ ] Remaining',
    ].join('\n');
    for (const [index, line] of source.split('\n').entries()) {
      if (index) await run('key shift-enter');
      if (line) await run(`type ${JSON.stringify(line)}`);
    }
    await expect('id:composer', { value: source });
    await run('key enter');
    await until(
      async () =>
        (await run('find role:paragraph')).some((element) =>
          element.label.endsWith('the workspace will reset on reload.'),
        ),
      'sandbox reply is complete',
    );
    await until(
      async () => (await run('find id:markdown-table')).length === 2,
      'both bubbles render bounded native tables',
    );
    await expect('id:composer', { focused: true, value: '' });
    const draft = 'Table review preserves this draft';
    await run(`type ${JSON.stringify(draft)}`);
    for (const appearance of ['light', 'dark']) {
      await run(`appearance ${appearance}`);
      await run('resize 640 740');
      const tables = await run('find id:markdown-table');
      const [viewport] = await run('find id:transcript');
      assert(viewport);
      assert.equal(tables.length, 2);
      for (const table of tables) {
        assert(table.bounds.width > 0 && table.bounds.height > 0);
        assert(table.bounds.width <= viewport.bounds.width);
      }
      for (const id of ['task-checked', 'task-unchecked']) {
        const tasks = await run(`find id:${id}`);
        assert.equal(tasks.length, 2);
        assert(tasks.every((task) => task.disabled));
      }
      const table = tables[0]!;
      const x = table.bounds.x + table.bounds.width / 2;
      const y = table.bounds.y + table.bounds.height / 2;
      await run(`scroll ${x} ${y} -160 0`);
      await expect('id:composer', { focused: true, value: draft });
      await expect('id:palette', null);
      await run('resize 1100 740');
      await expect('id:composer', { focused: true, value: draft });
    }
    // A stale clipboard must not make a missed table selection pass.
    await run('click id:composer');
    await run('key secondary-a secondary-c right');
    const [table] = await run('find id:markdown-table nth=0');
    assert(table);
    await run(
      `drag ${table.bounds.x + 12} ${table.bounds.y + 9} ${table.bounds.x + table.bounds.width - 12} ${table.bounds.y + table.bounds.height - 9} steps=8`,
    );
    await run('key secondary-c');
    await expect('id:composer', { value: draft });
    await run('click id:composer');
    await run('key secondary-a secondary-v');
    const [composer] = await run('find id:composer');
    assert(composer && composer.value !== null);
    assert(composer.value.includes('Alpha') && composer.value.includes('Beta'));
    assert(
      !composer.value.includes('**Alpha**'),
      'Copy uses rendered plain text',
    );
  });
}
