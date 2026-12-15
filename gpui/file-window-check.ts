import assert from 'node:assert/strict';
import { link, lstat, realpath, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';

import { withDriver } from './driver';
import { withIsolatedPi } from './isolated-pi';

// Opt-in from gpui/, using an already-built binary and an installed genuine Pi.
// The shared launcher owns a private profile and a loopback-only synthetic model.
const prompt = 'Show the synthetic inspection references';
const source = 'Synthetic static file.';
const draft = 'Keep this inspection draft';
const refs =
  '[Inspect Text](inspection.txt) [Inspect PNG](inspection.png) [Inspect Missing](inspection-missing.txt) [Inspect Alias](inspection-alias.txt) [Inspect Hardlink](inspection-hard.txt) [Inspect Unsupported](inspection.pdf) [Blocked](.env) [Web](https://example.test/blocked)';
let stage = 'launch';
let submissions = 0;

function png(): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    let crc = 0xffffffff;
    for (const byte of body) {
      crc ^= byte;
      for (let i = 0; i < 8; i++)
        crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    const checksum = Buffer.alloc(4);
    checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([length, body, checksum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.from([0, 255, 0, 128, 255]))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

async function main(): Promise<void> {
  assert.equal(
    process.platform,
    'linux',
    'Descriptor-safe viewer currently supports Linux',
  );
  await withIsolatedPi(
    async (text, write) => {
      assert.equal(text, prompt);
      assert.equal(++submissions, 1);
      write(refs);
    },
    async ({ env }) => {
      await withDriver(
        env,
        async ({ run, expect, until }) => {
          await expect('id:session-title', { label: 'Workspace overview' });
          await expect('id:composer', { focused: true });
          const root = env.TAU_GPUI_TEST_ROOT!;
          assert.equal(await realpath(root), root);
          const rootStat = await lstat(root);
          assert(rootStat.isDirectory() && (rootStat.mode & 0o077) === 0);
          assert.equal(rootStat.uid, process.getuid!());
          const project = join(root, 'workspace', 'tau', 'projects', 'atlas');
          assert.equal(await realpath(project), project);
          const save = (name: string, bytes: string | Buffer): Promise<void> =>
            writeFile(join(project, name), bytes, { flag: 'wx', mode: 0o600 });
          await save('inspection.txt', source);
          await save('inspection.png', png());
          await save('inspection.pdf', 'Synthetic unsupported document');
          await symlink(
            join(project, 'inspection.txt'),
            join(project, 'inspection-alias.txt'),
          );
          await save('inspection-hard-source.txt', 'Synthetic hardlink');
          await link(
            join(project, 'inspection-hard-source.txt'),
            join(project, 'inspection-hard.txt'),
          );
          stage = 'real Pi assistant references';
          await run(`type ${JSON.stringify(prompt)}`);
          await run('key enter');
          const button = (label: string): string =>
            `role:button label:${JSON.stringify(label)}`;
          const textLink = button('Inspect Text');
          await expect(textLink);
          await expect('id:stop', null);
          await expect('id:untrusted-project role:status');
          await expect(button('Blocked'), null);
          await expect(button('Web'), null);
          await run('click id:composer');
          await run(`type ${JSON.stringify(draft)}`);
          // Seed another clipboard value so a missed native selection copy cannot pass.
          await run('key secondary-a secondary-c right');
          stage = 'text selection and modal keyboard';
          await run(`click ${textLink}`);
          await expect('id:files-dialog');
          await expect('id:file-close', { focused: true });
          await expect('id:file-retry', null);
          for (const key of ['secondary-k', 'secondary-n', 'secondary-enter']) {
            await run(`key ${key}`);
            await expect('id:files-dialog');
            await expect('id:palette', null);
            await expect('id:composer', { value: draft });
          }
          await run('key tab');
          await expect('id:file-close', { focused: true });
          await run('key shift-tab');
          await expect('id:file-close', { focused: true });
          // Native SelectableText receives mouse selection and copy, not app shortcuts.
          const [body] = await run('find id:file-preview-content');
          assert(body);
          await run(
            `drag ${body.bounds.x + 41} ${body.bounds.y + 25} ${body.bounds.x + 550} ${body.bounds.y + 25} steps=8`,
          );
          await run('key secondary-c');
          await run('key escape');
          await expect('id:files-dialog', null);
          await expect(textLink, { focused: true });
          await run('click id:composer');
          await run('key secondary-a secondary-v');
          await expect('id:composer', { value: source, focused: true });
          await run('key secondary-a');
          await run(`type ${JSON.stringify(draft)}`);
          await run(`click ${textLink}`);
          await expect('id:files-dialog');
          await run('key escape');
          await expect(textLink, { focused: true });
          await run('key enter');
          await expect('id:files-dialog');
          await run('click id:file-close');
          await expect('id:files-dialog', null);
          await expect(textLink, { focused: true });
          stage = 'static PNG';
          await run(`click ${button('Inspect PNG')}`);
          await expect('id:file-preview-image', { label: 'inspection.png' });
          await run('key escape');
          await expect('id:files-dialog', null);
          await expect(button('Inspect PNG'), { focused: true });
          stage = 'local errors and explicit retry';
          for (const label of [
            'Inspect Alias',
            'Inspect Hardlink',
            'Inspect Missing',
          ]) {
            await run(`click ${button(label)}`);
            await expect('id:file-retry');
            await expect('id:file-preview-status role:alert');
            if (label === 'Inspect Missing') {
              await save('inspection-missing.txt', 'Synthetic retry succeeds');
              await run('key shift-tab');
              await expect('id:file-retry', { focused: true });
              await run('key enter');
              await expect('id:file-retry', null);
              await expect('id:file-close', { focused: true });
              await expect('id:file-preview-status role:alert', null);
            }
            await run('key escape');
            await expect('id:files-dialog', null);
            await expect(button(label), { focused: true });
          }
          await run(`click ${button('Inspect Unsupported')}`);
          await expect('id:files-dialog');
          await expect('id:file-retry', null);
          await run('key escape');
          await expect('id:files-dialog', null);
          await expect('id:composer', { value: draft });
          await expect('id:untrusted-project role:status');
          await until(
            async () => submissions === 1,
            'only the explicit synthetic prompt was submitted',
          );
        },
        90000,
      );
      assert.equal(submissions, 1);
    },
  );
}

try {
  await main();
  console.log(
    'ok file viewer: genuine isolated Pi links, keyboard, focus, copy, PNG, errors and no trust escalation',
  );
} catch {
  console.error(`File viewer window check failed: ${stage}`);
  process.exitCode = 1;
}
