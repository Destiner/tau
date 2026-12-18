import { execFile } from 'node:child_process';
import { readdir, readFile, readlink } from 'node:fs/promises';
import { promisify } from 'node:util';

type Group = 'app' | 'pi' | 'bun' | 'webkit';
const groups: readonly Group[] = ['app', 'pi', 'bun', 'webkit'];

interface ProcessStat {
  pid: number;
  ppid: number;
  startTicks: number;
  cpuTicks: number;
}

interface ProcessSample extends ProcessStat {
  group: Group;
  pssMiB: number | null;
}

interface Aggregate {
  cpuTicks: number;
  processes: number;
  memoryProcesses: number;
  /** Sum of measured PSS only; null when no process memory was readable. */
  pssMiB: number | null;
}

interface Snapshot {
  rootPid: number;
  /** End of a non-atomic sampling window; samplingMs bounds its duration. */
  monotonicMs: number;
  samplingMs: number;
  uptimeTicks: number;
  ticksPerSecond: number;
  total: Aggregate;
  groups: Record<Group, Aggregate>;
  processes: ProcessSample[];
  coverage: {
    rootMissing: boolean;
    /** Includes discovery races outside the selected tree; ancestry may be incomplete. */
    unreadableStats: number;
    unstableProcesses: number;
    unreadableMemory: number;
    unclassifiedProcesses: number;
  };
}

interface CpuAggregate {
  /** Observed CPU, as percent of one core (may exceed 100). Not an estimate for lost children. */
  cpuPercent: number;
  matchedProcesses: number;
  bornProcesses: number;
  unknownProcesses: number;
}

interface Interval {
  /** Short-lived processes absent at both endpoints are inherently unobservable. */
  method: 'proc-endpoints';
  elapsedMs: number;
  total: CpuAggregate;
  groups: Record<Group, CpuAggregate>;
  coverage: {
    partial: boolean;
    exitedProcesses: number;
    unknownProcesses: number;
    counterRegressions: number;
    groupChanges: number;
  };
}

/** Injectable /proc boundary for deterministic checks. Errors never leave this boundary as text. */
interface ProcSource {
  ticksPerSecond: number;
  pids(): Promise<number[]>;
  stat(pid: number): Promise<string>;
  executable(pid: number): Promise<string>;
  memory(pid: number): Promise<string>;
  clock(): Promise<{ monotonicMs: number; uptimeTicks: number }>;
}

function parseStat(text: string): ProcessStat {
  // comm can contain spaces, parentheses and newlines. Fields after its final ')' are fixed.
  const close = text.lastIndexOf(')');
  const pid = Number(text.slice(0, text.indexOf(' (')));
  const fields = text
    .slice(close + 1)
    .trim()
    .split(/\s+/);
  const ppid = Number(fields[1]);
  const user = Number(fields[11]);
  const system = Number(fields[12]);
  const startTicks = Number(fields[19]);
  if (
    close < 0 ||
    ![pid, ppid, user, system, startTicks].every(Number.isSafeInteger) ||
    pid <= 0 ||
    Math.min(ppid, user, system, startTicks) < 0 ||
    !Number.isSafeInteger(user + system)
  ) {
    throw new Error('Invalid process stat');
  }
  // Do not include cutime/cstime: descendants are sampled separately.
  return { pid, ppid, cpuTicks: user + system, startTicks };
}

function parsePss(text: string): number {
  const match = /^Pss:\s+(\d+)\s+kB\s*$/m.exec(text);
  const kib = match ? Number(match[1]) : NaN;
  if (!Number.isSafeInteger(kib) || kib < 0)
    throw new Error('Invalid process PSS');
  return kib / 1024;
}

function record<T>(create: () => T): Record<Group, T> {
  return Object.fromEntries(groups.map((group) => [group, create()])) as Record<
    Group,
    T
  >;
}

function aggregate(processes: readonly ProcessSample[]): Aggregate {
  const measured = processes.filter((p) => p.pssMiB !== null);
  return {
    cpuTicks: processes.reduce((sum, p) => sum + p.cpuTicks, 0),
    processes: processes.length,
    memoryProcesses: measured.length,
    pssMiB: measured.length
      ? measured.reduce((sum, p) => sum + p.pssMiB!, 0)
      : null,
  };
}

async function sample(
  source: ProcSource,
  rootPid: number,
  piPids: readonly number[],
): Promise<Snapshot> {
  if (
    !Number.isSafeInteger(rootPid) ||
    rootPid <= 0 ||
    !Number.isFinite(source.ticksPerSecond) ||
    source.ticksPerSecond <= 0
  ) {
    throw new Error('Invalid process sampler configuration');
  }
  const began = await source.clock();
  const coverage: Snapshot['coverage'] = {
    rootMissing: false,
    unreadableStats: 0,
    unstableProcesses: 0,
    unreadableMemory: 0,
    unclassifiedProcesses: 0,
  };
  const stats = new Map<number, ProcessStat>();
  await Promise.all(
    (await source.pids()).map(async (pid) => {
      try {
        const stat = parseStat(await source.stat(pid));
        if (stat.pid !== pid) throw new Error('Process identity mismatch');
        stats.set(pid, stat);
      } catch {
        coverage.unreadableStats++;
      }
    }),
  );
  coverage.rootMissing = !stats.has(rootPid);
  const pi = new Set(piPids);
  function ancestry(pid: number): { selected: boolean; isPi: boolean } {
    const visited = new Set<number>();
    let isPi = false;
    while (!visited.has(pid)) {
      visited.add(pid);
      isPi ||= pi.has(pid);
      if (pid === rootPid) return { selected: true, isPi };
      const stat = stats.get(pid);
      if (!stat) break;
      const parent = stats.get(stat.ppid);
      if (parent && parent.startTicks > stat.startTicks) {
        // A parent PID was reused during discovery, so this ancestry is not trustworthy.
        coverage.unstableProcesses++;
        break;
      }
      pid = stat.ppid;
    }
    return { selected: false, isPi: false };
  }
  const processes: ProcessSample[] = [];
  await Promise.all(
    [...stats.values()].map(async (stat) => {
      const owner = ancestry(stat.pid);
      if (!owner.selected) return;
      let group: Group = owner.isPi ? 'pi' : 'app';
      let pssMiB: number | null = null;
      let unreadableMemory = false;
      let unclassified = false;
      if (!owner.isPi) {
        try {
          const executable = (await source.executable(stat.pid))
            .replace(/ \(deleted\)$/, '')
            .split('/')
            .at(-1)!;
          if (/^bun(?:-debug)?$/.test(executable)) group = 'bun';
          else if (/^(?:WebKit|webkit)/.test(executable)) group = 'webkit';
        } catch {
          unclassified = true;
        }
      }
      try {
        pssMiB = parsePss(await source.memory(stat.pid));
      } catch {
        unreadableMemory = true;
      }
      try {
        const after = parseStat(await source.stat(stat.pid));
        if (
          after.pid !== stat.pid ||
          after.startTicks !== stat.startTicks ||
          after.ppid !== stat.ppid
        ) {
          throw new Error('Process changed during sampling');
        }
      } catch {
        coverage.unstableProcesses++;
        return;
      }
      coverage.unreadableMemory += Number(unreadableMemory);
      coverage.unclassifiedProcesses += Number(unclassified);
      processes.push({ ...stat, group, pssMiB });
    }),
  );
  processes.sort((a, b) => a.pid - b.pid);
  const clock = await source.clock();
  return {
    rootPid,
    ...clock,
    samplingMs: clock.monotonicMs - began.monotonicMs,
    ticksPerSecond: source.ticksPerSecond,
    total: aggregate(processes),
    groups: Object.fromEntries(
      groups.map((group) => [
        group,
        aggregate(processes.filter((p) => p.group === group)),
      ]),
    ) as Record<Group, Aggregate>,
    processes,
    coverage,
  };
}

let clockTicks: Promise<number> | undefined;

/** Linux only. Reads neither environ nor cmdline; executable paths are used only for classification. */
async function snapshot(
  rootPid: number,
  piPids: readonly number[],
): Promise<Snapshot> {
  if (process.platform !== 'linux')
    throw new Error('Process sampling requires Linux');
  clockTicks ??= promisify(execFile)('getconf', ['CLK_TCK']).then(
    ({ stdout }) => {
      const ticks = Number(stdout.trim());
      if (!Number.isSafeInteger(ticks) || ticks <= 0)
        throw new Error('Invalid clock tick rate');
      return ticks;
    },
  );
  const ticksPerSecond = await clockTicks;
  return sample(
    {
      ticksPerSecond,
      pids: async () =>
        (await readdir('/proc'))
          .filter((name) => /^\d+$/.test(name))
          .map(Number),
      stat: (pid) => readFile(`/proc/${pid}/stat`, 'utf8'),
      executable: (pid) => readlink(`/proc/${pid}/exe`),
      memory: (pid) => readFile(`/proc/${pid}/smaps_rollup`, 'utf8'),
      clock: async () => ({
        monotonicMs: performance.now(),
        uptimeTicks:
          Number((await readFile('/proc/uptime', 'utf8')).split(' ')[0]) *
          ticksPerSecond,
      }),
    },
    rootPid,
    piPids,
  );
}

/** Endpoint sampling cannot recover CPU of children that exit between samples; coverage exposes this. */
function interval(start: Snapshot, end: Snapshot): Interval {
  const elapsedMs = end.monotonicMs - start.monotonicMs;
  if (
    elapsedMs <= 0 ||
    !Number.isFinite(elapsedMs) ||
    start.ticksPerSecond !== end.ticksPerSecond ||
    start.rootPid !== end.rootPid
  ) {
    throw new Error('Incompatible process snapshots');
  }
  const startRoot = start.processes.find((p) => p.pid === start.rootPid);
  const endRoot = end.processes.find((p) => p.pid === end.rootPid);
  if (startRoot && endRoot && startRoot.startTicks !== endRoot.startTicks) {
    throw new Error('Root process was replaced');
  }
  const key = (p: ProcessStat): string => `${p.pid}:${p.startTicks}`;
  const before = new Map(start.processes.map((p) => [key(p), p]));
  const remaining = new Set(before.keys());
  const result = record<CpuAggregate>(() => ({
    cpuPercent: 0,
    matchedProcesses: 0,
    bornProcesses: 0,
    unknownProcesses: 0,
  }));
  let counterRegressions = 0;
  let groupChanges = 0;
  for (const current of end.processes) {
    const previous = before.get(key(current));
    const group = result[current.group];
    let ticks = 0;
    if (previous) {
      remaining.delete(key(current));
      if (previous.group !== current.group) groupChanges++;
      if (current.cpuTicks < previous.cpuTicks) {
        counterRegressions++;
        group.unknownProcesses++;
      } else {
        ticks = current.cpuTicks - previous.cpuTicks;
        group.matchedProcesses++;
      }
    } else if (current.startTicks > Math.ceil(start.uptimeTicks)) {
      ticks = current.cpuTicks;
      group.bornProcesses++;
    } else {
      // An older process newly entering the tree (or a tick-boundary birth) has no baseline.
      group.unknownProcesses++;
    }
    group.cpuPercent +=
      (ticks / start.ticksPerSecond / (elapsedMs / 1000)) * 100;
  }
  const total: CpuAggregate = {
    cpuPercent: 0,
    matchedProcesses: 0,
    bornProcesses: 0,
    unknownProcesses: 0,
  };
  for (const group of Object.values(result)) {
    for (const field of Object.keys(total) as (keyof CpuAggregate)[])
      total[field] += group[field];
  }
  const incomplete = (s: Snapshot): boolean =>
    Object.values(s.coverage).some(Boolean);
  return {
    method: 'proc-endpoints',
    elapsedMs,
    total,
    groups: result,
    coverage: {
      partial:
        incomplete(start) ||
        incomplete(end) ||
        remaining.size > 0 ||
        total.unknownProcesses > 0 ||
        groupChanges > 0,
      exitedProcesses: remaining.size,
      unknownProcesses: total.unknownProcesses,
      counterRegressions,
      groupChanges,
    },
  };
}

export type { Group, Interval, Snapshot, ProcSource };
export { interval, parsePss, parseStat, sample, snapshot };
