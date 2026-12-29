import assert from 'node:assert/strict';
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
  writeFile as write,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';

import { computed, reactive, shallowRef } from '@vue/reactivity';

import type useTau from '../src/composables/useTau';
import {
  installNativeTransport,
  type NativeTransport,
} from '../src/lib/native-transport';

import {
  createFiles,
  decodePreviewPng,
  fileLinks,
  previewPath,
  readFileSnapshot,
} from './files';

type Tau = ReturnType<typeof useTau>;
function checksum(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let n = 0; n < 8; n++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type: string, bytes: Buffer): Buffer {
  const length = Buffer.alloc(4),
    crc = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  const body = Buffer.concat([Buffer.from(type), bytes]);
  crc.writeUInt32BE(checksum(body));
  return Buffer.concat([length, body, crc]);
}
function png(
  width = 1,
  height = 1,
  raw = Buffer.from([0, 255, 0, 128, 128]),
  depth = 8,
): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = depth;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function writeFile(path: string, data: string | Buffer): Promise<void> {
  return write(path, data, { mode: 0o600 });
}

async function main(): Promise<void> {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'tau-files-synthetic-')),
  );
  const project = join(root, 'workspace/tau/projects/example');
  const outside = join(root, 'outside.txt');
  const previousRoot = process.env.TAU_GPUI_TEST_ROOT;
  const previousRuntime = process.env.TAU_GPUI_RUNTIME;
  try {
    await mkdir(join(project, 'src'), { recursive: true, mode: 0o700 });
    await writeFile(join(project, 'src/demo.ts'), 'const synthetic = true;\n');
    await writeFile(outside, 'synthetic outside');
    for (const invalid of [
      '../outside.txt',
      'src/../src/demo.ts',
      'https://example.test/x',
      'file:///etc/passwd',
      '//etc/passwd',
      '/etc/passwd',
      'src/%2e%2e/private',
      'src\\private',
      'src/demo.ts#L1',
      '.env',
      '.env.local',
      '.envrc',
      '.pi/agent/auth.json',
      'id_dsa',
      '.ssh/id_ed25519',
      'src/credentials.json',
      'src/private.key',
    ])
      assert.equal(previewPath(project, invalid), undefined);
    assert.equal(
      previewPath(project, '.gitignore'),
      join(project, '.gitignore'),
    );
    assert.equal(
      previewPath(project, './src/demo.ts'),
      join(project, 'src/demo.ts'),
    );
    assert.equal(
      previewPath(project, join(project, 'src/demo.ts')),
      join(project, 'src/demo.ts'),
    );
    const snapshot = await readFileSnapshot(
      root,
      project,
      join(project, 'src/demo.ts'),
      8,
    );
    assert.equal(snapshot.bytes.toString(), 'const sy');
    assert(snapshot.truncated);
    await symlink(outside, join(project, 'alias.txt'));
    await symlink(join(project, 'src'), join(project, 'alias-dir'));
    await link(outside, join(project, 'hard.txt'));
    for (const invalid of [
      'alias.txt',
      'alias-dir/demo.ts',
      'hard.txt',
      'src',
      'missing.txt',
    ])
      await assert.rejects(
        readFileSnapshot(root, project, join(project, invalid), 512),
      );
    await assert.rejects(
      readFileSnapshot(root, join(project, '..', '..'), outside, 512),
    );
    await writeFile(join(project, 'mutating.txt'), 'before');
    await assert.rejects(
      readFileSnapshot(
        root,
        project,
        join(project, 'mutating.txt'),
        512,
        undefined,
        async () => {
          await writeFile(join(project, 'mutating.txt'), 'after-longer');
        },
      ),
    );
    await writeFile(join(project, 'link-race.txt'), 'synthetic');
    await assert.rejects(
      readFileSnapshot(
        root,
        project,
        join(project, 'link-race.txt'),
        512,
        undefined,
        async () => {
          await link(
            join(project, 'link-race.txt'),
            join(project, 'new-hardlink.txt'),
          );
        },
      ),
    );
    await mkdir(join(project, 'unsafe'));
    await writeFile(join(project, 'unsafe/file.txt'), 'synthetic');
    await chmod(join(project, 'unsafe'), 0o777);
    await assert.rejects(
      readFileSnapshot(root, project, join(project, 'unsafe/file.txt'), 512),
    );
    await chmod(join(project, 'unsafe'), 0o755);
    await assert.rejects(
      readFileSnapshot(root, project, join(project, 'a'.repeat(4096)), 512),
    );
    const cancelled = new AbortController();
    cancelled.abort();
    await assert.rejects(
      readFileSnapshot(
        root,
        project,
        join(project, 'src/demo.ts'),
        512,
        cancelled.signal,
      ),
    );

    const image = decodePreviewPng(png());
    assert.deepEqual(image, { image: 'ff008080', width: 1, height: 1 });
    assert.equal(decodePreviewPng(png(2049)), undefined);
    assert.equal(
      decodePreviewPng(png(1, 1, Buffer.alloc(1024 * 1024))),
      undefined,
    );
    assert.equal(
      decodePreviewPng(png(1, 1, Buffer.from([5, 0, 0, 0, 0]))),
      undefined,
    );
    assert.equal(
      decodePreviewPng(png(1, 1, Buffer.from([0, 0, 0, 0, 0]), 16)),
      undefined,
    );
    const corrupt = png();
    corrupt[corrupt.length - 1] = corrupt[corrupt.length - 1]! ^ 1;
    assert.equal(decodePreviewPng(corrupt), undefined);
    assert.equal(
      decodePreviewPng(
        Buffer.from('<svg><image href="https://example.test"/></svg>'),
      ),
      undefined,
    );
    await writeFile(join(project, 'pixel.png'), png());
    await writeFile(
      join(project, 'large.txt'),
      Buffer.alloc(512 * 1024 + 1, 65),
    );
    await writeFile(join(project, 'invalid.txt'), Buffer.from([0xff]));
    await writeFile(
      join(project, 'opaque.pdf'),
      Buffer.from('synthetic unsupported'),
    );
    process.env.TAU_GPUI_TEST_ROOT = root;
    process.env.TAU_GPUI_RUNTIME = 'isolated';
    const controller = reactive({
      key: 'local',
      projectPath: project,
      generation: 1,
      sessionId: 'synthetic',
      sessionPath: '/synthetic/session',
      ready: true,
      projectTrust: {
        generation: 1,
        report: {
          generation: 1,
          trusted: true,
          cwd: project,
          sessionId: 'synthetic',
          sessionFile: '/synthetic/session',
        },
      },
    });
    const selected = shallowRef({
      path: project,
      workingDirectory: project,
      connectionString: '',
    });
    const messages = shallowRef([
      {
        kind: 'assistant',
        text: '[Demo](src/demo.ts) [Pixel](pixel.png) [Large](large.txt) [Invalid](invalid.txt) [Unsupported](opaque.pdf) [Missing](missing.txt)',
      },
    ]);
    const tau = {
      activeController: computed(() => controller),
      activeProject: selected,
      messages,
    } as unknown as Tau;
    const target = JSON.stringify([
      controller.key,
      controller.generation,
      controller.sessionId,
    ]);
    assert.equal(
      fileLinks(
        tau,
        '[Web](https://example.test/x) ![Image](pixel.png) [Secret](.env)',
      ).length,
      0,
    );
    assert.equal(
      fileLinks(tau, '```md\n[Example](src/demo.ts)\n```').length,
      0,
    );
    assert.equal(
      fileLinks(tau, '[Demo](src/demo.ts) [Again](src/demo.ts)').length,
      1,
    );
    const disabled = createFiles(tau, false);
    assert.equal(disabled.view.value.enabled, false);
    disabled.dispose();
    const files = createFiles(tau, true);
    // A function boundary prevents assert's narrowing from surviving async mutations.
    const currentPreview = (): ReturnType<
      typeof createFiles
    >['view']['value']['preview'] => files.view.value.preview;
    assert(files.view.value.enabled);
    const open = (path: string, actionTarget = target): Promise<void> =>
      files.dispatch({
        type: 'files',
        target: actionTarget,
        path,
        token: '',
        verb: 'open',
      });
    const close = async (): Promise<void> => {
      const preview = currentPreview();
      assert(preview);
      await files.dispatch({
        type: 'files',
        target,
        path: preview.path,
        token: preview.token,
        verb: 'close',
      });
      assert.equal(currentPreview(), null);
    };
    await open('src/demo.ts', 'stale');
    assert.equal(currentPreview(), null);
    await open('outside.txt');
    assert.equal(currentPreview(), null);
    await open('src/demo.ts');
    assert.equal(currentPreview()?.status, 'text');
    assert.equal(currentPreview()?.text, 'const synthetic = true;\n');
    await files.dispatch({
      type: 'files',
      target,
      path: join(project, 'src/demo.ts'),
      token: 'stale',
      verb: 'close',
    });
    assert(currentPreview());
    await close();
    await open('pixel.png');
    assert.equal(currentPreview()?.image, 'ff008080');
    await close();
    await open('large.txt');
    assert.equal(currentPreview()?.truncated, true);
    assert.equal(currentPreview()?.text.length, 512 * 1024);
    await close();
    await open('invalid.txt');
    assert.equal(currentPreview()?.status, 'error');
    await close();
    await open('opaque.pdf');
    assert.equal(currentPreview()?.status, 'unsupported');
    await close();
    await open('missing.txt');
    assert.equal(currentPreview()?.status, 'error');
    const missing = currentPreview()!;
    await writeFile(join(project, 'missing.txt'), 'synthetic retry');
    await files.dispatch({
      type: 'files',
      target,
      path: missing.path,
      token: missing.token,
      verb: 'retry',
    });
    assert.equal(currentPreview()?.text, 'synthetic retry');
    await close();
    const pendingTrust = open('src/demo.ts');
    controller.projectTrust.report.trusted = false;
    await pendingTrust;
    assert.equal(currentPreview()?.status, 'text');
    assert.equal(files.view.value.enabled, true);
    await close();
    controller.projectTrust.report.trusted = true;
    const pending = open('src/demo.ts');
    controller.generation++;
    await pending;
    assert.equal(currentPreview(), null);
    controller.projectTrust.report.trusted = false;
    assert.equal(files.view.value.enabled, true);
    assert.equal(fileLinks(tau, '[Demo](src/demo.ts)').length, 1);
    selected.value = {
      ...selected.value,
      workingDirectory: join(root, 'workspace/tau/projects/other'),
    };
    assert.equal(files.view.value.enabled, false);
    selected.value = {
      ...selected.value,
      workingDirectory: project,
      connectionString: 'synthetic-remote',
    };
    assert.equal(files.view.value.enabled, false);
    assert.equal(fileLinks(tau, '[Demo](src/demo.ts)').length, 0);
    files.dispose();
    assert.equal(files.view.value.enabled, false);
    // Renamed ancestors cannot redirect a later read through a symlink.
    await assert.rejects(
      readFileSnapshot(
        root,
        project,
        join(project, 'src/demo.ts'),
        512,
        undefined,
        async () => {
          await rename(join(project, 'src'), join(project, 'original'));
          await symlink(join(project, 'original'), join(project, 'src'));
        },
      ),
    );
    await assert.rejects(
      readFileSnapshot(root, project, join(project, 'src/demo.ts'), 512),
    );
  } finally {
    if (previousRoot === undefined) delete process.env.TAU_GPUI_TEST_ROOT;
    else process.env.TAU_GPUI_TEST_ROOT = previousRoot;
    if (previousRuntime === undefined) delete process.env.TAU_GPUI_RUNTIME;
    else process.env.TAU_GPUI_RUNTIME = previousRuntime;
    await rm(root, { recursive: true, force: true });
  }
}
async function nativeChecks(): Promise<void> {
  const previous = process.env.TAU_GPUI_RUNTIME;
  process.env.TAU_GPUI_RUNTIME = 'app';
  const project = '/Users/example/Project with spaces';
  const controller = reactive({
    key: 'local',
    projectPath: project,
    generation: 1,
    sessionId: 'session',
    disposed: false,
  });
  const selected = shallowRef({
    path: project,
    workingDirectory: project,
    connectionString: '',
  });
  const messages = shallowRef([
    {
      kind: 'assistant',
      text: '[Text](file.txt) [PNG](pixel.png) [PDF](opaque.pdf) [Secret](.env) [Missing](missing.txt)',
    },
  ]);
  const tau = {
    activeController: computed(() => controller),
    activeProject: selected,
    messages,
  } as unknown as Tau;
  let calls = 0;
  let reply: (path: string) => Promise<unknown> = async () => ({
    bytes: Buffer.from('native text').toString('base64'),
    truncated: false,
  });
  installNativeTransport({
    invoke: async <T>(
      command: string,
      value?: Parameters<NativeTransport['invoke']>[1],
    ): Promise<T> => {
      const args = value as Record<string, unknown> | undefined;
      assert.equal(command, 'gpui_file_preview');
      assert.equal(args?.project, project);
      assert.equal(typeof args?.path, 'string');
      assert([512 * 1024, 4 * 1024 * 1024].includes(args?.limit as number));
      calls++;
      return (await reply(args!.path as string)) as T;
    },
    listen: (): (() => void) => (): void => {},
  });
  const files = createFiles(tau, true);
  const preview = (): ReturnType<
    typeof createFiles
  >['view']['value']['preview'] => files.view.value.preview;
  const target = (): string =>
    JSON.stringify([
      controller.key,
      controller.generation,
      controller.sessionId,
    ]);
  const open = (path: string, owner = target()): Promise<void> =>
    files.dispatch({
      type: 'files',
      verb: 'open',
      target: owner,
      path,
      token: '',
    });
  const close = async (): Promise<void> => {
    const current = preview()!;
    await files.dispatch({
      type: 'files',
      verb: 'close',
      target: target(),
      path: current.path,
      token: current.token,
    });
    assert.equal(preview(), null);
  };
  try {
    assert(files.view.value.enabled);
    assert.equal(fileLinks(tau, messages.value[0]!.text).length, 4);
    assert.equal(calls, 0); // Projection alone never reads model-authored references.
    for (const path of [
      'unmentioned.txt',
      '.env',
      '../outside.txt',
      '/etc/passwd',
    ])
      await open(path);
    await open('file.txt', 'stale');
    assert.equal(calls, 0);
    await open(fileLinks(tau, messages.value[0]!.text)[0]!.path);
    assert.equal(preview()?.status, 'text');
    assert.equal(preview()?.text, 'native text');
    assert.equal(calls, 1);
    await close();
    reply = async (): Promise<unknown> => ({
      bytes: png().toString('base64'),
      truncated: false,
    });
    await open('pixel.png');
    assert.equal(preview()?.image, 'ff008080');
    await close();
    const beforeUnsupported = calls;
    await open('opaque.pdf');
    assert.equal(preview()?.status, 'unsupported');
    assert.equal(calls, beforeUnsupported);
    await close();
    for (const invalid of [
      null,
      { bytes: '!!!!', truncated: false },
      { bytes: 'Zg==', truncated: 'false' },
      { bytes: 'Zg=', truncated: false },
      { bytes: 'Zh==', truncated: false },
      {
        bytes: Buffer.alloc(512 * 1024 + 1).toString('base64'),
        truncated: false,
      },
    ]) {
      reply = async (): Promise<unknown> => invalid;
      await open('file.txt');
      assert.equal(preview()?.status, 'error');
      await close();
    }
    reply = async (): Promise<unknown> => ({
      bytes: Buffer.alloc(512 * 1024, 65).toString('base64'),
      truncated: true,
    });
    await open('file.txt');
    assert.equal(preview()?.text.length, 512 * 1024);
    assert.equal(preview()?.truncated, true);
    await close();
    reply = async (): Promise<unknown> => {
      throw new Error('private backend details');
    };
    await open('missing.txt');
    assert.equal(preview()?.status, 'error');
    assert(!preview()?.error.includes('private'));
    const failed = preview()!;
    reply = async (): Promise<unknown> => ({
      bytes: Buffer.from('retried').toString('base64'),
      truncated: false,
    });
    await files.dispatch({
      type: 'files',
      verb: 'retry',
      target: target(),
      path: failed.path,
      token: failed.token,
    });
    assert.equal(preview()?.text, 'retried');
    await close();
    let finish!: (value: unknown) => void;
    reply = (): Promise<unknown> =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const pending = open('file.txt');
    assert.equal(preview()?.status, 'loading');
    controller.generation++;
    finish({
      bytes: Buffer.from('stale contents').toString('base64'),
      truncated: false,
    });
    await pending;
    assert.equal(preview(), null);
    const closing = open('file.txt');
    await close();
    finish({
      bytes: Buffer.from('closed contents').toString('base64'),
      truncated: false,
    });
    await closing;
    assert.equal(preview(), null);
    selected.value = { ...selected.value, connectionString: 'remote' };
    assert.equal(files.view.value.enabled, false);
    assert.equal(fileLinks(tau, '[Text](file.txt)').length, 0);
  } finally {
    files.dispose();
    if (previous === undefined) delete process.env.TAU_GPUI_RUNTIME;
    else process.env.TAU_GPUI_RUNTIME = previous;
  }
}

try {
  if (process.platform === 'linux') await main();
  await nativeChecks();
  console.log(
    'ok isolated/native file snapshots, projections, PNG and stale target guards',
  );
} catch (error) {
  const frame =
    error instanceof Error
      ? error.stack?.match(/files-check\.ts:\d+/)?.[0]
      : undefined;
  console.error('File preview checks failed', frame ?? '');
  process.exitCode = 1;
}
