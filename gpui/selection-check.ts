import assert from 'node:assert/strict';

import type { Driver, Element } from './driver';

type Point = [number, number];
type Bounds = Element['bounds'];

async function message(
  { run, expect, until }: Driver,
  source: string,
): Promise<Bounds> {
  await expect('id:composer', { focused: true });
  await run('key secondary-n');
  await expect('id:session-title', { label: 'New Session' });
  for (const [i, line] of source.split('\n').entries()) {
    if (i) await run('key shift-enter');
    if (line) await run(`type ${JSON.stringify(line)}`);
  }
  await expect('id:composer', { value: source });
  await run('key enter');
  await until(
    async () =>
      (await run('find role:paragraph')).some((p) =>
        p.label.endsWith('the workspace will reset on reload.'),
      ),
    'sandbox reply is complete',
  );
  await expect('id:stop', null);
  const [user] = await run('find role:paragraph');
  assert.equal(user?.label, source);
  return user.bounds;
}

async function copy(
  { run, expect }: Driver,
  from: Point,
  to: Point,
): Promise<string> {
  await run('click id:composer');
  await run('type X');
  await run('key secondary-a secondary-c backspace');
  await expect('id:composer', { value: '' });
  await run(`drag ${from.join(' ')} ${to.join(' ')} steps=10`);
  await run('key secondary-c');
  await run('click id:composer');
  await run('key secondary-v');
  const [composer] = await run('find id:composer');
  assert(composer?.value);
  await run('key secondary-a backspace');
  return composer.value;
}

export default async function checkSelection(
  withWindow: (
    scenario: string,
    check: (driver: Driver) => Promise<void>,
  ) => Promise<void>,
): Promise<void> {
  await withWindow('', async (driver) => {
    const source = [
      'Intro',
      '',
      '## Selection heading',
      '',
      '- First item',
      '- Second **bold** item',
      '- Final item',
      '',
      'A normal paragraph.',
      '',
      'The **last** paragraph.',
    ].join('\n');
    await message(driver, source);
    const rows = (await driver.run('find id:task-label')).map(
      (el) => el.bounds,
    );
    assert.equal(rows.length, 6);
    const list = 'First item\nSecond bold item\nFinal item';
    const expected = `Selection heading\n${list}\nA normal paragraph.\n\nThe last paragraph.`;
    // The sandbox mirrors the list, so also exercise an assistant message.
    for (const i of [0, 3]) {
      const first = rows[i]!;
      const last = rows[i + 2]!;
      const x = first.x - 17;
      const heading: Point = [x, first.y - 19];
      const bottom = last.y + last.height;
      const end: Point = [x + 180, bottom + 49];
      assert.equal(await copy(driver, heading, end), expected + (i ? '”' : ''));
      if (i) continue;
      assert.equal(await copy(driver, end, heading), expected);
      assert.equal(
        await copy(
          driver,
          [first.x + 1, first.y + 10],
          [last.x + 120, last.y + 10],
        ),
        list,
      );
      const partial = await copy(
        driver,
        [first.x + 16, first.y + 10],
        [last.x + 22, last.y + 10],
      );
      assert(
        list.includes(partial) && partial.includes('\nSecond bold item\n'),
      );
      assert(!partial.startsWith('First') && !partial.endsWith('item'));
      assert.equal(
        await copy(
          driver,
          [last.x + 22, last.y + 10],
          [first.x + 16, first.y + 10],
        ),
        partial,
      );
      // Release in the gaps rather than on a glyph.
      assert.equal(
        await copy(driver, heading, [x + 60, bottom + 4]),
        `Selection heading\n${list}`,
      );
      assert.equal(
        await copy(driver, heading, [x + 60, first.y + first.height + 1]),
        'Selection heading\nFirst item',
      );
    }
  });

  await withWindow('', async (driver) => {
    const source =
      'First paragraph\n\nSecond paragraph\n\nLast paragraph\nAnother line';
    const { x, y, width, height } = await message(driver, source);
    const first: Point = [x + 13, y + 19];
    const last: Point = [x + width - 12, y + height - 19];
    assert.equal(await copy(driver, first, last), source);
    assert.equal(await copy(driver, last, first), source);
    assert.equal(
      await copy(driver, first, [x + 25, y + 64]),
      'First paragraph\n\nSecond paragraph',
    );
    assert.equal(
      await copy(driver, first, [x + 25, y + 34]),
      'First paragraph',
    );
  });

  await withWindow('', async (driver) => {
    const source =
      'Implemented **B — 2px gap, no divider**.\n\n![Updated composer](sandbox:/mnt/data/composer.png)\n\nAll checks passed.';
    await message(driver, source);
    const [, reply] = await driver.run('find role:paragraph');
    assert(reply && reply.label.includes(source));
    const { x, y, width } = reply.bounds;
    // Selection copies rendered text; Copy Message preserves the image source.
    const firstLine = await copy(
      driver,
      [x + 12, y + 10],
      [x + width - 12, y + 10],
    );
    assert(firstLine.endsWith('Implemented B — 2px gap, no divider.'));
    await driver.run('move role:paragraph nth=1');
    await driver.run('click id:copy-message nth=1');
    await driver.run('click id:composer');
    await driver.run('key secondary-v');
    await driver.expect('id:composer', { value: reply.label });
  });

  await withWindow('', async (driver) => {
    const phrase = 'Wrapped lines must stay selected, including café and λ. ';
    const source = phrase.repeat(3).trimEnd() + '\n\nEnd of message.';
    const { x, y, width, height } = await message(driver, source);
    assert(height > 2 * 21 + 9 + 18, 'the first paragraph wraps');
    const start: Point = [x + 13, y + 19];
    const end: Point = [x + width - 12, y + height - 19];
    assert.equal(await copy(driver, start, end), source);
    assert.equal(await copy(driver, end, start), source);
  });

  await withWindow('', async (driver) => {
    const code = '  const n = 42;\n\n  return n;';
    const source =
      '## More\n\n1. One\n   - Nested\n2. **Two**\n\n```js\n' +
      code +
      '\n```\n\nAfter.';
    const { x, y, height } = await message(driver, source);
    const [lines] = await driver.run('find id:code-lines nth=0');
    assert(lines);
    const start: Point = [x + 13, y + 19];
    const end: Point = [x + 70, y + height - 19];
    const expected = `More\nOne\nNested\nTwo\n${code}\nAfter.`;
    assert.equal(await copy(driver, start, end), expected);
    assert.equal(await copy(driver, end, start), expected);
    const box = lines.bounds;
    assert.equal(
      await copy(
        driver,
        [box.x + 1, box.y + 9],
        [box.x + box.width, box.y + box.height - 9],
      ),
      code,
    );
  });
}
