import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';

import { withIsolatedPi, type Profile } from '../isolated-pi';

import seed from './fixture';
import { interval, parseStat, snapshot, type Snapshot } from './process';

type Shell = 'tauri' | 'gpui';
type Area = [number, number, number, number, number, number];
type Op = 'tap' | 'watch' | 'resize' | 'type' | 'wheel' | 'send' | 'close';

const run = promisify(execFile);
const now = (): number => performance.now();
const prompt = 'm'.repeat(16);
const chunks = Array.from(
  { length: 120 },
  (_, i) => `${i && i % 10 === 0 ? '\n\n' : ''}unit ${i} `,
);
chunks.push('\n\n' + 'M'.repeat(50));
const binaries = {
  gpui: 'gpui/target/release/tau-gpui-spike',
  tauri: 'src-tauri/target/release/tau',
};
const repo = join(import.meta.dirname, '../..');
let stage = 'prepare';

// Each rectangle ends in its expected range of dark pixels. These are separate
// regions in the rendered reply, not the title, selection or loading indicator.
const overview: Area = [340, 127, 165, 22, 265, 400];
const navigation: Area = [600, 151, 330, 36, 1100, 1650];
const ready: Area = [270, 711, 50, 21, 30, 68];
const diagram: Area = [635, 140, 220, 55, 350, 480];
const lastRow: Area = [341, 540, 201, 23, 360, 510];
const composer: Area = [270, 630, 400, 25, 11, 40];

function xdo(...args: string[]): string {
  return execFileSync('xdotool', args, {
    encoding: 'utf8',
    timeout: 2000,
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

async function attach(pid: number): Promise<string> {
  const start = now();
  while (now() - start < 15000) {
    let id = '';
    try {
      id = xdo(
        'search',
        '--onlyvisible',
        '--all',
        '--pid',
        String(pid),
        '--name',
        '^Tau$',
      );
    } catch {
      // The hidden Tauri window is not a ready frame.
    }
    if (id) {
      assert(/^\d+$/.test(id));
      xdo('windowfocus', id, 'mousemove', '--window', id, '160', '360');
      return id;
    }
    await wait(8);
  }
  throw new Error('Missing desktop window');
}

async function configure(
  env: NodeJS.ProcessEnv,
  shell: Shell,
): Promise<number> {
  env.SHELL = '/bin/sh';
  env.GDK_BACKEND = 'x11';
  env.GTK_THEME = 'Adwaita:light';
  delete env.WAYLAND_DISPLAY;
  if (shell === 'gpui') return 0;
  // Match the native 1100 x 740 viewport, allowing for GTK's menu bar.
  const dir = join(env.XDG_CONFIG_HOME!, 'com.destiner.tau');
  await mkdir(dir, { mode: 0o700 });
  await writeFile(
    join(dir, '.window-state.json'),
    JSON.stringify({
      main: {
        width: 1100,
        height: 765,
        x: 410,
        y: 120,
        prev_x: 410,
        prev_y: 120,
        decorated: true,
        visible: true,
        fullscreen: false,
        maximized: false,
      },
    }),
    { flag: 'wx', mode: 0o600 },
  );
  return 25;
}

async function verifyReply(path: string): Promise<void> {
  const rows = (await readFile(path, 'utf8'))
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line))
    // Pi may persist an additional system entry when restoring a seed.
    .filter(
      (entry) => entry.type === 'message' && entry.message.role !== 'system',
    );
  assert.equal(rows.length, 4);
  for (const [i, wanted] of [prompt, chunks.join('')].entries()) {
    const { role, content } = rows[i + 2].message;
    assert(role === (i ? 'assistant' : 'user'));
    assert(
      content
        .map((block: { text?: string }) => block.text)
        .join('')
        .trim() === wanted,
    );
  }
}

async function sustainedScroll(
  helper: string,
  pid: number,
  xid: string,
  top: number,
  sample: () => Promise<Snapshot>,
): Promise<object> {
  const start = await sample();
  const { stdout } = await run(
    helper,
    [pid, xid, 'sustain', 340, 120 + top, 380, 180, 0, 0, 735, 389 + top].map(
      String,
    ),
    { timeout: 15000 },
  );
  const cpu = interval(start, await sample());
  assert(!cpu.coverage.partial);
  const observation = JSON.parse(stdout) as Record<string, unknown>;
  const count = (key: string): number => {
    const n = observation[key];
    assert(typeof n === 'number' && Number.isSafeInteger(n) && n >= 0);
    return n;
  };
  assert(
    count('countRequested') === 160 &&
      count('countSent') >= 144 &&
      count('countSent') + count('missed') === 160,
  );
  assert(
    count('changedSamples') >= 16 &&
      count('samples') >= count('changedSamples') &&
      count('changedPixels') > 100,
    'Insufficient transcript motion',
  );
  const nonnegative = (n: unknown): n is number =>
    typeof n === 'number' && Number.isFinite(n) && n >= 0;
  for (const field of [
    'elapsedMs',
    'firstChangeMs',
    'lastChangeMs',
    'maxDispatchGapMs',
    'maxInjectionMs',
    'maxCaptureMs',
    'tailUnchangedMs',
    'maxObservationGapMs',
    'maxNoChangeDuringDispatchMs',
  ])
    assert(nonnegative(observation[field]));
  for (const field of ['dispatchIntervalsMs', 'changeGapsMs']) {
    const q = observation[field] as Record<string, unknown>;
    const values = ['min', 'p50', 'p95', 'max'].map((k) => q[k]);
    assert(
      values.every(nonnegative) &&
        values.every((v, i) => !i || v >= values[i - 1]!),
    );
  }
  return { observation, cpu };
}

async function measure(shell: Shell, helper: string): Promise<void> {
  stage = 'profile';
  const emitted: number[] = [];
  await withIsolatedPi(
    async (text, write, signal) => {
      assert(!emitted.length && text === prompt);
      for (const [index, chunk] of chunks.entries()) {
        assert(!signal.aborted);
        emitted.push(now());
        write(chunk);
        if (index + 1 < chunks.length) await wait(32);
      }
    },
    async (profile: Profile) => {
      const { env, sessions } = await seed(profile, shell);
      const top = await configure(env, shell);
      stage = 'launch';
      const start = now();
      const app = spawn(join(repo, binaries[shell]), [], {
        env,
        cwd: env.HOME,
        detached: true,
        stdio: 'ignore',
      });
      const closed = once(app, 'exit');
      void closed.catch(() => undefined);
      const pid = app.pid;
      assert(pid && pid > 1);
      const kill = (): void => {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          /* already gone */
        }
      };
      process.once('SIGINT', kill);
      process.once('SIGTERM', kill);
      const deadline = setTimeout(kill, 120000);
      try {
        const xid = await attach(pid);
        const shown = now() - start;
        const times: Record<string, number[]> = {};
        const gaps: number[] = [];
        const maxGaps: Record<string, number> = {};
        // Compare same-window dark-glyph masks, never glyph counts alone,
        // for revisited responses and the returned unsent draft.
        const masks = new Map<string, number>();
        async function probe(
          name: string,
          mode: Op,
          [x, y, w, h, low, high]: Area,
          a = 0,
          b = 0,
        ): Promise<void> {
          stage = name;
          const { stdout } = await run(
            helper,
            [pid, xid, mode, x, y + top, w, h, low, high, a, b].map(String),
            { timeout: 25000 },
          );
          if (mode === 'close') return;
          const rows = stdout.trim().split('\n');
          assert.equal(rows.length, mode === 'type' ? a : 1);
          for (const [index, row] of rows.entries()) {
            const [latency, gap, longest, mask] = row.split(' ').map(Number);
            assert(
              latency! >= 0 &&
                gap! >= 0 &&
                longest! >= gap! &&
                Number.isInteger(mask),
            );
            maxGaps[name] = Math.max(maxGaps[name] ?? 0, longest!);
            if (
              name !== 'longType' &&
              (mode !== 'type' || index === rows.length - 1)
            ) {
              const key = [x, y, w, h].join(':');
              if (masks.has(key)) assert.equal(mask, masks.get(key));
              else masks.set(key, mask!);
            }
            gaps.push(gap!);
            if (mode !== 'watch') (times[name] ??= []).push(latency!);
          }
        }
        const choose = (
          name: string,
          row: number,
          target: Area,
        ): Promise<void> => probe(name, 'tap', target, 78, 82 + row * 29 + top);
        const identities = new Map<number, number>();
        const sample = async (count: number): Promise<Snapshot> => {
          const launches = await profile.launches(shell);
          assert.equal(launches.length, count);
          for (const launch of launches)
            assert(launch.session && sessions.includes(launch.session));
          const shot = await snapshot(
            pid,
            launches.map((l) => l.pid),
          );
          assert(
            !shot.coverage.rootMissing && !shot.coverage.unstableProcesses,
          );
          assert.equal(shot.groups.pi.processes, count);
          assert.equal(
            new Set(launches.map((item) => item.session)).size,
            count,
          );
          for (const launch of launches) {
            const child = shot.processes.find(
              (p) => p.pid === launch.pid && p.group === 'pi',
            );
            assert(child);
            if (identities.has(child.pid))
              assert.equal(identities.get(child.pid), child.startTicks);
            identities.set(child.pid, child.startTicks);
          }
          assert.equal(identities.size, count);
          assert(
            shot.groups[shell === 'gpui' ? 'bun' : 'webkit'].processes > 0,
          );
          assert.equal(shot.total.memoryProcesses, shot.total.processes);
          return shot;
        };
        await probe('historyReady', 'watch', overview);
        const readable = now() - start;
        await probe('modelReady', 'watch', ready);
        const modelReady = now() - start;
        await wait(1500);
        const idle = await sample(1);
        await wait(2000);
        const single = await sample(1);
        await choose('openSecond', 1, navigation);
        await wait(900);
        await probe('secondReady', 'watch', ready);
        await probe(
          'narrow',
          'resize',
          [340, 201, 410, 42, 350, 2500],
          830,
          740 + top,
        );
        await wait(220);
        await probe(
          'wide',
          'resize',
          [342, 149, 450, 17, 550, 1150],
          1100,
          740 + top,
        );
        await wait(250);
        for (let i = 0; i < 5; i++) {
          await choose('switch', i % 2, i % 2 ? navigation : overview);
          await wait(170);
        }
        await probe('type', 'type', composer, prompt.length, 105);
        await wait(180);
        const before = await sample(2);
        await probe('firstReply', 'send', [342, 243, 135, 54, 60, 700]);
        await wait(200);
        const firstKey = emitted.length;
        await probe('streamType', 'type', composer, 16, 105);
        const lastKey = emitted.length;
        assert(firstKey > 0 && lastKey > firstKey && lastKey < chunks.length);
        await probe('lastReply', 'watch', [870, 512, 76, 60, 80, 300]);
        const lastReply = now() - emitted.at(-1)!;
        assert.equal(emitted.length, chunks.length);
        const after = await sample(2);
        await wait(500);
        await verifyReply(sessions[0]!);
        await choose('diagram', 3, diagram);
        await wait(700);
        await probe('diagramSettled', 'watch', diagram);
        await probe('diagramReady', 'watch', ready);
        await choose('openLong', 2, lastRow);
        await wait(1200);
        await probe('historySettled', 'watch', lastRow);
        await probe('longReady', 'watch', ready);
        const loaded = await sample(4);
        await probe('longType', 'type', composer, 5, 150);
        await wait(450);
        let scroll: object | undefined;
        if (process.env.TAU_BENCH_SUSTAIN === '1') {
          stage = 'sustainedScroll';
          scroll = await sustainedScroll(helper, pid, xid, top, () =>
            sample(4),
          );
        } else {
          await probe(
            'wheel',
            'wheel',
            [341, 482, 199, 17, 24, 1500],
            735,
            389 + top,
          );
        }
        await wait(500);
        await choose('leaveLong', 1, navigation);
        await wait(450);
        await choose('returnDraft', 0, [270, 630, 400, 25, 255, 455]);
        await wait(500);
        await probe('draftSettled', 'watch', [270, 630, 400, 25, 255, 455]);
        const final = await sample(4);
        await probe('close', 'close', overview);
        const [code] =
          (await Promise.race([
            closed,
            wait(8000, undefined, { ref: false }),
          ])) ?? [];
        assert.equal(code, 0);
        stage = 'cleanup';
        // WebKit can release helpers just after GTK exits; don't count zombies
        // awaiting reaping or recycled PIDs as application processes.
        const cleanup = now();
        for (const p of final.processes) {
          for (;;) {
            const data = await readFile(`/proc/${p.pid}/stat`, 'utf8').catch(
              (error: NodeJS.ErrnoException) => {
                if (error.code !== 'ENOENT') throw error;
                return '';
              },
            );
            if (
              !data ||
              data.slice(data.lastIndexOf(')') + 2).startsWith('Z ') ||
              parseStat(data).startTicks !== p.startTicks
            )
              break;
            assert(now() - cleanup < 5000);
            await wait(40);
          }
        }
        // A different workload must never enter the paired latency summary.
        if (scroll) {
          console.log(JSON.stringify({ shell, scroll }));
          return;
        }
        const memory = ({
          groups,
          total,
          coverage,
          samplingMs,
        }: Snapshot): object => ({
          mib: total.pssMiB,
          count: total.processes,
          coverage,
          samplingMs,
          groups: Object.fromEntries(
            Object.entries(groups).map(([key, value]) => [key, value.pssMiB]),
          ),
        });
        console.log(
          JSON.stringify({
            shell,
            shown,
            readable,
            modelReady,
            times,
            gaps,
            maxGaps,
            stream: {
              chunks: emitted.length,
              duration: emitted.at(-1)! - emitted[0]!,
              firstKey,
              lastKey,
              lastReply,
            },
            idle: interval(idle, single),
            busy: interval(before, after),
            single: memory(single),
            before: memory(before),
            after: memory(after),
            loaded: memory(loaded),
            final: memory(final),
          }),
        );
      } finally {
        clearTimeout(deadline);
        process.off('SIGINT', kill);
        process.off('SIGTERM', kill);
        if (app.exitCode === null && app.signalCode === null) kill();
        await closed.catch(() => undefined);
      }
    },
  );
}

const shell = process.argv[2];
assert(shell === 'tauri' || shell === 'gpui', 'Expected tauri or gpui');
assert(
  process.platform === 'linux' &&
    process.env.DISPLAY &&
    process.env.TAU_BENCH_X11 === '1',
  'Use an isolated Linux X11 display and opt into input injection with TAU_BENCH_X11=1',
);
const dir = await mkdtemp(join(tmpdir(), 'tau-pixels-'));
try {
  const helper = join(dir, 'pixels');
  execFileSync('cc', [
    '-std=gnu11',
    '-Wall',
    '-Wextra',
    '-Werror',
    '-O2',
    join(import.meta.dirname, 'pixels.c'),
    '-o',
    helper,
    '-lX11',
    '-lXtst',
  ]);
  await measure(shell, helper);
} catch (error) {
  const details = error as { stderr?: string; code?: string };
  const reason = details.stderr?.match(
    /^(Target timed out: before=\d+ after=\d+|Target already visible|Unexpected window owner|Pointer or modifier interference|Benchmark window lost focus)/,
  )?.[1];
  console.error(
    `Benchmark failed: ${shell} ${stage} ${reason ?? details.code ?? 'unexpected failure'}`,
  );
  process.exitCode = 1;
} finally {
  await rm(dir, { recursive: true, force: true });
}
