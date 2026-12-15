import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate as yieldTurn } from 'node:timers/promises';

import type { Driver } from './driver';
import verifyUnmodified from './soak/unmodified';

// Opt-in, from gpui/: TAU_PI_PATH=… bun --no-env-file long-stream-check.ts
// Requires the parent's built native binary, Linux X11, Bun and real Pi.
// driver.ts invokes cargo metadata; only the model runs on synthetic loopback.
const prompt = 'Long stream review';
const draft = 'Preserve my unsent Unicode draft — café 🌱';
const markers = ['STREAMBEGINΩ', 'STREAMMIDDLEΩ', 'STREAMTAILΩ'];
const sections = Array.from(
  { length: 32 },
  (_, index) =>
    `Paragraph ${index + 1} — café 🌱. ${' streaming'.repeat(88)}\n\n`,
);
const bursts = [
  `${markers[0]}\n\n`,
  `${sections.slice(0, 16).join('')}${markers[1]}\n\n`,
  `${sections.slice(16).join('')}${markers[2]}`,
];
const answer = bursts.join('');
interface Entry {
  type: string;
  message?: {
    role: string;
    content: { type: string; text?: string }[];
  };
}

const gates = new Map<number, () => void>();
let submissions = 0;
let stage = 'setup';
let sequence = 0;

async function step<T>(name: string, action: () => Promise<T>): Promise<T> {
  stage = name;
  sequence++;
  return action();
}

function entries(contents: string): Entry[] {
  return contents
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Entry);
}

try {
  assert(Buffer.byteLength(answer) >= 24 * 1024);
  assert(Buffer.byteLength(answer) <= 45 * 1024);
  const { withDriver } = await import('./driver');
  const { withIsolatedPi } = await import('./isolated-pi');
  const { default: seed } = await import('./bench/fixture');
  await withIsolatedPi(
    async (text, write, signal) => {
      assert(text === prompt && ++submissions === 1);
      for (const [index, burst] of bursts.entries()) {
        const points = Array.from(burst);
        for (let offset = 0; offset < points.length; offset += 32) {
          if (signal.aborted) return;
          write(points.slice(offset, offset + 32).join(''));
          await yieldTurn();
        }
        await new Promise<void>((resolve) => {
          const release = (): void => {
            signal.removeEventListener('abort', release);
            gates.delete(index);
            resolve();
          };
          gates.set(index, release);
          signal.addEventListener('abort', release, { once: true });
          if (signal.aborted) release();
        });
      }
    },
    async (profile) => {
      const { env, sessions } = await step('seed', () => seed(profile, 'gpui'));
      const session = sessions[0];
      assert(session);
      const initial = await step('snapshot', () =>
        Promise.all(sessions.map((path) => readFile(path, 'utf8'))),
      );
      const before = initial[0];
      assert(before);
      let saved = '';
      const paragraph = async (
        driver: Driver,
        index: number,
      ): Promise<void> => {
        const expected = bursts.slice(0, index + 1).join('');
        await step('paragraph-' + index, () =>
          driver.until(async () => {
            const rows = await driver.run('find role:paragraph');
            return (
              rows.filter(
                (row) =>
                  row.visible && row.label.trimEnd() === expected.trimEnd(),
              ).length === 1
            );
          }, 'exact cumulative answer'),
        );
      };
      stage = 'stream';
      await withDriver(
        env,
        async (driver) => {
          // Keep diagnostics independent of driver commands, labels and values.
          const run: typeof driver.run = (command) =>
            step('stream-command', () => driver.run(command));
          const expect: typeof driver.expect = (selector, expected) =>
            step('stream-expect', () => driver.expect(selector, expected));
          const until: typeof driver.until = (check, description) =>
            step('stream-wait', () => driver.until(check, description));
          // An existing saved identity is selectable before this reply finalizes.
          await expect('id:session-title', { label: 'Workspace overview' });
          await expect('id:composer', { value: '', focused: true });
          await run(`type ${JSON.stringify(prompt)}`);
          await expect('id:send', { disabled: null });
          await run('key enter');
          await paragraph(driver, 0);
          await expect('id:stop', { disabled: null });
          await until(async () => gates.has(0), 'first semantic gate');
          await run(`type ${JSON.stringify(draft)}`);
          await expect('id:composer', { value: draft, focused: true });
          gates.get(0)!();
          await paragraph(driver, 1);
          await until(async () => gates.has(1), 'middle semantic gate');
          stage = 'switch';
          await run('click role:button label:"Navigation review"');
          await expect('id:session-title', { label: 'Navigation review' });
          await expect('id:composer', { value: '' });
          gates.get(1)!();
          await until(async () => gates.has(2), 'background semantic gate');
          await run('click role:button label:"Workspace overview"');
          await expect('id:session-title', { label: 'Workspace overview' });
          await expect('id:composer', { value: draft });
          stage = 'find';
          await run('key secondary-f');
          await expect('id:find-input', { focused: true });
          await run(`type ${markers[0]}`);
          // Search the complete model; earlier paragraphs need not remain mounted.
          await expect('id:find-count', { label: '1 / 1' });
          await run('key escape');
          await expect('id:find-input', null);
          await expect('id:jump-to-latest');
          await run('click id:jump-to-latest');
          await paragraph(driver, 2);
          await expect('id:composer', { value: draft, focused: true });
          gates.get(2)!();
          await expect('id:send', { label: 'Send Message' });
          await step('persisted-append', () =>
            driver.until(async () => {
              const contents = await readFile(session, 'utf8');
              assert(contents.startsWith(before));
              const appended = contents.slice(before.length);
              // A read may race Pi's append; only parse complete JSONL records.
              if (!appended.endsWith('\n')) return false;
              const messages = entries(appended).flatMap((entry) =>
                entry.type === 'message' && entry.message
                  ? [entry.message]
                  : [],
              );
              if (messages[0]?.role === 'system') messages.shift();
              if (messages.length < 2) return false;
              assert.deepEqual(
                messages.map((message) => [
                  message.role,
                  typeof message.content === 'string'
                    ? message.content
                    : message.content
                        .map((part) => {
                          assert.equal(part.type, 'text');
                          return part.text;
                        })
                        .join(''),
                ]),
                [
                  ['user', prompt],
                  ['assistant', answer],
                ],
              );
              assert.equal(
                (await profile.launches()).filter(
                  (launch) => launch.session === session,
                ).length,
                1,
              );
              saved = contents;
              return true;
            }, 'exact completed JSONL'),
          );
        },
        120000,
      );
      stage = 'cold-reopen';
      await withDriver(
        { ...env, TAU_GPUI_RESUME: '1' },
        async (driver) => {
          const { expect, run } = driver;
          await step('cold-title', () =>
            expect('id:session-title', { label: 'Workspace overview' }),
          );
          await step('cold-draft', () =>
            expect('id:composer', { value: draft, focused: true }),
          );
          await step('cold-tail', async () => {
            const latest = await run('find id:jump-to-latest');
            if (latest.some((item) => item.visible))
              await run('click id:jump-to-latest');
            await paragraph(driver, 2);
          });
          await step('cold-idle', () =>
            expect('id:send', { label: 'Send Message' }),
          );
        },
        60000,
      );
      await step('final-integrity', async () => {
        assert(
          submissions === 1 && (await readFile(session, 'utf8')) === saved,
        );
        for (const [index, path] of sessions.entries()) {
          if (path !== session) await verifyUnmodified(path, initial[index]!);
        }
        assert.equal(
          (await profile.launches()).filter(
            (launch) => launch.session === session,
          ).length,
          2,
        );
      });
    },
  );
  console.log('ok GPUI long stream, draft, search, switch and cold JSONL');
} catch (error) {
  // Extract only allowlisted source coordinates, never raw stack/error content.
  const sites: string[] = [];
  if (error instanceof Error) {
    for (const line of error.stack?.split('\n') ?? []) {
      if (!/^\s*at\s/.test(line)) continue;
      const frame = line.match(
        /\/(long-stream-check|driver|isolated-pi)\.ts:(\d+):(\d+)(?:\)|\s|$)/,
      );
      if (frame) sites.push(`${frame[1]}:${frame[2]}:${frame[3]}`);
      if (sites.length === 8) break;
    }
  }
  console.error(JSON.stringify({ failed: true, step: sequence, stage, sites }));
  process.exitCode = 1;
}
