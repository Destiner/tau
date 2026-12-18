import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import type { Driver } from '../driver';
import type { withIsolatedPi } from '../isolated-pi';

type Model = Parameters<typeof withIsolatedPi>[0];
interface Message {
  role: string;
  stopReason?: string;
  content: string | { type: string; text?: string }[];
}

type Counts = { turns: number; deltas: number; queued: number };

export default function createTurns(): {
  model: Model;
  exercise(driver: Driver, round: number): Promise<void>;
  verify(sessions: string[], initial: string[]): Promise<void>;
  counts(): Counts;
} {
  const planned: string[] = [];
  const seen: string[] = [];
  const finished = new Set<string>();
  const gates = new Map<string, () => void>();
  const histories: string[][] = [[], []];
  let rounds = 0;
  let deltas = 0;
  let queued = 0;
  const reply = (prompt: string): string => `OK ${prompt}.`;
  const check = (ok: boolean): void => assert(ok, 'Soak turn invariant failed');

  const model: Model = async (prompt, write, signal) => {
    check(planned[seen.length] === prompt && !seen.includes(prompt));
    seen.push(prompt);
    const held = prompt.endsWith('a');
    let abort: (() => void) | undefined;
    const gate = held
      ? new Promise<void>((resolve) => {
          gates.set(prompt, resolve);
          abort = (): void => resolve();
          signal.addEventListener('abort', abort, { once: true });
          if (signal.aborted) resolve();
        })
      : undefined;
    try {
      check(!signal.aborted);
      write(`OK ${prompt}`);
      deltas++;
      if (gate) await gate;
      check(!signal.aborted);
      write('.');
      deltas++;
      finished.add(prompt);
    } finally {
      gates.delete(prompt);
      if (abort) signal.removeEventListener('abort', abort);
    }
  };

  async function exercise(driver: Driver, round: number): Promise<void> {
    try {
      check(Number.isInteger(round) && round === rounds);
      const { run, expect, until } = driver;
      const a = `s${round}a`;
      const b = `s${round}b`;
      const steer = `s${round}s`;
      const follow = `s${round}f`;
      const extra = round % 5 === 0 ? [steer, follow] : [];
      planned.push(a, b, ...extra);
      histories[0]!.push(a, ...extra);
      histories[1]!.push(b);
      const latest = async (): Promise<void> => {
        if ((await run('find id:jump-to-latest')).some((item) => item.visible))
          await run('click id:jump-to-latest');
      };
      const paragraph = async (text: string): Promise<void> => {
        await until(async () => {
          await latest();
          return (
            (await run('find role:paragraph')).filter(
              (item) => item.visible && item.label === text,
            ).length === 1
          );
        }, 'soak visible reply');
      };
      const absent = async (texts: string[]): Promise<void> => {
        const rows = await run('find role:paragraph');
        check(!rows.some((item) => texts.includes(item.label)));
      };
      const select = async (name: string): Promise<void> => {
        await run(`click role:button label:"${name}"`);
        await expect('id:session-title', { label: name });
        await latest();
      };
      const send = async (text: string, followUp = false): Promise<void> => {
        await expect('id:composer', { value: '', focused: true });
        await run(`type ${text}`);
        await expect('id:send', { disabled: null });
        await run(followUp ? 'key secondary-enter' : 'key enter');
        await expect('id:composer', { value: '' });
      };
      const clear = async (): Promise<void> => {
        await run('click id:composer');
        await run('key secondary-a');
        await run('key backspace');
        await expect('id:composer', { value: '', focused: true });
      };
      await expect('id:session-title', { label: 'Workspace overview' });
      await send(a);
      await paragraph(`OK ${a}`);
      check(gates.has(a));
      if (extra.length) {
        await send(steer);
        await send(follow, true);
        await expect(`role:button label:"Steering: ${steer}"`);
        await expect(`role:button label:"Follow Up 1: ${follow}"`);
        queued += 2;
      }
      await run(`type d${round}a`);
      await select('Navigation review');
      await expect('id:composer', { value: '', focused: true });
      await absent([`OK ${a}`, reply(a), ...extra.map(reply)]);
      await send(b);
      await paragraph(reply(b));
      await expect('id:send', { label: 'Send Message' });
      check(gates.has(a) && !finished.has(a));
      await run(`type d${round}b`);
      await select('Workspace overview');
      await expect('id:composer', { value: `d${round}a` });
      await absent([reply(b)]);
      const release = gates.get(a);
      check(!!release);
      release!();
      for (const prompt of [a, ...extra]) await paragraph(reply(prompt));
      await expect('id:clear', null);
      await clear();
      await expect('id:send', { label: 'Send Message' });
      await select('Navigation review');
      await expect('id:composer', { value: `d${round}b` });
      await paragraph(reply(b));
      await absent([reply(a), ...extra.map(reply)]);
      await clear();
      await select('Workspace overview');
      await expect('id:composer', { value: '', focused: true });
      check(seen.length === planned.length && finished.size === planned.length);
      check(seen.every((prompt, index) => prompt === planned[index]));
      rounds++;
    } catch (cause) {
      throw new Error('Soak turn exercise failed', { cause });
    }
  }

  async function verify(sessions: string[], initial: string[]): Promise<void> {
    try {
      check(sessions.length === 4 && new Set(sessions).size === 4);
      check(rounds > 0 && gates.size === 0);
      check(seen.length === planned.length && finished.size === planned.length);
      check(seen.every((prompt, index) => prompt === planned[index]));
      check(deltas === planned.length * 2);
      check(queued === Math.ceil(rounds / 5) * 2);
      for (const [index, path] of sessions.entries()) {
        const raw = await readFile(path, 'utf8');
        const prefix = initial[index]!;
        check(raw.startsWith(prefix) && raw.endsWith('\n'));
        const messages: Message[] = [];
        const ids = new Set<string>();
        let parent: string | undefined;
        let system = false;
        const addedAt = prefix.split('\n').length - 1;
        for (const [offset, line] of raw.slice(0, -1).split('\n').entries()) {
          const entry = JSON.parse(line) as {
            type: string;
            id: string;
            parentId: string | null;
            message?: Message;
          };
          if (!offset) {
            check(entry.type === 'session');
            continue;
          }
          check(
            !!entry.id &&
              !ids.has(entry.id) &&
              entry.parentId === (parent ?? null),
          );
          ids.add(entry.id);
          parent = entry.id;
          if (offset < addedAt || entry.type === 'thinking_level_change')
            continue;
          check(entry.type === 'message');
          const message = entry.message!;
          if (message.role === 'system') {
            // Pi records an initial context message before the first user turn.
            check(!system && !messages.length);
            system = true;
          } else {
            if (message.role === 'assistant')
              check(message.stopReason === 'stop');
            messages.push(message);
          }
        }
        const expected = (histories[index] ?? []).flatMap((prompt) => [
          prompt,
          reply(prompt),
        ]);
        check(messages.length === expected.length);
        check(
          messages.every(
            (message, offset) =>
              message.role === (offset % 2 === 0 ? 'user' : 'assistant') &&
              (typeof message.content === 'string'
                ? message.content
                : message.content
                    .map((part) => {
                      check(
                        part.type === 'text' && typeof part.text === 'string',
                      );
                      return part.text;
                    })
                    .join('')) === expected[offset],
          ),
        );
      }
    } catch (cause) {
      throw new Error('Soak persisted turn verification failed', { cause });
    }
  }

  return {
    model,
    exercise,
    verify,
    counts: (): Counts => ({ turns: seen.length, deltas, queued }),
  };
}
