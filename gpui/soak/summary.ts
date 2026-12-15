import assert from 'node:assert/strict';

type RecordValue = Record<string, unknown>;
const metrics = [
  'pssMiB',
  'appMiB',
  'bunMiB',
  'piMiB',
  'fds',
  'bunFds',
  'threads',
] as const;
const integerMetrics = new Set<string>(['fds', 'bunFds', 'threads']);
const check = (ok: unknown): void => assert(ok, 'Invalid soak report');
function record(value: unknown): RecordValue {
  check(value !== null && typeof value === 'object' && !Array.isArray(value));
  return value as RecordValue;
}
function number(value: unknown, integer = false): number {
  check(typeof value === 'number' && Number.isFinite(value) && value >= 0);
  if (integer) check(Number.isSafeInteger(value));
  return value as number;
}
function quantile(values: number[], fraction: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const position = (sorted.length - 1) * fraction;
  const low = Math.floor(position);
  return (
    sorted[low]! +
    (sorted[Math.ceil(position)]! - sorted[low]!) * (position - low)
  );
}
type Distribution = {
  first: number;
  max: number;
  median: number;
  last: number;
  earlyMedian?: number;
  lateMedian?: number;
};
function distribution(values: number[]): Distribution {
  return {
    first: values[0]!,
    max: Math.max(...values),
    median: quantile(values, 0.5),
    last: values.at(-1)!,
  };
}
function counts(frame: RecordValue, rounds: number): void {
  const queued = Math.ceil(rounds / 5) * 2;
  check(
    frame.turns === rounds * 2 + queued &&
      frame.deltas === (rounds * 2 + queued) * 2,
  );
  check(frame.queued === queued && frame.settings === Math.ceil(rounds / 4));
  check(frame.diagrams === Math.ceil(rounds / 2) * 2);
}

export default function summarize(lines: readonly string[]): {
  success: true;
  rounds: number;
  cadenceMs: number;
  counts: Record<string, number>;
  elapsedMs: number;
  atLeastTwoHours: boolean;
  children: number;
  resources: Record<string, Distribution>;
  comparison: Record<string, number> | null;
  cpuTimeWeightedMeanPercent: number | null;
  workMs: Record<string, number>;
  coverage: Record<string, number>;
} {
  check(lines.length >= 3 && lines.length <= 402);
  const frames = lines.map((line) => {
    check(line.trim().length > 0);
    const frame = record(JSON.parse(line) as unknown);
    check(!('failed' in frame) && !('sites' in frame));
    number(frame.ms, true);
    return frame;
  });
  const setup = frames[0]!;
  const rounds = number(setup.rounds, true);
  check(
    setup.stage === 'setup' && setup.round === 0 && rounds > 0 && rounds <= 400,
  );
  check(number(setup.cadence, true) <= 60000 && frames.length === rounds + 2);
  counts(setup, 0);
  check(!('resources' in setup) && !('workMs' in setup));
  const samples: RecordValue[] = [];
  const work: number[] = [];
  let priorMs = number(setup.ms);
  let priorElapsed = 0;
  let weightedCpu = 0;
  let retryTotal = 0;
  let retryRounds = 0;
  for (let index = 0; index < rounds; index++) {
    const frame = frames[index + 1]!;
    check(frame.stage === 'checkpoint' && frame.round === index);
    counts(frame, index + 1);
    const ms = number(frame.ms);
    const workMs = number(frame.workMs, true);
    check(ms >= priorMs && workMs <= ms - priorMs + 1);
    const resources = record(frame.resources);
    for (const key of metrics)
      check(number(resources[key], integerMetrics.has(key)) > 0);
    check(
      resources.children === 5 &&
        number(resources.bunFds) <= number(resources.fds),
    );
    const sum =
      number(resources.appMiB) +
      number(resources.bunMiB) +
      number(resources.piMiB);
    check(Math.abs(sum - number(resources.pssMiB)) <= 0.01);
    const elapsed = number(resources.elapsedMs);
    // The resource snapshot precedes the report by the descriptor reads.
    // Reject mismatched clocks or startup time counted towards the soak.
    check(elapsed <= ms - number(setup.ms));
    check(Math.abs(ms - number(frames[1]!.ms) - elapsed) < 100);
    check(
      index === 0
        ? elapsed === 0 && resources.cpu === null
        : elapsed > priorElapsed,
    );
    if (index) weightedCpu += number(resources.cpu) * (elapsed - priorElapsed);
    const retries = number(resources.discoveryRetries, true);
    check(retries <= 3);
    retryTotal += retries;
    if (retries) retryRounds++;
    priorMs = ms;
    priorElapsed = elapsed;
    samples.push(resources);
    work.push(workMs);
  }
  const terminal = frames.at(-1)!;
  check(
    terminal.stage === 'complete' &&
      terminal.round === rounds &&
      number(terminal.ms) >= priorMs,
  );
  check(!('resources' in terminal) && !('workMs' in terminal));
  counts(terminal, rounds);
  const warmupRounds = 5;
  const split = warmupRounds + Math.floor((rounds - warmupRounds) / 2);
  return {
    success: true,
    rounds,
    cadenceMs: number(setup.cadence),
    counts: {
      turns: number(terminal.turns),
      deltas: number(terminal.deltas),
      queued: number(terminal.queued),
      settings: number(terminal.settings),
      diagrams: number(terminal.diagrams),
    },
    elapsedMs: priorElapsed,
    atLeastTwoHours: priorElapsed >= 2 * 60 * 60 * 1000,
    children: 5,
    resources: Object.fromEntries(
      metrics.map((key) => {
        const values = samples.map((sample) => number(sample[key]));
        return [
          key,
          {
            ...distribution(values),
            ...(rounds >= 30
              ? {
                  earlyMedian: quantile(values.slice(warmupRounds, split), 0.5),
                  lateMedian: quantile(values.slice(split), 0.5),
                }
              : {}),
          },
        ];
      }),
    ),
    comparison:
      rounds >= 30
        ? {
            warmupRounds,
            earlyRounds: split - warmupRounds,
            lateRounds: rounds - split,
          }
        : null,
    cpuTimeWeightedMeanPercent: rounds > 1 ? weightedCpu / priorElapsed : null,
    workMs: {
      median: quantile(work, 0.5),
      p95: quantile(work, 0.95),
      max: Math.max(...work),
    },
    coverage: {
      samples: rounds,
      discoveryRetries: retryTotal,
      retriedRounds: retryRounds,
    },
  };
}
