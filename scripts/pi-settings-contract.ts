#!/usr/bin/env bun

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type {
  SettingsReply,
  SettingsRequest,
  SettingsSnapshot,
} from '../src/lib/agent-settings/types';

const helper = fileURLToPath(
  new URL('../src-tauri/pi-extensions/agent-settings.mjs', import.meta.url),
);
const timeoutMs = 20_000;
const maxOutput = 1_000_000;

async function executable(name: string): Promise<string> {
  const candidates =
    name.includes('/') || name.includes('\\')
      ? [resolve(name)]
      : (process.env.PATH ?? '')
          .split(delimiter)
          .filter(Boolean)
          .map((dir) => resolve(dir, name));
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return await realpath(candidate);
    } catch {
      /* Try the next PATH entry. */
    }
  }
  throw new Error(
    `Unavailable: cannot resolve ${name === 'pi' ? 'Pi; pass --pi <direct Pi CLI> or set TAU_PI_PATH' : 'executable'}.`,
  );
}

async function run(
  node: string,
  pi: string,
  cwd: string,
  request: SettingsRequest,
  env: NodeJS.ProcessEnv,
): Promise<SettingsReply> {
  const child = spawn(node, [helper, pi, node], { cwd, env, stdio: 'pipe' });
  let stdout = '';
  let oversized = false;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdout += chunk;
    if (stdout.length > maxOutput) {
      oversized = true;
      child.kill('SIGKILL');
    }
  });
  child.stderr.resume();
  child.stdin.on('error', () => undefined);
  const result = new Promise<{ code: number | null; timedOut: boolean }>(
    (resolveResult, reject) => {
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, timeoutMs);
      child.once('error', () => {
        clearTimeout(timer);
        reject(new Error('Could not launch settings helper.'));
      });
      child.once('close', (code) => {
        clearTimeout(timer);
        resolveResult({ code, timedOut });
      });
    },
  );
  child.stdin.end(`${JSON.stringify(request)}\n`);
  const { code, timedOut } = await result;
  assert.ok(!timedOut, 'Settings helper timed out.');
  assert.ok(!oversized, 'Settings helper emitted excessive output.');
  assert.ok(
    stdout.endsWith('\n'),
    'Settings helper must emit newline-terminated JSONL.',
  );
  const lines = stdout.trimEnd().split('\n');
  assert.equal(
    lines.length,
    1,
    'A noninteractive request must produce exactly one reply.',
  );
  let reply: SettingsReply;
  try {
    reply = JSON.parse(lines[0]!) as SettingsReply;
  } catch {
    throw new Error('Settings helper emitted invalid JSON.');
  }
  assert.ok(
    reply && typeof reply === 'object',
    'Settings helper reply must be an object.',
  );
  if (reply.kind === 'error') {
    assert.ok(
      [
        'unavailable',
        'unsupported',
        'invalidConfig',
        'conflict',
        'timeout',
        'cancelled',
        'failed',
        'unconfirmed',
      ].includes(reply.error?.code),
      'Helper error must use a fixed code.',
    );
    if (
      reply.error.code === 'unavailable' ||
      reply.error.code === 'unsupported'
    ) {
      throw new Error(
        `Settings helper reports ${reply.error.code}; pass --pi <direct Pi CLI> from a supported installation (shell wrappers are not supported).`,
      );
    }
  }
  if (reply.kind !== 'error')
    assert.equal(code, 0, 'Settings helper exited unsuccessfully.');
  return reply;
}

function snapshot(reply: SettingsReply): SettingsSnapshot {
  assert.equal(
    reply.kind,
    'snapshot',
    'Expected a settings snapshot, not an interaction or error.',
  );
  const value = reply.snapshot;
  assert.ok(
    value && typeof value.targetId === 'string' && value.targetId.length > 0,
  );
  assert.ok(typeof value.revision === 'string' && value.revision.length > 0);
  assert.ok(typeof value.version === 'string' && value.version.length > 0);
  for (const entries of [
    value.providers,
    value.models,
    value.enabledModels,
    value.servers,
    value.packages,
  ])
    assert.ok(Array.isArray(entries));
  assert.ok(value.errors && typeof value.errors === 'object');
  return value;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--help')) {
    console.log(
      'Usage: bun scripts/pi-settings-contract.ts [--pi <direct Pi CLI> | <direct Pi CLI>]',
    );
    return;
  }
  const argument = args[0] === '--pi' ? args[1] : args[0];
  if (
    (args[0] === '--pi' && (args.length !== 2 || !argument)) ||
    (args[0] !== '--pi' && args.length > 1) ||
    argument?.startsWith('--')
  )
    throw new Error('Usage: pass --pi <direct Pi CLI>.');
  const pi = await executable(
    argument || process.env.TAU_PI_PATH?.trim() || 'pi',
  );
  const firstLine = (await readFile(pi, 'utf8')).split('\n', 1)[0]?.trimEnd();
  if (!firstLine || !/^#!(?:\/usr\/bin\/env node|\/.*\/node)$/.test(firstLine))
    throw new Error(
      'Unavailable: selected Pi is not a direct Node CLI; shell wrappers are unsupported. Pass --pi <direct Pi CLI> or set TAU_PI_PATH.',
    );
  const node = await executable(
    process.env.TAU_NODE_PATH?.trim() ||
      (process.versions.bun ? 'node' : process.execPath),
  );
  const root = await mkdtemp(join(tmpdir(), 'tau-settings-contract-'));
  try {
    const config = join(root, 'config');
    const cwd = join(root, 'cwd');
    await mkdir(config);
    await mkdir(cwd);
    const env: NodeJS.ProcessEnv = {
      HOME: root,
      USERPROFILE: root,
      PI_CODING_AGENT_DIR: config,
      PI_CODING_AGENT_SESSION_DIR: join(root, 'sessions'),
      PI_OFFLINE: '1',
      PI_TELEMETRY: '0',
    };
    for (const name of ['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC'])
      if (process.env[name] !== undefined) env[name] = process.env[name];
    const sentinel = join(root, 'must-not-execute');
    await writeFile(
      join(config, 'models.json'),
      '\uFEFF// Pi supports JSON comments in models.json\n' +
        JSON.stringify({
          providers: {
            'tau-fixture': {
              api: 'openai-completions',
              baseUrl: 'https://example.invalid/v1',
              apiKey: `!touch ${sentinel}`,
              models: [{ id: 'custom/model:one', name: 'Fixture Model' }],
            },
          },
        }),
    );
    await writeFile(
      join(config, 'mcp.json'),
      JSON.stringify({
        mcpServers: { fixture: { command: 'touch', args: [sentinel] } },
      }),
    );
    const settingsPath = join(config, 'settings.json');
    const legacy = ['fixture-provider/legacy-*', 'fixture-model:high'];
    await writeFile(
      settingsPath,
      JSON.stringify({ enabledModels: legacy, defaultThinkingLevel: 'medium' }),
    );
    const invoke = (request: SettingsRequest): Promise<SettingsReply> =>
      run(node, pi, cwd, request, env);
    const initial = snapshot(await invoke({ kind: 'read' }));
    assert.deepEqual(
      initial.enabledModels,
      legacy,
      'Read must preserve legacy model rules verbatim.',
    );
    assert.deepEqual(initial.errors, {});
    assert.ok(initial.models.length > 1, 'Expected builtin and custom models.');
    assert.ok(
      initial.models.some((m) => m.key === 'tau-fixture/custom/model:one'),
    );
    assert.equal(
      initial.providers.find((p) => p.id === 'tau-fixture')?.status,
      'external',
    );
    assert.equal(initial.servers[0]?.transport, 'stdio');
    await assert.rejects(
      access(sentinel),
      'Listing must not execute key commands or servers.',
    );
    const models = [...legacy, initial.models[0]!.key];
    const updated = snapshot(
      await invoke({
        kind: 'setModels',
        targetId: initial.targetId,
        revision: initial.revision,
        models,
      }),
    );
    assert.equal(updated.targetId, initial.targetId);
    assert.deepEqual(
      updated.enabledModels,
      models,
      'Write must preserve legacy rules and add the requested model.',
    );
    const saved = JSON.parse(await readFile(settingsPath, 'utf8')) as Record<
      string,
      unknown
    >;
    assert.deepEqual(saved.enabledModels, models);
    assert.equal(
      saved.defaultThinkingLevel,
      'medium',
      'Unrelated settings must survive.',
    );
    const reread = snapshot(await invoke({ kind: 'read' }));
    assert.equal(reread.targetId, updated.targetId);
    assert.equal(reread.revision, updated.revision);
    assert.deepEqual(reread.enabledModels, models);
    const stale = await invoke({
      kind: 'setModels',
      targetId: initial.targetId,
      revision: initial.revision,
      models: [],
    });
    assert.equal(stale.kind, 'error', 'Stale revisions must be rejected.');
    assert.equal(stale.error.code, 'conflict');
    assert.deepEqual(
      (
        JSON.parse(await readFile(settingsPath, 'utf8')) as Record<
          string,
          unknown
        >
      ).enabledModels,
      models,
    );
    const packageRoot = join(root, 'fixture-package');
    await mkdir(join(packageRoot, 'extensions'), { recursive: true });
    await writeFile(
      join(packageRoot, 'package.json'),
      JSON.stringify({
        name: 'tau-settings-contract-fixture',
        version: '1.0.0',
        pi: { extensions: ['extensions'] },
      }),
    );
    for (const name of ['a', 'b'])
      await writeFile(
        join(packageRoot, 'extensions', `${name}.js`),
        'throw new Error("Settings must not execute extensions");\n',
      );
    const packageEntry = {
      source: packageRoot,
      extensions: [],
      skills: ['skills/*'],
      themes: [],
      prompts: [],
    };
    const topRoot = join(config, 'extensions');
    await mkdir(topRoot);
    for (const name of ['a', 'b'])
      await writeFile(
        join(topRoot, `${name}.js`),
        'throw new Error("Top-level extension must never execute");\n',
      );
    await writeFile(
      settingsPath,
      JSON.stringify({
        ...saved,
        extensions: ['!extensions/*'],
        skills: ['preserve.md'],
        packages: [packageEntry],
      }),
    );
    const packageSnapshot = snapshot(await invoke({ kind: 'read' }));
    assert.deepEqual(packageSnapshot.errors, {});
    const local = packageSnapshot.packages.find(
      (p) => p.source === packageRoot,
    )!;
    assert.ok(local?.installed && local.kind === 'local');
    assert.equal(local.extensions.length, 2);
    assert.ok(local.extensions.every((extension) => !extension.enabled));
    const top = packageSnapshot.packages.find(
      (p) => p.name === 'Global extensions',
    )!;
    assert.equal(top.extensions.length, 2);
    assert.ok(top.extensions.every((e) => !e.enabled));
    const topEnabled = snapshot(
      await invoke({
        kind: 'setExtension',
        targetId: packageSnapshot.targetId,
        revision: packageSnapshot.revision,
        package: top.id,
        extension: top.extensions[0]!.id,
        enabled: true,
      }),
    );
    assert.equal(
      topEnabled.packages
        .find((p) => p.id === top.id)!
        .extensions.filter((e) => e.enabled).length,
      1,
    );
    const topDisabled = snapshot(
      await invoke({
        kind: 'setExtension',
        targetId: topEnabled.targetId,
        revision: topEnabled.revision,
        package: top.id,
        extension: top.extensions[0]!.id,
        enabled: false,
      }),
    );
    assert.ok(
      topDisabled.packages
        .find((p) => p.id === top.id)!
        .extensions.every((e) => !e.enabled),
    );
    const extension = local.extensions[0]!;
    const toggled = snapshot(
      await invoke({
        kind: 'setExtension',
        targetId: packageSnapshot.targetId,
        revision: topDisabled.revision,
        package: local.id,
        extension: extension.id,
        enabled: true,
      }),
    );
    const extensions = toggled.packages.find(
      (p) => p.id === local.id,
    )!.extensions;
    assert.equal(extensions.find((e) => e.id === extension.id)!.enabled, true);
    assert.equal(
      extensions.filter((e) => e.enabled).length,
      1,
      'Toggling must not enable siblings.',
    );
    const withPackage = JSON.parse(await readFile(settingsPath, 'utf8')) as {
      packages: Array<typeof packageEntry>;
    };
    assert.deepEqual(withPackage.packages[0]!.skills, packageEntry.skills);
    const removed = snapshot(
      await invoke({
        kind: 'removePackage',
        targetId: toggled.targetId,
        revision: toggled.revision,
        package: local.id,
      }),
    );
    assert.equal(removed.packages.length, 1);
    const finalSettings = JSON.parse(await readFile(settingsPath, 'utf8'));
    assert.deepEqual(finalSettings.skills, ['preserve.md']);
    assert.ok(finalSettings.extensions.includes('!extensions/*'));
    await assert.rejects(access(sentinel));
    await access(join(packageRoot, 'extensions/a.js'));
    console.log(
      'Pi settings contract passed: isolated builtin/custom catalogue without command execution, scope preservation/conflicts, readback, package/global extension filters, sibling-safe toggles, and user-owned source removal.',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

try {
  await main();
} catch (error) {
  console.error(
    `Pi settings contract failed: ${error instanceof Error ? error.message : 'unknown failure'}`,
  );
  process.exitCode = 1;
}
