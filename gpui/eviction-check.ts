// Opt in: bun --no-env-file gpui/eviction-check.ts (Linux X11, isolated real Pi).
import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { open, readFile, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import seed from './bench/fixture';
import { snapshot, type Snapshot } from './bench/process';
import type { Driver } from './driver';
import { withIsolatedPi } from './isolated-pi';
import verifyUnmodified from './soak/unmodified';

const count = 10;
const pairs = 160;
const sweeps = 3;
const metrics: {
  total: number | null;
  pi: number | null;
  complete: boolean;
}[] = [];
let peak = 0;
let respawns = 0;
let transitions = 0;
let hydrationToCheckpointMaxMs = 0;
let submissions = 0;
let stage = 0;
let phase = 'setup';
let sweep = 0;
let visit = 0;
let visits = 0;
const cwd = process.cwd();

try {
  assert.equal(process.platform, 'linux');
  assert(process.env.DISPLAY);
  // The shared driver resolves Cargo's debug target relative to its working directory.
  process.chdir(fileURLToPath(new URL('.', import.meta.url)));
  const { withDriver } = await import('./driver');
  await withIsolatedPi(
    async () => {
      submissions++;
      throw new Error('Unexpected submission');
    },
    async (profile) => {
      phase = 'seed';
      const { env, sessions } = await seed(profile, 'gpui');
      delete env.WAYLAND_DISPLAY;
      const directory = dirname(sessions[0]!);
      const registry = join(directory, '.tau-dev.json');
      const saved = JSON.parse(await readFile(registry, 'utf8')) as {
        version: number;
        activeSessionId: string;
        sessions: {
          id: string;
          path: string;
          name: string;
          archived: boolean;
        }[];
      };
      const template = (await readFile(sessions[0]!, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const originals: string[] = [];
      const drafts = Array.from(
        { length: count },
        (_, i) => `Unsent ${i}\nExact local draft ${i}.`,
      );
      // Extend only the freshly seeded private directory, before any process starts.
      const save = async (
        path: string,
        text: string,
        fresh: boolean,
      ): Promise<void> => {
        assert.equal(await realpath(dirname(path)), directory);
        const flags =
          constants.O_WRONLY |
          constants.O_NOFOLLOW |
          (fresh ? constants.O_CREAT | constants.O_EXCL : 0);
        const file = await open(path, flags, 0o600);
        try {
          const stat = await file.stat();
          assert(
            stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid!(),
          );
          assert.equal(stat.mode & 0o077, 0);
          await file.truncate(0);
          await file.writeFile(text);
        } finally {
          await file.close();
        }
      };
      const records: typeof saved.sessions = [];
      for (let i = 0; i < count; i++) {
        const id = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
        const name = `Eviction history ${i}`;
        const path =
          sessions[i] ??
          join(directory, `2026-06-15T00-00-00.000Z_${id}.jsonl`);
        const entries: Record<string, unknown>[] = [
          { ...template[0], id },
          { ...template[1], name },
        ];
        let parentId = '00000001';
        for (let pair = 1; pair <= pairs; pair++) {
          for (const role of ['user', 'assistant'] as const) {
            const entry = structuredClone(template[role === 'user' ? 2 : 3]!);
            const entryId = entries.length.toString(16).padStart(8, '0');
            const message = entry.message as Record<string, unknown>;
            message.content = [
              { type: 'text', text: `${role} eviction ${i} item ${pair}.` },
            ];
            entries.push({ ...entry, id: entryId, parentId });
            parentId = entryId;
          }
        }
        const text =
          entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n';
        await save(path, text, i >= sessions.length);
        originals.push(text);
        records.push({ id, path, name, archived: false });
      }
      saved.sessions = records;
      saved.activeSessionId = records[0]!.id;
      await save(registry, JSON.stringify(saved) + '\n', false);
      const sample = async (driver: Driver): Promise<Snapshot> =>
        snapshot(
          driver.pid,
          (await profile.launches()).map((launch) => launch.pid),
        );
      const checkpoint = async (driver: Driver): Promise<void> => {
        const value = await sample(driver);
        const complete =
          !Object.values(value.coverage).some(Boolean) &&
          value.total.memoryProcesses === value.total.processes;
        metrics.push({
          total: value.total.pssMiB,
          pi: value.groups.pi.pssMiB,
          complete,
        });
        assert(complete);
        assert.equal(value.groups.pi.processes, 7);
        assert.equal(value.groups.pi.memoryProcesses, 7);
        assert(
          value.total.pssMiB !== null &&
            Number.isFinite(value.total.pssMiB) &&
            value.total.pssMiB > 0,
        );
        assert(
          value.groups.pi.pssMiB !== null &&
            Number.isFinite(value.groups.pi.pssMiB) &&
            value.groups.pi.pssMiB > 0,
        );
      };
      for (let launch = 0; launch < 2; launch++) {
        stage = launch + 1;
        phase = 'launch';
        sweep = 0;
        visit = 0;
        await withDriver(
          env,
          async (driver) => {
            const initial = launch ? count - 1 : 0;
            const visited = new Set<number>([initial]);
            const previous = new Map<number, string>();
            phase = 'startup';
            await driver.expect('id:session-title', {
              label: records[initial]!.name,
            });
            await driver.expect('id:composer', { focused: true });
            for (let sweepIndex = 0; sweepIndex < sweeps; sweepIndex++) {
              sweep = sweepIndex + 1;
              for (let i = 0; i < count; i++) {
                visit = i + 1;
                phase = 'select';
                const record = records[i]!;
                const before = await sample(driver);
                const old = previous.get(i);
                await driver.expect(`role:button label:"${record.name}"`);
                await driver.run(`click role:button label:"${record.name}"`);
                phase = 'title';
                await driver.expect('id:session-title', { label: record.name });
                phase = 'composer';
                const expectedDraft = launch || sweep > 1 ? drafts[i]! : '';
                try {
                  await driver.expect('id:composer', {
                    focused: true,
                    value: expectedDraft,
                  });
                } catch (cause) {
                  for (const selector of [
                    'id:composer',
                    'id:send',
                    'id:session-title',
                    'id:feedback-dialog',
                    'id:retry',
                    'id:find-input',
                    'id:palette',
                    'role:alert',
                    'role:paragraph',
                  ]) {
                    const elements = await driver.run('find ' + selector);
                    const [node] = elements;
                    console.error(
                      JSON.stringify({
                        selector,
                        count: elements.length,
                        visible: node?.visible,
                        focused: node?.focused,
                        disabled: node?.disabled,
                        expected:
                          selector === 'id:composer'
                            ? node?.value === expectedDraft
                            : undefined,
                      }),
                    );
                  }
                  throw cause;
                }
                phase = 'send control';
                await driver.expect('id:send', { label: 'Send Message' });
                phase = 'hydrate';
                await driver.until(
                  async () =>
                    (await driver.run('find role:paragraph')).some(
                      (row) =>
                        row.label === `assistant eviction ${i} item ${pairs}.`,
                    ),
                  'History tail',
                );
                const hydratedAt = performance.now();
                const hydrated = await sample(driver);
                peak = Math.max(peak, hydrated.groups.pi.processes);
                phase = 'search';
                await driver.run('key secondary-f');
                await driver.expect('id:find-input', { focused: true });
                // Find retains its query; a genuine change must request the offscreen reveal again.
                await driver.run('key secondary-a');
                await driver.run('key backspace');
                await driver.expect('id:find-input', { value: '' });
                await driver.run(`type user eviction ${i} item`);
                await driver.expect('id:find-input', {
                  value: `user eviction ${i} item`,
                });
                await driver.expect('id:find-count', { label: `1 / ${pairs}` });
                await driver.until(
                  async () =>
                    (await driver.run('find role:paragraph')).some(
                      (row) => row.label === `user eviction ${i} item 1.`,
                    ),
                  'History head',
                );
                phase = 'latest';
                await driver.run('key escape');
                await driver.expect('id:jump-to-latest');
                await driver.run('click id:jump-to-latest');
                await driver.until(
                  async () =>
                    (await driver.run('find role:paragraph')).some(
                      (row) =>
                        row.label === `assistant eviction ${i} item ${pairs}.`,
                    ),
                  'Latest restored',
                );
                phase = 'draft';
                if (!launch && sweep === 1) {
                  await driver.run('click id:composer');
                  await driver.expect('id:composer', {
                    focused: true,
                    value: '',
                  });
                  const [first, second] = drafts[i]!.split('\n');
                  await driver.run(`type ${first}`);
                  await driver.run('key shift-enter');
                  await driver.run(`type ${second}`);
                }
                phase = 'verify draft';
                await driver.expect('id:composer', { value: drafts[i]! });
                phase = 'verify send';
                await driver.expect('id:send', { disabled: null });
                visited.add(i);
                phase = 'settle';
                let stable = 0;
                let identity = '';
                let settled = hydrated;
                await driver.until(async () => {
                  settled = await sample(driver);
                  peak = Math.max(peak, settled.groups.pi.processes);
                  const key = settled.processes
                    .filter((p) => p.group === 'pi')
                    .map((p) => `${p.pid}:${p.startTicks}`)
                    .join(',');
                  const bounded =
                    settled.groups.pi.processes === Math.min(visited.size, 7);
                  stable = bounded && key === identity ? stable + 1 : 0;
                  identity = key;
                  return stable >= 2;
                }, 'Bounded hydrated runtimes');
                transitions += Number(
                  hydrated.groups.pi.processes !== settled.groups.pi.processes,
                );
                hydrationToCheckpointMaxMs = Math.max(
                  hydrationToCheckpointMaxMs,
                  Math.round(performance.now() - hydratedAt),
                );
                phase = 'identity';
                const live = settled.processes.filter((p) => p.group === 'pi');
                const current = (await profile.launches())
                  .filter((p) => p.session === record.path)
                  .reverse()
                  .find((p) => live.some((q) => q.pid === p.pid));
                assert(current);
                const identityOf = (p: {
                  pid: number;
                  startTicks: number;
                }): string => `${p.pid}:${p.startTicks}`;
                const currentIdentity = identityOf(
                  live.find((p) => p.pid === current.pid)!,
                );
                if (
                  old !== undefined &&
                  !before.processes.some((p) => identityOf(p) === old)
                ) {
                  assert.notEqual(currentIdentity, old);
                  respawns++;
                }
                previous.set(i, currentIdentity);
                // Immediate revisit must reuse the selected, hydrated runtime.
                phase = 'revisit';
                const launches = (await profile.launches()).length;
                await driver.run(`click role:button label:"${record.name}"`);
                await driver.expect('id:session-title', { label: record.name });
                await driver.expect('id:composer', {
                  focused: true,
                  value: drafts[i]!,
                });
                let reused = 0;
                await driver.until(async () => {
                  const value = await sample(driver);
                  const logged = await profile.launches();
                  assert.equal(logged.length, launches);
                  const selected = value.processes.find(
                    (p) =>
                      p.group === 'pi' && identityOf(p) === currentIdentity,
                  );
                  reused =
                    selected &&
                    logged.some(
                      (p) =>
                        p.session === record.path && p.pid === selected.pid,
                    )
                      ? reused + 1
                      : 0;
                  return reused >= 3;
                }, 'Selected runtime reused');
                assert.equal((await profile.launches()).length, launches);
                visits++;
              }
              phase = 'checkpoint';
              await checkpoint(driver);
            }
            phase = 'quit';
          },
          360000,
          'shortcut',
        );
        phase = 'jsonl';
        for (let i = 0; i < count; i++) {
          visit = i + 1;
          await verifyUnmodified(records[i]!.path, originals[i]!);
        }
      }
      phase = 'final';
      assert.equal(visits, count * sweeps * 2);
      assert(respawns > 0);
      assert.equal(submissions, 0);
    },
  );
  console.log(
    JSON.stringify({
      ok: true,
      visits,
      peak,
      respawns,
      transitions,
      hydrationToCheckpointMaxMs,
      metrics,
    }),
  );
} catch (error) {
  const line =
    error instanceof Error
      ? error.stack?.match(/eviction-check\.ts:(\d+)/)?.[1]
      : undefined;
  console.log(
    JSON.stringify({
      ok: false,
      line,
      stage,
      phase,
      sweep,
      visit,
      visits,
      peak,
      respawns,
      transitions,
    }),
  );
  process.exitCode = 1;
} finally {
  process.chdir(cwd);
}
