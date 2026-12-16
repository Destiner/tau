import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdtempSync,
  mkdirSync,
  renameSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import {
  createBoundary,
  installationFor,
  preserveScope,
  projectMcp,
  safeUrl,
} from './agent-settings.mjs';

const rejectsCode = (promise, code) =>
  assert.rejects(promise, (error) => error === code);
const throwsCode = (fn, code) => assert.throws(fn, (error) => error === code);
const syntheticKey = 'synthetic-test-key-not-a-credential';

function temporary(t) {
  const root = mkdtempSync(join(tmpdir(), 'tau-agent-settings-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function put(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    typeof value === 'string' ? value : JSON.stringify(value),
  );
}
function get(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}
function installed(t) {
  const root = temporary(t);
  const launcher = join(root, 'bin/pi.mjs');
  put(join(root, 'package.json'), {
    name: '@earendil-works/pi-coding-agent',
    version: '1.10.0',
    bin: { pi: './bin/pi.mjs' },
    exports: { '.': { import: './dist/index.js' } },
  });
  put(
    launcher,
    '#!/usr/bin/env node\nthrow new Error("launcher must not execute");\n',
  );
  put(
    join(root, 'dist/index.js'),
    'throw new Error("SDK must not import in installation discovery");\n',
  );
  for (const name of [
    'settings-manager',
    'model-runtime',
    'package-manager',
    'auth-storage',
    'model-config',
    'runtime-credentials',
    'mcp-servers',
  ]) {
    put(join(root, `dist/core/${name}.js`), `// synthetic ${name}\n`);
  }
  return { root, launcher };
}

async function fixture(t, options = {}) {
  const root = temporary(t);
  const agentDir = join(root, 'agent');
  const cwd = join(root, 'project');
  if (!options.missingAgentDir) mkdirSync(agentDir);
  if (options.initializeAgent) options.initializeAgent(agentDir);
  mkdirSync(cwd);
  const path = (name) => join(agentDir, name);
  for (const [name, value] of Object.entries(options.files ?? {}))
    put(path(name), value);
  const calls = {
    runtime: [],
    login: [],
    logout: [],
    update: [],
    remove: [],
    resolve: 0,
    prompts: [],
    events: [],
  };
  let identity = 'synthetic-installation';
  const installation = {
    root,
    sdk: join(root, 'unused-sdk.js'),
    version: '1.10.0',
    fingerprint: identity,
    identity: () => identity,
  };
  class FileSettingsStorage {
    constructor(actualCwd, actualAgent) {
      assert.notEqual(
        options.sharedRead,
        true,
        'shared reads must not open settings storage',
      );
      assert.equal(actualCwd, cwd);
      assert.equal(actualAgent, agentDir);
    }
    withLock(scope, fn) {
      assert.equal(scope, 'global');
      options.beforeSettingsLock?.(path('settings.json'));
      const current = readFileSyncOrMissing(path('settings.json'));
      const next = fn(current);
      if (next !== undefined) put(path('settings.json'), next);
    }
  }
  class FileAuthStorageBackend {
    constructor(file) {
      this.file = file;
    }
    withLock(fn) {
      const { result, next } = fn(readFileSyncOrMissing(this.file));
      if (next !== undefined) put(this.file, next);
      return result;
    }
    async withLockAsync(fn) {
      const { result, next } = await fn(readFileSyncOrMissing(this.file));
      if (next !== undefined) put(this.file, next);
      return result;
    }
  }
  const settings = {
    getGlobalSettings: () => getSettings(),
    setPackages: (packages) => changeSettings({ packages }),
    setExtensionPaths: (extensions) => changeSettings({ extensions }),
    setEnabledModels: (enabledModels) => changeSettings({ enabledModels }),
    flush: async () => {
      if (options.flushError) throw options.flushError;
    },
    drainErrors: () => options.writeErrors ?? [],
  };
  let storage;
  function getSettings() {
    return JSON.parse(readFileSyncOrMissing(path('settings.json')) ?? '{}');
  }
  function changeSettings(patch) {
    storage.withLock('global', (current) =>
      JSON.stringify({ ...JSON.parse(current ?? '{}'), ...patch }),
    );
  }
  class DefaultPackageManager {
    constructor(config) {
      assert.notEqual(
        options.sharedRead,
        true,
        'shared reads must not resolve resources',
      );
      assert.equal(config.cwd, cwd);
      assert.equal(config.agentDir, agentDir);
      assert.equal(config.commandOutput, 'capture');
      this.settingsManager = config.settingsManager;
    }
    listConfiguredPackages() {
      return options.packages ?? [];
    }
    parseSource(source) {
      return (
        options.parsed?.[source] ?? {
          type: 'npm',
          name: source.replace(/^npm:/, ''),
          pinned: false,
        }
      );
    }
    async resolve(missing) {
      calls.resolve++;
      assert.equal(await missing(), 'skip');
      assert.equal(this.getLegacyGlobalNpmInstallPath(), undefined);
      const extensions = (options.resources ?? []).map((resource) => {
        if (resource.metadata.origin === 'top-level') {
          let enabled = resource.enabled;
          for (const p of getSettings().extensions ?? []) {
            if (p === `+${resource.path}`) enabled = true;
            if (p === `-${resource.path}`) enabled = false;
          }
          return { ...resource, enabled };
        }
        const entry = (
          this.settingsManager.getGlobalSettings().packages ?? []
        ).find((p) => p.source === resource.metadata.source);
        if (!entry || !Array.isArray(entry.extensions)) return { ...resource };
        const rel = relative(
          resource.metadata.packageRoot,
          resource.path,
        ).replaceAll('\\', '/');
        const patterns = entry.extensions;
        const includes = patterns.filter(
          (v) => !v.startsWith('+') && !v.startsWith('-'),
        );
        let enabled =
          patterns.length > 0 &&
          (includes.length === 0 || includes.includes(rel));
        for (const pattern of patterns) {
          if (pattern === `+${rel}`) enabled = true;
          if (pattern === `-${rel}`) enabled = false;
        }
        return { ...resource, enabled };
      });
      return {
        extensions,
        ...Object.fromEntries(
          ['skills', 'prompts', 'themes'].map((type) => [
            type,
            options.resolveOther
              ? options.resolveOther(
                  type,
                  this.settingsManager.getGlobalSettings(),
                )
              : [],
          ]),
        ),
      };
    }
    async update(source) {
      calls.update.push(source);
    }
    async remove(source) {
      calls.remove.push(source);
    }
    removeSourceFromSettings(source) {
      settings.setPackages(
        getSettings().packages.filter(
          (p) => (typeof p === 'string' ? p : p.source) !== source,
        ),
      );
      return true;
    }
  }
  const sdk = {
    SettingsManager: {
      fromStorage(actualStorage, config) {
        assert.notEqual(
          options.sharedRead,
          true,
          'shared reads must not initialize settings',
        );
        assert.deepEqual(config, { projectTrusted: false });
        storage = actualStorage;
        return settings;
      },
    },
    DefaultPackageManager,
    ModelRuntime: {
      async create(config) {
        calls.runtime.push(config);
        assert.equal(config.allowModelNetwork, false);
        assert.equal(config.refreshOnCreate, false);
        assert.equal(config.projectTrusted, undefined);
        if (options.onRuntime) await options.onRuntime(config, { path });
        return {
          getError: () => options.modelError,
          getProviders: () => [
            {
              id: 'demo',
              name: 'Demo',
              auth: {
                apiKey: { name: 'API Key', login: true },
                oauth: { name: 'OAuth', login: true },
              },
            },
          ],
          getModels: () => [{ provider: 'demo', id: 'one', name: 'One' }],
          async login(provider, method, callbacks) {
            calls.login.push({ provider, method });
            for (const event of options.authEvents ?? [])
              callbacks.notify(event);
            const value = await callbacks.prompt({
              type: method === 'api_key' ? 'secret' : 'manual_code',
              message: 'Enter value',
              ...options.loginPrompt,
            });
            put(path('auth.json'), {
              [provider]: {
                type: method === 'api_key' ? 'api_key' : 'oauth',
                key: value,
              },
            });
          },
          async logout(provider) {
            calls.logout.push(provider);
            const auth = get(path('auth.json'));
            delete auth[provider];
            put(path('auth.json'), auth);
          },
          settleCredentialWrites: async () => {},
        };
      },
    },
  };
  const internals = {
    FileSettingsStorage,
    FileAuthStorageBackend,
    AuthStorage: { fromStorage: (backend) => backend },
    validateMcpServerConfig:
      options.validateMcpServerConfig ?? (() => undefined),
    ...options.internals,
  };
  const previousFixtureRoot = process.env.TAU_AGENT_SETTINGS_FIXTURE_ROOT;
  if (options.isolated) process.env.TAU_AGENT_SETTINGS_FIXTURE_ROOT = root;
  const boundary = await createBoundary({
    launcher: join(root, 'never-run-launcher'),
    agentDir,
    cwd,
    installation,
    sdk,
    internals,
    sharedRead: options.sharedRead,
    emit: (event) => calls.events.push(event),
    prompt: async (interaction, signal) => {
      calls.prompts.push(interaction);
      if (options.prompt) return options.prompt(interaction, signal);
      throw 'cancelled';
    },
  }).finally(() => {
    if (options.isolated) {
      if (previousFixtureRoot === undefined)
        delete process.env.TAU_AGENT_SETTINGS_FIXTURE_ROOT;
      else process.env.TAU_AGENT_SETTINGS_FIXTURE_ROOT = previousFixtureRoot;
    }
  });
  const request = async (change) => {
    const snapshot = await boundary.snapshot();
    return boundary.execute({
      targetId: snapshot.targetId,
      revision: snapshot.revision,
      ...change,
    });
  };
  return {
    root,
    path,
    cwd,
    boundary,
    request,
    calls,
    changeIdentity: () => {
      identity = 'changed';
    },
  };
}
function readFileSyncOrMissing(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

test('installation binds a direct entry and symlink to a manifest without executing either', (t) => {
  const { root, launcher } = installed(t);
  const direct = installationFor(launcher);
  assert.equal(direct.root, root);
  assert.equal(direct.executable, launcher);
  const link = join(root, 'pi-link');
  symlinkSync(launcher, link);
  assert.equal(installationFor(link).fingerprint, direct.fingerprint);
  assert.equal(direct.identity(), direct.fingerprint);
  put(join(root, 'dist/core/model-runtime.js'), '// changed SDK\n');
  assert.notEqual(direct.identity(), direct.fingerprint);
});

test('installation fingerprint covers the imported MCP implementation', (t) => {
  const { root, launcher } = installed(t);
  const installation = installationFor(launcher);
  put(
    join(root, 'dist/core/mcp-servers.js'),
    '// changed MCP implementation\n',
  );
  assert.notEqual(installation.identity(), installation.fingerprint);
});

test('installation rejects unknown wrappers, incorrect manifests, escaped SDKs and relative paths', (t) => {
  const { root, launcher } = installed(t);
  const wrapper = join(root, 'wrapper');
  put(wrapper, '#!/bin/sh\nexit 0\n');
  throwsCode(() => installationFor(wrapper), 'unsupported');
  throwsCode(() => installationFor('pi'), 'unsupported');
  const manifest = get(join(root, 'package.json'));
  put(join(root, 'package.json'), { ...manifest, version: '9.0.0' });
  throwsCode(() => installationFor(launcher), 'unsupported');
  const outside = temporary(t);
  put(join(outside, 'sdk.js'), '// outside\n');
  symlinkSync(join(outside, 'sdk.js'), join(root, 'escaped.js'));
  put(join(root, 'package.json'), {
    ...manifest,
    exports: { '.': { import: './escaped.js' } },
  });
  throwsCode(() => installationFor(launcher), 'unsupported');
});

test('safeUrl permits HTTPS only and rejects credentials, whitespace and executable schemes', () => {
  assert.equal(
    safeUrl('https://example.test/signin?state=synthetic#code'),
    'https://example.test/signin?state=synthetic#code',
  );
  for (const value of [
    null,
    {},
    '',
    'http://example.test',
    'javascript:alert(1)',
    'file:///tmp/test',
    'https://user:pass@example.test',
    'https://user@example.test',
    ' https://example.test',
    'https://example.test/\n',
    'https://example.test/a b',
    `https://example.test/${'a'.repeat(8192)}`,
  ]) {
    throwsCode(() => safeUrl(value), 'unsupported');
  }
});

test('model scope preserves legacy patterns and rejects new unknown or duplicate entries', () => {
  const models = [{ key: 'demo/one' }, { key: 'demo/two' }];
  assert.deepEqual(
    preserveScope(['legacy/*', 'demo/one'], ['legacy/*', 'demo/two'], models),
    ['legacy/*', 'demo/two'],
  );
  assert.deepEqual(preserveScope([], [], models), []);
  assert.deepEqual(preserveScope(['legacy/*'], [], models), []);
  for (const requested of [
    ['demo/one'],
    ['legacy/*', 'unknown/new'],
    ['legacy/*', 'legacy/*'],
    null,
  ]) {
    throwsCode(
      () => preserveScope(['legacy/*'], requested, models),
      'unsupported',
    );
  }
});

test('metadata snapshot is read-only, hides credentials, and never executes expressions or resources', async (t) => {
  const f = await fixture(t, {
    files: {
      'auth.json': { demo: { type: 'api_key', key: syntheticKey } },
      'models.json': {
        providers: {
          demo: { apiKey: '!must-not-execute', baseUrl: '!must-not-execute' },
        },
      },
      'settings.json': {
        extensions: ['!must-not-load'],
        packages: ['npm:missing'],
      },
      'mcp.json': {
        mcpServers: {
          shell: {
            command: '!must-not-spawn',
            env: { SYNTHETIC: '!must-not-execute' },
          },
        },
      },
    },
    packages: [
      { source: 'npm:missing', scope: 'user' },
      { source: 'npm:project', scope: 'project' },
    ],
  });
  const before = ['auth.json', 'models.json', 'settings.json', 'mcp.json'].map(
    (name) => readFileSync(f.path(name), 'utf8'),
  );
  const snapshot = await f.boundary.execute({ kind: 'read' });
  assert.deepEqual(snapshot.errors, {});
  assert.equal(snapshot.providers[0].status, 'apiKey');
  assert.deepEqual(snapshot.models, [
    { key: 'demo/one', id: 'one', provider: 'demo', name: 'One' },
  ]);
  assert.equal(snapshot.packages.length, 1);
  assert.equal(snapshot.packages[0].installed, false);
  assert.equal(snapshot.servers[0].auth, 'none');
  assert.equal(JSON.stringify(snapshot).includes(syntheticKey), false);
  assert.equal(JSON.stringify(snapshot).includes('!must-not'), false);
  assert.deepEqual(
    ['auth.json', 'models.json', 'settings.json', 'mcp.json'].map((name) =>
      readFileSync(f.path(name), 'utf8'),
    ),
    before,
  );
  assert.deepEqual(f.calls.login, []);
  assert.deepEqual(f.calls.update, []);
  assert.deepEqual(f.calls.remove, []);
  assert.deepEqual(f.calls.events, []);
});

test('malformed configuration yields section errors, never raw contents', async (t) => {
  const f = await fixture(t, {
    files: {
      'auth.json': `malformed ${syntheticKey}`,
      'settings.json': { enabledModels: 'not-an-array' },
      'mcp.json': { mcpServers: [] },
    },
  });
  const snapshot = await f.boundary.snapshot();
  assert.deepEqual(snapshot.errors, {
    providers: { code: 'invalidConfig' },
    models: { code: 'invalidConfig' },
    scope: { code: 'invalidConfig' },
    packages: { code: 'invalidConfig' },
    mcp: { code: 'invalidConfig' },
  });
  assert.equal(JSON.stringify(snapshot).includes(syntheticKey), false);
  await rejectsCode(
    f.request({ kind: 'setModels', models: [] }),
    'invalidConfig',
  );
});

test('external edits, target mismatch, and installation changes reject writes', async (t) => {
  const f = await fixture(t, {
    files: { 'settings.json': { enabledModels: [] } },
  });
  const before = await f.boundary.snapshot();
  put(f.path('settings.json'), { enabledModels: ['external/*'] });
  await rejectsCode(
    f.boundary.execute({
      kind: 'setModels',
      targetId: before.targetId,
      revision: before.revision,
      models: ['demo/one'],
    }),
    'conflict',
  );
  await rejectsCode(
    f.request({
      kind: 'setModels',
      targetId: 'wrong-target',
      models: ['demo/one'],
    }),
    'conflict',
  );
  assert.deepEqual(get(f.path('settings.json')).enabledModels, ['external/*']);
  f.changeIdentity();
  await rejectsCode(f.boundary.snapshot(), 'conflict');
});

test('snapshot detects configuration edits during metadata collection', async (t) => {
  const f = await fixture(t, {
    onRuntime: (_config, { path }) =>
      put(path('models.json'), { changed: true }),
  });
  await rejectsCode(f.boundary.snapshot(), 'conflict');
});

test('setModels retains legacy entries and unrelated global settings', async (t) => {
  const f = await fixture(t, {
    files: {
      'settings.json': {
        enabledModels: ['legacy/*'],
        unrelated: { keep: true },
      },
    },
  });
  const snapshot = await f.request({
    kind: 'setModels',
    models: ['legacy/*', 'demo/one'],
  });
  assert.deepEqual(snapshot.enabledModels, ['legacy/*', 'demo/one']);
  assert.deepEqual(get(f.path('settings.json')).unrelated, { keep: true });
  await rejectsCode(
    f.request({ kind: 'setModels', models: ['demo/one'] }),
    'unsupported',
  );
});

test('API login never returns or emits its synthetic secret, and logout removes it', async (t) => {
  const f = await fixture(t);
  const snapshot = await f.request({
    kind: 'providerLogin',
    provider: 'demo',
    method: 'api_key',
    value: syntheticKey,
  });
  assert.equal(snapshot.providers[0].status, 'apiKey');
  assert.equal(get(f.path('auth.json')).demo.key, syntheticKey);
  assert.equal(
    JSON.stringify([snapshot, f.calls.events, f.calls.prompts]).includes(
      syntheticKey,
    ),
    false,
  );
  assert.deepEqual(f.calls.prompts, []);
  await rejectsCode(
    f.request({
      kind: 'providerLogin',
      provider: 'demo',
      method: 'api_key',
      value: syntheticKey,
    }),
    'conflict',
  );
  await f.request({ kind: 'providerLogout', provider: 'demo' });
  assert.deepEqual(get(f.path('auth.json')), {});
});

test('login rejects executable values and external credential expressions', async (t) => {
  const f = await fixture(t);
  for (const value of [
    '!must-not-execute',
    '$SYNTHETIC',
    'line\nbreak',
    'nul\0byte',
  ]) {
    await rejectsCode(
      f.request({
        kind: 'providerLogin',
        provider: 'demo',
        method: 'api_key',
        value,
      }),
      'unsupported',
    );
  }
  assert.deepEqual(f.calls.login, []);
  put(f.path('auth.json'), {
    demo: { type: 'api_key', key: '!must-not-execute' },
  });
  assert.equal((await f.boundary.snapshot()).providers[0].status, 'external');
  await rejectsCode(
    f.request({ kind: 'providerLogout', provider: 'demo' }),
    'unsupported',
  );
  assert.deepEqual(f.calls.logout, []);
});

test('prompt cancellation and already-aborted signals do not persist credentials', async (t) => {
  const f = await fixture(t);
  await rejectsCode(
    f.request({ kind: 'providerLogin', provider: 'demo', method: 'oauth' }),
    'cancelled',
  );
  assert.equal(f.calls.prompts.length, 1);
  assert.equal(f.calls.prompts[0].secret, true);
  assert.equal(readFileSyncOrMissing(f.path('auth.json')), undefined);
  const controller = new AbortController();
  controller.abort();
  const aborted = await fixture(t, {
    loginPrompt: { signal: controller.signal },
  });
  await rejectsCode(
    aborted.request({
      kind: 'providerLogin',
      provider: 'demo',
      method: 'oauth',
    }),
    'cancelled',
  );
  assert.deepEqual(aborted.calls.prompts, []);
  assert.equal(readFileSyncOrMissing(aborted.path('auth.json')), undefined);
});

test('MCP projection classifies auth eligibility without returning server secrets', () => {
  const servers = projectMcp({
    mcpServers: {
      oauth: { url: 'https://example.test/mcp' },
      external: {
        url: 'https://example.test/mcp',
        headers: { aUtHoRiZaTiOn: syntheticKey },
      },
      provider: { url: 'https://example.test/mcp', auth: { provider: 'demo' } },
      stdio: { command: 'must-not-run', args: ['synthetic'] },
      dynamic: { url: 'https://${HOST}/mcp' },
      expression: {
        url: 'https://example.test',
        headers: { token: '!must-not-execute' },
      },
    },
  });
  assert.deepEqual(
    servers.map((s) => s.auth),
    ['oauth', 'external', 'provider', 'none', 'unsupported', 'unsupported'],
  );
  assert.equal(JSON.stringify(servers).includes(syntheticKey), false);
  throwsCode(
    () => projectMcp({ mcpServers: { 'a-b': {}, a_b: {} } }),
    'invalidConfig',
  );
  throwsCode(
    () => projectMcp({ mcpServers: { invalid: {} } }, () => 'invalid'),
    'invalidConfig',
  );
});

test('MCP toggle preserves sibling config; ineligible auth never starts a launcher', async (t) => {
  const config = {
    unrelated: true,
    mcpServers: {
      external: {
        url: 'https://example.test',
        headers: { Authorization: syntheticKey },
      },
      stdio: { command: 'must-not-run', args: ['keep'] },
      provider: { url: 'https://example.test', auth: { provider: 'demo' } },
      dynamic: { url: 'https://${HOST}/mcp' },
    },
  };
  const f = await fixture(t, { files: { 'mcp.json': config } });
  for (const server of Object.keys(config.mcpServers)) {
    for (const kind of ['mcpLogin', 'mcpLogout'])
      await rejectsCode(f.request({ kind, server }), 'unsupported');
  }
  const snapshot = await f.request({
    kind: 'setMcpEnabled',
    server: 'stdio',
    enabled: false,
  });
  assert.equal(snapshot.servers.find((s) => s.id === 'stdio').enabled, false);
  assert.deepEqual(get(f.path('mcp.json')), {
    ...config,
    mcpServers: {
      ...config.mcpServers,
      stdio: { ...config.mcpServers.stdio, enabled: false },
    },
  });
  await rejectsCode(
    f.request({ kind: 'setMcpEnabled', server: 'stdio', enabled: 'false' }),
    'unsupported',
  );
});

test('missing, pinned and local packages are ineligible for update', async (t) => {
  const root = temporary(t);
  put(join(root, 'package.json'), { version: '0.1.0' });
  const f = await fixture(t, {
    packages: [
      { source: 'npm:missing', scope: 'user' },
      { source: 'npm:pinned@1', scope: 'user', installedPath: root },
      { source: root, scope: 'user', installedPath: root },
    ],
    parsed: {
      'npm:pinned@1': { type: 'npm', pinned: true },
      [root]: { type: 'local' },
    },
  });
  const snapshot = await f.boundary.snapshot();
  assert.deepEqual(
    snapshot.packages.map((p) => [p.installed, p.pinned, p.kind]),
    [
      [false, false, 'npm'],
      [true, true, 'npm'],
      [true, false, 'local'],
    ],
  );
  for (const p of snapshot.packages)
    await rejectsCode(
      f.request({ kind: 'updatePackages', packages: [p.id] }),
      'unsupported',
    );
  await rejectsCode(
    f.request({ kind: 'updatePackages', packages: [] }),
    'unsupported',
  );
  await rejectsCode(
    f.request({ kind: 'updatePackages', packages: ['unknown'] }),
    'unsupported',
  );
  assert.deepEqual(f.calls.update, []);
});

test('missing and local package removal only changes configuration, not user-owned files', async (t) => {
  const local = temporary(t);
  put(join(local, 'package.json'), { version: '0.1.0' });
  put(join(local, 'keep.txt'), 'user-owned');
  const f = await fixture(t, {
    files: {
      'settings.json': {
        packages: ['npm:missing', local, 'npm:sibling'],
        unrelated: true,
      },
    },
    packages: [
      { source: 'npm:missing', scope: 'user' },
      { source: local, scope: 'user', installedPath: local },
    ],
    parsed: { [local]: { type: 'local' } },
  });
  const before = await f.boundary.snapshot();
  for (const p of before.packages)
    await f.request({ kind: 'removePackage', package: p.id });
  assert.deepEqual(get(f.path('settings.json')), {
    packages: ['npm:sibling'],
    unrelated: true,
  });
  assert.equal(readFileSync(join(local, 'keep.txt'), 'utf8'), 'user-owned');
  assert.deepEqual(f.calls.remove, []);
});

test('extension toggles preserve sibling filters and never execute plugin files', async (t) => {
  const packageRoot = temporary(t);
  put(join(packageRoot, 'package.json'), { version: '0.1.0' });
  for (const name of ['a.js', 'b.js'])
    put(
      join(packageRoot, name),
      'throw new Error("plugin must never execute");',
    );
  for (const patterns of [[], ['a.js', '-b.js']]) {
    const source = 'npm:extensions';
    const f = await fixture(t, {
      files: {
        'settings.json': {
          packages: [
            { source, extensions: patterns, skills: ['keep.md'] },
            'npm:sibling',
          ],
        },
      },
      packages: [{ source, scope: 'user', installedPath: packageRoot }],
      resources: ['a.js', 'b.js'].map((name) => ({
        path: join(packageRoot, name),
        enabled: false,
        metadata: { scope: 'user', origin: 'package', source, packageRoot },
      })),
    });
    const before = (await f.boundary.snapshot()).packages[0];
    const after = await f.request({
      kind: 'setExtension',
      package: before.id,
      extension: before.extensions[1].id,
      enabled: true,
    });
    assert.deepEqual(
      after.packages[0].extensions.map((e) => e.enabled),
      [patterns.length !== 0, true],
    );
    const saved = get(f.path('settings.json')).packages;
    assert.deepEqual(saved[0].skills, ['keep.md']);
    assert.equal(saved[1], 'npm:sibling');
  }
});

test('string conversion preserves effective resources and rejects unsafe SDK resolution before writing', async (t) => {
  for (const unsafe of [false, true]) {
    const packageRoot = temporary(t);
    const source = 'npm:mixed';
    put(join(packageRoot, 'package.json'), { version: '1.0.0' });
    for (const name of ['a.js', 'b.js'])
      put(join(packageRoot, name), '// inert');
    const original = { packages: [source] };
    const metadata = { scope: 'user', origin: 'package', source, packageRoot };
    const f = await fixture(t, {
      files: { 'settings.json': original },
      packages: [{ source, scope: 'user', installedPath: packageRoot }],
      resources: ['a.js', 'b.js'].map((name) => ({
        path: join(packageRoot, name),
        enabled: true,
        metadata,
      })),
      resolveOther(type, settings) {
        const entry = settings.packages[0];
        return ['keep', 'unrelated'].map((name) => ({
          path: join(packageRoot, type, name),
          metadata,
          enabled:
            typeof entry === 'string'
              ? name === 'keep'
              : unsafe || entry[type].includes(`${type}/${name}`),
        }));
      },
    });
    const pkg = (await f.boundary.snapshot()).packages[0];
    const toggle = () =>
      f.request({
        kind: 'setExtension',
        package: pkg.id,
        extension: pkg.extensions[0].id,
        enabled: false,
      });
    if (unsafe) {
      await rejectsCode(toggle(), 'unsupported');
      assert.deepEqual(get(f.path('settings.json')), original);
    } else {
      await toggle();
      const saved = get(f.path('settings.json')).packages[0];
      for (const type of ['skills', 'prompts', 'themes'])
        assert.deepEqual(saved[type], [`${type}/keep`]);
    }
  }
});

test('external credential metadata and malformed credential shapes are conservative', async (t) => {
  for (const credential of [
    { type: 'api_key', key: '$ENV_KEY' },
    { type: 'api_key', env: { TOKEN: '!must-not-run' } },
  ]) {
    const f = await fixture(t, {
      files: { 'auth.json': { demo: credential } },
    });
    const snapshot = await f.boundary.snapshot();
    assert.equal(snapshot.providers[0].status, 'external');
    assert.equal(JSON.stringify(snapshot).includes('ENV_KEY'), false);
  }
  for (const content of [
    { 'auth.json': { demo: { type: 'api_key' } } },
    {
      'auth.json': {
        demo: { type: 'oauth', access: 'a', refresh: 'b', expires: 'bad' },
      },
    },
    { 'models.json': { providers: [] } },
    { 'mcp-auth.json': { secretFilename: { tokens: {} } } },
  ]) {
    const f = await fixture(t, { files: content });
    const snapshot = await f.boundary.snapshot();
    assert.ok(
      Object.values(snapshot.errors).some((e) => e.code === 'invalidConfig'),
    );
    assert.equal(JSON.stringify(snapshot).includes('secretFilename'), false);
  }
});

test('auth synchronization rejects commands in unrelated providers and embedded key templates', async (t) => {
  const f = await fixture(t, {
    files: {
      'models.json': { providers: { unrelated: { apiKey: '!must-not-run' } } },
    },
  });
  await rejectsCode(
    f.request({
      kind: 'providerLogin',
      provider: 'demo',
      method: 'api_key',
      value: syntheticKey,
    }),
    'unsupported',
  );
  assert.deepEqual(f.calls.login, []);
  const g = await fixture(t);
  await rejectsCode(
    g.request({
      kind: 'providerLogin',
      provider: 'demo',
      method: 'api_key',
      value: 'prefix${ENV_KEY}',
    }),
    'unsupported',
  );
});

test('SDK write queue failures are unconfirmed, and later reads remain usable', async (t) => {
  for (const options of [
    { writeErrors: [new Error('private SDK error')] },
    { flushError: new Error('private SDK error') },
  ]) {
    const f = await fixture(t, options);
    await rejectsCode(
      f.request({ kind: 'setModels', models: ['demo/one'] }),
      'unconfirmed',
    );
    put(f.path('settings.json'), { enabledModels: ['external/*'] });
    const after = await f.boundary.snapshot();
    assert.deepEqual(after.enabledModels, ['external/*']);
    assert.equal(JSON.stringify(after).includes('private SDK error'), false);
  }
});

test('MCP fixed and provider auth never imply locally stored tokens', () => {
  const servers = projectMcp({
    mcpServers: {
      fixed: {
        url: 'https://example.test',
        headers: { AUTHORIZATION: '${TOKEN}' },
      },
      provider: { url: 'https://example.test', auth: { provider: 'demo' } },
    },
  });
  assert.ok(servers.every((s) => s.status === 'unknown'));
});

test('global extensions use exact overrides and cannot be removed as a package', async (t) => {
  const root = temporary(t);
  for (const name of ['a.js', 'b.js'])
    put(join(root, name), 'throw new Error("must not execute")');
  const f = await fixture(t, {
    files: {
      'settings.json': {
        extensions: ['!extensions/*'],
        skills: ['keep'],
        prompts: [],
        themes: ['keep'],
      },
    },
    resources: ['a.js', 'b.js'].map((name) => ({
      path: join(root, name),
      enabled: false,
      metadata: { origin: 'top-level', scope: 'user', source: 'auto' },
    })),
  });
  const top = (await f.boundary.snapshot()).packages[0];
  const after = await f.request({
    kind: 'setExtension',
    package: top.id,
    extension: top.extensions[0].id,
    enabled: true,
  });
  assert.deepEqual(
    after.packages[0].extensions.map((e) => e.enabled),
    [true, false],
  );
  const saved = get(f.path('settings.json'));
  assert.deepEqual(saved.skills, ['keep']);
  assert.deepEqual(saved.prompts, []);
  assert.deepEqual(saved.themes, ['keep']);
  assert.equal(saved.extensions[0], '!extensions/*');
  await rejectsCode(
    f.request({ kind: 'removePackage', package: top.id }),
    'unsupported',
  );
});

test('resource symlink retarget and manifest edits invalidate revision snapshots', async (t) => {
  const root = temporary(t);
  put(join(root, 'a.js'), 'a');
  put(join(root, 'b.js'), 'b');
  put(join(root, 'package.json'), { version: '1' });
  const linked = join(root, 'linked.js');
  symlinkSync(join(root, 'a.js'), linked);
  const f = await fixture(t, {
    resources: [
      {
        path: linked,
        enabled: true,
        metadata: {
          origin: 'top-level',
          scope: 'user',
          source: 'auto',
          packageRoot: root,
        },
      },
    ],
  });
  const before = await f.boundary.snapshot();
  rmSync(linked);
  symlinkSync(join(root, 'b.js'), linked);
  const changed = await f.boundary.snapshot();
  assert.notEqual(changed.revision, before.revision);
  put(join(root, 'package.json'), { version: '1', pi: { extensions: [] } });
  assert.notEqual((await f.boundary.snapshot()).revision, changed.revision);
});

test('informational OAuth links never replace the authorization browser target', async (t) => {
  const f = await fixture(t, {
    authEvents: [
      { type: 'auth_url', url: 'https://login.example.test/authorize' },
      {
        type: 'info',
        message: 'Important account terms',
        links: [{ url: 'https://example.test/terms', label: 'Terms' }],
      },
    ],
    prompt: async () => {
      throw 'cancelled';
    },
  });
  await rejectsCode(
    f.request({ kind: 'providerLogin', provider: 'demo', method: 'oauth' }),
    'cancelled',
  );
  assert.deepEqual(
    f.calls.events.map((e) => e.interaction.kind),
    ['browser', 'message'],
  );
  assert.ok(
    f.calls.events[1].interaction.label.includes('Important account terms'),
  );
  assert.ok(
    f.calls.events[1].interaction.label.includes('https://example.test/terms'),
  );
  assert.ok(f.calls.prompts[0].label.includes('Important account terms'));
  assert.equal(f.calls.events[1].interaction.url, undefined);
});

test('MCP SDK sign-in uses private browser/manual callbacks and Pi token storage', async (t) => {
  let calls = 0;
  let closed = 0;
  class Store {
    constructor(backend) {
      this.backend = backend;
    }
    tokens(name) {
      return this.backend.withLock((raw) => ({
        result: JSON.parse(raw ?? '{}')[name]?.tokens,
      }));
    }
    forServer(name) {
      return {
        save: (state) =>
          this.backend.withLock((raw) => ({
            result: undefined,
            next: JSON.stringify({ ...JSON.parse(raw ?? '{}'), [name]: state }),
          })),
      };
    }
    remove(name) {
      this.backend.withLock((raw) => {
        const value = JSON.parse(raw);
        delete value[name];
        return { result: true, next: JSON.stringify(value) };
      });
    }
  }
  class Connection {
    state = 'needs-auth';
    async getClient() {
      throw new Error('auth required');
    }
    oauthSettings() {
      return {};
    }
    async close() {
      closed++;
    }
  }
  const f = await fixture(t, {
    files: {
      'mcp.json': {
        mcpServers: { remote: { url: 'https://example.test/mcp' } },
      },
    },
    internals: {
      McpOAuthCredentialStore: Store,
      McpServerConnection: Connection,
      signInMcpServer: async (options) => {
        calls++;
        options.prompt.showAuthorizationUrl(
          new URL('https://login.example.test/authorize'),
        );
        assert.equal(
          await options.prompt.promptForRedirectUrl(options.signal),
          'http://localhost/callback?code=synthetic',
        );
        options.store.save({
          tokens: { access_token: syntheticKey, token_type: 'Bearer' },
        });
      },
    },
    prompt: async () => 'http://localhost/callback?code=synthetic',
  });
  const after = await f.request({ kind: 'mcpLogin', server: 'remote' });
  assert.equal(calls, 1);
  assert.equal(closed, 1);
  assert.equal(after.servers[0].status, 'stored');
  assert.equal(f.calls.prompts[0].secret, true);
  assert.equal(
    f.calls.events[0].interaction.url,
    'https://login.example.test/authorize',
  );
  assert.equal(JSON.stringify(after).includes(syntheticKey), false);
  assert.equal(
    (await f.request({ kind: 'mcpLogout', server: 'remote' })).servers[0]
      .status,
    'none',
  );
});

test('missing agent directory is initialized with stable identity and rejects replacement', async (t) => {
  const f = await fixture(t, { missingAgentDir: true });
  assert.ok(existsSync(dirname(f.path('settings.json'))));
  const before = await f.boundary.snapshot();
  assert.deepEqual(before.errors, {});
  const after = await f.request({ kind: 'setModels', models: ['demo/one'] });
  assert.equal(after.targetId, before.targetId);
  assert.deepEqual(after.enabledModels, ['demo/one']);
  assert.equal((await f.boundary.snapshot()).targetId, before.targetId);
  const agent = dirname(f.path('settings.json'));
  renameSync(agent, `${agent}-old`);
  mkdirSync(agent);
  await rejectsCode(f.boundary.snapshot(), 'conflict');
  assert.equal(existsSync(f.path('settings.json')), false);
});

test('initialization rejects dangling links, files and inaccessible directories', async (t) => {
  let inaccessible;
  try {
    for (const initializeAgent of [
      (path) => symlinkSync(`${path}-absent`, path),
      (path) => writeFileSync(path, ''),
      ...(process.getuid?.() === 0
        ? []
        : [
            (path) => {
              mkdirSync(path);
              inaccessible = path;
              chmodSync(path, 0);
            },
          ]),
    ])
      await rejectsCode(
        fixture(t, { missingAgentDir: true, initializeAgent }),
        'conflict',
      );
  } finally {
    if (inaccessible) chmodSync(inaccessible, 0o700);
  }
});

test('helper executes when its argv path traverses a symlinked temporary root', (t) => {
  const installation = installed(t);
  const root = temporary(t);
  const physical = join(root, 'physical');
  const alias = join(root, 'alias');
  mkdirSync(physical);
  symlinkSync(physical, alias);
  put(
    join(physical, 'agent-settings.mjs'),
    readFileSync(new URL('./agent-settings.mjs', import.meta.url), 'utf8'),
  );
  const child = spawnSync(
    process.execPath,
    [
      join(alias, 'agent-settings.mjs'),
      installation.launcher,
      process.execPath,
    ],
    {
      cwd: root,
      input: '{"kind":"read"}\n',
      encoding: 'utf8',
      timeout: 10000,
      env: {
        PATH: process.env.PATH,
        HOME: root,
        PI_CODING_AGENT_DIR: physical,
      },
    },
  );
  assert.equal(child.error, undefined);
  assert.equal(child.stderr, '');
  assert.deepEqual(JSON.parse(child.stdout), {
    kind: 'error',
    error: { code: 'failed' },
  });
  assert.ok(child.stdout.endsWith('\n'));
});

test('isolated configuration reads reject redirected and unbounded files', async (t) => {
  for (const kind of ['symlink', 'hardlink', 'directory', 'oversized']) {
    await t.test(kind, async (t) => {
      const f = await fixture(t, {
        isolated: true,
        files: { 'settings.json': {}, 'models.json': {} },
      });
      const settings = f.path('settings.json');
      rmSync(settings);
      const outside = join(f.root, 'synthetic.json');
      put(outside, {});
      if (kind === 'symlink') symlinkSync(outside, settings);
      if (kind === 'hardlink') linkSync(outside, settings);
      if (kind === 'directory') mkdirSync(settings);
      if (kind === 'oversized')
        writeFileSync(settings, Buffer.alloc(1024 * 1024 + 1));
      await rejectsCode(f.boundary.snapshot(), 'invalidConfig');
      assert.deepEqual(get(outside), {});
    });
  }
});

test('isolated configuration rejects parent redirection and resource metadata', async (t) => {
  const f = await fixture(t, {
    isolated: true,
    files: { 'settings.json': {}, 'models.json': {} },
  });
  const resources = f.path('extensions');
  mkdirSync(resources);
  put(join(resources, 'synthetic.js'), '// never execute');
  await rejectsCode(f.boundary.snapshot(), 'unsupported');
  rmSync(resources, { recursive: true });
  const physical = join(f.root, 'moved-agent');
  renameSync(dirname(f.path('settings.json')), physical);
  symlinkSync(physical, dirname(f.path('settings.json')));
  await rejectsCode(f.boundary.snapshot(), 'conflict');
});

test('isolated writes revalidate config while the settings lock is held', async (t) => {
  let redirect = false;
  let outside;
  const f = await fixture(t, {
    isolated: true,
    files: { 'settings.json': {}, 'models.json': {} },
    beforeSettingsLock(path) {
      if (!redirect) return;
      redirect = false;
      rmSync(path);
      symlinkSync(outside, path);
    },
  });
  outside = join(f.root, 'untouched.json');
  put(outside, {});
  const before = await f.boundary.snapshot();
  redirect = true;
  await rejectsCode(
    f.boundary.execute({
      kind: 'setModels',
      targetId: before.targetId,
      revision: before.revision,
      models: ['demo/one'],
    }),
    'invalidConfig',
  );
  assert.deepEqual(get(outside), {});
});

test('isolated helper retains model editing without permitting provider actions', async (t) => {
  const f = await fixture(t, {
    isolated: true,
    files: { 'settings.json': {}, 'models.json': {} },
  });
  const after = await f.request({ kind: 'setModels', models: ['demo/one'] });
  assert.deepEqual(after.enabledModels, ['demo/one']);
  await rejectsCode(
    f.request({ kind: 'providerLogin', provider: 'demo', method: 'api_key' }),
    'unsupported',
  );
  assert.equal(f.calls.login.length, 0);
});

test('shared reads allow missing configs without creating files or resolving resources', async (t) => {
  const f = await fixture(t, { sharedRead: true });
  const snapshot = await f.boundary.execute({ kind: 'read' });
  assert.deepEqual(snapshot.errors, {});
  assert.deepEqual(snapshot.packages, []);
  assert.deepEqual(snapshot.enabledModels, []);
  assert.equal(f.calls.resolve, 0);
  assert.equal(f.calls.runtime[0].modelsPath, null);
  await rejectsCode(f.calls.runtime[0].credentials.read('demo'), 'unsupported');
  for (const name of [
    'settings.json',
    'models.json',
    'auth.json',
    'mcp.json',
    'mcp-auth.json',
  ])
    assert.equal(existsSync(f.path(name)), false);
});

test('shared reads never initialize a missing agent directory', async (t) => {
  let agent;
  await rejectsCode(
    fixture(t, {
      sharedRead: true,
      missingAgentDir: true,
      initializeAgent: (path) => {
        agent = path;
      },
    }),
    'invalidConfig',
  );
  assert.equal(existsSync(agent), false);
});

test('shared metadata includes protected OAuth, custom models and MCP without loading resources', async (t) => {
  const f = await fixture(t, {
    sharedRead: true,
    isolated: true,
    initializeAgent(agent) {
      put(
        join(agent, 'extensions/never-load.mjs'),
        'throw new Error("never load")',
      );
      symlinkSync('/unavailable-resource', join(agent, 'skills'));
    },
    files: {
      'settings.json': {
        enabledModels: ['custom/two', 'demo/one'],
        packages: ['npm:unused'],
        extensions: ['/unavailable-extension'],
        skills: ['/unavailable-skill'],
      },
      'auth.json': {
        demo: {
          type: 'oauth',
          access: 'synthetic-access',
          refresh: 'synthetic-refresh',
          expires: 123,
        },
      },
      'models.json': {
        providers: {
          demo: { modelOverrides: { one: { name: 'Renamed' } } },
          custom: {
            name: 'Custom',
            apiKey: '!never-execute',
            models: [{ id: 'two', name: 'Two' }],
          },
        },
      },
      'mcp.json': {
        mcpServers: {
          remote: { url: 'https://example.test/mcp' },
          local: { command: 'never-execute', args: ['synthetic-argument'] },
        },
      },
      'mcp-auth.json': {
        remote: {
          tokens: {
            access_token: 'synthetic-mcp-access',
            token_type: 'Bearer',
          },
        },
      },
    },
    internals: {
      McpOAuthCredentialStore: class {
        constructor(storage) {
          this.storage = storage;
        }
        tokens(name) {
          return this.storage.withLock((raw) => ({
            result: JSON.parse(raw)[name]?.tokens,
          }));
        }
      },
    },
  });
  const before = readFileSync(f.path('auth.json'));
  const snapshot = await f.boundary.snapshot();
  assert.deepEqual(snapshot.errors, {});
  assert.equal(snapshot.providers.find((p) => p.id === 'demo').status, 'oauth');
  assert.equal(
    snapshot.providers.find((p) => p.id === 'custom').status,
    'external',
  );
  assert.equal(
    snapshot.models.find((m) => m.key === 'demo/one').name,
    'Renamed',
  );
  assert.equal(snapshot.models.find((m) => m.key === 'custom/two').name, 'Two');
  assert.deepEqual(snapshot.enabledModels, ['custom/two', 'demo/one']);
  assert.equal(
    snapshot.servers.find((s) => s.id === 'remote').status,
    'stored',
  );
  assert.equal(
    snapshot.servers.find((s) => s.id === 'local').transport,
    'stdio',
  );
  assert.deepEqual(snapshot.packages, []);
  assert.equal(f.calls.resolve, 0);
  assert.deepEqual(readFileSync(f.path('auth.json')), before);
  for (const secret of [
    'synthetic-access',
    'synthetic-refresh',
    'synthetic-mcp-access',
    '!never-execute',
    'synthetic-argument',
  ])
    assert.equal(JSON.stringify(snapshot).includes(secret), false);
});

test('shared mode rejects every mutation before catalogue or other work', async (t) => {
  const f = await fixture(t, { sharedRead: true });
  for (const kind of [
    'setModels',
    'providerLogin',
    'providerLogout',
    'mcpLogin',
    'mcpLogout',
    'setMcpEnabled',
    'updatePackages',
    'removePackage',
    'setExtension',
    'unknown',
  ])
    await rejectsCode(f.boundary.execute({ kind }), 'unsupported');
  assert.equal(f.calls.runtime.length, 0);
  assert.equal(f.calls.resolve, 0);
  assert.deepEqual(f.calls.events, []);
});

test('shared reads retain no-follow, hardlink and size restrictions', async (t) => {
  for (const kind of ['symlink', 'hardlink', 'directory', 'oversized']) {
    await t.test(kind, async (t) => {
      const f = await fixture(t, { sharedRead: true });
      const outside = join(f.root, 'synthetic.json');
      put(outside, {});
      const path = f.path('auth.json');
      if (kind === 'symlink') symlinkSync(outside, path);
      if (kind === 'hardlink') linkSync(outside, path);
      if (kind === 'directory') mkdirSync(path);
      if (kind === 'oversized')
        writeFileSync(path, Buffer.alloc(1024 * 1024 + 1));
      await rejectsCode(f.boundary.snapshot(), 'invalidConfig');
      assert.equal(f.calls.runtime.length, 0);
    });
  }
});

test('shared reads reject agent directory redirection', async (t) => {
  const f = await fixture(t, { sharedRead: true });
  const agent = dirname(f.path('settings.json'));
  const moved = join(f.root, 'moved-agent');
  renameSync(agent, moved);
  symlinkSync(moved, agent);
  await rejectsCode(f.boundary.snapshot(), 'conflict');
});

test('private SDK stdout/stderr and exception text cannot escape helper JSONL', (t) => {
  const installation = installed(t);
  const agent = temporary(t);
  put(
    join(installation.root, 'dist/index.js'),
    `
    process.stdout.write('private-output', () => process.stderr.write('private-callback'));
    process.stderr.write('private-error');
    throw new Error('private-exception');
  `,
  );
  const child = spawnSync(
    process.execPath,
    [
      new URL('./agent-settings.mjs', import.meta.url).pathname,
      installation.launcher,
      process.execPath,
    ],
    {
      cwd: agent,
      input: '{"kind":"read"}\n',
      encoding: 'utf8',
      timeout: 10000,
      env: { PATH: process.env.PATH, HOME: agent, PI_CODING_AGENT_DIR: agent },
    },
  );
  assert.equal(child.error, undefined);
  assert.equal(child.stderr, '');
  const lines = child.stdout.trimEnd().split('\n');
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]), {
    kind: 'error',
    error: { code: 'failed' },
  });
  assert.equal(child.stdout.includes('private'), false);
});
