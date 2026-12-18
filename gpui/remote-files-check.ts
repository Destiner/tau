import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  writeFile,
} from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';

import { parseAttachmentReferences } from '../src/lib/attachment-references';

import type { Driver } from './driver';
import { withIsolatedPi } from './isolated-pi';
import { withLoopback } from './loopback';

// Explicit opt-in only: (cd gpui && bun remote-files-check.ts).
// Requires the already-built Kit 1.0.0 window, Linux display/loopback sandbox,
// and a direct TAU_PI_PATH. Uses only private fixtures and the synthetic model.
// Does not grant project trust; the real helper must already be permitted.
const draft = 'Remote synthetic file';
const reply = 'The synthetic remote attachment arrived exactly once.';
const bytes = Buffer.from('café 東京 🙂\r\n'.repeat(24000), 'utf8');
let stage = 'setup';
let root = '';
const seen: string[] = [];

function inside(directory: string, path: string): boolean {
  const rel = relative(directory, path);
  return (
    isAbsolute(path) &&
    rel !== '' &&
    rel !== '..' &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

function record(value: unknown): Record<string, unknown> {
  assert(value !== null && typeof value === 'object' && !Array.isArray(value));
  return value as Record<string, unknown>;
}

// Parsed transcript paths never authorize reads outside this disposable scope.
async function privateBytes(directory: string, path: string): Promise<Buffer> {
  assert(inside(directory, path), 'File escaped fixture scope');
  assert.equal(await realpath(path), path);
  const before = await lstat(path);
  assert(before.isFile() && !before.isSymbolicLink() && before.nlink === 1);
  assert.equal(before.uid, process.getuid!());
  // The registry and JSONL are private by parent scope. Staged payloads
  // must additionally be owner-only on the file itself.
  if (directory === join(root, 'remote/tmp'))
    assert.equal(before.mode & 0o777, 0o600);
  else assert.equal((await lstat(root)).mode & 0o077, 0);
  assert(before.size <= 8 * 1024 ** 2);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const actual = await file.stat();
    assert.equal(actual.dev, before.dev);
    assert.equal(actual.ino, before.ino);
    const result = await file.readFile();
    const after = await file.stat();
    assert.equal(after.size, before.size);
    assert.equal(after.mtimeMs, before.mtimeMs);
    assert.equal(after.ctimeMs, before.ctimeMs);
    return result;
  } finally {
    await file.close();
  }
}

async function paragraph(driver: Driver): Promise<void> {
  await driver.until(
    async () =>
      (await driver.run('find role:paragraph')).filter(
        (item) => item.label.trim() === reply,
      ).length === 1,
    'unique synthetic remote reply',
  );
}

async function savedPrompts(): Promise<string[]> {
  const directory = join(root, 'remote/agent/sessions');
  const histories: string[] = [];
  async function walk(path: string): Promise<void> {
    assert(path === directory || inside(directory, path));
    assert.equal(await realpath(path), path);
    for (const entry of await readdir(path, { withFileTypes: true })) {
      assert(!entry.isSymbolicLink(), 'Unexpected history symlink');
      const child = join(path, entry.name);
      if (entry.isDirectory()) await walk(child);
      else if (entry.isFile() && entry.name.endsWith('.jsonl'))
        histories.push(child);
    }
  }
  await walk(directory);
  assert.equal(histories.length, 1, 'Expected one genuine remote Pi history');
  const prompts: string[] = [];
  for (const line of (await privateBytes(directory, histories[0]!))
    .toString('utf8')
    .trim()
    .split('\n')) {
    const entry = record(JSON.parse(line));
    if (entry.type === 'session')
      assert.equal(entry.cwd, join(root, 'remote/project'));
    if (entry.type !== 'message') continue;
    const message = record(entry.message);
    if (message.role !== 'user') continue;
    if (typeof message.content === 'string') prompts.push(message.content);
    else {
      assert(Array.isArray(message.content));
      prompts.push(
        message.content
          .map(record)
          .filter((part) => part.type === 'text')
          .map((part) => {
            assert.equal(typeof part.text, 'string');
            return part.text;
          })
          .join(''),
      );
    }
  }
  return prompts;
}

async function main(): Promise<void> {
  // Defer the existing driver's metadata lookup into the sanitized error boundary.
  const { withDriver } = await import('./driver');
  await withIsolatedPi(
    async (prompt, write) => {
      stage = 'verify actual remotely staged bytes';
      assert.equal(seen.length, 0, 'Unexpected or replayed model submission');
      const references = parseAttachmentReferences(prompt);
      assert(references);
      assert.equal(references.text, draft);
      assert.equal(references.files.length, 1);
      const paths = references.suffix
        .slice('Attached files:\n'.length)
        .split('\n');
      assert.equal(paths.length, 1);
      const temporary = join(root, 'remote/tmp');
      assert.equal(await realpath(temporary), temporary);
      assert.deepEqual(await privateBytes(temporary, paths[0]!), bytes);
      seen.push(prompt);
      write(reply);
    },
    async (profile) => {
      await withLoopback(profile, async (ssh) => {
        root = ssh.env.TAU_GPUI_TEST_ROOT ?? '';
        assert(isAbsolute(root));
        assert.equal(await realpath(root), root);
        assert.equal(root, profile.env.TAU_GPUI_TEST_ROOT);
        assert.equal(ssh.env.TAU_GPUI_RUNTIME, 'isolated');
        assert.equal(ssh.env.TAU_GPUI_LOOPBACK, '1');
        assert.equal(ssh.env.TAU_SSH_PATH, join(root, 'ssh/ssh'));
        assert.equal(
          await realpath(ssh.env.TAU_SSH_PATH!),
          ssh.env.TAU_SSH_PATH,
        );

        stage = 'discover real seeded local fixture scope';
        await withDriver(ssh.env, async (driver) => {
          await driver.expect('id:session-title', { label: 'New Session' });
          await driver.expect('id:composer', { value: '', focused: true });
        });
        const registry = record(
          JSON.parse(
            (
              await privateBytes(
                root,
                join(root, 'workspace/tau/projects.json'),
              )
            ).toString('utf8'),
          ),
        );
        assert(Array.isArray(registry.projects));
        const projectsRoot = join(root, 'workspace/tau/projects');
        const project = registry.projects
          .map(record)
          .find(
            (item) =>
              !item.remote &&
              typeof item.path === 'string' &&
              inside(projectsRoot, item.path),
          );
        assert(project && typeof project.path === 'string');
        assert.equal(await realpath(project.path), project.path);
        const directory = join(
          project.path,
          `remote-files-${crypto.randomUUID()}`,
        );
        await mkdir(directory, { mode: 0o700 });
        const source = join(directory, 'synthetic-unicode.txt');
        assert(bytes.length > 262144, 'Fixture must span transfer chunks');
        await writeFile(source, bytes, { flag: 'wx', mode: 0o600 });
        const env = {
          ...ssh.env,
          TAU_GPUI_RESUME: '1',
          TAU_GPUI_PICK_FILES: JSON.stringify([source]),
        };

        stage = 'actual native attachment button and remote Send';
        await withDriver(
          env,
          async (driver) => {
            await driver.expect('id:session-title', { label: 'New Session' });
            await driver.expect('id:composer', { value: '', focused: true });
            await driver.run(`type ${draft}`);
            await driver.expect('id:attach-files', { disabled: null });
            await driver.run('click id:attach-files');
            await driver.expect('id:attachment-0');
            await driver.expect('id:attachment-1', null);
            await driver.expect('id:attachment-error', null);
            await driver.expect('id:composer', { value: draft, focused: true });
            assert.equal(seen.length, 0, 'Intake must not submit');
            await driver.run('click id:attachment-0');
            await driver.expect('id:attachment-preview');
            await driver.run('key escape');
            await driver.expect('id:attachment-preview', null);
            await driver.expect('id:attachment-0', { focused: true });
            await driver.run('click id:composer');
            await driver.expect('id:send', { disabled: null });
            await driver.run('key enter');
            await paragraph(driver);
            await driver.expect('id:send', { label: 'Send Message' });
            await driver.expect('id:composer', { value: '' });
            await driver.expect('id:attachment-0', null);
            assert.equal(seen.length, 1);
            assert(
              (await ssh.launches()).length > 0,
              'Real remote Pi never launched',
            );
          },
          120000,
        );
        assert.deepEqual(await savedPrompts(), seen);

        stage = 'cold remote history without replay';
        await withDriver(
          env,
          async (driver) => {
            await paragraph(driver);
            await driver.expect('id:composer', { value: '', focused: true });
            await driver.expect('id:attachment-0', null);
            await driver.expect('id:attachment-error', null);
            await driver.run('click role:button label:"Workspace overview"');
            await driver.expect('id:session-title', {
              label: 'Workspace overview',
            });
            await driver.expect('id:attachment-0', null);
            assert.equal(
              seen.length,
              1,
              'Reopen or context switch replayed turn',
            );
          },
          120000,
        );
        assert.deepEqual(await savedPrompts(), seen);
        assert.equal(seen.length, 1);
      });
    },
  );
}

try {
  await main();
  console.log(
    'ok remote files: native button, real Pi/SSH, exact staged bytes, durable turn, no replay',
  );
} catch {
  // Never disclose fixture paths, contents, environment, SSH output or raw errors.
  console.error(`Remote files canary failed: ${stage}`);
  process.exitCode = 1;
}
