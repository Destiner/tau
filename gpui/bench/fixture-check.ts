import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';

import type { Profile } from '../isolated-pi';

import seed from './fixture';

// Synthetic files only: do not call withIsolatedPi, start a model server or spawn Pi.
async function temporary(
  run: (profile: Profile) => Promise<void>,
): Promise<void> {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'tau-gpui-real-pi-')),
  );
  try {
    const env: NodeJS.ProcessEnv = {
      TAU_GPUI_TEST_ROOT: root,
      TAU_GPUI_RUNTIME: 'isolated',
      PI_OFFLINE: '1',
    };
    for (const key of [
      'HOME',
      'TMPDIR',
      'PI_CODING_AGENT_DIR',
      'XDG_CONFIG_HOME',
      'XDG_DATA_HOME',
      'XDG_CACHE_HOME',
    ]) {
      env[key] = join(root, key.toLowerCase());
      await mkdir(env[key]!, { mode: 0o700 });
    }
    await run({
      env,
      launches: async () => {
        throw new Error('No Pi launches permitted');
      },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

interface Entry {
  type: string;
  version?: number;
  id: string;
  parentId?: string | null;
  timestamp: string;
  cwd?: string;
  name?: string;
  message?: {
    role: string;
    timestamp: number;
    content: { type: string; text: string }[];
    api?: string;
    provider?: string;
    model?: string;
    stopReason?: string;
  };
}

const snapshots: Entry[][][] = [];
for (const shell of ['tauri', 'gpui'] as const) {
  await temporary(async (profile) => {
    const original = { ...profile.env };
    const { env, sessions } = await seed(profile, shell);
    assert.deepEqual(profile.env, original);
    assert.equal(env.TAU_GPUI_RESUME, shell === 'gpui' ? '1' : undefined);
    const root = env.TAU_GPUI_TEST_ROOT!;
    const workspace = join(root, 'workspace');
    const project = join(workspace, 'projects', 'atlas');
    const data =
      shell === 'gpui'
        ? join(workspace, 'tau')
        : join(env.XDG_DATA_HOME!, 'tau');
    assert.deepEqual(
      JSON.parse(await readFile(join(data, 'projects.json'), 'utf8')),
      {
        version: 1,
        activeProjectPath: project,
        projects: [{ path: project, collapsed: false }],
      },
    );
    const sessionRoot =
      shell === 'gpui'
        ? join(workspace, 'sessions')
        : join(env.PI_CODING_AGENT_DIR!, 'sessions');
    const directory = join(
      sessionRoot,
      `--${project.slice(1).replace(/[/\\:]/g, '-')}--`,
    );
    const registry = JSON.parse(
      await readFile(
        join(directory, shell === 'gpui' ? '.tau-dev.json' : '.tau.json'),
        'utf8',
      ),
    );
    assert.equal(registry.version, 1);
    assert.equal(registry.activeSessionId, registry.sessions[0].id);
    assert.deepEqual(
      registry.sessions.map((session: { name: string }) => session.name),
      [
        'Workspace overview',
        'Navigation review',
        'History review',
        'Release diagram',
      ],
    );
    assert.deepEqual(
      registry.sessions.map((session: { path: string }) => session.path),
      sessions,
    );
    assert.equal(sessions.length, 4);
    const snapshot: Entry[][] = [];
    const sortTimes: number[] = [];
    for (const [index, path] of sessions.entries()) {
      assert(isAbsolute(path));
      assert(!relative(root, path).startsWith('..'));
      assert.equal(await realpath(path), path);
      assert.equal(dirname(path), directory);
      const raw = await readFile(path, 'utf8');
      assert(raw.endsWith('\n'));
      const entries = raw
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line) as Entry);
      const record = registry.sessions[index];
      assert.equal(record.archived, false);
      assert.equal(entries[0]!.type, 'session');
      assert.equal(entries[0]!.version, 3);
      assert.equal(entries[0]!.id, record.id);
      assert.equal(entries[0]!.cwd, project);
      assert.equal(entries[1]!.type, 'session_info');
      assert.equal(entries[1]!.name, record.name);
      assert.equal(entries[1]!.parentId, null);
      const messages = entries.slice(2);
      assert.equal(messages.length, index === 2 ? 5000 : 2);
      assert.equal(
        new Set(entries.slice(1).map((entry) => entry.id)).size,
        entries.length - 1,
      );
      const text = (entry: Entry): string => entry.message!.content[0]!.text;
      for (const [offset, entry] of messages.entries()) {
        assert.equal(entry.type, 'message');
        assert.equal(entry.parentId, entries[offset + 1]!.id);
        assert(
          Date.parse(entry.timestamp) >
            Date.parse(entries[offset + 1]!.timestamp),
        );
        const message = entry.message!;
        assert.equal(message.timestamp, Date.parse(entry.timestamp));
        assert.equal(message.role, offset % 2 === 0 ? 'user' : 'assistant');
        assert.equal(message.content.length, 1);
        assert.equal(message.content[0]!.type, 'text');
        if (index !== 3 || offset === 0) assert(!text(entry).includes('\n'));
        if (offset % 2 === 1) {
          assert.equal(message.api, 'openai-completions');
          assert.equal(message.provider, 'tau-replay');
          assert.equal(message.model, 'tau-live');
          assert.equal(message.stopReason, 'stop');
        }
      }
      if (index === 1) {
        assert(text(messages[0]!).length > 120);
        assert(text(messages[1]!).length > 160);
      }
      if (index === 2) {
        assert.equal(new Set(messages.map(text)).size, 5000);
        assert.equal(text(messages[0]!), 'Check atlas history item 0001.');
        assert.equal(
          text(messages.at(-1)!),
          'Atlas history item 2500 verified.',
        );
      }
      if (index === 3)
        assert.equal(
          text(messages[1]!),
          '```mermaid\nflowchart LR\n  A[Start] --> B[End]\n  B --> C[/Ready to ship/]\n```',
        );
      sortTimes.push(messages.at(-2)!.message!.timestamp);
      snapshot.push(
        entries.map((entry) =>
          entry.cwd ? { ...entry, cwd: '<atlas>' } : entry,
        ),
      );
    }
    assert.deepEqual(
      [...sortTimes].sort((a, b) => b - a),
      sortTimes,
    );
    snapshots.push(snapshot);
    await assert.rejects(seed(profile, shell), { code: 'EEXIST' });
    assert.equal(
      await readFile(sessions[0]!, 'utf8'),
      snapshot[0]!
        .map((entry) =>
          JSON.stringify(entry.cwd ? { ...entry, cwd: project } : entry),
        )
        .join('\n') + '\n',
    );
  });
}
assert.deepEqual(snapshots[0], snapshots[1]);

await temporary(async (profile) => {
  const root = profile.env.TAU_GPUI_TEST_ROOT!;
  const link = join(root, 'linked-data');
  await symlink(profile.env.XDG_DATA_HOME!, link);
  profile.env.XDG_DATA_HOME = link;
  await assert.rejects(seed(profile, 'tauri'));
  await assert.rejects(
    readFile(join(root, 'workspace', 'tau', 'projects.json')),
    { code: 'ENOENT' },
  );
});
await temporary(async (profile) => {
  profile.env.PI_CODING_AGENT_SESSION_DIR = '/synthetic-not-allowed';
  await assert.rejects(seed(profile, 'gpui'));
});
console.log('Benchmark fixture checks passed (synthetic files; no Pi or GUI).');
