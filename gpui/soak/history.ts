import assert from 'node:assert/strict';

import type { Driver } from '../driver';

export default async function visitHistory(
  driver: Driver,
  round: number,
): Promise<void> {
  const { run, expect, until } = driver;
  const select = async (name: string): Promise<void> => {
    await expect(`role:button label:"${name}"`);
    await run(`click role:button label:"${name}"`);
    await expect('id:session-title', { label: name });
    await expect('id:composer', { value: '', focused: true });
  };
  const see = async (label: string, clearance = 0): Promise<number> => {
    let y = 0;
    await until(async () => {
      const [port] = await run('find id:transcript-viewport');
      const rows = await run('find role:paragraph');
      assert(rows.length < 50, 'History rows must remain bounded');
      const row = rows.find((entry) => entry.label === label);
      if (!port || !row) return false;
      y = row.bounds.y - port.bounds.y;
      return y >= clearance && y + row.bounds.height <= port.bounds.height;
    }, 'History row must be inside the viewport');
    return y;
  };
  await expect('id:session-title', { label: 'Workspace overview' });
  await expect('id:composer', { value: '', focused: true });
  await select('History review');
  const latest = 'Atlas history item 2500 verified.';
  await see(latest);
  const [port] = await run('find id:transcript-viewport');
  assert(port, 'History viewport must exist');
  await run(
    `scroll ${port.bounds.x + port.bounds.width / 2} ${port.bounds.y + port.bounds.height / 2} 0 500`,
  );
  await expect('id:jump-to-latest');
  let parkedLabel = '';
  await until(async () => {
    const [viewport] = await run('find id:transcript-viewport');
    const rows = await run('find role:paragraph');
    assert(rows.length < 50, 'History rows must remain bounded');
    const row = rows.find(
      (entry) =>
        viewport &&
        entry.bounds.y >= viewport.bounds.y &&
        entry.bounds.y + entry.bounds.height <=
          viewport.bounds.y + viewport.bounds.height,
    );
    if (!row) return false;
    parkedLabel = row.label;
    return true;
  }, 'Scrolled history must contain a visible row');
  const parked = await see(parkedLabel);
  await select('Workspace overview');
  await select('History review');
  assert(
    Math.abs((await see(parkedLabel)) - parked) < 2,
    'Parked history must stay stable',
  );
  const item = String(1250 + (round % 1000)).padStart(4, '0');
  await run('key secondary-f');
  await expect('id:find-input', { focused: true });
  await run(`type ${item} verified`);
  await expect('id:find-count', { label: '1 / 1' });
  await see(`Atlas history item ${item} verified.`, 65);
  await run('key escape');
  await expect('id:find-input', null);
  await expect('id:jump-to-latest');
  await run('click id:jump-to-latest');
  await expect('id:jump-to-latest', null);
  await see(latest);
  if (round % 2 === 0) {
    await select('Release diagram');
    await until(async () => {
      const diagrams = await run('find id:diagram');
      return diagrams.length === 1 && diagrams[0]!.bounds.height > 0;
    }, 'Diagram must have layout');
    await run('move id:diagram');
    await expect('id:expand-diagram');
    await run('click id:expand-diagram');
    for (const delta of [-60, 60]) {
      await expect('id:diagram-viewer');
      const [viewer] = await run('find id:diagram-viewer');
      assert(viewer, 'Diagram viewer must exist');
      await run(
        `scroll ${viewer.bounds.x + viewer.bounds.width / 2} ${viewer.bounds.y + viewer.bounds.height / 2} 0 ${delta}`,
      );
      await expect('id:diagram-viewer');
      await run('key escape');
      await expect('id:diagram-viewer', null);
      await expect('id:expand-diagram', { focused: true });
      if (delta < 0) await run('key enter');
    }
  }
  await run('key escape');
  await expect('id:diagram-viewer', null);
  await expect('id:find-input', null);
  await select('Workspace overview');
}
