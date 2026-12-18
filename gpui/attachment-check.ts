import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';

import { parseAttachmentReferences } from '../src/lib/attachment-references';

import { attachmentStatus, attachmentText } from './attachment-probe';
import { withDriver } from './driver';
import { withIsolatedPi } from './isolated-pi';
import { withLoopback } from './loopback';

// Run from gpui/, like ssh-check.ts. No model turn or normal Send is permitted.
let stage = 'setup';
let submissions = 0;

async function main(): Promise<void> {
  await withIsolatedPi(
    async () => {
      submissions++;
      throw new Error('Attachment fixture must not submit a model turn');
    },
    async (profile) => {
      await withLoopback(profile, async (ssh) => {
        const root = ssh.env.TAU_GPUI_TEST_ROOT;
        assert(root && isAbsolute(root), 'Missing isolated fixture');
        assert.equal(await realpath(root), root);
        assert.equal(root, profile.env.TAU_GPUI_TEST_ROOT);
        assert.equal(ssh.env.TAU_GPUI_LOOPBACK, '1');
        assert.equal(ssh.env.TAU_SSH_PATH, join(root, 'ssh/ssh'));
        assert.equal(
          await realpath(ssh.env.TAU_SSH_PATH!),
          ssh.env.TAU_SSH_PATH,
        );

        stage = 'new remote session';
        await withDriver(
          { ...ssh.env, TAU_GPUI_ATTACHMENT_PROBE: '1' },
          async ({ run, expect }) => {
            await expect('id:session-title', { label: 'New Session' });
            await expect('id:composer', { value: '', focused: true });

            stage = 'real helper discovery and transfer';
            await run('key f8');
            let result: { ok?: boolean; suffix?: string; phase?: string } = {};
            const deadline = performance.now() + 60000;
            let received = false;
            while (performance.now() < deadline) {
              const [composer] = await run('find id:composer');
              const value = composer?.value;
              if (value?.startsWith(attachmentStatus)) {
                result = JSON.parse(
                  value.slice(attachmentStatus.length),
                ) as typeof result;
                received = true;
                break;
              }
              await run('wait 24');
            }
            assert(
              received,
              'Timed out waiting for synthetic attachment result',
            );
            assert.equal(
              result.ok,
              true,
              `Attachment probe failed at ${result.phase ?? 'unknown phase'}`,
            );
            assert.equal(typeof result.suffix, 'string');
            assert(
              (await ssh.launches()).length >= 1,
              'Remote Pi never launched',
            );

            stage = 'disposable remote bytes';
            const references = parseAttachmentReferences(result.suffix!);
            assert(references && !references.text);
            assert.equal(references.files.length, 1);
            const paths = result
              .suffix!.slice('Attached files:\n'.length)
              .split('\n');
            assert.equal(paths.length, 1);
            const path = paths[0]!;
            const temporary = join(root, 'remote/tmp');
            assert.equal(await realpath(temporary), temporary);
            const rel = relative(temporary, path);
            assert(rel && !rel.startsWith('..') && !isAbsolute(rel));
            assert.equal(await realpath(path), path, 'Noncanonical attachment');
            const stat = await lstat(path);
            assert(stat.isFile() && !stat.isSymbolicLink());
            assert.equal(stat.mode & 0o777, 0o600);
            const bytes = Buffer.from(attachmentText, 'utf8');
            assert(bytes.length > 262144, 'Fixture must span multiple chunks');
            assert.equal(stat.size, bytes.length);
            const file = await open(
              path,
              constants.O_RDONLY | constants.O_NOFOLLOW,
            );
            try {
              assert.deepEqual(await file.readFile(), bytes);
            } finally {
              await file.close();
            }
            assert.equal(submissions, 0, 'Staging submitted a normal turn');
            await expect('id:session-title', { label: 'New Session' });
            await expect('id:retry', null);

            stage = 'one-shot fixture action';
            const [before] = await run('find id:composer');
            await run('key f8');
            await expect('id:composer', { value: before!.value });
            assert.equal(submissions, 0);
            stage = 'window cleanup';
          },
          90000,
        );
        assert.equal(submissions, 0);
      });
    },
  );
}

try {
  await main();
  console.log(
    'ok remote attachments: real helper, Unicode chunks, exact bytes, no model turn',
  );
} catch {
  // Never print backend errors, attachment paths, SSH output or environment.
  console.error(`Remote attachment canary failed: ${stage}`);
  process.exitCode = 1;
}
