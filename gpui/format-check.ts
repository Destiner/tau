import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';

import type { Block } from './blocks';
import Formatter from './format';
import { sameMessage, type MessageView } from './transcript';

const WAIT_MS = 8000;
const diagram = '```mermaid\nflowchart LR\nA[Start] --> B[Done]\n```';

function message(
  id: string,
  text: string,
  details: MessageView['details'] = {},
  kind: MessageView['kind'] = 'assistant',
): MessageView {
  return { id, kind, text, details };
}

// Like the host, every projection gets fresh UI objects, not the last frame.
class Screen {
  readonly formatter: Formatter;
  target = 'session-a';
  source: MessageView[] = [];
  frame: MessageView[] = [];
  refreshes = 0;
  private readonly waiters = new Set<() => void>();

  constructor() {
    this.formatter = new Formatter(() => {
      this.refreshes += 1;
      this.paint();
      for (const notify of this.waiters) notify();
    });
  }

  show(source: MessageView[], target = this.target): MessageView[] {
    this.source = source;
    this.target = target;
    return this.paint();
  }

  paint(): MessageView[] {
    this.frame = this.source.map((entry) => ({
      ...entry,
      details: { ...entry.details },
    }));
    this.formatter.project(this.target, this.frame);
    return this.frame;
  }

  async refreshed(after = this.refreshes): Promise<void> {
    if (this.refreshes > after) return;
    await new Promise<void>((resolve, reject) => {
      const notify = (): void => {
        if (this.refreshes <= after) return;
        clearTimeout(timer);
        this.waiters.delete(notify);
        resolve();
      };
      const timer = setTimeout(() => {
        this.waiters.delete(notify);
        reject(new Error(`Formatter did not refresh within ${WAIT_MS}ms`));
      }, WAIT_MS);
      this.waiters.add(notify);
    });
  }

  dispose(): void {
    this.formatter.dispose();
  }
}

function blocks(entry: MessageView): Block[] {
  assert(entry.details.blocks, `Expected formatted blocks for ${entry.id}`);
  return entry.details.blocks;
}

function code(entry: MessageView): Extract<Block, { kind: 'code' }> {
  const result = blocks(entry);
  assert.equal(result.length, 1);
  const block = result[0]!;
  assert(block.kind === 'code');
  return block;
}

function freeze(value: unknown): void {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return;
  for (const child of Object.values(value)) freeze(child);
  Object.freeze(value);
}

async function withScreen(
  check: (screen: Screen) => Promise<void>,
): Promise<void> {
  const screen = new Screen();
  try {
    await check(screen);
  } finally {
    screen.dispose();
  }
}

await withScreen(async (screen) => {
  const source = [
    '## Review',
    '',
    '**Bold**, *italic*, ~~removed~~ and `inline()`.',
    '',
    '- [x] Finished',
    '- [ ] Remaining',
    '',
    '```typescript',
    'const answer = 42;',
    '```',
  ].join('\n');
  const initial = screen.show([message('rich', source)]);
  assert.equal(initial[0]!.details.blocks, undefined);
  await screen.refreshed(0);
  const formatted = screen.frame[0]!;
  const result = blocks(formatted);
  assert.deepEqual(
    result.map((block) => block.kind),
    ['heading', 'markdown', 'list', 'code'],
  );
  assert.deepEqual(result[0], { kind: 'heading', level: 2, text: '## Review' });
  assert.equal(result[1]!.kind, 'markdown');
  assert(result[1]!.kind === 'markdown');
  assert.equal(
    result[1]!.text,
    '**Bold**, *italic*, ~~removed~~ and `inline()`.',
  );
  assert(result[2]!.kind === 'list');
  assert.deepEqual(
    result[2]!.rows.map((row) => row.checked),
    [true, false],
  );
  assert(result[3]!.kind === 'code');
  assert(result[3]!.highlights?.length, 'Real worker highlights known code');
  assert.equal(
    initial[0]!.details.blocks,
    undefined,
    'Do not mutate old frames',
  );
  assert(
    !sameMessage(initial[0]!, formatted),
    'Async layout invalidates prefix',
  );

  const serialized = JSON.stringify(result);
  freeze(result);
  const count = screen.refreshes;
  const next = screen.show([
    message('rich', source),
    message('duplicate', source, {}, 'user'),
    message('tail', 'Plain tail'),
  ]);
  assert.notStrictEqual(next[0], formatted);
  assert.notStrictEqual(next[0]!.details, formatted.details);
  assert.strictEqual(blocks(next[0]!), result);
  assert.strictEqual(
    blocks(next[1]!),
    result,
    'Reuse by text, not row identity',
  );
  assert(sameMessage(formatted, next[0]!), 'Unchanged prefix stays equal');
  assert.equal(screen.refreshes, count, 'Cache hits are synchronous');
  assert.equal(
    JSON.stringify(result),
    serialized,
    'Cached layout is immutable',
  );
});

await withScreen(async (screen) => {
  // Change only display text while the real worker is busy with the old text.
  const old = screen.show([
    message('stream', 'raw transport text', { display: diagram }),
  ]);
  const latest = '# Latest display';
  screen.show([
    message('stream', 'raw transport text', { display: latest }),
    message('plain', 'No blocks here'),
    message('tool', diagram, {}, 'tool'),
  ]);
  await screen.refreshed(0);
  assert.equal(old[0]!.details.blocks, undefined);
  assert.deepEqual(blocks(screen.frame[0]!), [
    { kind: 'heading', level: 1, text: latest },
  ]);
  for (const entry of screen.frame.slice(1))
    assert.equal(entry.details.blocks, undefined);
  assert.equal(
    screen.refreshes,
    1,
    'Only a completed, still-visible result needs a frame',
  );
});

await withScreen(async (screen) => {
  screen.show([message('same-id', '# Cached old target')]);
  await screen.refreshed(0);
  const cached = blocks(screen.frame[0]!);
  const pending = screen.show([message('same-id', diagram)]);
  // Synchronous switch ensures the old worker cannot deliver on the JS loop first.
  const switched = screen.show(
    [message('same-id', '# Cached old target')],
    'session-b',
  );
  assert.equal(
    switched[0]!.details.blocks,
    undefined,
    'Do not inherit target cache',
  );
  await screen.refreshed(1);
  assert.deepEqual(blocks(screen.frame[0]!), cached);
  assert.notStrictEqual(blocks(screen.frame[0]!), cached);
  assert.equal(pending[0]!.details.blocks, undefined);
  assert.equal(
    screen.refreshes,
    2,
    'Previous target must not refresh the new target',
  );
});

await withScreen(async (screen) => {
  for (const [text, closed] of [
    ['```mermaid\nnot a diagram at all\n```', true],
    ['```mermaid\nflowchart LR\nA --> B', false],
    ['```text\nNo diagram\n```', true],
  ] as const) {
    const count = screen.refreshes;
    screen.show([message('fallback', text)]);
    await screen.refreshed(count);
    const block = code(screen.frame[0]!);
    assert.equal(block.closed, closed);
    assert.equal(block.diagram, undefined, 'Fallback retains literal code');
    assert(block.text.length > 0);
  }

  const unclosed = diagram.slice(0, -4);
  let count = screen.refreshes;
  screen.show([message('stream', unclosed)]);
  await screen.refreshed(count);
  const partial = code(screen.frame[0]!);
  assert.equal(partial.closed, false);
  assert.equal(partial.diagram, undefined);
  const serialized = JSON.stringify(partial);
  freeze(partial);

  count = screen.refreshes;
  screen.show([message('stream', diagram)]);
  await screen.refreshed(count);
  const complete = code(screen.frame[0]!);
  assert.equal(complete.closed, true);
  assert(
    complete.diagram,
    'Newly closed Mermaid renders through the real worker',
  );
  for (const svg of [complete.diagram.light, complete.diagram.dark]) {
    assert.match(svg, /<svg\b/);
    assert.match(svg, /Start/);
    assert.match(svg, /Done/);
  }
  assert.notEqual(complete.diagram.light, complete.diagram.dark);
  const tail = screen.show([message('stream', diagram + '\n\nMore text')]);
  assert.strictEqual(
    blocks(tail[0]!)[0],
    complete,
    'Closed diagram remains in place while the next chunk is parsed',
  );
  assert.deepEqual(blocks(tail[0]!)[1], {
    kind: 'markdown',
    text: 'More text',
  });
  const changed = screen.show([message('stream', diagram + 'not a fence')]);
  assert.equal(
    changed[0]!.details.blocks,
    undefined,
    'A changed closing line invalidates the drawing',
  );
  assert.equal(
    JSON.stringify(partial),
    serialized,
    'Closing does not mutate partial output',
  );
});

await withScreen(async (screen) => {
  const heading = '## Results\n\n';
  const first = '| Name | Count |\n| --- | ---: |\n| Alpha | 123 |';
  const second = '| Key | Value |\n| --- | --- |\n| A | 1 |';
  const show = (text: string): MessageView =>
    screen.show([message('reply', text)])[0]!;
  const initial = heading + first;
  show(initial);
  await screen.refreshed(0);
  const before = blocks(screen.frame[0]!);
  assert.equal(before[1]?.kind, 'table');
  freeze(before);

  // Inspect each synchronous projection, not just the worker's settled frame.
  const growing = initial + '\n| Be';
  const count = screen.refreshes;
  const pending = show(growing);
  assert.equal(pending.text, growing);
  assert.strictEqual(blocks(pending)[1], before[1]);
  const complete = growing + 'ta | 456 |\n\n';
  assert.strictEqual(blocks(show(complete))[1], before[1]);
  // A second delta overtook the worker. It should make progress without
  // replacing the latest text, then catch up to the finished cells.
  await screen.refreshed(count);
  assert.equal(screen.frame[0]!.text, complete);
  const partial = blocks(screen.frame[0]!)[1]!;
  assert(partial.kind === 'table');
  assert.deepEqual(partial.rows.at(-1), ['Be', '']);

  await screen.refreshed(count + 1);
  const table = blocks(screen.frame[0]!)[1]!;
  assert(table.kind === 'table');
  assert.deepEqual(table.rows.at(-1), ['Beta', '456']);
  const tail = 'Details below';
  assert.deepEqual(blocks(show(complete + tail)), [
    before[0],
    table,
    { kind: 'markdown', text: tail },
  ]);
  await screen.refreshed();
  const both = complete + tail + '\n\n' + second + '\n\n';
  assert.equal(blocks(show(both))[1]?.kind, 'table');
  await screen.refreshed();
  const pair = blocks(screen.frame[0]!);
  assert.deepEqual(
    pair.map((block) => block.kind),
    ['heading', 'table', 'markdown', 'table'],
  );
  freeze(pair);
  for (const suffix of ['A', 'A few', 'A few words']) {
    const next = blocks(show(both + suffix));
    assert.strictEqual(next[1], pair[1]);
    assert.strictEqual(next[3], pair[3]);
    assert.deepEqual(next.at(-1), { kind: 'markdown', text: suffix });
  }
  assert.equal(show(heading + 'Replacement').details.blocks, undefined);
  assert.equal(blocks(pending)[1], before[1]);
});

await withScreen(async (screen) => {
  const source =
    'Intro λ\r\n\r\n| A | B |\r\n| --- | --- |\r\n| One | Two |\r\n';
  screen.show([message('m', source)]);
  await screen.refreshed(0);
  const previous = blocks(screen.frame[0]!);
  const next = source + '\r\nNew text';
  const [appended] = screen.show([message('m', next)]);
  assert.deepEqual(blocks(appended!), [
    ...previous,
    { kind: 'markdown', text: 'New text' },
  ]);
  const [other] = screen.show([message('different', next + '!')]);
  assert.equal(other!.details.blocks, undefined);
  const [switched] = screen.show([message('m', next + '!')], 'session-b');
  assert.equal(switched!.details.blocks, undefined);
  await screen.refreshed();
  assert.notStrictEqual(blocks(screen.frame[0]!)[1], previous[1]);
});

await withScreen(async (screen) => {
  const table = '| Name |\n| --- |\n| One |';
  const source = table + '\n\n```text\nexample\n```';
  const show = (suffix: string): MessageView =>
    screen.show([message('mixed', source + suffix)])[0]!;
  show('');
  await screen.refreshed(0);
  const [grid, fence] = blocks(screen.frame[0]!);
  assert(grid?.kind === 'table' && fence?.kind === 'code');
  assert.deepEqual(blocks(show('\nMore')), [
    grid,
    fence,
    { kind: 'markdown', text: 'More' },
  ]);
  // A rewrite of the closing line must not revive a stale closed fence.
  await screen.refreshed();
  assert.equal(show('not closed').details.blocks, undefined);
});

await withScreen(async (screen) => {
  const source = '| Name |\n| --- |\n| One |';
  screen.show([message('m', source)]);
  await screen.refreshed(0);
  const unsupported = source + '\n| [link](https://example.invalid) |';
  assert.equal(
    blocks(screen.show([message('m', unsupported)])[0]!)[0]?.kind,
    'table',
  );
  await screen.refreshed();
  assert.equal(
    screen.frame[0]!.details.blocks,
    undefined,
    'Release preview when the complete table needs Kit fallback',
  );
});

await withScreen(async (screen) => {
  const abandoned = screen.show([message('disposed', diagram)]);
  screen.dispose();
  screen.dispose();
  assert.equal(screen.refreshes, 0, 'Disposal is silent and idempotent');
  // A fresh real-worker completion is the barrier, rather than an arbitrary sleep.
  screen.show([message('replacement', '# After disposal')]);
  await screen.refreshed(0);
  assert.deepEqual(blocks(screen.frame[0]!), [
    { kind: 'heading', level: 1, text: '# After disposal' },
  ]);
  assert.equal(abandoned[0]!.details.blocks, undefined);
  assert.equal(
    screen.refreshes,
    1,
    'Disposed work cannot refresh a later projection',
  );
});

if (process.platform === 'linux') {
  await withScreen(async (screen) => {
    const openFiles = async (): Promise<number> =>
      (await readdir('/proc/self/fd')).length;
    let warm = 0;
    for (let i = 0; i < 16; i++) {
      const before = screen.refreshes;
      const target = 'session-' + (i % 2);
      const [pending] = screen.show([message('repeat', diagram)], target);
      assert.equal(pending!.details.blocks, undefined);
      await screen.refreshed(before);
      assert(code(screen.frame[0]!).diagram);
      if (i === 3) warm = await openFiles();
    }
    assert(
      (await openFiles()) <= warm + 3,
      'Switching targets must not accumulate worker descriptors',
    );
  });
}

console.log('GPUI formatter checks passed');
