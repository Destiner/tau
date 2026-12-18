import assert from 'node:assert/strict';
import { lstat, mkdir, realpath, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, relative } from 'node:path';

import type { Profile } from '../isolated-pi';

// Shared with tests/e2e/markdown-preview.e2e.ts.
const diagram =
  '```mermaid\nflowchart LR\n  A[Start] --> B[End]\n  B --> C[/Ready to ship/]\n```';
const titles = [
  'Workspace overview',
  'Navigation review',
  'History review',
  'Release diagram',
];

export default async function seed(
  profile: Profile,
  shell: 'tauri' | 'gpui',
  history: 'plain' | 'mixed' = 'plain',
): Promise<{ env: NodeJS.ProcessEnv; sessions: string[] }> {
  assert.equal(process.platform, 'linux', 'Benchmark fixtures target Linux');
  assert(shell === 'tauri' || shell === 'gpui');
  const env = { ...profile.env };
  assert.equal(env.TAU_GPUI_RUNTIME, 'isolated');
  assert.equal(env.PI_OFFLINE, '1');
  assert.equal(env.PI_CODING_AGENT_SESSION_DIR, undefined);
  const root = env.TAU_GPUI_TEST_ROOT!;
  assert(root && isAbsolute(root));
  assert(basename(root).startsWith('tau-gpui-real-pi-'));
  assert.equal(await realpath(root), root);
  const metadata = await lstat(root);
  assert(metadata.isDirectory() && (metadata.mode & 0o077) === 0);
  assert.equal(metadata.uid, process.getuid!());
  // Existing parents must be canonical, private-profile paths, never symlinks.
  for (const key of [
    'HOME',
    'TMPDIR',
    'PI_CODING_AGENT_DIR',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    'XDG_CACHE_HOME',
  ]) {
    const path = env[key]!;
    assert(path && isAbsolute(path));
    const rel = relative(root, path);
    assert(rel && !rel.startsWith('..') && !isAbsolute(rel));
    assert.equal(await realpath(path), path);
    assert((await lstat(path)).isDirectory());
  }
  const workspace = join(root, 'workspace');
  // Exclusive directory creation refuses previously seeded or running profiles.
  await mkdir(workspace, { mode: 0o700 });
  const data =
    shell === 'gpui' ? join(workspace, 'tau') : join(env.XDG_DATA_HOME!, 'tau');
  const sessionRoot =
    shell === 'gpui'
      ? join(workspace, 'sessions')
      : join(env.PI_CODING_AGENT_DIR!, 'sessions');
  await mkdir(data, { mode: 0o700 });
  await mkdir(sessionRoot, { mode: 0o700 });
  await mkdir(join(workspace, 'projects'), { mode: 0o700 });
  const project = join(workspace, 'projects', 'atlas');
  await mkdir(project, { mode: 0o700 });
  // StorageProfile::session_dir (profile.rs), not Pi's default cwd discovery.
  const directory = join(
    sessionRoot,
    `--${project.replace(/^[/\\]+/, '').replace(/[/\\:]/g, '-')}--`,
  );
  await mkdir(directory, { mode: 0o700 });
  const save = (path: string, value: unknown): Promise<void> =>
    writeFile(path, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
  const sessions: string[] = [];
  const records = [];
  for (let index = 0; index < titles.length; index++) {
    const id = `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
    const start = Date.parse('2026-06-15T10:30:00.000Z') - index * 86_400_000;
    const date = (offset: number): string =>
      new Date(start + offset * 1_000).toISOString();
    const entries: unknown[] = [
      { type: 'session', version: 3, id, timestamp: date(0), cwd: project },
      {
        type: 'session_info',
        id: '00000001',
        parentId: null,
        timestamp: date(0),
        name: titles[index],
      },
    ];
    let previous = '00000001';
    const add = (
      role: 'user' | 'assistant',
      text: string,
      thinking?: string,
    ): void => {
      const number = entries.length;
      const entryId = number.toString(16).padStart(8, '0');
      entries.push({
        type: 'message',
        id: entryId,
        parentId: previous,
        timestamp: date(number),
        message: {
          role,
          content: [
            ...(thinking ? [{ type: 'thinking', thinking }] : []),
            { type: 'text', text },
          ],
          timestamp: start + number * 1_000,
          ...(role === 'assistant'
            ? {
                api: 'openai-completions',
                provider: 'tau-replay',
                model: 'tau-live',
                usage: {
                  input: 0,
                  output: 0,
                  cacheRead: 0,
                  cacheWrite: 0,
                  totalTokens: 0,
                  cost: {
                    input: 0,
                    output: 0,
                    cacheRead: 0,
                    cacheWrite: 0,
                    total: 0,
                  },
                },
                stopReason: 'stop',
              }
            : {}),
        },
      });
      previous = entryId;
    };
    if (index === 2) {
      for (let pair = 1; pair <= 2500; pair++) {
        const item = String(pair).padStart(4, '0');
        add('user', `Check atlas history item ${item}.`);
        // Only the native interaction canary changes the heights and adds
        // a disclosure. Timed comparisons default to identical short rows.
        const mixed = history === 'mixed';
        add(
          'assistant',
          mixed && pair === 1246
            ? 'A tall row before the search target.\n'.repeat(50).trim()
            : `Atlas history item ${item} verified.`,
          mixed && pair === 2499
            ? 'Check the adjacent history rows.'
            : undefined,
        );
      }
    } else {
      add(
        'user',
        [
          'Summarize atlas workspace.',
          'Review atlas navigation between the project sidebar, saved conversations, and the message composer while preserving the current selection and reading position.',
          '',
          'Show the atlas release flow.',
        ][index]!,
      );
      add(
        'assistant',
        [
          'Atlas workspace is ready.',
          'Atlas navigation keeps the selected project and conversation visible, preserves the composer draft when switching sessions, and returns to the saved reading position without changing the transcript.',
          '',
          diagram,
        ][index]!,
      );
    }
    const path = join(directory, `${date(0).replace(/:/g, '-')}_${id}.jsonl`);
    await writeFile(
      path,
      entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n',
      { flag: 'wx', mode: 0o600 },
    );
    sessions.push(path);
    records.push({ id, path, name: titles[index], archived: false });
  }
  // build.rs sets cfg(dev) for the framework-free runtime even in release.
  const registry = shell === 'gpui' ? '.tau-dev.json' : '.tau.json';
  await save(join(directory, registry), {
    version: 1,
    activeSessionId: records[0]!.id,
    sessions: records,
  });
  await save(join(data, 'projects.json'), {
    version: 1,
    activeProjectPath: project,
    projects: [{ path: project, collapsed: false }],
  });
  if (shell === 'gpui') env.TAU_GPUI_RESUME = '1';
  else delete env.TAU_GPUI_RESUME;
  return { env, sessions };
}
