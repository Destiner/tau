import assert from 'node:assert/strict';

import type { Driver, Element } from './driver';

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
      await run('resize 640 640');
      await until(async () => {
        const [port] = await run('find id:transcript-viewport');
        return !!port && port.bounds.x + port.bounds.width <= 640;
      }, 'narrow transcript viewport');
      const tables = await run('find id:markdown-table');
      const [viewport] = await run('find id:transcript-viewport');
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
      const table = tables[1]!;
      const x = table.bounds.x + table.bounds.width / 2;
      const y = table.bounds.y + table.bounds.height / 2;
      const header = async (): Promise<Element['bounds']> =>
        (await run('find id:row-0 within=markdown-table')).at(-1)!.bounds;
      const before = await header();
      await run(`scroll ${x} ${y} -160 12`);
      const sideways = await header();
      assert(sideways.x < before.x, 'the table scrolled horizontally');
      assert.equal(
        sideways.y,
        before.y,
        'a sideways swipe moved the transcript',
      );
      await run(`scroll ${x} ${y} 80 0`);
      const back = await header();
      assert(back.x > sideways.x);
      assert.equal(back.y, before.y, 'horizontal input became vertical motion');
      await run(`scroll ${x} ${y} 0 40`);
      const vertical = await header();
      assert(vertical.y > back.y, 'vertical input must scroll the transcript');
      assert.equal(vertical.x, back.x);
      await run(`scroll ${x} ${y} 0 -200`);
      await expect('id:composer', { focused: true, value: draft });
      await expect('id:palette', null);
      await run('resize 1100 740');
      await until(
        async () =>
          ((await run('find id:transcript-viewport'))[0]?.bounds.width ?? 0) >
          640,
        'wide transcript viewport',
      );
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
    const selected = composer.value.trim().split(/\n+/);
    assert.deepEqual(selected.slice(0, 7), [
      'Name',
      'State',
      'Description',
      'Alpha',
      'ready',
      'A wide synthetic description without external resources',
      'Beta',
    ]);
    assert(
      !composer.value.includes('**Alpha**'),
      'Copy uses rendered plain text',
    );
    // A reverse drag starting in the first column must not select later cells.
    const reset = async (): Promise<void> => {
      await run('key secondary-a');
      await run(`type ${JSON.stringify(draft)}`);
      await expect('id:composer', { value: draft });
      await run('key secondary-a secondary-c right');
      await until(
        async () =>
          (await run('find id:markdown-table nth=0'))[0]?.bounds.y ===
          table.bounds.y,
        'table restored after a multiline paste',
      );
    };
    await reset();
    const { x, y, height } = table.bounds;
    await run(
      `drag ${x + 37} ${y + height - 17} ${x + 13} ${y + height / 2} steps=10`,
    );
    await run('key secondary-c');
    await run('click id:composer');
    await run('key secondary-a secondary-v');
    const [reverse] = await run('find id:composer');
    assert.deepEqual(reverse?.value?.trim().split(/\n+/), selected.slice(3, 7));
    await reset();
    await run(
      `drag ${x + 13} ${y + height / 2} ${x + 59} ${y + height / 2} steps=8`,
    );
    await run('key secondary-c');
    await run('click id:composer');
    await run('key secondary-a secondary-v');
    const [cell] = await run('find id:composer');
    assert.equal(cell?.value?.trim(), 'Alpha');
  });
}
