import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';

import { withIsolatedPi } from './isolated-pi';

// Opt-in, serial, Linux: (cd gpui && bun --no-env-file quit-failure-check.ts).
// Uses an already-built Kit window and the disposable real-Pi fixture only.
const draft = 'Synthetic settled draft retained when final saving fails';
const unsafeMessage =
  'Tau couldn’t confirm shutdown or save the latest drafts. Reopen Tau and check your session history before sending again.';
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

async function privateDirectory(path: string): Promise<void> {
  assert.equal(await realpath(path), path);
  const stat = await lstat(path);
  assert(stat.isDirectory() && !stat.isSymbolicLink());
  assert.equal(stat.uid, process.getuid!());
  assert.equal(stat.mode & 0o777, 0o700);
}

async function absent(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw error;
  }
}

async function checkpoint(path: string): Promise<Buffer | undefined> {
  if (await absent(path)) return undefined;
  assert.equal(await realpath(path), path);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    assert(stat.isFile() && stat.nlink === 1);
    assert.equal(stat.uid, process.getuid!());
    assert.equal(stat.mode & 0o777, 0o600);
    const limit = 8 * 1024 * 1024;
    assert(stat.size <= limit);
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(
        bytes,
        length,
        bytes.length - length,
        length,
      );
      if (!bytesRead) break;
      length += bytesRead;
    }
    assert(length <= limit && length === stat.size);
    return bytes.subarray(0, length);
  } finally {
    await file.close();
  }
}

async function main(): Promise<void> {
  assert.equal(process.platform, 'linux');
  // Keep prerequisite discovery inside the content-free failure handler.
  const { withDriver } = await import('./driver');
  await withIsolatedPi(
    async () => {
      submissions++;
      throw new Error('An unsent persistence fixture reached the model');
    },
    async ({ env, launches }) => {
      assert.equal(env.TAU_GPUI_RUNTIME, 'isolated');
      const root = env.TAU_GPUI_TEST_ROOT;
      assert(root && isAbsolute(root));
      await privateDirectory(root);
      const directory = join(root, 'workspace/tau');
      const path = join(directory, 'gpui-drafts.json');
      const blocked = join(directory, 'gpui-drafts.json.tmp');
      let previous: Buffer | undefined;
      let launchCount = 0;
      await withDriver(
        env,
        async (driver) => {
          stage = 'settle a private draft on a genuine saved session';
          await driver.expect('id:session-title', {
            label: 'Workspace overview',
          });
          await driver.expect('id:composer', { value: '', focused: true });
          await driver.run(`type ${JSON.stringify(draft)}`);
          await driver.expect('id:composer', { value: draft });
          await driver.expect('id:send', { disabled: null });
          await privateDirectory(directory);
          let stableSince = performance.now();
          await driver.until(async () => {
            const bytes = await checkpoint(path);
            if (!bytes) return false;
            const stored = record(JSON.parse(bytes.toString('utf8')));
            assert.equal(stored.version, 1);
            assert(Array.isArray(stored.records));
            const owners = stored.records
              .map(record)
              .filter((item) => item.draft === draft);
            if (owners.length !== 1) return false;
            const owner = owners[0]!;
            assert.equal(owner.phantom, false);
            assert.equal(owner.active, true);
            assert(
              typeof owner.project === 'string' && inside(root, owner.project),
            );
            assert(typeof owner.path === 'string' && inside(root, owner.path));
            assert(typeof owner.session === 'string' && owner.session !== '');
            assert.deepEqual(owner.failed, []);
            assert.deepEqual(owner.uncertain, []);
            const children = await launches();
            if (!children.some((child) => child.session === owner.path))
              return false;
            if (!previous?.equals(bytes) || !(await absent(blocked))) {
              previous = bytes;
              stableSince = performance.now();
              return false;
            }
            launchCount = children.length;
            return performance.now() - stableSince >= 750;
          }, 'acknowledged saved-session draft with no leading journal writer');
          assert(previous && launchCount > 0);

          stage = 'block only the fixture final journal write';
          await mkdir(blocked, { mode: 0o700 });
          await privateDirectory(blocked);
          assert.deepEqual(await checkpoint(path), previous);
          await driver.expect('id:feedback-dialog', null);

          stage = 'real quit stays open and reports unsafe persistence';
          await driver.run('key secondary-q');
          await driver.expect('id:feedback-dialog', {
            label: 'Session Host Stopped',
          });
          await driver.expect('id:feedback-message', { label: unsafeMessage });
          await driver.expect('id:restart-host', null);
          await driver.expect('id:quit-confirmation', null);
          // A second observation proves this is a stable failure, not Closing Tau.
          await driver.run('wait 250');
          await driver.expect('id:feedback-message', { label: unsafeMessage });
          await driver.expect('id:restart-host', null);
          assert.deepEqual(await checkpoint(path), previous);
          await driver.run('key secondary-q');
          await driver.expect('id:quit-cancel', { focused: true });
          await driver.expect('id:quit-confirm', { label: 'Quit Anyway' });
          await driver.run('key escape');
          await driver.expect('id:quit-confirmation', null);
          await driver.expect('id:feedback-message', { label: unsafeMessage });
          assert.equal(submissions, 0, 'Quit submitted an unsent draft');
          assert.equal(
            (await launches()).length,
            launchCount,
            'Quit replayed a runtime',
          );
          stage = 'reopen unsafe quit after Escape';
          await driver.run('key secondary-q');
          await driver.expect('id:quit-confirmation', { label: 'Quit Tau?' });
          await driver.expect('id:quit-cancel', { focused: true });
          await driver.expect('id:quit-confirm', { label: 'Quit Anyway' });
          assert.deepEqual(await checkpoint(path), previous);
          stage =
            'explicit Quit Anyway and bounded successful process-group exit';
          // The isolated exit mode focuses and activates this confirmation,
          // then checks clean exit and no survivors under the existing watchdog.
        },
        45000,
        'quit-anyway',
      );
      stage = 'committed bytes survive explicit quit without replay';
      assert.deepEqual(await checkpoint(path), previous);
      await privateDirectory(blocked);
      assert.equal(submissions, 0);
      assert.equal((await launches()).length, launchCount);
      // Leave the obstruction intact; withIsolatedPi owns disposal of this root.
    },
  );
}

try {
  await main();
  console.log(
    'ok quit failure: unsafe save, Escape, explicit confirmation, clean exit, unchanged bytes and no replay',
  );
} catch {
  // Never print raw errors, child logs, environment, fixture paths or payloads.
  console.error(`Quit failure canary failed: ${stage}`);
  process.exitCode = 1;
}
