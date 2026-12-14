#!/usr/bin/env bun

import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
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
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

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
const execFileAsync = promisify(execFile);
const nonExtensionTypes = ['skills', 'prompts', 'themes'] as const;

async function installedSdk(pi: string): Promise<string> {
  for (let dir = dirname(pi); ; dir = dirname(dir)) {
    let manifest;
    try {
      manifest = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
    } catch {
      /* The direct CLI may live below the package root. */
    }
    if (manifest?.name === '@earendil-works/pi-coding-agent') {
      assert.equal(manifest.version, '1.10.0');
      assert.equal(await realpath(resolve(dir, manifest.bin.pi)), pi);
      const entry = manifest.exports['.'].import;
      assert.ok(typeof entry === 'string' && entry.startsWith('./'));
      return pathToFileURL(await realpath(resolve(dir, entry))).href;
    }
    if (dirname(dir) === dir)
      throw new Error('Cannot verify installed Pi SDK.');
  }
}

async function effectiveResources(
  node: string,
  sdk: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<Record<(typeof nonExtensionTypes)[number], string[]>> {
  // Use a fresh installed SDK process, not the helper's resource projection.
  const { stdout } = await execFileAsync(
    node,
    [
      '--input-type=module',
      '-e',
      `
        const { SettingsManager, DefaultPackageManager } = await import(process.argv[1]);
        const cwd = process.cwd();
        const agentDir = process.env.PI_CODING_AGENT_DIR;
        const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
        const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager, commandOutput: 'capture' });
        manager.getLegacyGlobalNpmInstallPath = () => undefined;
        const resources = await manager.resolve(() => 'error');
        if (resources.installFailures.length) throw new Error('Unexpected install failure');
        console.log(JSON.stringify(Object.fromEntries(['skills', 'prompts', 'themes'].map(type => [
          type, resources[type].filter(resource => resource.enabled).map(resource => resource.path).sort(),
        ]))));
      `,
      sdk,
    ],
    { cwd, env, timeout: timeoutMs, maxBuffer: maxOutput },
  );
  return JSON.parse(stdout);
}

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
  const sdk = await installedSdk(pi);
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
    // R06: strings honor global filters for resources absent from the manifest;
    // an object with only an extension filter instead autoloads those directories.
    for (const name of ['a', 'b']) {
      await mkdir(join(packageRoot, 'skills', name), { recursive: true });
      await writeFile(
        join(packageRoot, 'skills', name, 'SKILL.md'),
        `---\nname: fixture-${name}\ndescription: Inert contract skill\n---\nFixture\n`,
      );
      await mkdir(join(packageRoot, 'prompts'), { recursive: true });
      await writeFile(join(packageRoot, 'prompts', `${name}.md`), 'Fixture\n');
      await mkdir(join(packageRoot, 'themes'), { recursive: true });
      await writeFile(
        join(packageRoot, 'themes', `${name}.json`),
        JSON.stringify({ name: `fixture-${name}`, vars: {}, colors: {} }),
      );
    }
    const globalFilters = {
      skills: [
        join(packageRoot, 'skills'),
        `!${join(packageRoot, 'skills/b/**')}`,
      ],
      prompts: [
        join(packageRoot, 'prompts'),
        `!${join(packageRoot, 'prompts/b.md')}`,
      ],
      themes: [
        join(packageRoot, 'themes'),
        `!${join(packageRoot, 'themes/b.json')}`,
      ],
    };
    const existingFilters = {
      source: packageRoot,
      extensions: ['extensions/*.js'],
      skills: ['skills/a/SKILL.md'],
      prompts: [],
      themes: ['themes/*.json', '!themes/b.json'],
    };
    for (const entry of [packageRoot, existingFilters]) {
      const label =
        typeof entry === 'string'
          ? 'string conversion'
          : 'existing object filters';
      await writeFile(
        settingsPath,
        JSON.stringify({ ...saved, ...globalFilters, packages: [entry] }),
      );
      const before = await effectiveResources(node, sdk, cwd, env);
      assert.deepEqual(
        before,
        {
          skills: [join(packageRoot, 'skills/a/SKILL.md')],
          prompts:
            typeof entry === 'string'
              ? [join(packageRoot, 'prompts/a.md')]
              : [],
          themes: [join(packageRoot, 'themes/a.json')],
        },
        `R06 ${label}: fixture must exercise effective exclusions.`,
      );
      let current = snapshot(await invoke({ kind: 'read' }));
      const pkg = current.packages.find((p) => p.source === packageRoot)!;
      assert.equal(pkg.extensions.length, 2);
      const extension = pkg.extensions[0]!;
      assert.ok(pkg.extensions.every((e) => e.enabled));
      for (const enabled of [false, true]) {
        current = snapshot(
          await invoke({
            kind: 'setExtension',
            targetId: current.targetId,
            revision: current.revision,
            package: pkg.id,
            extension: extension.id,
            enabled,
          }),
        );
        const extensions = current.packages.find(
          (p) => p.id === pkg.id,
        )!.extensions;
        assert.equal(
          extensions.find((e) => e.id === extension.id)!.enabled,
          enabled,
        );
        assert.ok(
          extensions
            .filter((e) => e.id !== extension.id)
            .every((e) => e.enabled),
        );
        assert.deepEqual(
          await effectiveResources(node, sdk, cwd, env),
          before,
          `R06 ${label}: extension toggle must preserve effective skills, prompts and themes.`,
        );
        const persisted = JSON.parse(await readFile(settingsPath, 'utf8'));
        for (const type of nonExtensionTypes) {
          assert.deepEqual(persisted[type], globalFilters[type]);
          if (typeof entry !== 'string')
            assert.deepEqual(
              persisted.packages[0][type],
              entry[type],
              `R06: existing ${type} filters must remain verbatim.`,
            );
        }
      }
    }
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
    const finalSettingsText = await readFile(settingsPath, 'utf8');
    const finalSettings = JSON.parse(finalSettingsText);
    assert.deepEqual(finalSettings.skills, ['preserve.md']);
    assert.ok(finalSettings.extensions.includes('!extensions/*'));
    await assert.rejects(access(sentinel));
    await access(join(packageRoot, 'extensions/a.js'));
    // R09: first read must initialize an absent override without changing identity
    // when settings.json is subsequently created by a model write.
    const freshConfig = join(root, 'absent', 'agent');
    const freshEnv = { ...env, PI_CODING_AGENT_DIR: freshConfig };
    await assert.rejects(access(freshConfig));
    const freshInvoke = (request: SettingsRequest): Promise<SettingsReply> =>
      run(node, pi, cwd, request, freshEnv);
    const fresh = snapshot(await freshInvoke({ kind: 'read' }));
    assert.deepEqual(
      fresh.errors,
      {},
      'R09: absent agent directory must be readable.',
    );
    assert.deepEqual(fresh.enabledModels, []);
    await access(freshConfig);
    const freshRead = snapshot(await freshInvoke({ kind: 'read' }));
    assert.equal(
      freshRead.targetId,
      fresh.targetId,
      'R09: first-read target must be stable.',
    );
    assert.equal(freshRead.revision, fresh.revision);
    assert.ok(fresh.models.length > 0);
    const freshModels = [fresh.models[0]!.key];
    const freshWrite = snapshot(
      await freshInvoke({
        kind: 'setModels',
        targetId: fresh.targetId,
        revision: fresh.revision,
        models: freshModels,
      }),
    );
    assert.equal(
      freshWrite.targetId,
      fresh.targetId,
      'R09: creating settings must not change target.',
    );
    assert.deepEqual(freshWrite.enabledModels, freshModels);
    assert.notEqual(freshWrite.revision, fresh.revision);
    const freshReadback = snapshot(await freshInvoke({ kind: 'read' }));
    assert.equal(freshReadback.targetId, fresh.targetId);
    assert.equal(freshReadback.revision, freshWrite.revision);
    assert.deepEqual(freshReadback.enabledModels, freshModels);
    assert.deepEqual(
      JSON.parse(await readFile(join(freshConfig, 'settings.json'), 'utf8'))
        .enabledModels,
      freshModels,
    );
    assert.equal(
      await readFile(settingsPath, 'utf8'),
      finalSettingsText,
      'R09: isolated override must not write the other agent directory.',
    );
    console.log(
      'Pi settings contract passed: isolated builtin/custom catalogue without command execution, scope preservation/conflicts, readback, package/global extension filters, R06 effective mixed-resource preservation, R09 absent-directory stable targets, sibling-safe toggles, and user-owned source removal.',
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
