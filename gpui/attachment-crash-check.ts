import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, sep } from 'node:path';

import type { Driver } from './driver';
import { withIsolatedPi } from './isolated-pi';

// Opt-in, serial: (cd gpui && bun --no-env-file attachment-crash-check.ts).
// Requires the already-built Kit 1.0.0 window, a display and real Pi 1.10.0.
// No Send, project execution, production profile or remote connection is used.
const workspace = 'Workspace overview';
const navigation = 'Navigation review';
const draft = 'Synthetic unsent attachment draft — café 東京 🙂';
const phantom = draft;
const background = 'Synthetic unsent background draft — Ω';
const bytes = Buffer.from(
  'Synthetic private bytes — café 東京 🙂\r\nSecond line.\n',
);
const filename = 'synthetic-crash.txt';
let stage = 'setup';
let submissions = 0;

function record(value: unknown): Record<string, unknown> {
  assert(value !== null && typeof value === 'object' && !Array.isArray(value));
  return value as Record<string, unknown>;
}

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

async function privateBytes(root: string, path: string): Promise<Buffer> {
  assert(inside(root, path), 'Fixture escaped disposable root');
  assert.equal(await realpath(path), path);
  const before = await lstat(path);
  assert(before.isFile() && !before.isSymbolicLink() && before.nlink === 1);
  assert.equal(before.uid, process.getuid!());
  if (
    path === join(root, 'workspace/tau/projects.json') ||
    (inside(join(root, 'workspace/sessions'), path) && path.endsWith('.jsonl'))
  ) {
    // Pi history and the shared registry inherit privacy from the isolated directory.
    assert.equal((await lstat(root)).mode & 0o077, 0);
  } else {
    assert.equal(before.mode & 0o777, 0o600);
  }
  assert(before.size <= 1024 * 1024, 'Unexpected fixture size');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const actual = await file.stat();
    assert.equal(actual.dev, before.dev);
    assert.equal(actual.ino, before.ino);
    const value = Buffer.alloc(1024 * 1024 + 1);
    let offset = 0;
    while (offset < value.length) {
      const result = await file.read(
        value,
        offset,
        value.length - offset,
        offset,
      );
      if (!result.bytesRead) break;
      offset += result.bytesRead;
    }
    assert.equal(offset, actual.size);
    assert(offset <= 1024 * 1024);
    return value.subarray(0, offset);
  } finally {
    await file.close();
  }
}

async function snapshot(
  root: string,
  name: string,
): Promise<Record<string, unknown> | undefined> {
  try {
    return record(
      JSON.parse(
        (await privateBytes(root, join(root, 'workspace/tau', name))).toString(
          'utf8',
        ),
      ),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

interface Child {
  pid: number;
  parent: number;
  command: string;
  args: string;
}

function children(pid?: number): Child[] {
  const output = execFileSync(
    '/bin/ps',
    [
      ...(pid === undefined ? ['-ax'] : ['-p', String(pid)]),
      '-o',
      'pid=',
      '-o',
      'ppid=',
      '-o',
      'comm=',
      '-o',
      'args=',
    ],
    { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] },
  );
  return output.split('\n').flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
    return match
      ? [
          {
            pid: Number(match[1]),
            parent: Number(match[2]),
            command: match[3]!,
            args: match[4]!,
          },
        ]
      : [];
  });
}

function isHost(child: Child, nativePid: number): boolean {
  return (
    child.parent === nativePid &&
    basename(child.command) === 'bun' &&
    /(?:^|\s)(?:\S*\/)?host\.ts(?:\s|$)/.test(child.args)
  );
}

function host(nativePid: number): number {
  const matches = children().filter((child) => isHost(child, nativePid));
  assert.equal(matches.length, 1, 'Expected one direct Bun host child');
  return matches[0]!.pid;
}

function crash(nativePid: number, victim: number): void {
  // Like recovery-check: immediately revalidate the direct child and executable.
  // Never accept an external PID, signal Pi, or signal a name-matched process.
  assert(Number.isSafeInteger(victim) && victim > 1);
  const matches = children(victim);
  assert(matches.length === 1 && isHost(matches[0]!, nativePid));
  process.kill(victim, 'SIGKILL');
}

function alive(pid: number): boolean {
  assert(Number.isSafeInteger(pid) && pid > 1);
  try {
    const state = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'stat='], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return state !== '' && !state.startsWith('Z');
  } catch {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
      throw new Error('Could not verify isolated child cleanup', {
        cause: error,
      });
    }
  }
}

async function select(driver: Driver, title: string): Promise<void> {
  await driver.expect(`role:button label:"${title}"`);
  await driver.run(`click role:button label:"${title}"`);
  await driver.expect('id:session-title', { label: title });
}

async function owner(driver: Driver): Promise<void> {
  await driver.expect('id:session-title', { label: phantom });
  await driver.expect('id:composer', { value: draft });
  await driver.expect('id:attachment-0');
  await driver.expect('id:attachment-1', null);
  await driver.expect('id:attachment-error', null);
  await driver.expect('id:attachment-restore-0', null);
  await driver.expect('id:attachment-discard-0', null);
  await driver.expect('id:review-queue', null);
  assert.equal(submissions, 0, 'An unsent draft reached the model');
}

async function preview(driver: Driver): Promise<void> {
  await driver.run('click id:attachment-0');
  await driver.expect('id:attachment-preview');
  await driver.run('key escape');
  await driver.expect('id:attachment-preview', null);
  await driver.expect('id:attachment-0', { focused: true });
  await owner(driver);
}

async function isolatedSwitch(driver: Driver): Promise<void> {
  await select(driver, navigation);
  await driver.expect('id:composer', { value: background });
  await driver.expect('id:attachment-0', null);
  await driver.expect('id:attachment-preview', null);
  await driver.expect('id:attachment-restore-0', null);
  await driver.expect('id:attachment-error', null);
  await select(driver, workspace);
  await driver.expect('id:composer', { value: '' });
  await driver.expect('id:attachment-0', null);
  await select(driver, phantom);
  await owner(driver);
}

// Read only committed, private snapshots. Pair native text with the file-store
// identity, not a regenerated controller key or a title shared by other phantoms.
async function committed(
  driver: Driver,
  root: string,
  project: string,
  previous?: string,
): Promise<string> {
  let identity = '';
  await driver.until(async () => {
    const native = await snapshot(root, 'gpui-drafts.json');
    const attachments = await snapshot(root, 'gpui-attachment-drafts-v1.json');
    if (!native || !attachments) return false;
    assert.equal(native.version, 1);
    assert.equal(attachments.version, 1);
    const directory = await lstat(join(root, 'workspace/tau'));
    assert.equal(
      attachments.scope,
      JSON.stringify([root, directory.dev, directory.ino]),
    );
    assert(Array.isArray(native.records) && Array.isArray(attachments.records));
    assert(Array.isArray(attachments.bytes));
    const records = attachments.records.map(record);
    const owners = records.filter(
      (item) => record(item.composer).draft === draft,
    );
    if (owners.length !== 1) return false;
    const saved = owners[0]!;
    const target = record(saved.identity);
    assert.equal(target.projectPath, project);
    assert.equal(target.workingDirectory, project);
    assert.equal(target.connectionString, '');
    assert.equal(target.phantom, true);
    assert.equal(target.sessionPath, '');
    assert.equal(typeof target.sessionId, 'string');
    const composer = record(saved.composer);
    assert.equal(composer.id, saved.id);
    assert(!composer.uncertain && saved.send === undefined);
    assert(Array.isArray(saved.reviews) && saved.reviews.length === 0);
    assert(Array.isArray(composer.files));
    if (composer.files.length !== 1) return false;
    const file = record(composer.files[0]);
    assert.equal(file.name, filename);
    assert.equal(file.size, bytes.length);
    assert.equal(typeof file.id, 'string');
    assert.equal(typeof file.blobKey, 'string');
    assert.equal(file.error, undefined);
    // Count every composer/review/send, so duplicate recovered copies fail too.
    let copies = 0;
    for (const item of records) {
      assert(Array.isArray(item.reviews));
      for (const value of [
        item.composer,
        ...item.reviews,
        ...(item.send ? [item.send] : []),
      ]) {
        const stored = record(value);
        assert(Array.isArray(stored.files));
        copies += stored.files.length;
      }
    }
    assert.equal(copies, 1, 'Duplicate or leaked attachment checkpoint');
    const blobs = attachments.bytes.filter((value) => {
      assert(Array.isArray(value));
      return value[0] === file.blobKey;
    });
    assert.equal(blobs.length, 1);
    const blob = blobs[0];
    assert(Array.isArray(blob) && typeof blob[1] === 'string');
    assert.deepEqual(Buffer.from(blob[1], 'base64'), bytes);
    assert.equal(Buffer.from(blob[1], 'base64').toString('base64'), blob[1]);
    const journal = native.records.map(record);
    const matching = journal.filter(
      (item) => item.project === project && item.session === target.sessionId,
    );
    if (matching.length !== 1 || matching[0]!.draft !== draft) return false;
    const text = matching[0]!;
    assert.equal(text.phantom, true);
    assert.equal(text.path, '');
    assert(Array.isArray(text.failed) && text.failed.length === 0);
    assert(Array.isArray(text.uncertain) && text.uncertain.length === 0);
    if (!journal.some((item) => item.draft === background)) return false;
    // Blob storage keys may rotate when hydration creates a new Blob. The
    // durable owner, session and attachment IDs must not; bytes are checked above.
    identity = JSON.stringify([saved.id, target.sessionId, file.id]);
    if (previous !== undefined) assert.equal(identity, previous);
    return true;
  }, 'matching committed phantom text and exact private attachment bytes');
  return identity;
}

async function main(): Promise<void> {
  // Driver performs Cargo metadata discovery, never a build; defer for the
  // content-free failure handler even when its prerequisites are unavailable.
  const { withDriver } = await import('./driver');
  await withIsolatedPi(
    async () => {
      submissions++;
      throw new Error(
        'Unsent attachment canary must never request a model turn',
      );
    },
    async ({ env, launches }) => {
      const root = env.TAU_GPUI_TEST_ROOT;
      assert(root && isAbsolute(root) && (await realpath(root)) === root);
      assert.equal(env.TAU_GPUI_RUNTIME, 'isolated');
      assert.equal(process.platform, 'linux');
      stage = 'discover private seeded project';
      await withDriver(env, async (driver) => {
        await driver.expect('id:session-title', { label: workspace });
        await driver.expect('id:composer', { value: '', focused: true });
      });
      const registry = await snapshot(root, 'projects.json');
      assert(registry && Array.isArray(registry.projects));
      const project = registry.projects
        .map(record)
        .find((item) => item.path === registry.activeProjectPath);
      assert(project && typeof project.path === 'string' && !project.remote);
      const projectPath = project.path;
      assert(inside(join(root, 'workspace/tau/projects'), projectPath));
      assert.equal(await realpath(projectPath), projectPath);
      const directory = join(
        projectPath,
        `attachment-crash-${crypto.randomUUID()}`,
      );
      await mkdir(directory, { mode: 0o700 });
      const source = join(directory, filename);
      await writeFile(source, bytes, { mode: 0o600, flag: 'wx' });
      const resumed = { ...env, TAU_GPUI_RESUME: '1' };
      const picked = {
        ...resumed,
        TAU_GPUI_PICK_FILES: JSON.stringify([source]),
      };
      let checkpoint = '';
      stage = 'new phantom with unsent text and file';
      await withDriver(
        picked,
        async (driver) => {
          await driver.expect('id:session-title', { label: workspace });
          await driver.run('key secondary-n');
          await driver.expect('id:session-title', { label: 'New Session' });
          await driver.expect('id:composer', { value: '', focused: true });
          await driver.run(`type ${draft}`);
          await driver.expect('id:attach-files', { disabled: null });
          await driver.run('click id:attach-files');
          await owner(driver);
          await select(driver, navigation);
          await driver.expect('id:composer', { value: '' });
          await driver.run('click id:composer');
          await driver.run(`type ${background}`);
          await select(driver, phantom);
          await owner(driver);
          await preview(driver);
          await isolatedSwitch(driver);
          checkpoint = await committed(driver, root, projectPath);
          // Recovery must use captured bytes, never reread the selected filename.
          await writeFile(source, 'Synthetic changed source', { mode: 0o600 });

          for (let failure = 0; failure < 2; failure++) {
            stage =
              failure === 0
                ? 'first host crash and Restart'
                : 'second host crash and keyboard Restart';
            await owner(driver);
            await committed(driver, root, projectPath, checkpoint);
            const victim = host(driver.pid);
            const oldPi = (await launches()).map((launch) => launch.pid);
            assert(oldPi.length > 0, 'No real Pi runtime launched');
            crash(driver.pid, victim);
            await driver.expect('id:feedback-dialog', {
              label: 'Session Host Stopped',
            });
            await driver.expect('id:restart-host', { disabled: null });
            await driver.run(
              failure === 0 ? 'click id:restart-host' : 'key enter',
            );
            await driver.expect('id:feedback-dialog', null);
            await select(driver, phantom);
            assert.notEqual(host(driver.pid), victim);
            await driver.until(
              async () => [victim, ...oldPi].every((pid) => !alive(pid)),
              'stopped host and Pi children exited',
            );
            await owner(driver);
            await preview(driver);
            await isolatedSwitch(driver);
            await committed(driver, root, projectPath, checkpoint);
          }
        },
        120000,
      );

      stage = 'cold resume preserves one private copy without replay';
      await withDriver(
        resumed,
        async (driver) => {
          await driver.expect('id:session-title');
          await select(driver, phantom);
          await owner(driver);
          await preview(driver);
          await isolatedSwitch(driver);
          await committed(driver, root, projectPath, checkpoint);
        },
        60000,
      );

      stage = 'durable Pi history contains no drafts or attachment replay';
      assert.equal(submissions, 0);
      const histories = new Set(
        (await launches()).flatMap(({ session }) => (session ? [session] : [])),
      );
      assert(histories.size > 0, 'No genuine saved Pi history inspected');
      for (const path of histories) {
        const history = (await privateBytes(root, path))
          .toString('utf8')
          .trim();
        for (const line of history.split('\n')) {
          const entry = record(JSON.parse(line));
          if (entry.type !== 'message') continue;
          const message = record(entry.message);
          if (message.role !== 'user') continue;
          const content = JSON.stringify(message.content);
          assert(typeof content === 'string');
          assert(!content.includes(draft) && !content.includes(background));
          assert(
            !content.includes(filename) && !content.includes('Attached files:'),
          );
        }
      }
      assert.equal(submissions, 0);
    },
  );
}

try {
  await main();
  console.log(
    'ok attachment crash: phantom drafts, two Restarts, cold resume, exact bytes, isolation and no replay',
  );
} catch {
  // Never emit paths, process arguments, payloads, environment or raw errors.
  console.error(`Attachment crash canary failed: ${stage}`);
  process.exitCode = 1;
}
