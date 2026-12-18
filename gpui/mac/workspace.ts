import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const active = '11111111-1111-4111-8111-111111111111';
const archived = '22222222-2222-4222-8222-222222222222';
const syntheticKey = 'tau-smoke-provider-key-synthetic-only';

async function verifyPrivate(directory: string): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await verifyPrivate(path);
    else {
      assert(entry.isFile(), 'Unexpected recovery entry');
      assert(
        !(await readFile(path)).includes(syntheticKey),
        'Synthetic credential reached recovery storage',
      );
    }
  }
}

function transcript(id: string, cwd: string): string {
  const timestamp = '2026-06-15T10:30:00.000Z';
  const time = Date.parse(timestamp);
  const units = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  return [
    { type: 'session', version: 3, id, cwd, timestamp },
    {
      type: 'message',
      id: '00000001',
      parentId: null,
      timestamp,
      message: {
        role: 'user',
        content: [{ type: 'text', text: 'Earlier prompt' }],
        timestamp: time,
      },
    },
    {
      type: 'message',
      id: '00000002',
      parentId: '00000001',
      timestamp,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Earlier reply' }],
        provider: 'tau-replay',
        model: 'tau-live',
        api: 'openai-completions',
        usage: { ...units, cost: units },
        stopReason: 'stop',
        timestamp: time + 1000,
      },
    },
  ]
    .map((entry) => JSON.stringify(entry) + '\n')
    .join('');
}

export default async function workspace(
  home: string,
  port: number,
  window: boolean,
): Promise<{
  journal: string;
  verify: (busy: boolean) => Promise<void>;
}> {
  const data = join(
    home,
    process.platform === 'darwin'
      ? 'Library/Application Support'
      : '.local/share',
    'tau',
  );
  const project = join(home, 'Code', 'Sample');
  const agent = join(home, window ? 'Custom Pi' : '.pi', 'agent');
  const sessions = join(
    agent,
    'sessions',
    '--' + project.slice(1).replaceAll('/', '-') + '--',
  );
  for (const path of [data, project, sessions])
    await mkdir(path, { recursive: true, mode: 0o700 });
  const url = 'http://127.0.0.1:' + String(port);
  const save = async (path: string, value: unknown): Promise<void> =>
    writeFile(path, JSON.stringify(value), { mode: 0o600 });
  const projects = {
    version: 1,
    activeProjectPath: project,
    projects: [{ path: project, name: 'Existing project', collapsed: false }],
  };
  await save(join(data, 'projects.json'), projects);
  await writeFile(join(project, 'sample.txt'), 'trial checkout content', {
    mode: 0o600,
  });
  await save(join(agent, 'models.json'), {
    providers: {
      'tau-replay': {
        baseUrl: url + '/v1',
        api: 'openai-completions',
        models: ['tau-live', 'tau-alternate'].map((id) => ({
          id,
          name: id,
          reasoning: false,
          input: ['text'],
          contextWindow: 64000,
          maxTokens: 4096,
        })),
      },
    },
  });
  await save(join(agent, 'settings.json'), {
    defaultProvider: 'tau-replay',
    defaultModel: 'tau-live',
    enabledModels: ['tau-replay/tau-live'],
    defaultTools: ['read'],
    extensions: ['-builtin:tool-search'],
  });
  await save(join(agent, 'auth.json'), {
    'tau-replay': { type: 'api_key', key: 'tau-fixture-auth' },
  });
  const registry = join(sessions, '.tau.json');
  const path = (id: string): string =>
    join(sessions, 'existing_' + id + '.jsonl');
  if (!window) {
    await save(join(agent, 'mcp.json'), {
      mcpServers: {
        trial: { url: url + '/mcp', exposure: 'direct' },
        disabled: { url: url + '/poison', enabled: false },
      },
    });
    await save(join(agent, 'mcp-auth.json'), {
      ['mcp__trial|' + url + '/mcp']: {
        tokens: { access_token: 'tau-fixture-mcp', token_type: 'Bearer' },
      },
    });
    for (const id of [active, archived])
      await writeFile(path(id), transcript(id, project));
    await save(registry, {
      version: 1,
      activeSessionId: active,
      sessions: [
        {
          id: active,
          path: path(active),
          name: 'Earlier session',
          archived: false,
        },
        { id: archived, path: path(archived), name: 'Archive', archived: true },
      ],
    });
  }
  return {
    journal: join(data, 'gpui/gpui-drafts.json'),
    verify: async (busy): Promise<void> => {
      assert.deepEqual(
        JSON.parse(await readFile(join(data, 'projects.json'), 'utf8')),
        projects,
      );
      const names = await readdir(sessions);
      assert(!names.includes('.tau-dev.json'));
      if (window && !busy) return;
      const metadata = JSON.parse(await readFile(registry, 'utf8')) as {
        version: number;
        activeSessionId: string;
        sessions: {
          id: string;
          name?: string;
          path: string;
          archived: boolean;
        }[];
      };
      assert.equal(metadata.version, 1);
      assert.equal(metadata.sessions.length, busy ? 1 : 2);
      assert.equal(
        names.filter((name) => name.endsWith('.jsonl')).length,
        metadata.sessions.length,
      );
      const row = metadata.sessions.find(
        (row) => row.id === metadata.activeSessionId,
      );
      assert(row && !row.archived && row.path.startsWith(sessions + '/'));
      const bytes = await readFile(row.path, 'utf8');
      assert.equal(bytes.split('Smoke prompt').length, 2);
      assert.equal(bytes.split('Smoke reply').length, 2);
      if (!window) {
        assert.equal(row.id, active);
        assert.equal(row.path, path(active));
        assert(bytes.startsWith(transcript(active, project)));
        assert.deepEqual(
          metadata.sessions.find((r) => r.id === archived),
          {
            id: archived,
            path: path(archived),
            archived: true,
            name: 'Archive',
          },
        );
        assert.equal(
          await readFile(path(archived), 'utf8'),
          transcript(archived, project),
        );
        const settings = JSON.parse(
          await readFile(join(agent, 'settings.json'), 'utf8'),
        ) as { enabledModels: string[] };
        assert.deepEqual(settings.enabledModels, [
          'tau-replay/tau-live',
          'tau-replay/tau-alternate',
        ]);
      }
      if (!window) {
        const auth = JSON.parse(
          await readFile(join(agent, 'auth.json'), 'utf8'),
        ) as Record<string, { type?: unknown; key?: unknown }>;
        assert(
          Object.keys(auth).length === 1 &&
            auth['tau-replay']?.type === 'api_key' &&
            auth['tau-replay']?.key === 'tau-fixture-auth' &&
            !Object.hasOwn(auth, 'openai'),
          'Provider removal or existing auth preservation failed',
        );
        await verifyPrivate(data);
        await verifyPrivate(sessions);
        console.log('smoke: provider-storage');
      }
      console.log('smoke: Tau metadata and Pi transcript verified');
    },
  };
}
