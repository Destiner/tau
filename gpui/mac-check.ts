import assert from 'node:assert/strict';

import type { Driver } from './driver';

export default async function checkMac(
  withWindow: (
    scenario: string,
    check: (driver: Driver) => Promise<void>,
  ) => Promise<void>,
): Promise<void> {
  await withWindow('', async ({ run, expect }) => {
    await expect('id:composer', { focused: true });
    await expect('id:untrusted-project', null);
    await run('click role:button label:notes right');
    await run('click id:project-action-rename');
    await expect('id:project-rename-name', { focused: true });

    const compact = async (text: string): Promise<void> => {
      await expect('id:project-rename-submit', { label: text });
      await expect('id:project-rename-submit-label role:label', {
        label: text,
      });
      const [button] = await run('find id:project-rename-submit');
      const [label] = await run('find id:project-rename-submit-label');
      assert(button && label);
      const outer = button.bounds;
      const inner = label.bounds;
      assert.equal(outer.height, 22);
      const left = inner.x - outer.x;
      const right = outer.x + outer.width - inner.x - inner.width;
      const top = inner.y - outer.y;
      const bottom = outer.y + outer.height - inner.y - inner.height;
      assert(left >= 0 && right >= 0 && top >= 0 && bottom >= 0);
      assert(
        Math.abs(left - 8) <= 0.5 && Math.abs(right - 8) <= 0.5,
        `${text}: expected 7px padding + 1px border, got ${left}px and ${right}px`,
      );
      assert(
        Math.abs(top - bottom) <= 1.5,
        `${text}: symmetric vertical padding`,
      );
    };

    await compact('Rename');
    await run('key secondary-a backspace enter');
    await compact('Retry');
  });

  await withWindow('', async ({ run, expect }) => {
    await expect('id:composer', { focused: true });
    await run('key secondary-p');
    await expect('id:palette', { label: 'Switch Session' });
    await expect('id:search', { focused: true });
    await expect('id:session-detail role:label label:Current within=results');
    const details = await run('find id:session-detail within=results');
    const labels = await run(
      'find id:session-detail role:label within=results',
    );
    assert(
      details.length >= 2,
      'Session picker exposes current and saved ages',
    );
    assert.equal(
      labels.length,
      details.length,
      'Every session detail is a Label',
    );
    assert.equal(details.filter(({ label }) => label === 'Current').length, 1);
    for (const { label } of details) {
      assert(!/\d{4}-\d{2}-\d{2}(?:T|\b)/.test(label), 'No ISO timestamps');
      assert(
        label === 'Current' ||
          label === 'just now' ||
          /^(?:1 (?:minute|hour|day|week|year)|(?:[2-9]|[1-9]\d+) (?:minutes|hours|days|weeks|years)) ago$/.test(
            label,
          ),
        `Session detail must be an expanded relative age: ${label}`,
      );
    }
  });

  await withWindow('', async ({ run, expect }) => {
    await expect('id:composer', { focused: true });
    await run('key secondary-k');
    await expect('id:search', { focused: true });
    await run('type Switch Project');
    await expect('role:button label:"Switch Project…" within=results');
    const keys =
      process.platform === 'darwin' || process.env.TAU_GPUI_MAC_PREVIEW === '1'
        ? ['⌘', '⇧', 'P']
        : ['Ctrl', 'Shift', 'P'];
    let previousRight: number | undefined;
    for (const [index, key] of keys.entries()) {
      const selector = `id:command-shortcut-switch-project-key-${index} role:label`;
      await expect(selector, { label: key });
      const [element] = await run(`find ${selector}`);
      assert(element);
      assert(element.bounds.width > 0 && element.bounds.height > 0);
      if (previousRight !== undefined) {
        assert(
          Math.abs(element.bounds.x - previousRight - 2) <= 0.1,
          'Command shortcut keys have 2px spacing in modifier order',
        );
      }
      previousRight = element.bounds.x + element.bounds.width;
    }
    await expect('id:command-shortcut-switch-project-key-3', null);
  });
}
