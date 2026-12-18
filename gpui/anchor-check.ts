import assert from 'node:assert/strict';

import type { Driver, Element } from './driver';

// Recommended: from gpui/, after the parent builds the native debug binary:
// TAU_PI_PATH=/absolute/path/to/dist/bundle/cli.js bun anchor-check.ts
// Needs Bun, Node, Pi 1.10.0 and a working native display (Linux X11 or macOS).
// driver.ts runs cargo metadata on import; this is NOT a Cargo-free native runner.
// Only Pi's loopback model is simulated; no user profile/provider/tools are used.
// The delayed change is a resize of an already-rendered older message, not an
// injected View or a timing race with the formatter. This does not cover history
// prepend, tool completion, or delayed worker ordering. Kit exposes no scrollbar
// value/thumb: infer its logical pixel delta from the first message's origin.
// Pure oracle checks, without Cargo, Pi or a window: bun anchor-check.ts --self-test

const tolerance = 2;
const prompt = 'Show earlier content';
const source = (
  'anchor-source ' + 'Older content wraps above the reader. '.repeat(72)
).trimEnd();
const turns = Array.from({ length: 12 }, (_, i) => `anchor-turn-${i}`);
const reply = (index: number): string => `Anchor reply ${index}.`;
const draft = 'Keep this parked draft';

type Bounds = Element['bounds'];
interface Sample {
  viewport: Bounds;
  source: Bounds;
  reader: Bounds;
  tail: Bounds;
}

const bottom = (bounds: Bounds): number => bounds.y + bounds.height;
const close = (actual: number, expected: number, reason: string): void => {
  assert(Math.abs(actual - expected) <= tolerance, reason);
};

function verifyReflow(before: Sample, after: Sample, growing: boolean): number {
  close(after.viewport.y, before.viewport.y, 'Viewport origin changed');
  close(
    after.viewport.height,
    before.viewport.height,
    'Viewport height changed',
  );
  close(after.reader.height, before.reader.height, 'Reader itself reflowed');
  assert(
    bottom(before.source) < before.viewport.y,
    'Source must be above reader',
  );
  assert(bottom(after.source) < after.viewport.y, 'Source moved into viewport');
  const growth = after.source.height - before.source.height;
  assert(
    growing ? growth > 80 : growth < -80,
    'Resize did not meaningfully reflow source',
  );
  // The first row has a fixed content origin. Its viewport-relative displacement
  // is exactly the scrollbar offset delta, independent of its own new height.
  const scrollDelta =
    before.source.y - before.viewport.y - (after.source.y - after.viewport.y);
  close(scrollDelta, growth, 'Scrollbar kept a stale absolute offset');
  close(
    after.reader.y - after.viewport.y,
    before.reader.y - before.viewport.y,
    'Parked reading position jumped',
  );
  close(after.tail.y, before.tail.y, 'Rows below reader shifted');
  assert(
    bottom(after.tail) > bottom(after.viewport) + 100,
    'Reader followed latest',
  );
  return scrollDelta;
}

function selfTest(): void {
  const before: Sample = {
    viewport: { x: 260, y: 40, width: 840, height: 550 },
    source: { x: 300, y: -1200, width: 700, height: 500 },
    reader: { x: 300, y: 48, width: 200, height: 39 },
    tail: { x: 300, y: 1000, width: 700, height: 21 },
  };
  const anchored: Sample = {
    ...before,
    source: { ...before.source, y: -1400, height: 700 },
  };
  assert.equal(verifyReflow(before, anchored, true), 200);
  assert.equal(verifyReflow(anchored, before, false), -200);
  // With stale absolute scroll, content below the changed row moves by growth.
  assert.throws(
    () =>
      verifyReflow(
        before,
        {
          ...before,
          source: { ...before.source, height: 700 },
          reader: { ...before.reader, y: before.reader.y + 200 },
          tail: { ...before.tail, y: before.tail.y + 200 },
        },
        true,
      ),
    /stale absolute offset/,
  );
  assert.throws(
    () =>
      verifyReflow(
        before,
        { ...anchored, reader: { ...before.reader, y: 90 } },
        true,
      ),
    /reading position jumped/,
  );
  assert.throws(
    () => verifyReflow(before, before, true),
    /meaningfully reflow/,
  );
  console.log(
    'ok GPUI anchor oracle (growth, shrink, stale-offset and reader-jump guards)',
  );
}

async function exercise(driver: Driver): Promise<void> {
  const { run, expect, until } = driver;
  const paragraph = (label: string): string =>
    `role:paragraph label:${JSON.stringify(label)}`;
  const one = async (selector: string): Promise<Element> => {
    const elements = await run(`find ${selector}`);
    assert.equal(elements.length, 1, 'Expected one unambiguous native element');
    return elements[0]!;
  };
  const send = async (text: string, response: string): Promise<void> => {
    await run(`type ${JSON.stringify(text)}`);
    await expect('id:send', { disabled: null });
    await run('key enter');
    await until(
      async () =>
        (await run('find role:paragraph')).some((e) => e.label === response),
      'expected assistant turn',
    );
    await expect('id:send', { label: 'Send Message' });
    await expect('id:composer', { value: '' });
  };
  const sample = async (): Promise<Sample> => {
    const elements = await run('find role:paragraph');
    const bounds = (label: string): Bounds => {
      const matches = elements.filter((element) => element.label === label);
      assert.equal(matches.length, 1, 'Missing or duplicated transcript row');
      return matches[0]!.bounds;
    };
    return {
      viewport: (await one('id:transcript-viewport')).bounds,
      source: bounds(source),
      reader: bounds(turns[5]!),
      tail: bounds(reply(11)),
    };
  };
  // Wait for multiple identical painted layouts, not a fixed formatter delay.
  const settled = async (): Promise<Sample> => {
    let previous = '';
    let same = 0;
    let result: Sample | undefined;
    await until(async () => {
      result = await sample();
      const next = JSON.stringify(result);
      same = next === previous ? same + 1 : 0;
      previous = next;
      if (same >= 3) return true;
      await run('wait 24');
      return false;
    }, 'stable native transcript geometry');
    return result!;
  };
  const wheel = async (delta: number): Promise<void> => {
    const viewport = (await one('id:transcript-viewport')).bounds;
    await run(
      `scroll ${viewport.x + viewport.width / 2} ${viewport.y + viewport.height / 2} 0 ${delta}`,
    );
  };

  await expect('id:composer', { focused: true });
  await run('key secondary-n');
  await expect('id:session-title', { label: 'New Session' });
  await send(prompt, source);
  for (const [i, turn] of turns.entries()) await send(turn, reply(i));
  await run(`type ${draft}`);
  const latest = await settled();
  // Move a short user message to the top, leaving all of the wrapping source
  // above it and several turns below it. No Find: Find deliberately owns scroll.
  await wheel(latest.viewport.y + 8 - latest.reader.y);
  await expect('id:jump-to-latest');
  let parked = await settled();
  close(parked.reader.y, parked.viewport.y + 8, 'Could not park chosen reader');
  assert(
    bottom(parked.source) < parked.viewport.y,
    'Source is not wholly above viewport',
  );

  // An explicit wheel step must take ownership instead of being anchored away.
  await wheel(13);
  const moved = await settled();
  close(
    moved.reader.y - parked.reader.y,
    13,
    'Anchoring swallowed user wheel input',
  );
  close(parked.source.y - moved.source.y, -13, 'Wheel offset delta was lost');
  parked = moved;

  for (const width of [760, 1100]) {
    await run(`resize ${width} 740`);
    const changed = await settled();
    const delta = verifyReflow(parked, changed, width === 760);
    await expect('id:jump-to-latest');
    await expect('id:composer', { value: draft });
    console.log(
      `ok GPUI parked anchor width=${width} scrollbar-delta=${Math.round(delta)}px`,
    );
    parked = changed;
  }
  await run('click id:jump-to-latest');
  await expect('id:jump-to-latest', null);
  await expect(paragraph(reply(11)));
  await expect('id:composer', { value: draft, focused: true });
}

if (process.argv.includes('--self-test')) {
  selfTest();
} else {
  // Dynamic imports keep the pure checks free of driver.ts's Cargo invocation.
  try {
    const { withDriver } = await import('./driver');
    const { withIsolatedPi } = await import('./isolated-pi');
    const seen: string[] = [];
    await withIsolatedPi(
      async (text, write) => {
        const index = seen.length;
        assert.equal(
          text,
          index === 0 ? prompt : turns[index - 1],
          'Unexpected model submission',
        );
        seen.push(text);
        write(index === 0 ? source : reply(index - 1));
      },
      async ({ env }) => {
        await withDriver(env, exercise, 120000);
        assert.equal(
          seen.length,
          turns.length + 1,
          'Missing or replayed model submission',
        );
      },
    );
    console.log('ok GPUI isolated native parked-reader canary');
  } catch {
    // Do not print driver commands, model input, paths or raw process failures.
    console.error(
      'failed GPUI anchor canary (check local runner prerequisites and native geometry)',
    );
    process.exitCode = 1;
  }
}
