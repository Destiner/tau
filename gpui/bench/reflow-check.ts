import assert from 'node:assert/strict';
import { lstat, readFile, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, relative } from 'node:path';

import { withDriver, type Driver, type Element } from '../driver';
import { withIsolatedPi, type Profile } from '../isolated-pi';

import seed from './fixture';

// Opt-in native canary; run from gpui/ after the parent builds the debug app:
// TAU_PI_PATH=/absolute/path/to/dist/bundle/cli.js bun bench/reflow-check.ts
// driver.ts invokes cargo metadata on import. Only the loopback model is simulated;
// Pi owns RPC/session hydration. No prompt is submitted, including the parked draft.
// Resizing supplies a controlled late layout change, not a forced worker race.
// Kit exposes row bounds, not the scrollbar thumb or formatter completion state.

const draft = 'Keep this unsent reflow review';
const reader = 'Check atlas history item 2489.';
const first = 'Check atlas history item 0001.';
const last = 'Atlas history item 2500 verified.';
const tolerance = 2;

interface Entry {
  type: string;
  id?: string;
  parentId?: string | null;
  timestamp: string;
  message?: {
    role: string;
    content: { type: string; text?: string; thinking?: string }[];
  };
}

// Reuse the private, exclusively-created benchmark fixture, then retain 320
// historical pairs and 12 current pairs. One real Pi compaction hides 640
// messages; there is no pretend page size or thousands of native wheel steps.
async function fixture(profile: Profile): Promise<NodeJS.ProcessEnv> {
  const { env, sessions } = await seed(profile, 'gpui', 'mixed');
  const path = sessions[2];
  const root = env.TAU_GPUI_TEST_ROOT;
  assert(path && root);
  assert.equal(env.TAU_GPUI_RUNTIME, 'isolated');
  assert.equal(env.PI_OFFLINE, '1');
  const rel = relative(root, path);
  assert(rel && !rel.startsWith('..') && !isAbsolute(rel));
  assert.equal(await realpath(path), path);
  const metadata = await lstat(path);
  assert(metadata.isFile() && (metadata.mode & 0o077) === 0);
  assert.equal(metadata.uid, process.getuid!());
  const parsed: unknown = JSON.parse(
    '[' + (await readFile(path, 'utf8')).trimEnd().split('\n').join(',') + ']',
  );
  assert(Array.isArray(parsed));
  const entries = parsed as Entry[];
  assert.equal(entries.length, 5002);
  assert.equal(entries[0]?.type, 'session');
  assert.equal(entries[1]?.type, 'session_info');
  const history = entries.slice(2, 642);
  const tail = entries.slice(-24);
  assert.equal(history.length, 640);
  assert.equal(tail[0]?.message?.content[0]?.text, reader);
  assert.equal(tail.at(-1)?.message?.content.at(-1)?.text, last);
  // Mixed Markdown and a tall wrapping row are synthetic saved content, never
  // commands, external images, links or code executed by the test workspace.
  for (const [index, text] of [
    [
      31,
      '**Atlas checklist**\n\n- Preserve the draft\n- Keep the reader anchored',
    ],
    [63, '| Item | State |\n| --- | --- |\n| Atlas | Reviewed |'],
    [95, '```text\nSynthetic atlas notes\nNo project code is executed.\n```'],
    [639, 'Earlier atlas context wraps above the reader. '.repeat(100).trim()],
  ] as const) {
    const message = history[index]?.message;
    assert(message?.role === 'assistant');
    message.content = [{ type: 'text', text }];
  }
  assert(history.at(-1)?.id);
  tail[0]!.parentId = history.at(-1)!.id;
  const leaf = tail.at(-1)!;
  assert(leaf.id && tail[0]!.id);
  const timestamp = new Date(Date.parse(leaf.timestamp) + 1000).toISOString();
  const compacted = {
    type: 'compaction',
    id: 'reflow-compaction',
    parentId: leaf.id,
    timestamp,
    firstKeptEntryId: tail[0]!.id,
    summary: 'Synthetic atlas review. Earlier checks are saved in history.',
    tokensBefore: 12000,
    fromHook: false,
  };
  const saved = [entries[0], entries[1], ...history, ...tail, compacted];
  await writeFile(
    path,
    saved.map((entry) => JSON.stringify(entry)).join('\n') + '\n',
    { flag: 'w', mode: 0o600 },
  );
  return env;
}

async function exercise({ run, expect, until }: Driver): Promise<void> {
  const one = async (selector: string): Promise<Element> => {
    const elements = await run(`find ${selector}`);
    assert.equal(elements.length, 1, 'Expected one native target');
    return elements[0]!;
  };
  const row = async (label: string): Promise<Element | undefined> => {
    const rows = await run('find role:paragraph');
    assert(rows.length < 50, 'History mounted offscreen rows');
    const matches = rows.filter((element) => element.label === label);
    assert(matches.length <= 1, 'Transcript duplicated a saved row');
    return matches[0];
  };
  const visible = async (label: string, clearance = 0): Promise<number> => {
    let y = 0;
    await until(async () => {
      const port = (await one('id:transcript-viewport')).bounds;
      const element = await row(label);
      if (!element) return false;
      y = element.bounds.y - port.y;
      return y >= clearance && y + element.bounds.height <= port.height;
    }, 'saved row fully inside transcript');
    return y;
  };
  const wheel = async (delta: number): Promise<void> => {
    const port = (await one('id:transcript-viewport')).bounds;
    await run(
      `scroll ${port.x + port.width / 2} ${port.y + port.height / 2} 0 ${delta}`,
    );
  };
  const unchanged = async (anchor: number): Promise<void> => {
    // Check every observed paint, not just eventual recovery after a jump.
    for (let frame = 0; frame < 12; frame++) {
      await run('wait 24');
      const element = await row(reader);
      assert(element, 'Parked reader was unmounted');
      const port = (await one('id:transcript-viewport')).bounds;
      assert(
        Math.abs(element.bounds.y - port.y - anchor) <= tolerance,
        'Parked reading position jumped',
      );
      assert(element.bounds.y >= port.y, 'Reader moved above viewport');
      assert(
        element.bounds.y + element.bounds.height <= port.y + port.height,
        'Reader moved below viewport',
      );
    }
    await expect('id:jump-to-latest');
    await expect('id:composer', { value: draft });
  };
  const find = async (text: string, label: string): Promise<void> => {
    await run('key secondary-f');
    await expect('id:find-input', { focused: true });
    await run('key secondary-a');
    await run(`type ${JSON.stringify(text)}`);
    await expect('id:find-count', { label: '1 / 1' });
    await visible(label, 65);
    await run('key escape');
    await expect('id:find-input', null);
    await expect('id:composer', { value: draft, focused: true });
  };

  await expect('id:composer', { focused: true });
  await run('click role:button label:"History review"');
  await expect('id:session-title', { label: 'History review' });
  await expect('id:composer', { focused: true });
  await visible(last);
  await run(`type ${JSON.stringify(draft)}`);
  await expect('id:composer', { value: draft });

  // The compacted tail is only 24 messages. Bound navigation instead of using
  // Find, whose scroll ownership would mask the prepend anchor regression.
  let boundaryVisible = false;
  for (let step = 0; step < 12; step++) {
    const port = (await one('id:transcript-viewport')).bounds;
    const button = (await run('find id:load-history'))[0];
    if (
      button &&
      button.bounds.y >= port.y &&
      button.bounds.y + button.bounds.height <= port.y + port.height
    ) {
      boundaryVisible = true;
      break;
    }
    await wheel(400);
    await run('wait 24');
  }
  assert(boundaryVisible, 'Compaction boundary never became reachable');
  await expect('id:load-history', { label: 'Load Earlier Messages' });
  const parked = await visible(reader);
  await expect('id:jump-to-latest');
  assert.equal(
    await row(first),
    undefined,
    'Compacted prefix was already mounted',
  );
  await run('click id:load-history');
  await expect('id:load-history', null);
  await unchanged(parked);
  await expect('id:composer', { value: draft, focused: true });

  // A delayed width change must not reuse the old absolute scroll offset.
  // This also observes late Markdown layout after the newly revealed prefix.
  for (const width of [780, 1100]) {
    await run('wait 120');
    const oldWidth = (await one('id:transcript-viewport')).bounds.width;
    await run(`resize ${width} 740`);
    await until(async () => {
      const port = (await one('id:transcript-viewport')).bounds;
      return Math.abs(port.width - oldWidth) > 100;
    }, 'native viewport resized');
    await unchanged(parked);
  }

  await run('click role:button label:"Navigation review"');
  await expect('id:session-title', { label: 'Navigation review' });
  await expect('id:composer', { value: '', focused: true });
  await run('click role:button label:"History review"');
  await expect('id:session-title', { label: 'History review' });
  await expect('id:composer', { value: draft, focused: true });
  await unchanged(parked);

  // Find proves the hidden 640-message layer was actually hydrated by Pi,
  // then returns to the same saved reader rather than silently following tail.
  await find(first, first);
  await find(reader, reader);
  await unchanged(await visible(reader));
  await run('click id:jump-to-latest');
  await expect('id:jump-to-latest', null);
  await visible(last);
  await expect('id:composer', { value: draft, focused: true });
}

await withIsolatedPi(
  async (): Promise<void> => {
    throw new Error('Reflow canary must never submit the parked draft');
  },
  async (profile) => {
    const env = await fixture(profile);
    await withDriver(env, exercise, 90000);
  },
);
console.log(
  'ok native reflow: 664 saved messages, real Pi history reveal, parked draft, resize, switching and Find return',
);
