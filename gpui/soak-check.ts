import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';

import seed from './bench/fixture';
import { withDriver } from './driver';
import { withIsolatedPi } from './isolated-pi';
import visitHistory from './soak/history';
import createMonitor from './soak/resources';
import visitSettings from './soak/settings';
import createTurns from './soak/turns';

const turns = createTurns();
const measure = createMonitor();
const draft = 'Still local after the last round';
const rounds = Number(process.env.TAU_GPUI_SOAK_ROUNDS ?? 3);
const cadence = Number(process.env.TAU_GPUI_SOAK_INTERVAL_MS ?? 0);
const started = performance.now();
let stage = 'setup';
let round = 0;
let settings = 0;
let diagrams = 0;
function report(data: object): void {
  console.log(
    JSON.stringify({
      stage,
      round,
      ms: Math.round(performance.now() - started),
      ...turns.counts(),
      settings,
      diagrams,
      ...data,
    }),
  );
}

try {
  assert(Number.isSafeInteger(rounds) && rounds > 0 && rounds <= 400);
  assert(Number.isSafeInteger(cadence) && cadence >= 0 && cadence <= 60000);
  report({ rounds, cadence });
  await withIsolatedPi(turns.model, async (profile) => {
    const { env, sessions } = await seed(profile, 'gpui', 'mixed');
    const initial = await Promise.all(
      sessions.map((path) => readFile(path, 'utf8')),
    );
    stage = 'launch';
    await withDriver(
      env,
      async (driver) => {
        await driver.expect('id:composer', { focused: true, value: '' });
        let baseline = 0;
        let initialFds = 0;
        for (; round < rounds; round++) {
          if (round && cadence)
            await wait(
              Math.max(0, baseline + round * cadence - performance.now()),
            );
          const begin = performance.now();
          stage = 'turns';
          await turns.exercise(driver, round);
          stage = 'history';
          await visitHistory(driver, round);
          if (round % 2 === 0) diagrams += 2;
          if (round % 4 === 0) {
            stage = 'settings';
            await visitSettings(driver);
            settings++;
          }
          stage = 'checkpoint';
          const workMs = Math.round(performance.now() - begin);
          const launches = await profile.launches();
          assert(
            sessions.every((path) =>
              launches.some((child) => child.session === path),
            ),
          );
          const resources = await measure(driver.pid, launches);
          if (!round) {
            baseline = performance.now();
            initialFds = resources.fds;
          }
          report({ workMs, resources });
          assert(
            resources.fds <= initialFds + 16 && resources.pssMiB <= 1400,
            'Resource growth exceeded limit',
          );
        }
        stage = 'quit';
        await driver.run(`type ${draft}`);
        await driver.expect('id:composer', { value: draft, focused: true });
      },
      120000 + rounds * Math.max(15000, cadence + 3000),
      'shortcut',
    );
    stage = 'reopen';
    await withDriver(
      env,
      async ({ expect, run, until }) => {
        await expect('id:session-title', { label: 'Workspace overview' });
        await expect('id:composer', { value: draft, focused: true });
        await expect('id:review-queue', null);
        const last = rounds - 1;
        for (const suffix of [last % 5 === 0 ? 'f' : 'a', 'b']) {
          if (suffix === 'b') {
            await run('click role:button label:"Navigation review"');
            await expect('id:session-title', { label: 'Navigation review' });
            await expect('id:composer', { value: '', focused: true });
          }
          await until(
            async () =>
              (await run('find role:paragraph')).some(
                (p) => p.visible && p.label === `OK s${last}${suffix}.`,
              ),
            'cold tail',
          );
        }
        await run('click role:button label:"Workspace overview"');
        await expect('id:session-title', { label: 'Workspace overview' });
        // Keep the host running for several heartbeat periods after bootstrap.
        await wait(2000);
        await expect('id:composer', { value: draft, focused: true });
        await expect('id:review-queue', null);
        await expect('id:clear', null);
        await expect('id:send', { label: 'Send Message', disabled: null });
      },
      60000,
    );
    stage = 'verify';
    await turns.verify(sessions, initial);
  });
  stage = 'complete';
  report({});
} catch (error) {
  // Frame positions identify failed assertions without logging driver input, paths or values.
  const sites: string[] = [];
  for (
    let e: unknown = error;
    e instanceof Error && sites.length < 8;
    e = e.cause
  ) {
    const frame = e.stack?.match(
      /\/(history|resources|settings|turns|soak-check)\.ts:(\d+):\d+/,
    );
    if (!frame) break;
    sites.push(`${frame[1]}:${frame[2]}`);
  }
  report({ failed: true, sites });
  process.exitCode = 1;
}
