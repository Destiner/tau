import assert from 'node:assert/strict';

import type { Driver, Element } from './driver';

async function dragTranscript(
  { run, expect }: Driver,
  last: number,
): Promise<void> {
  const [viewport] = await run('find id:transcript-viewport');
  const { x, y, width, height } = viewport!.bounds;
  const edge = x + width - 5;
  const start = y + height - 10;
  await run(`move ${edge} ${start}`);
  await run(`drag ${edge} ${start} ${edge} ${y + 6} steps=8 duration=190`);
  await expect('id:jump-to-latest');
  const [jump] = await run('find id:jump-to-latest');
  const button = jump!.bounds;
  assert.equal(button.x - x, 20);
  assert.equal(y + height - button.y - button.height, 12);
  await expect('role:paragraph label:"History prompt 0"');
  const center = `${button.x + button.width / 2} ${button.y + button.height / 2}`;
  await run(`move ${center}`);
  await expect('id:tooltip', { label: 'Jump to Latest' });
  await run(`click ${center}`);
  await expect('id:jump-to-latest', null);
  await expect(`role:paragraph label:"History prompt ${last}"`);
}

export default async function checkWorkflows(
  withWindow: (
    scenario: string,
    check: (driver: Driver) => Promise<void>,
  ) => Promise<void>,
): Promise<void> {
  for (const [scenario, title, multiline] of [
    ['saved-session-extension-input-navigation', 'Release note label', false],
    ['saved-session-extension-editor-navigation', 'Release notes', true],
  ] as const) {
    await withWindow(scenario, async ({ run, expect }) => {
      await expect('id:question', { label: title });
      await expect('id:extension-input', { focused: true, disabled: null });
      await expect('id:composer', null);
      await run('type Ship the release');
      if (multiline) {
        // Plain Enter edits the extension editor; it must not answer Pi.
        await run('key enter');
        await run('type Preserve this second line.');
      }
      const draft = multiline
        ? 'Ship the release\nPreserve this second line.'
        : 'Ship the release';
      await expect('id:extension-input', { value: draft, focused: true });
      await run('key secondary-n');
      await expect('id:session-title', { label: 'New Session' });
      await expect('id:question', null);
      await expect('id:composer', { value: '', focused: true });
      await run('type Separate composer draft');
      await run('key secondary-p');
      await expect('id:search', { focused: true });
      await run('type Main');
      await run('key enter');
      await expect('id:session-title', { label: 'Main' });
      await expect('id:extension-input', { value: draft, focused: true });
      await run('key secondary-k');
      await expect('id:search', { focused: true });
      await run('key escape');
      await expect('id:extension-input', { value: draft, focused: true });
      await expect('id:question', { label: title });
      // This tape doesn't admit an answer. A real submission must surface
      // rejection and leave the text editable rather than swallowing Enter.
      await run(multiline ? 'key secondary-enter' : 'key enter');
      await expect('id:extension-error', {
        label: 'The response could not be sent. Try again.',
      });
      await expect('id:extension-input', {
        value: draft,
        focused: true,
        disabled: null,
      });
    });
  }

  await withWindow(
    'saved-session-extension-select-while-typing',
    async ({ run, expect }) => {
      await expect('id:composer', { focused: true });
      await run('type Can you include');
      await run('key f8');
      await expect('id:question', {
        label: 'Which release label should we use?',
      });
      await expect('label:patch', { focused: true });
      await expect('id:composer', null);
      // An interrupted space must not choose the initially focused option.
      await run('key space down');
      await expect('label:minor', { focused: true });
      await run('key enter');
      await expect('id:question', null);
      await expect('id:composer', {
        value: 'Can you include',
        focused: true,
      });
      await expect('id:send', { disabled: null });
    },
  );

  await withWindow(
    'saved-session-bootstrap-process-exit',
    async ({ run, expect }) => {
      // Bootstrap has no saved content yet: do not show a blank transcript or
      // an editable composer in place of the delayed history loading state.
      // The pre-host spinner has the same label. Wait for the actual
      // session before advancing its tape; startup ignores commands.
      await expect('id:session-title', { label: 'Main' });
      await expect('id:spinner', { label: 'Loading session' });
      await expect('id:composer', null);
      await run('key f8');
      await expect('id:retry', { disabled: true });
      await run('key f8');
      await expect('id:retry', { disabled: null });
      await expect('id:composer', null);
      await run('key f8');
      await expect('id:retry', { label: 'Retry', disabled: null });
      await run('click id:retry');
      await expect('id:retry', { label: 'Retrying…', disabled: true });
      await expect('id:send', null);
      await run('key f8');
      await expect('id:retry', null);
      await expect('id:spinner', null);
      await expect('id:composer', {
        value: '',
        focused: true,
      });
      await expect('id:send', { disabled: true });
    },
  );

  await withWindow('empty-workspace', async ({ run, expect }) => {
    await expect('id:empty-workspace', { label: 'No projects yet' });
    await expect('id:composer', null);
    await expect('id:sidebar-resize', null);
    await expect('id:workspace-dialog');
    await run('key escape');
    await expect('id:workspace-dialog', null);
    await run('key secondary-k');
    await expect('id:search', { focused: true });
    await expect('role:button label:"Quit Tau"');
    await expect('role:button label:"Show Archived Sessions"', null);
    await run('key escape');
    await expect('id:palette', null);
  });

  await withWindow(
    'saved-session-compaction',
    async ({ run, expect, until }) => {
      await expect('id:composer', { focused: true });
      await run('type Compact this fixture');
      await run('key enter');
      await expect('id:compacting');
      await expect('id:stop', { disabled: true });
      // Make the short fixture scroll so the end inset is measurable.
      await run('resize 640 420');
      for (let i = 0; i < 8; i++) await run('key shift-enter');
      await until(async () => {
        const [row] = await run('find id:compacting');
        const [viewport] = await run('find id:transcript-viewport');
        if (!row || !viewport) return false;
        const bottom = viewport.bounds.y + viewport.bounds.height;
        return (
          row.bounds.height === 54 &&
          Math.abs(bottom - row.bounds.y - row.bounds.height) <= 1
        );
      }, 'compacting divider ends at the viewport edge');
      await run('key secondary-a');
      await run('resize 1100 740');
      await run('type Miss the compaction start');
      await run('key f8');
      await expect('id:compacting', null);
      await expect('id:load-history', { label: 'Load Earlier Messages' });
      await run('key secondary-k');
      await expect('id:search', { focused: true });
      await run('type Load Earlier');
      // Both the transcript divider and its matching command are present.
      assert.equal(
        (await run('find role:button label:"Load Earlier Messages"')).length,
        2,
      );
      await run('key escape');
      await expect('id:composer', { value: 'Miss the compaction start' });
    },
  );

  await withWindow(
    'saved-session-compacted-history',
    async ({ run, expect, until }) => {
      const divider = 'id:load-history';
      await expect(divider, { label: 'Load Earlier Messages', disabled: null });
      const bounds = async (): Promise<Element['bounds']> =>
        (await run(`find ${divider}`))[0]!.bounds;
      const initial = await bounds();
      await run(`move ${divider}`);
      await expect('id:tooltip', { label: 'Load Earlier Messages' });
      await expect('id:tooltip-shortcut');
      assert.deepEqual(await bounds(), initial);
      await run(`click ${divider}`);
      await expect(divider, {
        label: 'Loading Earlier Messages',
        disabled: true,
      });
      await expect('id:tooltip', null);
      assert.deepEqual(await bounds(), initial);
      await run('key secondary-shift-b');
      const center = initial.x + initial.width / 2;
      let previous: [number, number] | undefined;
      await until(async () => {
        const [left] = await run('find id:history-pulse-left');
        const [right] = await run('find id:history-pulse-right');
        if (!left || !right) return false;
        const leftEdge = left.bounds.x + left.bounds.width;
        const rightEdge = right.bounds.x;
        if (
          leftEdge > center ||
          rightEdge < center ||
          left.bounds.x < initial.x ||
          rightEdge + right.bounds.width > initial.x + initial.width
        ) {
          return false;
        }
        const last = previous;
        previous = [leftEdge, rightEdge];
        return !!last && leftEdge < last[0] && rightEdge > last[1];
      }, 'both pulses travel away from the compacted label');
      await run('key f8');
      await expect(divider, null);
      await expect('id:history-pulse-left', null);
      await expect('id:history-pulse-right', null);
      await expect('role:paragraph label:"Earlier question"');
    },
  );

  for (const kind of ['tool', 'skill']) {
    await withWindow(
      `saved-session-${kind}-scroll`,
      async ({ run, expect }) => {
        await expect('id:activity');
        await run('click id:activity');
        await expect('id:activity-details');
        const bounds = async (id: string): Promise<Element['bounds']> =>
          (await run(`find id:${id}`))[0]!.bounds;
        const frame = await bounds('activity-details');
        const max = (await bounds('activity-content')).height - frame.height;
        assert(max > 100);
        const scroll = async (
          dy: number,
          dx = 0,
          inset = 180,
        ): Promise<number[]> => {
          const { x, y } = await bounds('activity-details');
          await run(`scroll ${x + 90} ${y + inset} ${dx} ${dy}`);
          const top = (await bounds('activity-details')).y;
          return [top - frame.y, top - (await bounds('activity-content')).y];
        };

        // [transcript displacement, details offset]. Sideways swipes can have
        // a small vertical component, both over the skill table and plain text.
        assert.deepEqual(await scroll(12, -120, 45), [0, 0]);
        assert.deepEqual(await scroll(12, -120), [0, 0]);
        assert.deepEqual(await scroll(60), [60, 0]);
        assert.deepEqual(await scroll(-85, 6), [60, 85]);
        assert.deepEqual(await scroll(-max), [60, max]);
        assert.deepEqual(await scroll(-40), [20, max]);
        assert.deepEqual(await scroll(50), [20, max - 50]);
        assert.deepEqual(await scroll(max), [20, 0]);
        assert.deepEqual(await scroll(40), [60, 0]);
      },
    );
  }

  await withWindow('saved-session-long-history', async (driver) => {
    await driver.expect('id:composer', { focused: true });
    await dragTranscript(driver, 59);
  });

  await withWindow('saved-session-history', async (driver) => {
    const { run, expect } = driver;
    await expect('id:composer', { focused: true });
    await dragTranscript(driver, 11);
    await run('type Keep this draft');
    await run('scroll 640 410 0 485');
    await expect('id:jump-to-latest');
    await run('key secondary-f');
    await expect('id:find-input', { focused: true });
    await run('type History prompt');
    await expect('id:find-count', { label: '1 / 12' });
    await expect('role:paragraph label:"History prompt 0"');
    await run('key enter');
    await expect('id:find-count', { label: '2 / 12' });
    await run('key shift-enter shift-enter');
    await expect('id:find-count', { label: '12 / 12' });
    await run('key secondary-a');
    await run('type ZZ nonexistent');
    await expect('id:find-count', { label: 'No matches' });
    await run('key escape');
    await expect('id:find-input', null);
    await expect('id:composer', { value: 'Keep this draft', focused: true });
    await run('scroll 640 410 0 600');
    await expect('id:jump-to-latest');
    await run('click id:jump-to-latest');
    await expect('id:jump-to-latest', null);
    await expect('role:paragraph label:"History prompt 11"');
  });

  await withWindow('saved-session-auto-retry', async ({ run, expect }) => {
    await expect('id:stop', { label: 'Stop Pi', disabled: null });
    await expect('id:composer', { focused: true });
    await run('type Draft survives automatic retry');
    await run('key f8');
    await expect('id:composer-retry');
    await expect('id:composer', {
      value: 'Draft survives automatic retry',
      focused: true,
      disabled: null,
    });
    await expect('id:send', { label: 'Queue Message', disabled: null });
    assert(
      !JSON.stringify(await run('find role:status')).includes(
        'RAW_RETRY_PROVIDER_PAYLOAD',
      ),
      'Automatic retry feedback must use reviewed copy, not provider payloads',
    );
    await run('key f8');
    await expect('id:composer-retry', null);
    await expect('id:composer', {
      value: 'Draft survives automatic retry',
      focused: true,
    });
    await expect('id:send', { label: 'Queue Message', disabled: null });
    await run('key f8');
  });
}
