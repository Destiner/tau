import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';

interface Launch {
  pid: number;
  session?: string;
}

interface Profile {
  env: NodeJS.ProcessEnv;
  launches: (shell?: 'gpui' | 'tauri') => Promise<Launch[]>;
}

type Model = (
  prompt: string,
  write: (content: string) => void,
  signal: AbortSignal,
) => Promise<void>;

// Only the model is simulated. Pi owns its processes' RPC, queue, and JSONL files.
async function withIsolatedPi(
  model: Model,
  run: (profile: Profile) => Promise<void>,
): Promise<void> {
  const pi = process.env.TAU_PI_PATH;
  assert(
    pi && isAbsolute(pi),
    'Set TAU_PI_PATH to the absolute real Pi CLI.js, not a shim',
  );
  assert(
    pi.endsWith('/dist/bundle/cli.js'),
    'TAU_PI_PATH must be the direct bundled CLI.js',
  );
  const bun = (
    globalThis as unknown as {
      Bun: {
        which: (name: string) => string | null;
        serve: (options: {
          hostname: string;
          port: number;
          idleTimeout: number;
          maxRequestBodySize: number;
          fetch: (request: Request) => Promise<Response>;
        }) => { port: number; stop: (force: boolean) => Promise<void> };
      };
    }
  ).Bun;
  const node = bun.which('node');
  assert(node && isAbsolute(node), 'Real Node must be on PATH');
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'tau-gpui-real-pi-')),
  );
  const within = (path: string): boolean => {
    const rel = relative(root, path);
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
  };
  const quote = (value: string): string =>
    `'${value.replaceAll("'", "'\\''")}'`;
  const home = join(root, 'home');
  const agent = join(root, 'agent');
  const temporary = join(root, 'tmp');
  const launchesDir = join(root, 'launches');
  const launcher = join(root, 'pi');

  let modelFailure: unknown;
  let stopping = false;
  let server: ReturnType<typeof bun.serve> | undefined;
  const active = new Map<AbortController, Promise<void>>();
  const fetchModel = async (request: Request): Promise<Response> => {
    try {
      assert.equal(request.method, 'POST');
      assert.equal(new URL(request.url).pathname, '/v1/chat/completions');
      const raw = await request.text();
      if (stopping || request.signal.aborted) {
        return new Response(null, { status: 503 });
      }
      assert(raw.length < 1024 * 1024, 'Unexpectedly large model request');
      const body = JSON.parse(raw) as {
        model: string;
        stream: boolean;
        messages: {
          role: string;
          content: string | { type: string; text?: string }[];
        }[];
      };
      assert.equal(body.model, 'tau-live');
      assert.equal(body.stream, true);
      const content = [...body.messages]
        .reverse()
        .find((message) => message.role === 'user')?.content;
      const prompt =
        typeof content === 'string'
          ? content
          : content
              ?.filter((part) => part.type === 'text')
              .map((part) => part.text)
              .join('');

      assert(prompt, 'Empty model prompt');
      const closed = new AbortController();
      const completionId = 'chatcmpl-' + crypto.randomUUID();
      const encoder = new TextEncoder();
      let open = true;
      const stream = new ReadableStream<Uint8Array>({
        start(controller): void {
          const finish = (): void => {
            if (!open) return;
            open = false;
            controller.close();
          };
          closed.signal.addEventListener('abort', finish, { once: true });
          const abort = (): void => closed.abort();
          // Bun's Node response.close does not reliably observe SSE disconnects.
          request.signal.addEventListener('abort', abort, { once: true });
          if (request.signal.aborted) abort();
          const write = (data: string): void => {
            if (open && !closed.signal.aborted) {
              controller.enqueue(encoder.encode(data));
            }
          };
          const delta = (
            value: Record<string, string>,
            finishReason: string | null = null,
          ): void => {
            write(
              `data: ${JSON.stringify({
                id: completionId,
                object: 'chat.completion.chunk',
                created: 1700000000,
                model: 'tau-live',
                choices: [
                  { index: 0, delta: value, finish_reason: finishReason },
                ],
              })}\n\n`,
            );
          };
          const task = (async (): Promise<void> => {
            if (closed.signal.aborted) return;
            delta({ role: 'assistant', content: '' });
            await model(prompt, (content) => delta({ content }), closed.signal);
            delta({}, 'stop');
            write('data: [DONE]\n\n');
          })()
            .catch((error: unknown) => {
              if (!closed.signal.aborted) modelFailure ??= error;
            })
            .finally(() => {
              request.signal.removeEventListener('abort', abort);
              closed.signal.removeEventListener('abort', finish);
              finish();
              active.delete(closed);
            });
          active.set(closed, task);
        },
        cancel(): void {
          open = false;
          closed.abort();
        },
      });
      return new Response(stream, {
        headers: {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-store',
        },
      });
    } catch (error) {
      if (!stopping && !request.signal.aborted) modelFailure ??= error;
      return new Response(null, { status: 400 });
    }
  };

  // Allowlist environment variables: never forward provider keys, proxies, NODE_OPTIONS,
  // SSH agents, Pi settings, or caller Tau profiles. Display sockets remain caller-owned.
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    'DISPLAY',
    'WAYLAND_DISPLAY',
    'XAUTHORITY',
    'XDG_RUNTIME_DIR',
    'DBUS_SESSION_BUS_ADDRESS',
    'LANG',
    'LC_ALL',
    'TERM',
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  Object.assign(env, {
    PATH: [
      ...new Set([
        dirname(node),
        dirname(process.execPath),
        '/usr/local/bin',
        '/usr/bin',
        '/bin',
      ]),
    ].join(':'),
    HOME: home,
    USERPROFILE: home,
    TMPDIR: temporary,
    TMP: temporary,
    TEMP: temporary,
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_DATA_HOME: join(root, 'data'),
    XDG_CACHE_HOME: join(root, 'cache'),
    PI_CODING_AGENT_DIR: agent,
    PI_OFFLINE: '1',
    PI_TELEMETRY: '0',
    NO_PROXY: '127.0.0.1,localhost',
    TAU_GPUI_RUNTIME: 'isolated',
    TAU_GPUI_TEST_ROOT: root,
    TAU_PI_PATH: launcher,
    TAU_GPUI_PI_ENTRY: pi,
    TAU_NODE_PATH: node,
  });

  async function launches(shell: 'gpui' | 'tauri' = 'gpui'): Promise<Launch[]> {
    const result: Launch[] = [];
    for (const name of await readdir(launchesDir)) {
      assert(/^\d+$/.test(name));
      const args = (await readFile(join(launchesDir, name), 'utf8'))
        .trimEnd()
        .split('\n');
      const directory = args.indexOf('--session-dir');
      const index = args.indexOf('--session');
      if (shell === 'tauri' && directory < 0) {
        // Release Tauri opens the saved file directly in the private Pi agent dir.
        assert(
          index >= 0 &&
            (await realpath(args[index + 1]!)).startsWith(
              join(agent, 'sessions') + '/',
            ),
        );
      } else {
        assert(directory >= 0 && within(await realpath(args[directory + 1]!)));
      }
      if (index < 0) {
        result.push({ pid: Number(name) });
        continue;
      }
      const session = args[index + 1]!;
      assert(
        isAbsolute(session) && within(await realpath(session)),
        'Session escaped disposable root',
      );
      result.push({ pid: Number(name), session });
    }
    return result;
  }

  try {
    await Promise.all(
      [
        home,
        agent,
        temporary,
        launchesDir,
        env.XDG_CONFIG_HOME!,
        env.XDG_DATA_HOME!,
        env.XDG_CACHE_HOME!,
      ].map((directory) => mkdir(directory, { recursive: true })),
    );
    // --version runs only in the disposable environment, with no user configuration.
    assert.equal(
      execFileSync(node, [pi, '--version'], {
        env,
        cwd: home,
        encoding: 'utf8',
        timeout: 10000,
      }).trim(),
      '1.10.0',
    );
    server = bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      idleTimeout: 0,
      maxRequestBodySize: 1024 * 1024,
      fetch: fetchModel,
    });
    await writeFile(
      join(agent, 'models.json'),
      JSON.stringify({
        providers: {
          'tau-replay': {
            baseUrl: `http://127.0.0.1:${server.port}/v1`,
            api: 'openai-completions',
            apiKey: 'offline-fixture',
            models: [
              {
                id: 'tau-live',
                name: 'Tau Live',
                reasoning: false,
                input: ['text'],
                contextWindow: 64000,
                maxTokens: 4096,
              },
            ],
          },
        },
      }),
    );
    // exec preserves Pi's PID: the backend still owns the actual Node/Pi process.
    // --no-extensions disables discovery but preserves the backend's explicit helper.
    await writeFile(
      launcher,
      `#!/bin/sh\nset -eu\nprintf '%s\\n' "$@" > ${quote(launchesDir)}/"$$"\nexec ${quote(node)} ${quote(pi)} "$@" --offline --no-mcp --no-tools --no-extensions --no-skills --no-prompt-templates --no-context-files --no-themes --no-approve --provider tau-replay --model tau-live\n`,
    );
    await chmod(launcher, 0o700);

    await writeFile(
      join(agent, 'settings.json'),
      JSON.stringify({ enabledModels: ['tau-replay/tau-live'] }),
    );
    await run({ env, launches });
    if (modelFailure) throw modelFailure;
  } catch (error) {
    throw modelFailure ?? error;
  } finally {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      stopping = true;
      for (const controller of active.keys()) controller.abort();
      const settled = await Promise.race([
        (async (): Promise<boolean> => {
          // Let stream finalizers settle before Bun force-stops their connections.
          await Promise.all(active.values());
          await server?.stop(true);
          return true;
        })(),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), 1000);
          timer.unref();
        }),
      ]);
      assert(settled, 'Isolated model cleanup exceeded one second');
    } finally {
      if (timer) clearTimeout(timer);
      void server?.stop(true).catch(() => {});
      await rm(root, { recursive: true, force: true });
    }
  }
}

export type { Launch, Profile };
export { withIsolatedPi };
