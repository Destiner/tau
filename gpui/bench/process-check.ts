import assert from 'node:assert/strict';

import {
  interval,
  parsePss,
  parseStat,
  sample,
  type ProcSource,
} from './process';

interface Fixture {
  pid: number;
  ppid: number;
  start?: number;
  user?: number;
  system?: number;
  exe?: string;
  kib?: number;
  noMemory?: boolean;
  noExecutable?: boolean;
  after?: string | Error;
}

function stat(p: Fixture): string {
  // Deliberately unrelated process groups, a tricky comm, and huge child CPU counters.
  const fields = [
    'S',
    p.ppid,
    p.pid + 999,
    1,
    0,
    -1,
    0,
    0,
    0,
    0,
    0,
    p.user ?? 10,
    p.system ?? 5,
    999999,
    888888,
    0,
    0,
    1,
    0,
    p.start ?? 100,
  ];
  return `${p.pid} (odd ) (process\nname) ${fields.join(' ')} 0 0 0`;
}

function source(
  fixtures: Fixture[],
  ms = 1000,
  uptimeTicks = 1000,
): ProcSource {
  const rows = new Map(fixtures.map((p) => [p.pid, p]));
  const reads = new Map<number, number>();
  return {
    ticksPerSecond: 250,
    pids: async () => [...rows.keys()],
    stat: async (pid): Promise<string> => {
      const row = rows.get(pid)!;
      const count = reads.get(pid) ?? 0;
      reads.set(pid, count + 1);
      if (count && row.after instanceof Error) throw row.after;
      if (count && typeof row.after === 'string') return row.after;
      return stat(row);
    },
    executable: async (pid): Promise<string> => {
      const row = rows.get(pid)!;
      if (row.noExecutable) throw new Error('fixture denied');
      return `/synthetic/private/${row.exe ?? 'desktop'}`;
    },
    memory: async (pid): Promise<string> => {
      const row = rows.get(pid)!;
      if (row.noMemory) throw new Error('fixture denied');
      return `Rss: 999999 kB\nPss: ${row.kib ?? 1024} kB\nPss_Anon: 999 kB\n`;
    },
    clock: async () => ({ monotonicMs: ms, uptimeTicks }),
  };
}

assert.deepEqual(parseStat(stat({ pid: 10, ppid: 2, user: 30, system: 7 })), {
  pid: 10,
  ppid: 2,
  startTicks: 100,
  cpuTicks: 37,
});
assert.throws(() => parseStat('broken'));
assert.equal(parsePss('Pss: 1536 kB\nPss_Anon: 999 kB\n'), 1.5);
assert.equal(parsePss('Pss: 0 kB\n'), 0);
assert.throws(() => parsePss('Rss: 1234 kB\n'));
assert.throws(() => parsePss('Pss: -1 kB\n'));

const tree: Fixture[] = [
  { pid: 1, ppid: 0 }, // outside root, never measured
  { pid: 10, ppid: 1, kib: 2048 },
  { pid: 11, ppid: 10, exe: 'bun' },
  { pid: 12, ppid: 11, exe: 'node' }, // supplied Pi root
  { pid: 13, ppid: 12, exe: 'bun' }, // Pi ancestry wins over executable
  { pid: 14, ppid: 10, exe: 'WebKitWebProcess' },
  { pid: 15, ppid: 14, exe: 'WebKitNetworkProcess' },
  { pid: 16, ppid: 10, exe: 'bun (deleted)' },
  { pid: 90, ppid: 91 }, // disconnected cycle must terminate
  { pid: 91, ppid: 90 },
];
const first = await sample(source(tree), 10, [12, 12, 90]);
assert.equal(first.total.processes, 7);
assert.equal(first.total.pssMiB, 8); // PSS, never RSS or Pss_Anon
assert.equal(first.total.cpuTicks, 105); // no double counting child CPU
assert.equal(first.groups.app.processes, 1);
assert.equal(first.groups.bun.processes, 2);
assert.equal(first.groups.pi.processes, 2);
assert.equal(first.groups.webkit.processes, 2);
assert.equal(first.groups.pi.pssMiB, 2);
assert.equal(Object.values(first.coverage).some(Boolean), false);
assert.equal(JSON.stringify(first).includes('synthetic'), false);
assert.equal(JSON.stringify(first).includes('desktop'), false);

const second = await sample(
  source(
    tree.map((p) => ({ ...p, user: 260 })),
    3000,
    1500,
  ),
  10,
  [12],
);
const cpu = interval(first, second);
assert.equal(cpu.total.cpuPercent, 350); // 7 * 250 ticks / 250 Hz / 2s
assert.equal(cpu.groups.pi.cpuPercent, 100);
assert.equal(cpu.coverage.partial, false);
assert.equal(cpu.method, 'proc-endpoints');
assert.throws(() => interval(first, first));

const unavailable = await sample(
  source([
    { pid: 10, ppid: 1, noMemory: true, noExecutable: true },
    { pid: 11, ppid: 10, noMemory: true },
  ]),
  10,
  [],
);
assert.equal(unavailable.total.pssMiB, null);
assert.equal(unavailable.total.memoryProcesses, 0);
assert.equal(unavailable.coverage.unreadableMemory, 2);
assert.equal(unavailable.coverage.unclassifiedProcesses, 1);
assert.equal(
  interval(unavailable, { ...unavailable, monotonicMs: 2000 }).coverage.partial,
  true,
);
const mixed = await sample(
  source([
    { pid: 10, ppid: 1, kib: 512 },
    { pid: 11, ppid: 10, noMemory: true },
  ]),
  10,
  [],
);
assert.equal(mixed.total.pssMiB, 0.5);
assert.equal(mixed.total.memoryProcesses, 1);

for (const after of [
  new Error('gone'),
  stat({ pid: 11, ppid: 10, start: 999 }),
  stat({ pid: 11, ppid: 1 }),
]) {
  const raced = await sample(
    source([
      { pid: 10, ppid: 1 },
      { pid: 11, ppid: 10, after },
    ]),
    10,
    [],
  );
  assert.equal(raced.total.processes, 1);
  assert.equal(raced.coverage.unstableProcesses, 1);
}
const missingSource = source([{ pid: 10, ppid: 1 }]);
missingSource.stat = async (): Promise<string> => {
  throw new Error('denied');
};
const missing = await sample(missingSource, 10, []);
assert.equal(missing.coverage.rootMissing, true);
assert.equal(missing.coverage.unreadableStats, 1);
assert.equal(missing.total.pssMiB, null);

const before = await sample(
  source([
    { pid: 10, ppid: 1 },
    { pid: 11, ppid: 10, start: 200 },
    { pid: 12, ppid: 10 },
  ]),
  10,
  [],
);
const after = await sample(
  source(
    [
      { pid: 10, ppid: 1, user: 260 },
      { pid: 11, ppid: 10, start: 1100, user: 45 }, // reused PID; only new lifetime counted
      { pid: 13, ppid: 10, start: 500, user: 9000 }, // newly discovered older child, no baseline
      { pid: 14, ppid: 10, start: 1000, user: 9000 }, // boundary birth is conservatively unknown
    ],
    3000,
    1500,
  ),
  10,
  [],
);
const churn = interval(before, after);
assert.equal(churn.total.cpuPercent, 60); // (250 + 50) / 250 / 2s
assert.equal(churn.total.bornProcesses, 1);
assert.equal(churn.coverage.exitedProcesses, 2);
assert.equal(churn.coverage.unknownProcesses, 2);
assert.equal(churn.coverage.partial, true);
const regressed = structuredClone(second);
regressed.processes[0]!.cpuTicks = 0;
assert.equal(interval(first, regressed).coverage.counterRegressions, 1);
const replaced = structuredClone(second);
replaced.processes[0]!.startTicks++;
assert.throws(() => interval(first, replaced), /replaced/);
const regrouped = structuredClone(second);
regrouped.processes[1]!.group = 'app';
assert.equal(interval(first, regrouped).coverage.groupChanges, 1);

const reusedParent = await sample(
  source([
    { pid: 10, ppid: 1, start: 200 },
    { pid: 11, ppid: 10, start: 100 },
  ]),
  10,
  [],
);
assert.equal(reusedParent.total.processes, 1);
assert.equal(reusedParent.coverage.unstableProcesses, 1);

console.log('Process accounting fixture checks passed');
