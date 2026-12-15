import assert from 'node:assert/strict';

import summarize from './soak/summary';

function fixture(rounds = 3, scale = 1000): Record<string, unknown>[] {
  const counts = (n: number): Record<string, number> => ({
    turns: n * 2 + Math.ceil(n / 5) * 2,
    deltas: (n * 2 + Math.ceil(n / 5) * 2) * 2,
    queued: Math.ceil(n / 5) * 2,
    settings: Math.ceil(n / 4),
    diagrams: Math.ceil(n / 2) * 2,
  });
  return [
    { stage: 'setup', round: 0, rounds, cadence: 0, ms: 0, ...counts(0) },
    ...Array.from({ length: rounds }, (_, i) => ({
      stage: 'checkpoint',
      round: i,
      ms: i * i * scale + 1000,
      ...counts(i + 1),
      workMs: (i + 1) * 10,
      resources: {
        pssMiB: 60 + i * 3,
        appMiB: 10 + i,
        bunMiB: 20 + i,
        piMiB: 30 + i,
        fds: 100 + i,
        bunFds: 20 + i,
        threads: 10 + i,
        children: 5,
        cpu: i ? i * 20 : null,
        elapsedMs: i * i * scale,
        discoveryRetries: i % 4,
      },
    })),
    {
      stage: 'complete',
      round: rounds,
      ms: (rounds - 1) ** 2 * scale + 1500,
      ...counts(rounds),
    },
  ];
}
const encode = (frames: Record<string, unknown>[]): string[] =>
  frames.map((frame) => JSON.stringify(frame));
const result = summarize(encode(fixture()));
assert.deepEqual(result.resources.pssMiB, {
  first: 60,
  max: 66,
  median: 63,
  last: 66,
});
assert.deepEqual(result.resources.fds, {
  first: 100,
  max: 102,
  median: 101,
  last: 102,
});
assert.equal(result.cpuTimeWeightedMeanPercent, 35);
assert.deepEqual(result.workMs, { median: 20, p95: 29, max: 30 });
assert.deepEqual(result.coverage, {
  samples: 3,
  discoveryRetries: 3,
  retriedRounds: 2,
});
assert.equal(result.atLeastTwoHours, false);
assert.equal(result.comparison, null);
assert.equal(summarize(encode(fixture(1))).cpuTimeWeightedMeanPercent, null);
const long = summarize(encode(fixture(31, 8000)));
assert.equal(long.atLeastTwoHours, true);
assert.equal(long.elapsedMs, 7200000);
assert.deepEqual(long.comparison, {
  warmupRounds: 5,
  earlyRounds: 13,
  lateRounds: 13,
});
assert.equal(long.resources.pssMiB!.earlyMedian, 93);
assert.equal(long.resources.pssMiB!.lateMedian, 132);
assert.equal(summarize(encode(fixture(31, 7999))).atLeastTwoHours, false);

const resource = (frames: Record<string, unknown>[]): Record<string, unknown> =>
  frames[2]!.resources as Record<string, unknown>;
const invalid: ((frames: Record<string, unknown>[]) => void)[] = [
  (f): void => {
    f.shift();
  },
  (f): void => {
    f.pop();
  },
  (f): void => {
    f.splice(2, 1);
  },
  (f): void => {
    f.push(f.at(-1)!);
  },
  (f): void => {
    [f[1], f[2]] = [f[2]!, f[1]!];
  },
  (f): void => {
    f[1]!.failed = true;
  },
  (f): void => {
    f.at(-1)!.failed = false;
  },
  (f): void => {
    f[0]!.rounds = 4;
  },
  (f): void => {
    f[0]!.cadence = -1;
  },
  (f): void => {
    f[2]!.turns = 0;
  },
  (f): void => {
    f[2]!.deltas = 0;
  },
  (f): void => {
    f[2]!.settings = 0;
  },
  (f): void => {
    f[2]!.diagrams = 0;
  },
  (f): void => {
    f[2]!.queued = 0;
  },
  (f): void => {
    f.at(-1)!.round = 0;
  },
  (f): void => {
    f[2]!.workMs = 999999;
  },
  (f): void => {
    f[2]!.ms = -1;
  },
  (f): void => {
    resource(f).children = 6;
  },
  (f): void => {
    resource(f).fds = 1.5;
  },
  (f): void => {
    resource(f).threads = '10';
  },
  (f): void => {
    resource(f).cpu = null;
  },
  (f): void => {
    resource(f).elapsedMs = 0;
  },
  (f): void => {
    resource(f).elapsedMs = 1500;
  },
  (f): void => {
    resource(f).elapsedMs = 999999;
  },
  (f): void => {
    resource(f).pssMiB = 1;
  },
  (f): void => {
    resource(f).bunFds = 999;
  },
  (f): void => {
    resource(f).discoveryRetries = 4;
  },
  (f): void => {
    delete resource(f).piMiB;
  },
];
for (const mutate of invalid) {
  const frames = fixture();
  mutate(frames);
  assert.throws(() => summarize(encode(frames)));
}
for (const line of ['', 'chatter', 'null', '[]', '{', '{"ms":1e999}']) {
  const lines = encode(fixture());
  lines[1] = line;
  assert.throws(() => summarize(lines));
}
console.log('Soak summary checks passed');
