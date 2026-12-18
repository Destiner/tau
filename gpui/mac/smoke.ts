import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';

import sharedFixture from './shared-smoke';
import workspace from './workspace';

const poison = 'tau-smoke-poison-do-not-load';
const stages = new Set([
  'ready',
  'settings',
  'shortlist-saved',
  'shortlist-restored',
  'shortlist-closed',
  'provider-form',
  'provider-saved',
  'provider-restored',
  'provider-confirmation',
  'provider-cancelled',
  'provider-removed',
  'sent',
  'streaming',
  'confirming',
  'cancelled',
  'idle',
  'models',
  'reply',
  'complete',
  'frame',
  'project',
  'focused',
  'edited',
  'attached',
  'file-preview',
  'file-closed',
  'drained',
  'timeout',
  'saved',
  'restored',
  'failed',
]);

async function snapshot(directory: string): Promise<string> {
  const entries = await readdir(directory, { withFileTypes: true });
  const result: unknown[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      result.push([entry.name, 'directory', await snapshot(path)]);
    } else {
      assert(entry.isFile(), 'Poisoned directory changed type');
      result.push([
        entry.name,
        'file',
        createHash('sha256')
          .update(await readFile(path))
          .digest('hex'),
      ]);
    }
  }
  return JSON.stringify(result);
}

async function smoke(): Promise<void> {
  const [app, pi, option] = process.argv.slice(2);
  const crash = option === '--crash';
  const busy = option === '--busy';
  const window = crash || busy || option === '--window';
  const mode = option ?? '--session';
  let canRemove = true;
  let release: (() => void) | undefined;
  let children: number[] = [];
  assert(
    process.argv.length === (window ? 5 : 4) && app && pi,
    'Invalid arguments',
  );
  assert(isAbsolute(app) && isAbsolute(pi), 'Absolute arguments required');
  assert(pi.endsWith('/dist/bundle/cli.js'), 'Direct Pi bundle required');
  const bun = (
    globalThis as unknown as {
      Bun: { which: (name: string) => string | null };
    }
  ).Bun;
  const found = bun.which('node');
  assert(found && isAbsolute(found), 'External Node required');
  const node = await realpath(found);
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tau-gpui-smoke-')));
  const poisoned = join(root, 'poisoned');
  const cwd = join(poisoned, 'cwd');
  const home = join(root, 'home');
  const temporary = join(root, 'tmp');
  const config = join(poisoned, 'config');
  const data = join(home, '.local/share');
  const cache = join(poisoned, 'cache');
  let requests = 0;
  let replied = 0;
  let modelFailed = false;
  const fixture = window ? undefined : sharedFixture(poison, temporary);
  const server = createServer((request, response) => {
    if (fixture) {
      fixture.handle(request, response);
      return;
    }
    void (async (): Promise<void> => {
      requests++;
      assert.equal(requests, 1, 'Model replay rejected');
      assert.equal(request.headers.authorization, 'Bearer tau-fixture-auth');
      assert.equal(request.method, 'POST', 'Unexpected model method');
      assert.equal(
        request.url,
        '/v1/chat/completions',
        'Unexpected model route',
      );
      let size = 0;
      const chunks: Buffer[] = [];
      for await (const chunk of request) {
        const bytes = Buffer.isBuffer(chunk)
          ? chunk
          : Buffer.from(chunk as string);
        size += bytes.length;
        assert(size <= 1024 * 1024, 'Model request too large');
        chunks.push(bytes);
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      assert(!raw.includes(poison), 'Poisoned context reached model');
      const body = JSON.parse(raw) as {
        model: string;
        stream: boolean;
        messages: {
          role: string;
          content: string | { type: string; text?: string }[];
        }[];
      };
      assert.equal(body.model, 'tau-live', 'Unexpected model');
      assert.equal(body.stream, true, 'Streaming required');
      const users = body.messages.filter((message) => message.role === 'user');
      assert.equal(users.length, 1, 'Replayed prompt rejected');
      assert(
        !body.messages.some((message) => message.role === 'assistant'),
        'Replayed reply rejected',
      );
      const content = users[0]?.content;
      const prompt =
        typeof content === 'string'
          ? content
          : content
              ?.map((part) => {
                assert.equal(part.type, 'text', 'Nontext prompt rejected');
                assert(typeof part.text === 'string', 'Missing prompt text');
                return part.text;
              })
              .join('');
      assert.equal(prompt, 'Smoke prompt', 'Unexpected synthetic prompt');
      response.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store',
      });
      const delta = (
        value: Record<string, string>,
        finish: string | null = null,
      ): void => {
        response.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-desktop',
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: 'tau-live',
            choices: [{ index: 0, delta: value, finish_reason: finish }],
          })}\n\n`,
        );
      };
      delta({ role: 'assistant', content: '' });
      delta({ content: 'Smoke reply' });
      if (busy)
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      delta({}, 'stop');
      response.end('data: [DONE]\n\n');
      replied++;
    })().catch(() => {
      modelFailed = true;
      if (!response.headersSent) response.writeHead(400);
      response.end();
    });
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 10_000;
  try {
    for (const directory of [cwd, config, cache, temporary]) {
      await mkdir(directory, { recursive: true });
    }
    for (const directory of [cwd, config]) {
      await writeFile(join(directory, 'AGENTS.md'), poison);
      await writeFile(join(directory, '.env'), `TAU_SMOKE_POISON=${poison}\n`);
      await writeFile(
        join(directory, 'settings.json'),
        JSON.stringify({ smokePoison: poison }),
      );
      await writeFile(join(directory, 'auth.json'), '{}\n');
    }
    const before = await snapshot(poisoned);
    await new Promise<void>((accept, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        accept();
      });
    });
    const address = server.address();
    assert(address && typeof address !== 'string', 'Missing loopback listener');
    const files = await workspace(home, address.port, window);
    // Match a globally installed CLI, including the npm launcher symlink.
    const bin = join(root, 'bin');
    await mkdir(bin);
    await symlink(pi, join(bin, 'pi'));
    // Ordinary production paths under a disposable HOME. No caller credentials.
    const env: NodeJS.ProcessEnv = {
      ...(window && process.platform === 'linux'
        ? {
            DISPLAY: process.env.DISPLAY,
            XAUTHORITY: process.env.XAUTHORITY,
            MESA_SHADER_CACHE_DIR: temporary,
          }
        : {}),
      PATH: [bin, dirname(node), '/usr/bin', '/bin'].join(':'),
      SHELL: '/usr/bin/false',
      HOME: home,
      USERPROFILE: home,
      TMPDIR: temporary,
      TMP: temporary,
      TEMP: temporary,
      XDG_CONFIG_HOME: config,
      XDG_DATA_HOME: data,
      XDG_CACHE_HOME: cache,
      ...(window
        ? { PI_CODING_AGENT_DIR: join(home, 'Custom Pi', 'agent') }
        : {}),
      PI_OFFLINE: '1',
      PI_TELEMETRY: '0',
      NO_PROXY: '127.0.0.1,localhost',
      LANG: 'en_US.UTF-8',
    };
    await new Promise<void>((accept, reject) => {
      canRemove = false;
      const timeout = window ? 60_000 : 120_000;
      const child = spawn(join(app, 'Contents', 'MacOS', 'tau'), [mode], {
        cwd,
        env,
        stdio: ['ignore', 'ignore', 'pipe'],
        timeout,
        killSignal: 'SIGKILL',
      });
      const deadline = setTimeout(() => {
        child.kill('SIGKILL');
        child.stderr?.destroy();
        reject(new Error('desktop did not close'));
      }, timeout + 5000);
      let killed = false;
      let pending = '';
      let dropping = false;
      const seen = new Set<string>();
      child.stderr?.on('data', (bytes: Buffer) => {
        // Only explicit bounded stage tokens may leave this process.
        for (const character of bytes.toString('utf8')) {
          if (character === '\n') {
            const stage = pending.startsWith('smoke: ')
              ? pending.slice(7).trim()
              : '';
            if (!dropping && stages.has(stage) && !seen.has(stage)) {
              seen.add(stage);
              if (busy && stage === 'cancelled') release?.();
              if (crash && stage === 'focused' && child.pid) {
                try {
                  children = execFileSync(
                    '/usr/bin/pgrep',
                    ['-P', String(child.pid)],
                    {
                      encoding: 'utf8',
                      timeout: 2000,
                      stdio: ['ignore', 'pipe', 'ignore'],
                    },
                  )
                    .trim()
                    .split(/\s+/)
                    .map(Number);
                  // Only signal the handle we own. Never signal discovered processes.
                  if (
                    children.length >= 2 &&
                    children.every((n) => Number.isInteger(n) && n > 1)
                  )
                    killed = child.kill('SIGKILL');
                } catch {
                  child.kill('SIGKILL');
                }
              }
              console.log(`smoke: ${stage}`);
            }
            pending = '';
            dropping = false;
          } else if (pending.length < 128 && !dropping) {
            pending += character;
          } else {
            pending = '';
            dropping = true;
          }
        }
      });
      child.once('error', () => reject(new Error('desktop launch failed')));
      child.once('close', (code, signal) => {
        clearTimeout(deadline);
        if (crash) {
          if (
            killed &&
            signal === 'SIGKILL' &&
            children.length >= 2 &&
            seen.has('focused')
          )
            accept();
          else reject(new Error('Abrupt exit not verified'));
          return;
        }
        const steps = window
          ? ['frame', 'project', 'focused', 'edited', 'drained']
          : [
              'shortlist-saved',
              'provider-form',
              'provider-saved',
              'attached',
              'file-preview',
              'file-closed',
              'restored',
              'shortlist-restored',
              'provider-restored',
              'provider-confirmation',
              'provider-cancelled',
              'provider-removed',
              'complete',
            ];
        if (busy)
          steps.push('sent', 'streaming', 'confirming', 'cancelled', 'idle');
        if (code === 0 && signal === null && steps.every((s) => seen.has(s)))
          accept();
        else reject(new Error('desktop self-test failed'));
      });
    });
    if (crash) {
      const until = Date.now() + 10_000;
      while (children.length && Date.now() < until) {
        children = children.filter((pid) => {
          try {
            process.kill(pid, 0);
            return true;
          } catch (error) {
            return (error as NodeJS.ErrnoException).code !== 'ESRCH';
          }
        });
        if (children.length)
          await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert(!requests && !children.length, 'Direct children did not exit');
      console.log('desktop: direct children exited after SIGKILL');
    } else if (window) {
      if (busy)
        assert(
          !modelFailed && requests === 1 && replied === 1,
          'Busy model check failed',
        );
      else assert(!requests, 'Unexpected model call');
      const journal = JSON.parse(await readFile(files.journal, 'utf8')) as {
        records: { draft: string; failed: string[]; uncertain: string[] }[];
      };
      const record = journal.records[0];
      assert(
        journal.records.length === 1 &&
          record?.draft === 'Smoke window draft' &&
          !record.failed.length &&
          !record.uncertain.length,
        'Expected a saved draft',
      );
    } else {
      assert(fixture);
      fixture.verify();
    }
    if (!crash) await files.verify(busy);
    canRemove = true;
    assert(
      (await snapshot(poisoned)) === before,
      'Poisoned profile was modified',
    );
  } finally {
    release?.();
    server.closeAllConnections();
    await new Promise<void>((accept) => server.close(() => accept()));
    if (canRemove) await rm(root, { recursive: true, force: true });
  }
}

try {
  await smoke();
  console.log('GPUI desktop smoke passed');
} catch {
  console.error('GPUI desktop smoke failed');
  process.exitCode = 1;
}
