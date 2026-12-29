import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import type { Group, Interval, Snapshot } from './process';

interface Memory {
  mib: number;
  groups: Record<Group, number | null>;
  coverage: Snapshot['coverage'];
}

interface Run {
  shell: 'gpui';
  shown: number;
  readable: number;
  modelReady: number;
  single: Memory;
  before: Memory;
  after: Memory;
  loaded: Memory;
  final: Memory;
  idle: Interval;
  busy: Interval;
  times: Record<string, number[]>;
  stream: {
    chunks: number;
    duration: number;
    firstKey: number;
    lastKey: number;
    lastReply: number;
  };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function p95(values: number[]): number {
  return [...values].sort((a, b) => a - b)[
    Math.ceil(0.95 * values.length) - 1
  ]!;
}

const files = process.argv.slice(2);
assert(files.length >= 1, 'Supply one JSON file per GPUI run');
const gpui: Run[] = [];
let includeFinal = true;
for (const [index, path] of files.entries()) {
  const run = JSON.parse(await readFile(path, 'utf8')) as Run;
  assert.equal(run.shell, 'gpui', 'Expected a GPUI benchmark run');
  for (const memory of [
    run.single,
    run.before,
    run.after,
    run.loaded,
    run.final,
  ]) {
    const { unreadableStats, ...selected } = memory.coverage;
    assert.deepEqual(selected, {
      rootMissing: false,
      unstableProcesses: 0,
      unreadableMemory: 0,
      unclassifiedProcesses: 0,
    });
    assert(Number.isSafeInteger(unreadableStats) && unreadableStats >= 0);
    if (unreadableStats > 0) {
      // The post-return sample is diagnostic only. Never shrink the cohort
      // to keep a metric, or accept missing primary or CPU endpoint data.
      assert(memory === run.final, 'Incomplete PSS coverage');
      includeFinal = false;
      console.warn(
        `Incomplete post-return PSS at launch ${index + 1}; omitting final PSS for the entire series`,
      );
    }
    for (const group of ['app', 'pi', 'bun'] as const)
      assert((memory.groups[group] ?? 0) > 0, 'Missing process group');
  }
  for (const interval of [run.idle, run.busy])
    assert.equal(interval.coverage.partial, false);
  const { chunks, firstKey, lastKey } = run.stream;
  assert(
    chunks === 121 && firstKey > 0 && lastKey > firstKey && lastKey < chunks,
  );
  gpui.push(run);
}

console.log('| Metric | n | GPUI median | GPUI p95 |');
console.log('|:--|--:|--:|--:|');
function report(
  label: string,
  read: (run: Run) => number | number[],
  repeat = 1,
): void {
  const samples = gpui.flatMap((run) => {
    const values = [read(run)].flat();
    assert(
      values.length === repeat &&
        values.every((n) => Number.isFinite(n) && n >= 0),
      `Invalid ${label} sample`,
    );
    return values;
  });
  console.log(
    `| ${label} | ${samples.length} | ${median(samples).toFixed(1)} | ${p95(samples).toFixed(1)} |`,
  );
}
for (const key of ['single', 'before', 'after', 'loaded'] as const)
  report(`${key} (MiB)`, (r) => r[key].mib);
if (includeFinal) report('final (MiB)', (r) => r.final.mib);
for (const key of ['single', 'loaded'] as const) {
  report(`${key} excluding Pi (MiB)`, (r) => r[key].mib - r[key].groups.pi!);
  report(`${key} Bun (MiB)`, (r) => r[key].groups.bun!);
}
for (const key of ['idle', 'busy'] as const)
  report(`${key} (% core)`, (r) => r[key].total.cpuPercent);
report('busy Bun (% core)', (r) => r.busy.groups.bun!.cpuPercent);
for (const key of ['shown', 'readable', 'modelReady'] as const)
  report(`${key} (ms)`, (r) => r[key]);
for (const [key, n] of Object.entries({
  openSecond: 1,
  narrow: 1,
  wide: 1,
  switch: 5,
  type: 16,
  firstReply: 1,
  streamType: 16,
  diagram: 1,
  openLong: 1,
  longType: 5,
  wheel: 1,
  leaveLong: 1,
  returnDraft: 1,
}))
  report(`${key} (ms)`, (r) => r.times[key]!, n);
report('model emission (ms)', (r) => r.stream.duration);
report('last reply (ms)', (r) => r.stream.lastReply);
