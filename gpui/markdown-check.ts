import assert from 'node:assert/strict';

import type { Driver, Element } from './driver';

export default async function checkMarkdown(
  withWindow: (
    scenario: string,
    check: (driver: Driver) => Promise<void>,
  ) => Promise<void>,
): Promise<void> {
  const typeLines = async (run: Driver['run'], text: string): Promise<void> => {
    for (const [index, line] of text.split('\n').entries()) {
      if (index) await run('key shift-enter');
      if (line) await run(`type ${JSON.stringify(line)}`);
    }
  };

  await withWindow('', async ({ run, expect, until }) => {
    await expect('id:composer', { focused: true });
    await run('key secondary-n');
    await expect('id:session-title', { label: 'New Session' });
    const source =
      "const café = 'été';\n\n  console.log(café); // A long line that extends beyond the narrow viewport.\n";
    const markdown = [
      '## Markdown Review',
      '**Bold**, *italic*, ~~removed~~ and `inline`.',
      '',
      '- [x] Finished',
      '  - [ ] Remaining',
      '',
      '```typescript',
      source.trimEnd(),
      '```',
    ].join('\n');
    await typeLines(run, markdown);
    await expect('id:composer', { value: markdown });
    await run('key enter');
    await expect('id:composer', { value: '' });
    await until(
      async () =>
        (await run('find role:paragraph')).some((el) =>
          el.label.endsWith('the workspace will reset on reload.'),
        ),
      'sandbox reply is complete',
    );
    await expect('id:stop', null);
    // The sandbox mirrors the prompt, so each task appears in both bubbles.
    await until(async () => {
      const checked = await run('find id:task-checked');
      const unchecked = await run('find id:task-unchecked');
      return checked.length === 2 && unchecked.length === 2;
    }, 'both Markdown bubbles render task lists');

    for (const appearance of ['light', 'dark']) {
      await run(`appearance ${appearance}`);
      assert(
        (await run('find role:paragraph')).some((el) => el.label === markdown),
      );
      for (const id of ['task-checked', 'task-unchecked']) {
        const tasks = await run(`find id:${id}`);
        assert.equal(tasks.length, 2);
        for (const task of tasks) {
          assert.equal(task.disabled, true);
          assert.equal(task.bounds.width, 12);
          assert.equal(task.bounds.height, 12);
        }
      }
      const [parent] = await run('find id:task-checked nth=0');
      const [child] = await run('find id:task-unchecked nth=0');
      assert(
        parent && child && child.bounds.x - parent.bounds.x >= 18,
        'Nested task is indented',
      );
      // Seed a known different value so a missed copy cannot pass accidentally.
      await run('click id:composer');
      await run('type Clipboard sentinel');
      await run('key secondary-a secondary-c backspace');
      await expect('id:composer', { value: '' });
      // nth is zero-based; never click an ambiguous mirrored action.
      await expect('id:code-block nth=0');
      await run('move id:code-block nth=0');
      await expect('id:copy-code nth=0');
      await run('click id:copy-code nth=0');
      await run('click id:composer');
      await run('key secondary-v');
      await expect('id:composer', { value: source, focused: true });
      await run('key secondary-a backspace');
    }

    await run('resize 640 550');
    const block = async (): Promise<Element['bounds']> =>
      (await run('find id:code-block')).at(-1)!.bounds;
    const lines = async (): Promise<Element['bounds']> =>
      (await run('find id:code-lines')).at(-1)!.bounds;
    await until(async () => (await block()).width < 380, 'narrow code block');
    const frame = await block();
    const before = await lines();
    assert(before.width > frame.width, 'code retains its unwrapped width');
    const x = frame.x + frame.width / 2;
    const y = frame.y + frame.height / 2;
    await run(`scroll ${x} ${y} -100 9`);
    const sideways = await lines();
    assert(sideways.x < before.x, 'the code scrolled horizontally');
    assert.deepEqual(await block(), frame);
    await run(`scroll ${x} ${y} 0 40`);
    const vertical = await lines();
    assert(vertical.y > sideways.y, 'vertical input scrolls the transcript');
    assert.equal(vertical.x, sideways.x);
  });

  await withWindow('', async ({ run, expect, until }) => {
    await expect('id:composer', { focused: true });
    await run('key secondary-n');
    await expect('id:session-title', { label: 'New Session' });
    // No final newline: the sandbox's closing quote invalidates the mirrored
    // fence, leaving exactly one expandable diagram in the user bubble.
    const markdown = '```mermaid\nflowchart LR\nA[Start] --> B[Done]\n```';
    await typeLines(run, markdown);
    await expect('id:composer', { value: markdown });
    await run('key enter');
    await until(
      async () =>
        (await run('find role:paragraph')).some((el) =>
          el.label.endsWith('the workspace will reset on reload.'),
        ),
      'sandbox reply is complete',
    );
    await expect('id:stop', null);
    await expect('id:composer', { value: '', focused: true });
    const draft = 'Draft survives the diagram viewer';
    await run(`type ${draft}`);

    for (const [appearance, width] of [
      ['light', 1100],
      ['dark', 760],
    ] as const) {
      await run(`appearance ${appearance}`);
      await run(`resize ${width} 740`);
      await expect('id:diagram');
      await until(async () => {
        const diagrams = await run('find id:diagram');
        return diagrams.length === 1 && diagrams[0]!.bounds.height > 0;
      }, 'inline Mermaid drawing has layout');
      await run('move id:diagram');
      await expect('id:expand-diagram');
      await run('click id:expand-diagram');
      await expect('id:diagram-viewer');
      const [viewer] = await run('find id:diagram-viewer');
      assert(viewer);
      const x = viewer.bounds.x + viewer.bounds.width / 2;
      const y = viewer.bounds.y + viewer.bounds.height / 2;
      // A pan must not be mistaken for a click-to-dismiss.
      await run(`drag ${x} ${y} ${x + 80} ${y + 40} steps=8`);
      await expect('id:diagram-viewer');
      await run(`scroll ${x} ${y} 40 -60`);
      await expect('id:diagram-viewer');
      for (const shortcut of ['secondary-k', 'secondary-n']) {
        await run(`key ${shortcut}`);
        await expect('id:diagram-viewer');
        await expect('id:palette', null);
        await expect('id:composer', { value: draft });
      }
      await run('key escape');
      await expect('id:diagram-viewer', null);
      await expect('id:expand-diagram', { focused: true });
      await expect('id:composer', { value: draft });
      await expect('id:diagram');
      // Restored focus alone must not reopen; explicit keyboard activation must.
      await run('key enter');
      await expect('id:diagram-viewer');
      await run('key escape');
      await expect('id:diagram-viewer', null);
      await expect('id:expand-diagram', { focused: true });
    }
    await run('click id:composer');
    await expect('id:composer', { value: draft, focused: true });
  });
}
