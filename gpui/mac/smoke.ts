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
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import sharedFixture from './shared-smoke';

const poison = 'tau-candidate-poison-do-not-load';
const stages = new Set([
  'setup',
  'profile',
  'activate',
  'runtime',
  'settings',
  'candidate-shared-settings',
  'shared-profile-preserved',
  'candidate-shortlist-saved',
  'candidate-shortlist-restored',
  'candidate-shortlist-closed',
  'sent',
  'streaming',
  'confirming',
  'cancelled',
  'idle',
  'models',
  'prompt',
  'reply',
  'complete',
  'frame',
  'project',
  'focused',
  'edited',
  'drained',
  'timeout',
  'candidate-choice',
  'candidate-ready',
  'candidate-edited',
  'candidate-reply',
  'candidate-saved',
  'candidate-restored',
  'cleanup',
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
  const shared = option === '--shared';
  const crash = option === '--crash';
  const busy = option === '--busy';
  const window = crash || busy || option === '--window';
  const mode = shared
    ? '--shared-test'
    : crash
      ? '--crash-test'
      : busy
        ? '--busy-test'
        : window
          ? '--window-test'
          : '--self-test';
  let canRemove = true;
  let release: (() => void) | undefined;
  let children: number[] = [];
  assert(
    process.argv.length === (window || shared ? 5 : 4) && app && pi,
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
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'tau-candidate-smoke-')),
  );
  const poisoned = join(root, 'poisoned');
  const cwd = join(poisoned, 'cwd');
  const home = join(poisoned, 'home');
  const agent = join(poisoned, 'agent');
  const temporary = join(root, 'tmp');
  const config = join(poisoned, 'config');
  const data = join(poisoned, 'data');
  const cache = join(poisoned, 'cache');
  let requests = 0;
  let replied = 0;
  let modelFailed = false;
  const fixture = shared ? sharedFixture(poison) : undefined;
  const server = createServer((request, response) => {
    if (fixture) {
      fixture.handle(request, response);
      return;
    }
    void (async (): Promise<void> => {
      requests++;
      assert.equal(requests, 1, 'Model replay rejected');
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
      assert.equal(prompt, 'candidate prompt', 'Unexpected synthetic prompt');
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
            id: 'chatcmpl-candidate',
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: 'tau-live',
            choices: [{ index: 0, delta: value, finish_reason: finish }],
          })}\n\n`,
        );
      };
      delta({ role: 'assistant', content: '' });
      delta({ content: 'candidate reply' });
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
    for (const directory of [
      cwd,
      home,
      agent,
      temporary,
      config,
      data,
      cache,
    ]) {
      await mkdir(directory, { recursive: true });
    }
    for (const directory of [cwd, home, agent, join(home, '.pi', 'agent')]) {
      await mkdir(directory, { recursive: true });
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
    // No caller environment, credentials, display sockets, or production profiles.
    const env: NodeJS.ProcessEnv = {
      ...(window && process.platform === 'linux'
        ? {
            DISPLAY: process.env.DISPLAY,
            XAUTHORITY: process.env.XAUTHORITY,
            MESA_SHADER_CACHE_DIR: temporary,
          }
        : {}),
      PATH: '/usr/bin:/bin',
      HOME: home,
      USERPROFILE: home,
      TMPDIR: temporary,
      TMP: temporary,
      TEMP: temporary,
      XDG_CONFIG_HOME: config,
      XDG_DATA_HOME: data,
      XDG_CACHE_HOME: cache,
      TAU_GPUI_RUNTIME: 'isolated',
      TAU_GPUI_LOOPBACK: '1',
      TAU_GPUI_SHARED_PI: '1',
      TAU_GPUI_ATTACHMENT_PROBE: '1',
      TAU_GPUI_TEST_ROOT: poisoned,
      TAU_GPUI_SCENARIO: poison,
      TAU_PI_PATH: join(poisoned, 'no-pi'),
      PI_CODING_AGENT_SESSION_DIR: data,
      PI_CODING_AGENT_DIR: agent,
      PI_OFFLINE: '1',
      PI_TELEMETRY: '0',
      NO_PROXY: '127.0.0.1,localhost',
      LANG: 'en_US.UTF-8',
    };
    await new Promise<void>((accept, reject) => {
      canRemove = false;
      const child = spawn(
        join(app, 'Contents', 'MacOS', 'TauGPUI'),
        [mode, node, pi, String(address.port)],
        {
          cwd,
          env,
          stdio: ['ignore', 'ignore', 'pipe'],
          timeout: 60_000,
          killSignal: 'SIGKILL',
        },
      );
      const deadline = setTimeout(() => {
        child.kill('SIGKILL');
        child.stderr?.destroy();
        reject(new Error('Candidate did not close'));
      }, 65_000);
      let killed = false;
      let pending = '';
      let dropping = false;
      const seen = new Set<string>();
      child.stderr?.on('data', (bytes: Buffer) => {
        // Only explicit bounded stage tokens may leave this process.
        for (const character of bytes.toString('utf8')) {
          if (character === '\n') {
            const stage = pending.startsWith('candidate: ')
              ? pending.slice(11).trim()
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
              console.log(`candidate: ${stage}`);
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
      child.once('error', () => reject(new Error('Candidate launch failed')));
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
              shared
                ? 'candidate-shared-settings'
                : 'candidate-shortlist-saved',
              'candidate-restored',
              'candidate-shortlist-restored',
              'complete',
            ];
        if (shared) steps.push('shared-profile-preserved');
        if (busy)
          steps.push('sent', 'streaming', 'confirming', 'cancelled', 'idle');
        if (code === 0 && signal === null && steps.every((s) => seen.has(s)))
          accept();
        else reject(new Error('Candidate self-test failed'));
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
      console.log('candidate: direct children exited after SIGKILL');
    } else if (window) {
      if (busy)
        assert(
          !modelFailed && requests === 1 && replied === 1,
          'Busy model check failed',
        );
      else assert(!requests, 'Unexpected model call');
      const profiles = (await readdir(temporary)).filter((name) =>
        name.startsWith('Tau GPUI smoke '),
      );
      assert(profiles.length === 1, 'Expected one disposable window profile');
      const journal = JSON.parse(
        await readFile(
          join(temporary, profiles[0]!, 'workspace/tau/gpui-drafts.json'),
          'utf8',
        ),
      ) as {
        records: { draft: string; failed: string[]; uncertain: string[] }[];
      };
      const record = journal.records[0];
      assert(
        journal.records.length === 1 &&
          record?.draft === 'Candidate window draft' &&
          !record.failed.length &&
          !record.uncertain.length,
        'Expected a saved draft',
      );
    } else if (fixture) {
      fixture.verify();
    } else {
      assert(
        !modelFailed && requests === 1 && replied === 1,
        'Candidate model check failed',
      );
    }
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
  console.log('GPUI candidate smoke passed');
} catch {
  console.error('GPUI candidate smoke failed');
  process.exitCode = 1;
}
