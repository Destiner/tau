import assert from 'node:assert/strict';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, relative } from 'node:path';

import { withDriver, type Driver } from './driver';
import { withIsolatedPi, type Profile } from './isolated-pi';

// From gpui/, with the native debug binary already built and a working display:
// TAU_PI_PATH=/absolute/path/to/dist/bundle/cli.js bun archive-check.ts
// This is opt-in: driver.ts invokes cargo metadata; Pi uses a loopback model.

const count = 2000;
const title = (index: number): string =>
  `Archive ${String(index).padStart(4, '0')}`;
const id = (index: number): string =>
  `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`;
const open = (index: number): string =>
  `role:button label:${JSON.stringify(`Open ${title(index)}`)}`;
const restore = (index: number): string =>
  `role:button label:${JSON.stringify(`Unarchive ${title(index)}`)}`;

async function seed(
  profile: Profile,
): Promise<{ env: NodeJS.ProcessEnv; registry: string }> {
  assert.equal(process.platform, 'linux', 'Fixture targets Linux');
  const env = { ...profile.env };
  assert.equal(env.TAU_GPUI_RUNTIME, 'isolated');
  assert.equal(env.PI_OFFLINE, '1');
  assert.equal(env.PI_CODING_AGENT_SESSION_DIR, undefined);
  const root = env.TAU_GPUI_TEST_ROOT!;
  assert(
    root && isAbsolute(root) && basename(root).startsWith('tau-gpui-real-pi-'),
  );
  assert.equal(await realpath(root), root);
  const stat = await lstat(root);
  assert(
    stat.isDirectory() &&
      (stat.mode & 0o077) === 0 &&
      stat.uid === process.getuid!(),
  );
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
  await mkdir(workspace, { mode: 0o700 });
  const data = join(workspace, 'tau');
  const sessions = join(workspace, 'sessions');
  await mkdir(data, { mode: 0o700 });
  await mkdir(sessions, { mode: 0o700 });
  await mkdir(join(workspace, 'projects'), { mode: 0o700 });
  const project = join(workspace, 'projects', 'atlas');
  await mkdir(project, { mode: 0o700 });
  const directory = join(
    sessions,
    `--${project.replace(/^[/\\]+/, '').replace(/[/\\:]/g, '-')}--`,
  );
  await mkdir(directory, { mode: 0o700 });
  const save = (path: string, value: unknown): Promise<void> =>
    writeFile(path, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
  const records: {
    id: string;
    path: string;
    name: string;
    archived: boolean;
  }[] = [];
  const now = Date.now();
  // Distinct ages straddle the grouping boundaries; order is strictly descending.
  for (let index = -1; index < count; index++) {
    const sessionId =
      index < 0 ? '00000000-0000-4000-8000-000000000000' : id(index);
    const name = index < 0 ? 'Workspace overview' : title(index);
    const age =
      index < 0
        ? 0
        : index < 500
          ? index * 1000
          : index < 1000
            ? 2 * 86400000 + index * 1000
            : index < 1500
              ? 10 * 86400000 + index * 1000
              : 90 * 86400000 + index * 1000;
    const start = now - age;
    const timestamp = new Date(start).toISOString();
    const entries = [
      { type: 'session', version: 3, id: sessionId, timestamp, cwd: project },
      { type: 'session_info', id: '00000001', parentId: null, timestamp, name },
      {
        type: 'message',
        id: '00000002',
        parentId: '00000001',
        timestamp,
        message: {
          role: 'user',
          content: [{ type: 'text', text: `History for ${name}` }],
          timestamp: start,
        },
      },
    ];
    const path = join(
      directory,
      `${timestamp.replace(/:/g, '-')}_${sessionId}.jsonl`,
    );
    await writeFile(
      path,
      entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n',
      { flag: 'wx', mode: 0o600 },
    );
    records.push({ id: sessionId, path, name, archived: index >= 0 });
  }
  const registry = join(directory, '.tau-dev.json');
  await save(registry, {
    version: 1,
    activeSessionId: records[0]!.id,
    sessions: records,
  });
  await save(join(data, 'projects.json'), {
    version: 1,
    activeProjectPath: project,
    projects: [{ path: project, collapsed: false }],
  });
  env.TAU_GPUI_RESUME = '1';
  return { env, registry };
}

async function archived(
  registry: string,
  index: number,
): Promise<boolean | undefined> {
  const data = JSON.parse(await readFile(registry, 'utf8')) as {
    sessions: { id: string; archived: boolean }[];
  };
  return data.sessions.find((session) => session.id === id(index))?.archived;
}

async function bounded(driver: Driver): Promise<void> {
  const buttons = await driver.run('find role:button');
  const rows = buttons.filter((element) =>
    /^(Open|Unarchive) Archive \d{4}$/.test(element.label),
  );
  assert(
    rows.length > 0 && rows.length < 100,
    `Archive mounted ${rows.length} row buttons`,
  );
}

await withIsolatedPi(
  async () => {
    throw new Error('Unexpected model submission');
  },
  async (profile) => {
    const { env, registry } = await seed(profile);
    let width = 0;
    await withDriver(
      env,
      async (driver) => {
        const { run, expect, until } = driver;
        await expect('id:session-title', { label: 'Workspace overview' });
        await expect('id:composer', { focused: true });
        await run('type Keep the original draft');
        await run('click id:show-archive');
        await expect(open(0));
        await bounded(driver);
        const header = (await run('find id:archive-group-Today'))[0]!;
        const first = (await run(`find ${open(0)}`))[0]!;
        assert.equal(header.bounds.height, 22, 'Group title height changed');
        assert.equal(first.bounds.height, 38, 'Archive row height changed');
        assert(Math.abs(first.bounds.y - header.bounds.y - 22) < 2);
        await run('click id:archive-group-Today');
        await expect(open(0), null);
        await expect('id:archive-group-Today', { focused: true });
        await run('key enter');
        await expect(open(0));
        let focused = false;
        for (let attempt = 0; attempt < 30; attempt++) {
          await run('key tab');
          if (
            (await run(`find ${open(0)}`)).some((element) => element.focused)
          ) {
            focused = true;
            break;
          }
        }
        assert(focused, 'First archived row must be keyboard reachable');
        await run('key end');
        await expect(open(count - 1), { focused: true });
        await bounded(driver);
        await run('key home');
        await expect(open(0), { focused: true });
        await bounded(driver);
        await run('key pagedown');
        await bounded(driver);
        await run('key pageup');
        await run('key home');
        await expect(open(0), { focused: true });
        await run('key down');
        await expect(open(1), { focused: true });
        await run('key up');
        await expect(open(0), { focused: true });
        await run('key end');
        await expect(open(count - 1), { focused: true });
        await run('key enter');
        await expect('id:session-title', { label: title(count - 1) });
        await expect('role:paragraph label:"History for Archive 1999"');
        await until(
          async () => (await archived(registry, count - 1)) === true,
          'opening keeps archive flag',
        );
        await run('type Archive draft');
        await run(`move ${open(count - 1)}`);
        await expect(restore(count - 1));
        await run(`click ${restore(count - 1)}`);
        await until(
          async () => (await archived(registry, count - 1)) === false,
          'correct session unarchived',
        );
        assert.equal(await archived(registry, count - 2), true);
        await run('click id:show-archive');
        await expect('role:button label:"Workspace overview"');
        await run('click role:button label:"Workspace overview"');
        await expect('id:composer', { value: 'Keep the original draft' });
        await expect(`role:button label:${JSON.stringify(title(count - 1))}`);
        await run(
          `click role:button label:${JSON.stringify(title(count - 1))}`,
        );
        await expect('id:composer', { value: 'Archive draft' });
        await run('click id:sidebar-resize');
        await run('key home');
        const left = (await run('find id:sidebar-resize'))[0]!.bounds.x;
        await run('key end');
        const right = (await run('find id:sidebar-resize'))[0]!.bounds.x;
        assert(right > left, 'Sidebar End must expand beyond Home');
        await run('key left shift-left');
        const narrower = (await run('find id:sidebar-resize'))[0]!.bounds.x;
        assert(narrower < right && narrower > left);
        await run('key right shift-right');
        assert(
          Math.abs((await run('find id:sidebar-resize'))[0]!.bounds.x - right) <
            2,
        );
        await run('key shift-left');
        width = (await run('find id:sidebar-resize'))[0]!.bounds.x;
        assert(width < right && width > left);
      },
      120000,
    );
    await withDriver(
      env,
      async ({ run, expect }) => {
        await expect('id:sidebar-resize');
        const resumed = (await run('find id:sidebar-resize'))[0]!.bounds.x;
        assert(
          Math.abs(resumed - width) < 2,
          'Sidebar width did not survive restart',
        );
        assert.equal(await archived(registry, count - 1), false);
        assert.equal(await archived(registry, count - 2), true);
      },
      60000,
    );
  },
);
console.log('ok isolated native archive virtualization and sidebar canary');
