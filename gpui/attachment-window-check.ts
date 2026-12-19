import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';

import { parseAttachmentReferences } from '../src/lib/attachment-references';

import type { Driver } from './driver';
import { withIsolatedPi } from './isolated-pi';

// Standalone, serial, opt-in: (cd gpui && bun attachment-window-check.ts).
// Requires a built Kit 1.0.0 window, display, Node/Bun and TAU_PI_PATH pointing
// directly at Pi 1.10.0's bundled CLI.js. Never changes project trust. The real
// helper must already be permitted by the isolated runtime's trust policy.
// All selected fixtures are private files in the actual seeded local project.
const workspace = 'Workspace overview';
const navigation = 'Navigation review';
const draftA = 'Synthetic attachment draft — café 東京 🙂';
const draftB = 'Synthetic background attachment draft — Ω';
const textBytes = Buffer.from(
  'Synthetic preview — café 東京 🙂\r\nSecond line.\n',
  'utf8',
);
const binaryBytes = Buffer.from([0, 1, 127, 128, 255, 13, 10]);
const expectedBytes = [textBytes, binaryBytes];
const seen: string[] = [];
let stage = 'setup';

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return (
    isAbsolute(path) &&
    rel !== '' &&
    rel !== '..' &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

// History references are untrusted display text, not permission to read a path.
// Only canonical, regular, private files within this disposable root qualify.
async function privateBytes(root: string, path: string): Promise<Buffer> {
  assert(inside(root, path), 'File escaped isolated root');
  assert.equal(await realpath(path), path, 'Noncanonical fixture file');
  const before = await lstat(path);
  assert(before.isFile() && !before.isSymbolicLink() && before.nlink === 1);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const actual = await file.stat();
    assert.equal(actual.dev, before.dev);
    assert.equal(actual.ino, before.ino);
    assert(actual.size <= 8 * 1024 ** 2, 'Unexpected fixture size');
    return await file.readFile();
  } finally {
    await file.close();
  }
}

function record(value: unknown): Record<string, unknown> {
  assert(value !== null && typeof value === 'object' && !Array.isArray(value));
  return value as Record<string, unknown>;
}

async function select(driver: Driver, title: string): Promise<void> {
  await driver.expect(`role:button label:"${title}"`);
  await driver.run(`click role:button label:"${title}"`);
  await driver.expect('id:session-title', { label: title });
}

async function files(driver: Driver): Promise<void> {
  await driver.expect('id:attachment-0');
  await driver.expect('id:attachment-1');
  await driver.expect('id:attachment-2', null);
}

async function preview(driver: Driver): Promise<void> {
  await driver.run('click id:attachment-0');
  await driver.expect('id:attachment-preview');
  await driver.run('key escape');
  await driver.expect('id:attachment-preview', null);
  await driver.expect('id:attachment-0', { focused: true });
}

async function response(driver: Driver, ordinal: number): Promise<void> {
  await driver.until(
    async () =>
      (await driver.run('find role:paragraph')).some(
        (element) =>
          element.label.trim() === `Synthetic attachment reply ${ordinal}.`,
      ),
    'completed synthetic attachment reply',
  );
  stage = 'verify sent chips and message text';
  await driver.expect('id:attachment-0', null);
  const paragraphs = await driver.run('find role:paragraph');
  assert(!paragraphs.some(({ label }) => label.includes('synthetic.bin')));
  if (ordinal === 2) assert(paragraphs.some(({ label }) => label === draftA));
  await driver.expect('role:label label:"café 東京.txt"');
  await driver.expect('role:label label:"synthetic.bin"');
  await driver.expect('id:composer', { value: '' });
  await driver.expect('id:send', { label: 'Send Message' });
  await driver.expect('id:attachment-error', null);
  await driver.expect('id:attachment-restore-0', null);
  await driver.expect('id:attachment-discard-0', null);
}

async function main(): Promise<void> {
  // Defer the existing driver's Cargo metadata lookup so setup failures also
  // receive the content-free failure report below. This script never builds.
  const { withDriver } = await import('./driver');
  let root = '';
  await withIsolatedPi(
    async (prompt, write) => {
      stage = 'verify staged bytes';
      assert(root && seen.length < 2, 'Unexpected or replayed model turn');
      const references = parseAttachmentReferences(prompt);
      assert(references, 'Missing attachment references');
      assert.equal(references.text, seen.length === 0 ? '' : draftA);
      const paths = references.suffix
        .slice('Attached files:\n'.length)
        .split('\n');
      assert.equal(paths.length, expectedBytes.length);
      for (const [index, path] of paths.entries()) {
        const actual = await privateBytes(root, path);
        assert.equal((await lstat(path)).mode & 0o777, 0o600);
        assert.deepEqual(actual, expectedBytes[index]);
      }
      assert(!seen.includes(prompt), 'Duplicate synthetic model submission');
      seen.push(prompt);
      write(`Synthetic attachment reply ${seen.length}.`);
    },
    async (profile) => {
      root = profile.env.TAU_GPUI_TEST_ROOT ?? '';
      assert(isAbsolute(root) && (await realpath(root)) === root);
      assert.equal(profile.env.TAU_GPUI_RUNTIME, 'isolated');

      // Bootstrap only to discover the actual persisted project identity. Do not
      // invent a sibling project or preseed files before the backend owns it.
      stage = 'discover seeded local project';
      await withDriver(profile.env, async (driver) => {
        await driver.expect('id:session-title', { label: workspace });
        await driver.expect('id:composer', { value: '', focused: true });
        stage = 'attach files precedes the model selector';
        await driver.expect('id:attach-files', { disabled: null });
        const [composer] = await driver.run('find id:composer');
        const [attach] = await driver.run('find id:attach-files');
        const [model] = await driver.run('find id:model');
        assert.equal(attach!.bounds.x, composer!.bounds.x);
        assert.equal(
          model!.bounds.x,
          attach!.bounds.x + attach!.bounds.width + 2,
        );
        await driver.run('key tab');
        await driver.expect('id:attach-files', { focused: true });
        await driver.run('key tab');
        await driver.expect('id:model', { focused: true });
      });
      profile.env.TAU_GPUI_RESUME = '1';
      const registry = record(
        JSON.parse(
          (
            await privateBytes(root, join(root, 'workspace/tau/projects.json'))
          ).toString('utf8'),
        ),
      );
      assert(Array.isArray(registry.projects));
      assert.equal(typeof registry.activeProjectPath, 'string');
      const project = registry.projects
        .map(record)
        .find((item) => item.path === registry.activeProjectPath);
      assert(project && typeof project.path === 'string' && !project.remote);
      const projectsRoot = join(root, 'workspace/tau/projects');
      assert(inside(projectsRoot, project.path));
      assert.equal(await realpath(project.path), project.path);
      const directory = join(
        project.path,
        `attachment-window-${crypto.randomUUID()}`,
      );
      await mkdir(directory, { mode: 0o700 });
      const paths = [
        join(directory, 'café 東京.txt'),
        join(directory, 'synthetic.bin'),
      ];
      for (const [index, path] of paths.entries()) {
        await writeFile(path, expectedBytes[index]!, {
          mode: 0o600,
          flag: 'wx',
        });
      }
      const picked = {
        ...profile.env,
        TAU_GPUI_PICK_FILES: JSON.stringify(paths),
      };

      stage = 'close directly after choosing files';
      await withDriver(
        picked,
        async (driver) => {
          await driver.expect('id:attach-files', { disabled: null });
          await driver.run('click id:attach-files');
          // Do not wait for a display acknowledgement or for the snapshot writer.
        },
        30000,
        'shortcut',
      );
      stage = 'happy path add preview remove attachment-only send';
      await withDriver(
        picked,
        async (driver) => {
          await driver.expect('id:session-title', { label: workspace });
          await driver.expect('id:composer', { value: '' });
          await driver.expect('id:attach-files', { disabled: null });
          await files(driver);
          assert.equal(seen.length, 0);
          await driver.run('move id:attachment-0');
          await driver.expect('id:attachment-file-preview', {
            label: textBytes.toString().trim(),
          });
          await driver.run('move id:composer');
          await driver.expect('id:attachment-file-preview', null);
          await preview(driver);
          // Remove the later chip first so the agreed index selectors stay stable.
          await driver.run('click id:remove-attachment-1');
          await driver.expect('id:attachment-1', null);
          await driver.run('click id:attachment-0');
          await driver.expect('id:attachment-preview-content');
          await driver.expect('id:attachment-preview-next', null);
          await driver.expect('id:attachment-preview-previous', null);
          await driver.run('key tab');
          await driver.expect('id:attachment-preview-close', { focused: true });
          await driver.run('key escape');
          await driver.expect('id:attachment-0', { focused: true });
          await driver.run('click id:remove-attachment-0');
          await driver.expect('id:attachment-0', null);
          await driver.expect('id:composer', { value: '' });
          await driver.run('click id:attach-files');
          await files(driver);
          await driver.expect('id:send', { disabled: null });
          await driver.run('click id:composer');
          await driver.run('key enter');
          await response(driver, 1);
          assert.equal(seen.length, 1);

          stage = 'persist background attachment drafts';
          await driver.run('click id:composer');
          await driver.run(`type ${draftA}`);
          await driver.run('click id:attach-files');
          await files(driver);
          await select(driver, navigation);
          await driver.expect('id:attachment-0', null);
          await driver.run('click id:composer');
          await driver.run(`type ${draftB}`);
          await driver.run('click id:attach-files');
          await files(driver);
          await select(driver, workspace);
          await driver.expect('id:composer', { value: draftA });
          await files(driver);
          await select(driver, navigation);
          await driver.expect('id:composer', { value: draftB });
        },
        90000,
      );

      // Recovered draft bytes must be private snapshots, not a reread of a name.
      // Keep every replacement inside this same synthetic project.
      for (const path of paths)
        await writeFile(path, 'Synthetic changed source', { mode: 0o600 });
      stage = 'cold reopen background drafts without replay';
      await withDriver(
        picked,
        async (driver) => {
          await driver.expect('id:session-title', { label: navigation });
          await driver.expect('id:composer', { value: draftB });
          await files(driver);
          await preview(driver);
          assert.equal(seen.length, 1);
          await select(driver, workspace);
          await driver.expect('id:composer', { value: draftA });
          await files(driver);
          await preview(driver);
          // A restored Blob can be previewed before the session accepts sends.
          stage = 'wait for restored session to accept a send';
          await driver.expect('id:send', { disabled: null });
          await driver.run('click id:composer');
          await driver.expect('id:composer', { value: draftA, focused: true });
          stage = 'send restored files plus Unicode text';
          await driver.run('key enter');
          await response(driver, 2);
          assert.equal(seen.length, 2);
          stage = 'verify independent draft after submission';
          await select(driver, navigation);
          await driver.expect('id:composer', { value: draftB });
          await files(driver);
        },
        90000,
      );

      stage = 'picker cancellation preserves restored draft';
      await withDriver(
        { ...profile.env, TAU_GPUI_PICK_FILES: '[]' },
        async (driver) => {
          await driver.expect('id:session-title', { label: navigation });
          await driver.expect('id:composer', { value: draftB });
          await files(driver);
          await driver.run('click id:attach-files');
          await driver.expect('id:attach-files', { focused: true });
          await driver.expect('id:attachment-error', null);
          await driver.expect('id:composer', { value: draftB });
          await files(driver);
          assert.equal(seen.length, 2);
        },
      );

      stage = 'invalid selection preserves files and text';
      await withDriver(
        {
          ...profile.env,
          TAU_GPUI_PICK_FILES: JSON.stringify([
            join(directory, 'missing-synthetic.txt'),
          ]),
        },
        async (driver) => {
          await driver.expect('id:session-title', { label: navigation });
          await driver.expect('id:composer', { value: draftB });
          await files(driver);
          await driver.run('click id:attach-files');
          await driver.expect('id:attachment-error');
          await driver.expect('id:composer', { value: draftB });
          await files(driver);
          await select(driver, workspace);
          await driver.expect('id:attachment-error', null);
          await driver.expect('id:attachment-0', null);
          await driver.expect('id:composer', { value: '' });
          await select(driver, navigation);
          await driver.expect('id:composer', { value: draftB });
          await files(driver);
          assert.equal(seen.length, 2);
        },
      );

      stage = 'durable Pi history and no replay';
      const saved: string[] = [];
      const sessions = new Set(
        (await profile.launches()).flatMap((launch) =>
          launch.session ? [launch.session] : [],
        ),
      );
      assert(
        sessions.size >= 2,
        'Both saved sessions must have real Pi histories',
      );
      for (const path of sessions) {
        const lines = (await privateBytes(root, path))
          .toString('utf8')
          .trim()
          .split('\n');
        for (const line of lines) {
          const entry = record(JSON.parse(line));
          if (entry.type !== 'message') continue;
          const message = record(entry.message);
          if (message.role !== 'user') continue;
          assert(Array.isArray(message.content));
          const text = message.content
            .map(record)
            .filter((part) => part.type === 'text')
            .map((part) => {
              assert.equal(typeof part.text, 'string');
              return part.text;
            })
            .join('');
          if (parseAttachmentReferences(text)) {
            assert(text !== draftB, 'Background draft was submitted');
            saved.push(text);
          }
          assert(
            !text.includes(draftB),
            'Background draft leaked into Pi history',
          );
        }
      }
      assert.deepEqual(
        saved,
        seen,
        'Durable Pi attachment turns must match exactly once',
      );
      assert.equal(seen.length, 2);
    },
  );
}

try {
  await main();
  console.log(
    'ok attachment window: intake, preview, removal, cold drafts, exact bytes, durable Pi turns, no replay',
  );
} catch {
  // No paths, payloads, raw backend errors or environment in failure output.
  console.error(`Attachment window canary failed: ${stage}`);
  process.exitCode = 1;
}
