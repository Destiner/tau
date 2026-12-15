import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = await mkdtemp(join(tmpdir(), 'tau-summary-'));
const memory = {
  mib: 30,
  groups: { app: 10, bun: 10, pi: 10, webkit: 10 },
  coverage: {
    rootMissing: false,
    unreadableStats: 0,
    unstableProcesses: 0,
    unreadableMemory: 0,
    unclassifiedProcesses: 0,
  },
};
const cpu = { cpuPercent: 10 };
const interval = {
  total: cpu,
  groups: { webkit: cpu, bun: cpu },
  coverage: { partial: false },
};
const run = {
  single: memory,
  before: memory,
  after: memory,
  loaded: structuredClone(memory),
  final: structuredClone(memory),
  idle: interval,
  busy: structuredClone(interval),
  stream: {
    chunks: 121,
    firstKey: 1,
    lastKey: 60,
    duration: 4000,
    lastReply: 20,
  },
  shown: 10,
  readable: 20,
  modelReady: 30,
  times: {
    openSecond: [1],
    narrow: [1],
    wide: [1],
    switch: [2, 4, 1, 5, 3],
    type: Array.from({ length: 16 }, (_, i) => i + 1),
    firstReply: [1],
    streamType: Array(16).fill(1),
    diagram: [1],
    openLong: [1],
    longType: [1, 2, 3, 4, 5],
    wheel: [1],
    leaveLong: [1],
    returnDraft: [1],
  },
};

try {
  const paths = [join(dir, 'a.json'), join(dir, 'b.json')];
  const tauri = { ...run, shell: 'tauri' };
  const gpui = { ...structuredClone(run), shell: 'gpui' };
  async function summarize(): Promise<SpawnSyncReturns<string>> {
    await writeFile(paths[0]!, JSON.stringify(tauri));
    await writeFile(paths[1]!, JSON.stringify(gpui));
    return spawnSync(
      process.execPath,
      ['--no-env-file', join(import.meta.dirname, 'summarize.ts'), ...paths],
      { encoding: 'utf8', timeout: 5000 },
    );
  }
  const clean = await summarize();
  assert.equal(clean.status, 0);
  assert(clean.stdout.includes('| final (MiB) | 1 |'));
  assert(
    clean.stdout.includes('| type (ms) | 16 | 8.5 | 8.5 | 16.0 | 16.0 | 0/1 |'),
  );

  gpui.final.coverage.unreadableStats = 1;
  const partial = await summarize();
  assert.equal(partial.status, 0);
  assert.match(partial.stderr, /omitting final PSS/);
  assert(!partial.stdout.includes('final (MiB)'));
  assert.equal(partial.stdout, clean.stdout.replace(/^\| final .*\n/m, ''));
  gpui.loaded.coverage.unreadableStats = 1;
  assert.equal((await summarize()).status, 1);
  gpui.loaded.coverage.unreadableStats = 0;
  gpui.final.coverage.unreadableMemory = 1;
  assert.equal((await summarize()).status, 1);
  gpui.final.coverage.unreadableMemory = 0;
  gpui.busy.coverage.partial = true;
  assert.equal((await summarize()).status, 1);
} finally {
  await rm(dir, { recursive: true, force: true });
}
console.log('Paired summary coverage checks passed');
