import { spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Only built artifacts and built-in modules are available to this child.
const probe = `
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';

const worker = new Worker(process.argv[1]);
try {
  const fence = String.fromCharCode(96).repeat(3);
  const code = fence + 'typescript\\nconst answer = 42;\\n' + fence;
  const diagram = fence + 'mermaid\\nflowchart LR\\nA[Start] --> B[Done]\\n' + fence;
  for (const [text, kind] of [[code, 'code'], [diagram, 'diagram']]) {
    const response = once(worker, 'message');
    worker.postMessage({ text, reset: true });
    const [layout] = await response;
    assert(layout.bytes > 0);
    assert.equal(layout.blocks.length, 1);
    const block = layout.blocks[0];
    assert.equal(block.kind, 'code');
    assert.equal(block.closed, true);
    if (kind === 'code') {
      assert.equal(block.text, 'const answer = 42;');
      assert(block.highlights.length > 0);
    } else {
      assert(block.diagram.light.includes('<svg'));
      assert(block.diagram.dark.includes('<svg'));
    }
  }
} finally {
  await worker.terminate();
}
`;

async function check(): Promise<void> {
  const args = process.argv.slice(2);
  const directory = args[0];
  if (args.length !== 1 || !directory) throw new Error('Invalid arguments');
  const output = resolve(directory);
  const root = await mkdtemp(join(tmpdir(), 'tau-gpui-bundle-'));
  try {
    const resources = join(root, 'resources');
    const cwd = join(root, 'cwd');
    await mkdir(resources);
    await mkdir(cwd);
    for (const name of ['host.js', 'render-worker.js'])
      await copyFile(join(output, name), join(resources, name));
    await new Promise<void>((accept, reject) => {
      const child = spawn(
        process.execPath,
        ['--no-env-file', '--eval', probe, join(resources, 'render-worker.js')],
        {
          cwd,
          env: { TMPDIR: cwd },
          stdio: 'ignore',
          timeout: 15_000,
          killSignal: 'SIGKILL',
        },
      );
      child.once('error', () => reject(new Error('Bundle probe failed')));
      child.once('exit', (code, signal) => {
        if (code === 0 && signal === null) accept();
        else reject(new Error('Bundle probe failed'));
      });
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

try {
  await check();
  console.log('GPUI bundle worker check passed');
} catch {
  console.error('GPUI bundle worker check failed');
  process.exitCode = 1;
}
