import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';

import { interval, parseStat, snapshot, type Snapshot } from '../bench/process';
import type { Launch } from '../isolated-pi';

interface Sample {
  pssMiB: number;
  appMiB: number;
  bunMiB: number;
  piMiB: number;
  fds: number;
  bunFds: number;
  threads: number;
  children: number;
  cpu: number | null;
  elapsedMs: number;
  discoveryRetries: number;
}

async function counts(
  proc: Snapshot['processes'][number],
): Promise<{ group: string; fds: number; threads: number }> {
  const base = `/proc/${proc.pid}`;
  const [fds, threads] = await Promise.all([
    readdir(`${base}/fd`),
    readdir(`${base}/task`),
  ]);
  const after = parseStat(await readFile(`${base}/stat`, 'utf8'));
  assert(
    after.pid === proc.pid &&
      after.startTicks === proc.startTicks &&
      after.ppid === proc.ppid,
  );
  assert(fds.length > 0 && threads.length > 0);
  return { group: proc.group, fds: fds.length, threads: threads.length };
}

export default function createMonitor(): (
  pid: number,
  launches: Launch[],
) => Promise<Sample> {
  let previous: Snapshot | undefined;
  let began: number | undefined;
  return async (pid: number, launches: Launch[]): Promise<Sample> => {
    const pi = launches.map((launch) => launch.pid);
    assert(pi.length === 4 && new Set(pi).size === 4);
    for (let attempt = 0; attempt < 4; attempt++) {
      const shot = await snapshot(pid, pi);
      // /proc discovery includes unrelated short-lived processes. Never retry
      // an observed replacement, new child, failed memory read or partial tree.
      assert(!shot.coverage.rootMissing && !shot.coverage.unstableProcesses);
      assert(
        !shot.coverage.unclassifiedProcesses && !shot.coverage.unreadableMemory,
      );
      assert(shot.total.processes === 6 && shot.total.memoryProcesses === 6);
      assert(
        shot.groups.app.processes === 1 && shot.groups.bun.processes === 1,
      );
      assert(shot.groups.pi.processes === 4);
      for (const proc of shot.processes) {
        assert((proc.group === 'pi') === pi.includes(proc.pid));
        assert(proc.group === 'app' ? proc.pid === pid : proc.ppid === pid);
        if (previous)
          assert(
            previous.processes.some(
              (prior) =>
                prior.pid === proc.pid &&
                prior.startTicks === proc.startTicks &&
                prior.group === proc.group,
            ),
          );
      }
      if (shot.coverage.unreadableStats) {
        await wait(25);
        continue;
      }
      const tree = await Promise.all(shot.processes.map(counts));
      const delta = previous ? interval(previous, shot) : undefined;
      if (delta)
        assert(!delta.coverage.partial && delta.total.matchedProcesses === 6);
      began ??= shot.monotonicMs;
      previous = shot;
      return {
        pssMiB: shot.total.pssMiB!,
        appMiB: shot.groups.app.pssMiB!,
        bunMiB: shot.groups.bun.pssMiB!,
        piMiB: shot.groups.pi.pssMiB!,
        fds: tree.reduce((sum, count) => sum + count.fds, 0),
        bunFds: tree.find((proc) => proc.group === 'bun')!.fds,
        threads: tree.reduce((sum, count) => sum + count.threads, 0),
        children: shot.total.processes - 1,
        cpu: delta?.total.cpuPercent ?? null,
        elapsedMs: shot.monotonicMs - began,
        discoveryRetries: attempt,
      };
    }
    throw new Error('Resource sampling remained incomplete');
  };
}
