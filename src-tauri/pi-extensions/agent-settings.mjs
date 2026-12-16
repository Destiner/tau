import { createHash, randomUUID } from 'node:crypto';
import {
  accessSync,
  constants,
  closeSync,
  fstatSync,
  openSync,
  readSync,
  readdirSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

const codes = new Set([
  'unavailable',
  'unsupported',
  'invalidConfig',
  'conflict',
  'timeout',
  'cancelled',
  'failed',
  'unconfirmed',
]);
const files = [
  'settings.json',
  'auth.json',
  'models.json',
  'mcp.json',
  'mcp-auth.json',
];
const record = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const hash = (v) => createHash('sha256').update(v).digest('hex');
const id = (...v) => hash(JSON.stringify(v));
const strings = (v) =>
  Array.isArray(v) && v.every((s) => typeof s === 'string');
const inside = (root, path) => {
  const r = relative(root, path);
  return !isAbsolute(r) && r !== '..' && !r.startsWith(`..${sep}`);
};
const text = (v, fallback = '') =>
  typeof v === 'string' && !/[\x00-\x1f\x7f]/.test(v)
    ? v.slice(0, 512)
    : fallback;

function bytes(path) {
  try {
    if (statSync(path).size > 8 * 1024 * 1024) throw 'invalidConfig';
    return readFileSync(path);
  } catch (e) {
    if (e?.code === 'ENOENT') return null;
    throw 'invalidConfig';
  }
}
function json(path, transform = (value) => value, read = bytes) {
  const b = read(path);
  if (b === null) return {};
  try {
    const value = JSON.parse(
      transform(b.toString('utf8').replace(/^\uFEFF/, '')),
    );
    if (!record(value)) throw 0;
    return value;
  } catch {
    throw 'invalidConfig';
  }
}
function digestFiles(agentDir, selected = files, read = bytes) {
  return id(
    ...selected.map((f) => {
      const path = join(agentDir, f);
      const b = read(path);
      if (b === null) return null;
      const physical = realpathSync(path);
      const s = statSync(physical, { bigint: true });
      return [physical, String(s.dev), String(s.ino), hash(b)];
    }),
  );
}

const defaultBytes = bytes;
const defaultJson = json;
const defaultDigestFiles = digestFiles;

// Modes are launcher choices, never request fields. Shared reads retain the
// no-follow boundary without imposing the empty isolated-fixture constraints.
function fixtureReader(agentDir, sharedRead = false) {
  const root = process.env.TAU_AGENT_SETTINGS_FIXTURE_ROOT;
  if (!sharedRead && root === undefined) return null;
  const limit = 1024 * 1024;
  const directories = [];
  if (!sharedRead && (!isAbsolute(root) || agentDir !== join(root, 'agent')))
    throw 'unsupported';
  try {
    for (let path = agentDir; ; path = dirname(path)) {
      const s = lstatSync(path);
      if (!s.isDirectory() || realpathSync(path) !== path) throw 'unsupported';
      directories.push([path, s.dev, s.ino]);
      if (path === dirname(path)) break;
    }
  } catch (error) {
    throw codes.has(error) ? error : 'invalidConfig';
  }
  const verify = () => {
    for (const [path, dev, ino] of directories) {
      const s = lstatSync(path);
      if (
        !s.isDirectory() ||
        s.dev !== dev ||
        s.ino !== ino ||
        realpathSync(path) !== path
      )
        throw 'conflict';
    }
    if (sharedRead) return;
    for (const name of ['extensions', 'skills', 'prompts', 'themes']) {
      const path = join(agentDir, name);
      let s;
      try {
        s = lstatSync(path);
      } catch (e) {
        if (e?.code === 'ENOENT') continue;
        throw 'invalidConfig';
      }
      if (
        !s.isDirectory() ||
        realpathSync(path) !== path ||
        readdirSync(path).length
      )
        throw 'unsupported';
    }
  };
  return (path) => {
    let fd;
    try {
      verify();
      if (dirname(path) !== agentDir || !files.includes(basename(path)))
        throw 'unsupported';
      let initial;
      try {
        initial = lstatSync(path);
      } catch (e) {
        if (
          e?.code === 'ENOENT' &&
          (sharedRead ||
            !['settings.json', 'models.json'].includes(basename(path)))
        )
          return null;
        throw e;
      }
      if (!initial.isFile() || initial.nlink !== 1 || initial.size > limit)
        throw 'invalidConfig';
      fd = openSync(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      const before = fstatSync(fd);
      if (
        !before.isFile() ||
        before.nlink !== 1 ||
        before.size > limit ||
        before.dev !== initial.dev ||
        before.ino !== initial.ino
      )
        throw 'invalidConfig';
      const buffer = Buffer.alloc(limit + 1);
      let length = 0;
      while (length < buffer.length) {
        const count = readSync(
          fd,
          buffer,
          length,
          buffer.length - length,
          null,
        );
        if (!count) break;
        length += count;
      }
      const after = fstatSync(fd);
      const current = lstatSync(path);
      verify();
      if (
        length > limit ||
        length !== after.size ||
        after.size !== before.size ||
        after.mtimeMs !== before.mtimeMs ||
        after.ctimeMs !== before.ctimeMs ||
        after.nlink !== 1 ||
        current.nlink !== 1 ||
        current.dev !== after.dev ||
        current.ino !== after.ino ||
        current.size !== after.size ||
        current.mtimeMs !== after.mtimeMs ||
        current.ctimeMs !== after.ctimeMs ||
        !current.isFile()
      )
        throw 'conflict';
      const data = buffer.subarray(0, length);
      if (
        !sharedRead &&
        ['auth.json', 'mcp.json', 'mcp-auth.json'].includes(basename(path)) &&
        (length > 3 || data.toString().trim() !== '{}')
      )
        throw 'unsupported';
      if (!sharedRead && basename(path) === 'settings.json') {
        const config = JSON.parse(data.toString('utf8'));
        if (!record(config)) throw 'invalidConfig';
        for (const key of [
          'packages',
          'extensions',
          'skills',
          'prompts',
          'themes',
        ])
          if (
            config[key] !== undefined &&
            (!Array.isArray(config[key]) || config[key].length)
          )
            throw 'unsupported';
      }
      return data;
    } catch (e) {
      throw codes.has(e) ? e : 'invalidConfig';
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  };
}

// Only a manifest-bound Node entry is accepted. Shell wrappers are deliberately not interpreted.
export function installationFor(launcher, node = process.execPath) {
  try {
    if (
      !isAbsolute(launcher) ||
      !isAbsolute(node) ||
      process.env.NODE_OPTIONS ||
      process.env.PI_PACKAGE_DIR
    )
      throw 0;
    const executable = realpathSync(launcher);
    const runtime = realpathSync(node);
    if (runtime !== realpathSync(process.execPath)) throw 0;
    const shebang = readFileSync(executable)
      .subarray(0, 256)
      .toString()
      .split('\n')[0]
      .trimEnd();
    if (
      shebang !== '#!/usr/bin/env node' &&
      shebang !== `#!${runtime}` &&
      shebang !== `#!${node}`
    )
      throw 0;
    for (let root = dirname(executable); ; root = dirname(root)) {
      const manifest = join(root, 'package.json');
      if (existsSync(manifest)) {
        const pkg = json(manifest);
        const entry = pkg.exports?.['.']?.import;
        if (
          ![
            '@earendil-works/pi-coding-agent',
            '@mariozechner/pi-coding-agent',
          ].includes(pkg.name) ||
          pkg.version !== '1.10.0' ||
          typeof pkg.bin?.pi !== 'string' ||
          resolve(root, pkg.bin.pi) !== executable ||
          typeof entry !== 'string' ||
          !entry.startsWith('./')
        )
          throw 0;
        const sdk = realpathSync(resolve(root, entry));
        if (!inside(root, sdk)) throw 0;
        const identity = () => {
          if (
            realpathSync(launcher) !== executable ||
            realpathSync(node) !== runtime
          )
            throw 'conflict';
          const n = statSync(runtime, { bigint: true });
          const paths = [
            manifest,
            executable,
            sdk,
            ...[
              'settings-manager',
              'model-runtime',
              'package-manager',
              'auth-storage',
              'model-config',
              'runtime-credentials',
              'mcp-servers',
            ].map((f) => join(root, 'dist/core', `${f}.js`)),
          ];
          return id(
            runtime,
            String(n.ino),
            String(n.mtimeNs),
            ...paths.map((p) => {
              const physical = realpathSync(p);
              if (!inside(root, physical)) throw 'unsupported';
              return [physical, hash(readFileSync(p))];
            }),
            ...[
              'dist/extensions/mcp/oauth.js',
              'dist/extensions/mcp/cli.js',
              'dist/extensions/mcp/runtime.js',
              'dist/utils/json.js',
              'dist/config.js',
              'dist/utils/paths.js',
              'dist/bundle/cli-runtime.js',
            ].map((p) => {
              const path = join(root, p);
              if (!existsSync(path)) return null;
              const physical = realpathSync(path);
              if (!inside(root, physical)) throw 'unsupported';
              return [physical, hash(readFileSync(physical))];
            }),
          );
        };
        return {
          root,
          sdk,
          executable,
          version: pkg.version,
          fingerprint: identity(),
          identity,
        };
      }
      if (root === dirname(root)) throw 0;
    }
  } catch {
    throw 'unsupported';
  }
}

export function safeUrl(value) {
  try {
    if (
      typeof value !== 'string' ||
      value.length > 8192 ||
      /[\s\x00-\x1f\x7f]/.test(value)
    )
      throw 0;
    const url = new URL(value);
    if (
      url.protocol !== 'https:' ||
      !url.hostname ||
      url.username ||
      url.password
    )
      throw 0;
    return url.href;
  } catch {
    throw 'unsupported';
  }
}
function expression(value) {
  if (typeof value === 'string') return value.trimStart().startsWith('!');
  return (
    value && typeof value === 'object' && Object.values(value).some(expression)
  );
}
function external(value) {
  if (typeof value === 'string') return expression(value) || /\$/.test(value);
  return record(value) && Object.values(value).some(external);
}
function safeSource(source) {
  if (
    typeof source !== 'string' ||
    !source ||
    source.startsWith('-') ||
    /[\x00-\x1f\x7f]/.test(source)
  )
    throw 'invalidConfig';
  // Never return credentials, URL query strings, or fragments used as tokens.
  if (source.includes('://')) {
    try {
      const u = new URL(source.replace(/^git:/, ''));
      if (
        u.username ||
        u.password ||
        u.search ||
        (u.hash && !source.startsWith('git:'))
      )
        throw 0;
    } catch {
      throw 'unsupported';
    }
  }
  if (/^[^/]+@[^:]+:/.test(source)) throw 'unsupported';
  return source;
}
export function projectMcp(config, validate) {
  if (config.mcpServers !== undefined && !record(config.mcpServers))
    throw 'invalidConfig';
  const seen = new Set();
  return Object.entries(config.mcpServers ?? {}).map(([name, entry]) => {
    if (
      !/^[A-Za-z0-9_-]+$/.test(name) ||
      seen.has(name.replaceAll('-', '_')) ||
      !record(entry)
    )
      throw 'invalidConfig';
    seen.add(name.replaceAll('-', '_'));
    if (validate && typeof validate(name, entry) === 'string')
      throw 'invalidConfig';
    const transport =
      typeof entry.url === 'string'
        ? 'http'
        : typeof entry.command === 'string'
          ? 'stdio'
          : 'unknown';
    const authorization = Object.keys(entry.headers ?? {}).some(
      (k) => k.toLowerCase() === 'authorization',
    );
    const provider = entry.auth?.provider;
    const dynamic = expression(entry) || /\$\{/.test(entry.url ?? '');
    const auth = provider
      ? 'provider'
      : transport === 'stdio'
        ? 'none'
        : authorization
          ? 'external'
          : transport === 'http' && !dynamic
            ? 'oauth'
            : 'unsupported';
    return {
      id: name,
      name,
      transport,
      enabled: entry.enabled !== false,
      auth,
      ...(typeof provider === 'string' ? { provider: text(provider) } : {}),
      status: 'unknown',
    };
  });
}
export function preserveScope(previous, requested, models) {
  if (
    !strings(requested) ||
    requested.length > 10000 ||
    new Set(requested).size !== requested.length
  )
    throw 'unsupported';
  // An explicit empty shortlist is Pi's deliberate reset to all models.
  if (requested.length === 0) return [];
  const concrete = new Set(models.map((m) => m.key));
  const legacy = previous.filter((key) => !concrete.has(key));
  if (legacy.some((key) => !requested.includes(key))) throw 'unsupported';
  if (requested.some((key) => !concrete.has(key) && !legacy.includes(key)))
    throw 'unsupported';
  return requested;
}

// Create only genuinely absent components, anchored to a checked physical parent.
function initializeAgentDirectory(path) {
  try {
    const physical = realpathSync(path);
    if (!statSync(physical).isDirectory()) throw 'conflict';
    accessSync(physical, constants.R_OK | constants.X_OK);
    return physical;
  } catch (error) {
    if (error?.code !== 'ENOENT') throw 'conflict';
  }
  try {
    lstatSync(path); // A dangling symlink is not a missing directory.
    throw 'conflict';
  } catch (error) {
    if (error?.code !== 'ENOENT') throw 'conflict';
  }
  const parent = initializeAgentDirectory(dirname(path));
  const before = statSync(parent);
  const verifyParent = () => {
    const current = statSync(parent);
    if (
      realpathSync(dirname(path)) !== parent ||
      current.dev !== before.dev ||
      current.ino !== before.ino
    )
      throw 'conflict';
  };
  try {
    verifyParent();
    const physical = join(parent, basename(path));
    mkdirSync(physical);
    verifyParent();
    if (realpathSync(path) !== physical) throw 'conflict';
    return physical;
  } catch {
    throw 'conflict';
  }
}

export async function createBoundary({
  launcher,
  node,
  agentDir,
  cwd,
  emit = () => {},
  prompt = async () => {
    throw 'cancelled';
  },
  installation,
  sdk: injected,
  internals: injectedInternals,
  signal,
  sharedRead = false,
}) {
  const install = installation ?? installationFor(launcher, node);
  if (!isAbsolute(agentDir) || !isAbsolute(cwd)) throw 'unsupported';
  if (install.identity() !== install.fingerprint) throw 'conflict';
  const protectedRead = fixtureReader(agentDir, sharedRead);
  const isolatedRead = sharedRead ? null : protectedRead;
  const bytes = protectedRead ?? defaultBytes;
  const json = (path, transform) => defaultJson(path, transform, bytes);
  const digestFiles = (directory, selected) =>
    defaultDigestFiles(directory, selected, bytes);
  if (protectedRead) digestFiles(agentDir);
  const canonical = sharedRead
    ? realpathSync(agentDir)
    : initializeAgentDirectory(agentDir);
  const stat = statSync(canonical);
  const targetId = id(install.fingerprint, canonical, stat.dev, stat.ino);
  const verifyTarget = () => {
    try {
      const current = statSync(realpathSync(agentDir));
      if (
        install.identity() !== install.fingerprint ||
        realpathSync(agentDir) !== canonical ||
        current.dev !== stat.dev ||
        current.ino !== stat.ino
      )
        throw 'conflict';
    } catch {
      throw 'conflict';
    }
  };
  const sdk = injected ?? (await import(pathToFileURL(install.sdk).href));
  if (
    !injected &&
    (typeof sdk.getAgentDir !== 'function' ||
      realpathSync(sdk.getAgentDir()) !== canonical)
  )
    throw 'conflict';
  const internal = injectedInternals ?? {
    ...(await import(
      pathToFileURL(join(install.root, 'dist/core/settings-manager.js')).href
    )),
    ...(await import(
      pathToFileURL(join(install.root, 'dist/core/auth-storage.js')).href
    )),
    ...(await import(
      pathToFileURL(join(install.root, 'dist/core/mcp-servers.js')).href
    )),
    ...(await import(
      pathToFileURL(join(install.root, 'dist/extensions/mcp/oauth.js')).href
    )),
    ...(await import(
      pathToFileURL(join(install.root, 'dist/utils/json.js')).href
    )),
  };
  if (
    !sdk.ModelRuntime?.create ||
    (!sharedRead &&
      (!sdk.SettingsManager?.fromStorage ||
        !sdk.DefaultPackageManager ||
        !internal.FileSettingsStorage ||
        !internal.FileAuthStorageBackend ||
        !internal.AuthStorage))
  )
    throw 'unsupported';
  let expectedRevision;
  let snapshotFilesRevision;
  let writing = false;
  let executing = false;
  const guard = () => {
    verifyTarget();
    if (
      expectedRevision !== undefined &&
      digestFiles(canonical) !== expectedRevision
    )
      throw 'conflict';
  };
  const changed = () => {
    expectedRevision = digestFiles(canonical);
  };
  const rawStorage = sharedRead
    ? null
    : new internal.FileSettingsStorage(cwd, canonical);
  const settings = sharedRead
    ? null
    : sdk.SettingsManager.fromStorage(
        {
          withLock(scope, fn) {
            if (scope !== 'global') return fn(undefined);
            if (isolatedRead) digestFiles(canonical);
            return rawStorage.withLock(scope, (current) => {
              if (isolatedRead) {
                digestFiles(canonical);
                const checked = bytes(join(canonical, 'settings.json'));
                if (
                  (checked?.toString('utf8') ?? undefined) !==
                  (current ?? undefined)
                )
                  throw 'conflict';
              }
              if (writing) guard();
              const next = fn(current);
              if (writing && next !== undefined) guard();
              if (isolatedRead) digestFiles(canonical);
              return next;
            });
          },
        },
        { projectTrusted: false },
      );
  // SDK 1.10 can fall back to `npm root -g` during listing. Disable that command-only
  // legacy lookup; managed installs and local/git paths still use Pi's resolver.
  const packageManager = (settingsManager) => {
    const instance = new sdk.DefaultPackageManager({
      cwd,
      agentDir: canonical,
      settingsManager,
      commandOutput: 'capture',
    });
    instance.getLegacyGlobalNpmInstallPath = () => undefined;
    return instance;
  };
  const manager = sharedRead ? null : packageManager(settings);
  const flush = async () => {
    let failed = false;
    try {
      await settings.flush();
    } catch {
      failed = true;
    }
    try {
      failed = settings.drainErrors().length > 0 || failed;
    } catch {
      failed = true;
    }
    if (failed) throw 'unconfirmed';
    changed();
  };
  const validateSettings = (s) => {
    for (const key of [
      'enabledModels',
      'extensions',
      'skills',
      'prompts',
      'themes',
    ])
      if (s[key] !== undefined && !strings(s[key])) throw 'invalidConfig';
    if (
      s.packages !== undefined &&
      (!Array.isArray(s.packages) ||
        s.packages.some(
          (p) =>
            typeof p !== 'string' &&
            (!record(p) || typeof p.source !== 'string'),
        ))
    )
      throw 'invalidConfig';
    for (const p of s.packages ?? []) {
      safeSource(typeof p === 'string' ? p : p.source);
      if (record(p))
        for (const key of ['extensions', 'skills', 'prompts', 'themes'])
          if (p[key] !== undefined && !strings(p[key])) throw 'invalidConfig';
    }
  };
  async function catalogue() {
    const auth = json(join(canonical, 'auth.json'));
    for (const v of Object.values(auth)) {
      if (!record(v) || !['api_key', 'oauth'].includes(v.type))
        throw 'invalidConfig';
      if (
        v.type === 'api_key' &&
        ((v.key === undefined && v.env === undefined) ||
          (v.key !== undefined && typeof v.key !== 'string') ||
          (v.env !== undefined &&
            (!record(v.env) ||
              Object.values(v.env).some((x) => typeof x !== 'string'))))
      )
        throw 'invalidConfig';
      if (
        v.type === 'oauth' &&
        (typeof v.access !== 'string' ||
          typeof v.refresh !== 'string' ||
          typeof v.expires !== 'number' ||
          !Number.isFinite(v.expires))
      )
        throw 'invalidConfig';
    }
    const config = json(
      join(canonical, 'models.json'),
      internal.stripJsonComments,
    );
    if (config.providers !== undefined && !record(config.providers))
      throw 'invalidConfig';
    const credentials = {
      read: async () => {
        // Catalogue construction must never resolve even stored credentials.
        throw 'unsupported';
      },
      list: async () =>
        Object.entries(auth).map(([providerId, c]) => ({
          providerId,
          type: c.type,
        })),
      modify: async () => {
        throw 'unsupported';
      },
      delete: async () => {
        throw 'unsupported';
      },
    };
    const runtime = await sdk.ModelRuntime.create({
      credentials,
      authPath: join(canonical, 'auth.json'),
      // Shared files are read only through the bounded reader, never by SDK stores.
      modelsPath: sharedRead ? null : join(canonical, 'models.json'),
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    if (runtime.getError()) throw 'invalidConfig';
    const providers = runtime.getProviders().map((p) => {
      const stored = auth[p.id];
      const status =
        stored?.type === 'oauth'
          ? 'oauth'
          : stored?.type === 'api_key'
            ? external(stored)
              ? 'external'
              : 'apiKey'
            : config.providers?.[p.id]?.apiKey
              ? 'external'
              : 'unknown';
      return {
        id: p.id,
        name: text(p.name, p.id),
        status,
        methods: [
          ...(p.auth?.apiKey?.login
            ? [
                {
                  id: 'api_key',
                  label: text(p.auth.apiKey.name, 'API Key'),
                  kind: 'apiKey',
                },
              ]
            : []),
          ...(p.auth?.oauth?.login
            ? [
                {
                  id: 'oauth',
                  label: text(
                    p.auth.oauth.loginLabel ?? p.auth.oauth.name,
                    'Sign In',
                  ),
                  kind: 'oauth',
                },
              ]
            : []),
        ],
      };
    });
    const models = runtime.getModels().map((m) => ({
      key: `${m.provider}/${m.id}`,
      id: m.id,
      provider: m.provider,
      name: text(m.name, m.id),
    }));
    if (sharedRead) {
      for (const [provider, entry] of Object.entries(config.providers ?? {})) {
        if (!record(entry)) throw 'invalidConfig';
        const existing = providers.find((p) => p.id === provider);
        if (existing) existing.name = text(entry.name, existing.name);
        else
          providers.push({
            id: provider,
            name: text(entry.name, provider),
            status:
              auth[provider]?.type === 'oauth'
                ? 'oauth'
                : auth[provider]?.type === 'api_key'
                  ? external(auth[provider])
                    ? 'external'
                    : 'apiKey'
                  : entry.apiKey
                    ? 'external'
                    : 'unknown',
            methods: [],
          });
        if (entry.models !== undefined && !Array.isArray(entry.models))
          throw 'invalidConfig';
        if (entry.modelOverrides !== undefined && !record(entry.modelOverrides))
          throw 'invalidConfig';
        for (const model of entry.models ?? []) {
          if (!record(model) || typeof model.id !== 'string' || !model.id)
            throw 'invalidConfig';
          const projected = {
            key: `${provider}/${model.id}`,
            id: model.id,
            provider,
            name: text(model.name, model.id),
          };
          const index = models.findIndex((m) => m.key === projected.key);
          if (index < 0) models.push(projected);
          else models[index] = projected;
        }
        for (const model of models.filter((m) => m.provider === provider)) {
          const override = entry.modelOverrides?.[model.id];
          if (override !== undefined && !record(override))
            throw 'invalidConfig';
          if (override?.name !== undefined)
            model.name = text(override.name, model.name);
        }
      }
    }
    return { providers, models };
  }
  let resources = [];
  let resolvedResources;
  let configured = [];
  const nonExtensionTypes = ['skills', 'prompts', 'themes'];
  const effectiveResources = (resolved, type) =>
    (resolved[type] ?? [])
      .filter((r) => r.enabled)
      .map((r) => r.path)
      .sort();
  async function packages() {
    resources = [];
    const global = json(join(canonical, 'settings.json'));
    validateSettings(global);
    configured = manager
      .listConfiguredPackages()
      .filter((p) => p.scope === 'user');
    const identities = configured.map((p) =>
      typeof manager.getPackageIdentity === 'function'
        ? manager.getPackageIdentity(p.source, 'user')
        : p.source,
    );
    if (new Set(identities).size !== identities.length) throw 'unsupported';
    resolvedResources = await manager.resolve(async () => 'skip');
    resources = resolvedResources.extensions.filter(
      (r) => r.metadata.scope === 'user',
    );
    const entries = configured.map((p) => {
      const parsed = manager.parseSource(p.source);
      const packageId = id('package', p.source);
      const installed = !!p.installedPath && existsSync(p.installedPath);
      let version;
      if (installed && statSync(p.installedPath).isDirectory())
        version =
          text(json(join(p.installedPath, 'package.json')).version) ||
          undefined;
      return {
        id: packageId,
        name: text(
          parsed.name ??
            (parsed.type === 'local' ? basename(p.source) : p.source),
          'Package',
        ),
        source: safeSource(p.source),
        ...(version ? { version } : {}),
        kind: parsed.type,
        installed,
        pinned: !!parsed.pinned,
        extensions: resources
          .filter(
            (r) =>
              r.metadata.origin === 'package' && r.metadata.source === p.source,
          )
          .map((r) => ({
            id: id(packageId, r.path),
            name: text(
              relative(
                r.metadata.packageRoot ??
                  r.metadata.baseDir ??
                  dirname(p.installedPath),
                r.path,
              ),
              basename(r.path),
            ),
            enabled: r.enabled,
          })),
      };
    });
    const top = resources.filter((r) => r.metadata.origin === 'top-level');
    if (top.length)
      entries.push({
        id: id('top-level', canonical),
        name: 'Global extensions',
        source: 'global:extensions',
        kind: 'local',
        installed: true,
        pinned: true,
        extensions: top.map((r) => ({
          id: id(id('top-level', canonical), r.path),
          name: text(relative(canonical, r.path), basename(r.path)),
          enabled: r.enabled,
        })),
      });
    return entries;
  }
  async function snapshot() {
    verifyTarget();
    if (typeof settings?.reload === 'function') await settings.reload();
    const before = digestFiles(canonical);
    const result = {
      targetId,
      revision: before,
      version: install.version,
      providers: [],
      models: [],
      enabledModels: [],
      servers: [],
      packages: [],
      errors: {},
    };
    try {
      Object.assign(result, await catalogue());
    } catch (e) {
      result.errors.providers = result.errors.models = {
        code: codes.has(e) ? e : 'failed',
      };
    }
    try {
      const s = json(join(canonical, 'settings.json'));
      if (sharedRead) {
        if (s.enabledModels !== undefined && !strings(s.enabledModels))
          throw 'invalidConfig';
      } else validateSettings(s);
      result.enabledModels = s.enabledModels ?? [];
    } catch (e) {
      result.errors.scope = { code: codes.has(e) ? e : 'failed' };
    }
    try {
      const credentials = json(join(canonical, 'mcp-auth.json'));
      if (
        Object.values(credentials).some(
          (value) =>
            !record(value) ||
            (value.tokens !== undefined &&
              (!record(value.tokens) ||
                typeof value.tokens.access_token !== 'string' ||
                typeof value.tokens.token_type !== 'string' ||
                (value.tokens.expires_in !== undefined &&
                  (typeof value.tokens.expires_in !== 'number' ||
                    !Number.isFinite(value.tokens.expires_in))))),
        )
      )
        throw 'invalidConfig';
      const config = json(join(canonical, 'mcp.json'));
      result.servers = projectMcp(config, internal.validateMcpServerConfig);
      if (internal.McpOAuthCredentialStore) {
        const store = new internal.McpOAuthCredentialStore({
          withLock: (fn) => {
            const value = fn(JSON.stringify(credentials));
            if (value.next !== undefined) throw 'unsupported';
            return value.result;
          },
        });
        for (const server of result.servers)
          if (server.auth === 'oauth') {
            server.status = store.tokens(
              server.name,
              config.mcpServers[server.id].url,
            )
              ? 'stored'
              : 'none';
          }
      }
    } catch (e) {
      result.errors.mcp = { code: codes.has(e) ? e : 'failed' };
    }
    try {
      if (!sharedRead) result.packages = await packages();
    } catch (e) {
      result.errors.packages = { code: codes.has(e) ? e : 'failed' };
    }
    if (before !== digestFiles(canonical)) throw 'conflict';
    verifyTarget();
    const resourceIdentity = resources.map((r) => {
      const physical = realpathSync(r.path);
      const s = statSync(physical, { bigint: true });
      const manifest =
        r.metadata.packageRoot && join(r.metadata.packageRoot, 'package.json');
      return [
        r.path,
        physical,
        String(s.dev),
        String(s.ino),
        manifest ? hash(bytes(manifest) ?? '') : null,
      ];
    });
    result.revision = id(
      targetId,
      before,
      result.models,
      result.packages,
      resourceIdentity,
      result.errors,
    );
    snapshotFilesRevision = before;
    return result;
  }
  function credentialStore() {
    const authPath = join(canonical, 'auth.json');
    const backend = new internal.FileAuthStorageBackend(authPath);
    backend.ensureFileExists = () => {
      guard();
      if (existsSync(authPath)) return;
      try {
        writeFileSync(authPath, '{}', { flag: 'wx', mode: 0o600 });
      } catch (e) {
        if (e?.code === 'EEXIST') throw 'conflict';
        throw e;
      }
      changed();
    };
    return internal.AuthStorage.fromStorage({
      withLock: (fn) =>
        backend.withLock((current) => {
          guard();
          return fn(current);
        }),
      withLockAsync: (fn, options) =>
        backend
          .withLockAsync(async (current) => {
            guard();
            const result = await fn(current);
            guard();
            return result;
          }, options)
          .then((r) => {
            changed();
            return r;
          }),
    });
  }
  async function auth(request, before) {
    if (before.errors.providers) throw before.errors.providers.code;
    const provider = before.providers.find((p) => p.id === request.provider);
    if (!provider) throw 'unsupported';
    const raw = json(join(canonical, 'auth.json'));
    const models = json(
      join(canonical, 'models.json'),
      internal.stripJsonComments,
    );
    // Availability synchronization resolves every provider's auth; reject
    // executable config anywhere rather than accidentally running a shell command.
    if (expression(models) || expression(raw)) throw 'unsupported';
    const runtime = await sdk.ModelRuntime.create({
      credentials: credentialStore(),
      modelsPath: join(canonical, 'models.json'),
      refreshOnCreate: false,
      allowModelNetwork: false,
    });
    if (request.kind === 'providerLogout') {
      if (!raw[request.provider]) throw 'unsupported';
      await runtime.logout(request.provider, { signal });
    } else {
      if (raw[request.provider]) throw 'conflict';
      if (!provider.methods.some((m) => m.id === request.method))
        throw 'unsupported';
      if (
        request.value !== undefined &&
        (typeof request.value !== 'string' ||
          expression(request.value) ||
          request.value.includes('$') ||
          /[\r\n\x00]/.test(request.value))
      )
        throw 'unsupported';
      let deviceId;
      if (
        request.method === 'oauth' &&
        typeof settings.getOrCreateDeviceId === 'function'
      ) {
        deviceId = settings.getOrCreateDeviceId();
        await flush();
      }
      let supplied = false;
      const notices = [];
      await runtime.login(
        request.provider,
        request.method,
        {
          signal,
          prompt: async (p) => {
            if (p.signal?.aborted) throw 'cancelled';
            if (
              !supplied &&
              request.method === 'api_key' &&
              p.type === 'secret' &&
              request.value !== undefined
            ) {
              supplied = true;
              return request.value;
            }
            const interaction = {
              id: randomUUID(),
              kind: p.type === 'select' ? 'select' : 'input',
              label: text(
                [...notices, p.message].filter(Boolean).join(' — '),
                'Continue Sign In',
              ),
              secret: p.type === 'secret' || p.type === 'manual_code',
              ...(p.type === 'select'
                ? {
                    options: p.options.map((o) => ({
                      value: o.id,
                      label: text(o.label, o.id),
                    })),
                  }
                : {}),
            };
            const value = await prompt(interaction, p.signal);
            if (
              typeof value !== 'string' ||
              expression(value) ||
              (p.type === 'secret' &&
                (value.includes('$') || /[\r\n\x00]/.test(value)))
            )
              throw 'unsupported';
            if (p.type === 'select' && !p.options.some((o) => o.id === value))
              throw 'unsupported';
            return value;
          },
          notify: (e) => {
            if (e.type === 'auth_url')
              emit({
                kind: 'interaction',
                interaction: {
                  id: randomUUID(),
                  kind: 'browser',
                  label: 'Continue Sign In',
                  url: safeUrl(e.url),
                },
              });
            else if (e.type === 'device_code')
              emit({
                kind: 'interaction',
                interaction: {
                  id: randomUUID(),
                  kind: 'browser',
                  label: `Enter Code ${text(e.userCode)}`,
                  url: safeUrl(e.verificationUri),
                },
              });
            else if (e.type === 'info') {
              const label = text(
                [
                  e.message,
                  ...(e.links ?? []).map(
                    (link) =>
                      `${text(link.label, 'More information')}: ${safeUrl(link.url)}`,
                  ),
                ].join(' — '),
                'Sign-in Information',
              );
              notices.push(label);
              if (notices.length > 4) notices.shift();
              emit({
                kind: 'interaction',
                interaction: { id: randomUUID(), kind: 'message', label },
              });
            }
          },
        },
        {
          agentName: 'Tau',
          ...(deviceId ? { getDeviceId: () => deviceId } : {}),
        },
      );
    }
    await runtime.settleCredentialWrites();
    const saved = json(join(canonical, 'auth.json'))[request.provider];
    if (request.kind === 'providerLogout' ? saved !== undefined : !saved)
      throw 'unconfirmed';
    changed();
  }
  async function mcp(request, before) {
    if (before.errors.mcp) throw before.errors.mcp.code;
    const server = before.servers.find((s) => s.id === request.server);
    if (!server) throw 'unsupported';
    if (request.kind === 'setMcpEnabled') {
      if (typeof request.enabled !== 'boolean') throw 'unsupported';
      const backend = new internal.FileAuthStorageBackend(
        join(canonical, 'mcp.json'),
      );
      backend.withLock((current) => {
        guard();
        const value = JSON.parse(current ?? '{}');
        if (!record(value.mcpServers?.[server.id])) throw 'conflict';
        value.mcpServers[server.id].enabled = request.enabled;
        return { result: undefined, next: JSON.stringify(value, null, 2) };
      });
      changed();
      if (
        json(join(canonical, 'mcp.json')).mcpServers[server.id].enabled !==
        request.enabled
      )
        throw 'unconfirmed';
      return;
    }
    if (server.auth !== 'oauth') throw 'unsupported';
    if (existsSync(join(cwd, '.pi', 'mcp.json'))) throw 'unsupported';
    signal?.throwIfAborted();
    guard();
    const configurationRevision = () =>
      digestFiles(
        canonical,
        files.filter((f) => f !== 'mcp-auth.json'),
      );
    const beforeCli = configurationRevision();
    // The terminal CLI discards manual callbacks on a pipe and opens browsers
    // itself. Use its matching SDK implementation with private prompt callbacks.
    const api =
      injectedInternals ??
      (await import(
        pathToFileURL(join(install.root, 'dist/extensions/mcp/runtime.js')).href
      ));
    if (
      !api.McpServerConnection ||
      !api.signInMcpServer ||
      !api.McpOAuthCredentialStore
    )
      throw 'unsupported';
    const backend = new internal.FileAuthStorageBackend(
      join(canonical, 'mcp-auth.json'),
    );
    backend.ensureFileExists = () => {
      guard();
      if (!existsSync(join(canonical, 'mcp-auth.json'))) {
        writeFileSync(join(canonical, 'mcp-auth.json'), '{}', {
          flag: 'wx',
          mode: 0o600,
        });
        changed();
      }
    };
    const credentials = new api.McpOAuthCredentialStore(
      {
        withLock: (fn) => {
          const result = backend.withLock((current) => {
            guard();
            const result = fn(current);
            guard();
            return result;
          });
          changed();
          return result;
        },
      },
      canonical,
    );
    const config = json(join(canonical, 'mcp.json')).mcpServers[server.id];
    if (request.kind === 'mcpLogout') {
      credentials.remove(server.id, config.url);
    } else {
      const timeout = AbortSignal.timeout(120000);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const connection = new api.McpServerConnection({
        entry: { name: server.id, config, scope: 'user' },
        cwd,
        credentials,
        createTransport: api.createDefaultTransport,
        onTools: () => {},
      });
      const cancel = () => {
        void connection.close();
      };
      combined.addEventListener('abort', cancel, { once: true });
      try {
        try {
          await connection.getClient();
        } catch {
          if (connection.state !== 'needs-auth') throw 'failed';
          await api.signInMcpServer({
            serverUrl: config.url,
            store: credentials.forServer(server.id, config.url),
            settings: connection.oauthSettings(),
            challenge: connection.challenge,
            signal: combined,
            prompt: {
              showAuthorizationUrl: (url) =>
                emit({
                  kind: 'interaction',
                  interaction: {
                    id: randomUUID(),
                    kind: 'browser',
                    label: 'Continue Sign In',
                    url: safeUrl(url.href),
                  },
                }),
              promptForRedirectUrl: (promptSignal) =>
                prompt(
                  {
                    id: randomUUID(),
                    kind: 'input',
                    label:
                      'Paste the redirect URL if the browser cannot reach this computer',
                    secret: true,
                  },
                  promptSignal,
                ),
            },
          });
        }
        combined.throwIfAborted();
      } catch (e) {
        if (combined.aborted) throw signal?.aborted ? 'cancelled' : 'timeout';
        throw e;
      } finally {
        combined.removeEventListener('abort', cancel);
        await connection.close();
      }
    }
    verifyTarget();
    if (beforeCli !== configurationRevision()) throw 'unconfirmed';
    changed();
  }
  async function mutatePackage(request, before) {
    if (before.errors.packages) throw before.errors.packages.code;
    const selected = before.packages.find((p) => p.id === request.package);
    if (request.kind === 'updatePackages') {
      if (
        !strings(request.packages) ||
        !request.packages.length ||
        new Set(request.packages).size !== request.packages.length
      )
        throw 'unsupported';
      const chosen = request.packages.map((key) =>
        before.packages.find((p) => p.id === key),
      );
      if (
        chosen.some((p) => !p || !p.installed || p.pinned || p.kind === 'local')
      )
        throw 'unsupported';
      if (process.env.PI_OFFLINE !== undefined) throw 'unavailable';
      for (const p of chosen) {
        guard();
        await manager.update(p.source);
      }
      return;
    }
    if (!selected) throw 'unsupported';
    guard();
    if (request.kind === 'removePackage') {
      if (selected.id === id('top-level', canonical)) throw 'unsupported';
      // Missing sources have nothing to uninstall. Local sources are user owned.
      if (selected.installed && selected.kind !== 'local')
        await manager.remove(selected.source);
      guard();
      if (!manager.removeSourceFromSettings(selected.source))
        throw 'unconfirmed';
      await flush();
      if (
        (json(join(canonical, 'settings.json')).packages ?? []).some(
          (p) => (typeof p === 'string' ? p : p.source) === selected.source,
        )
      )
        throw 'unconfirmed';
    } else {
      if (typeof request.enabled !== 'boolean') throw 'unsupported';
      const ext = selected.extensions.find((e) => e.id === request.extension);
      if (!ext) throw 'unsupported';
      const resource = resources.find(
        (r) => id(selected.id, r.path) === ext.id,
      );
      if (!resource) throw 'unsupported';
      if (resource.metadata.origin === 'top-level') {
        if (
          selected.id !== id('top-level', canonical) ||
          !isAbsolute(resource.path)
        )
          throw 'unsupported';
        const patterns = settings.getGlobalSettings().extensions ?? [];
        const updated = patterns.filter(
          (p) =>
            !['+', '-'].includes(p[0]) ||
            resolve(canonical, p.slice(1)) !== resource.path,
        );
        updated.push(`${request.enabled ? '+' : '-'}${resource.path}`);
        settings.setExtensionPaths(updated);
        await flush();
        const after = await packages();
        for (const p of before.packages)
          for (const e of p.extensions)
            if (
              after
                .find((x) => x.id === p.id)
                ?.extensions.find((x) => x.id === e.id)?.enabled !==
              (p.id === selected.id && e.id === ext.id
                ? request.enabled
                : e.enabled)
            )
              throw 'unconfirmed';
        return;
      }
      if (!resource.metadata.packageRoot) throw 'unsupported';
      const all = settings.getGlobalSettings().packages ?? [];
      const updated = all.map((p) => {
        if ((typeof p === 'string' ? p : p.source) !== selected.source)
          return p;
        const object = typeof p === 'string' ? { source: p } : { ...p };
        if (typeof p === 'string') {
          // String packages obey manifest-wide resource selection. Object entries
          // fall back to convention directories for omitted types in SDK 1.10.
          for (const type of nonExtensionTypes) {
            if (!Array.isArray(resolvedResources[type])) throw 'unsupported';
            object[type] = resolvedResources[type]
              .filter(
                (r) =>
                  r.enabled && inside(resource.metadata.packageRoot, r.path),
              )
              .map((r) => {
                const rel = relative(resource.metadata.packageRoot, r.path);
                if (!inside(resource.metadata.packageRoot, r.path))
                  throw 'unsupported';
                return rel.split(sep).join('/');
              });
          }
        }
        const rel = relative(resource.metadata.packageRoot, resource.path)
          .split(sep)
          .join('/');
        const patterns = object.extensions;
        const clean = (patterns ?? []).filter(
          (v) => v !== `+${rel}` && v !== `-${rel}`,
        );
        // Explicit [] means all disabled; adding + alone would switch Pi's base
        // back to all. Materialize the observed enabled siblings, not a wildcard.
        object.extensions =
          patterns === undefined || patterns.length === 0
            ? selected.extensions
                .filter((e) => (e.id === ext.id ? request.enabled : e.enabled))
                .map((e) => {
                  const r = resources.find(
                    (x) => id(selected.id, x.path) === e.id,
                  );
                  return relative(r.metadata.packageRoot, r.path)
                    .split(sep)
                    .join('/');
                })
            : [...clean, `${request.enabled ? '+' : '-'}${rel}`];
        return object;
      });
      const candidateSettings = new Proxy(settings, {
        get(target, key) {
          if (key === 'getGlobalSettings')
            return () => ({
              ...settings.getGlobalSettings(),
              packages: updated,
            });
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const candidate = await packageManager(candidateSettings).resolve(
        async () => 'skip',
      );
      for (const type of nonExtensionTypes)
        if (
          JSON.stringify(effectiveResources(candidate, type)) !==
          JSON.stringify(effectiveResources(resolvedResources, type))
        )
          throw 'unsupported';
      guard();
      settings.setPackages(updated);
      await flush();
      const after = await packages();
      const extensions = after.find((p) => p.id === selected.id)?.extensions;
      if (
        !extensions ||
        selected.extensions.some(
          (e) =>
            extensions.find((x) => x.id === e.id)?.enabled !==
            (e.id === ext.id ? request.enabled : e.enabled),
        )
      )
        throw 'unconfirmed';
    }
  }
  return {
    snapshot,
    async execute(request) {
      if (executing) throw 'conflict';
      executing = true;
      try {
        if (!record(request) || typeof request.kind !== 'string')
          throw 'unsupported';
        if (sharedRead && request.kind !== 'read') throw 'unsupported';
        if (isolatedRead && !['read', 'setModels'].includes(request.kind))
          throw 'unsupported';
        const before = await snapshot();
        if (request.kind === 'read') return before;
        if (
          request.targetId !== targetId ||
          request.revision !== before.revision
        )
          throw 'conflict';
        expectedRevision = snapshotFilesRevision;
        guard();
        writing = true;
        try {
          if (request.kind === 'setModels') {
            if (before.errors.scope || before.errors.models)
              throw (before.errors.scope ?? before.errors.models).code;
            const models = preserveScope(
              before.enabledModels,
              request.models,
              before.models,
            );
            settings.setEnabledModels(models);
            await flush();
            if (
              JSON.stringify(
                json(join(canonical, 'settings.json')).enabledModels,
              ) !== JSON.stringify(models)
            )
              throw 'unconfirmed';
          } else if (
            request.kind === 'providerLogin' ||
            request.kind === 'providerLogout'
          )
            await auth(request, before);
          else if (
            ['mcpLogin', 'mcpLogout', 'setMcpEnabled'].includes(request.kind)
          )
            await mcp(request, before);
          else if (
            ['updatePackages', 'removePackage', 'setExtension'].includes(
              request.kind,
            )
          )
            await mutatePackage(request, before);
          else throw 'unsupported';
          const after = await snapshot();
          if (request.kind === 'mcpLogin' || request.kind === 'mcpLogout') {
            const server = after.servers.find((s) => s.id === request.server);
            if (
              !server ||
              after.errors.mcp ||
              server.status !==
                (request.kind === 'mcpLogin' ? 'stored' : 'none')
            )
              throw 'unconfirmed';
          }
          return after;
        } finally {
          writing = false;
          expectedRevision = undefined;
        }
      } finally {
        executing = false;
      }
    },
  };
}

export async function runCli() {
  // Preserve a private writer; SDK diagnostics must never enter the protocol.
  const output = process.stdout.write.bind(process.stdout);
  const discard = (_chunk, encoding, callback) => {
    const done = typeof encoding === 'function' ? encoding : callback;
    if (typeof done === 'function') queueMicrotask(done);
    return true;
  };
  process.stdout.write = discard;
  process.stderr.write = discard;
  const emit = (value) => output(`${JSON.stringify(value)}\n`);
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const controller = new AbortController();
  let interactive = false;
  const stop = () => controller.abort('cancelled');
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  let first;
  const pending = new Map();
  const initial = new Promise((done) => {
    first = done;
  });
  lines.on('line', (line) => {
    try {
      if (Buffer.byteLength(line) > 1024 * 1024) throw 'unsupported';
      const value = JSON.parse(line);
      if (first) {
        const resolve = first;
        first = undefined;
        resolve(value);
      } else if (
        typeof value.promptId === 'string' &&
        typeof value.value === 'string'
      )
        pending.get(value.promptId)?.(value.value);
    } catch {
      if (first) {
        const resolve = first;
        first = undefined;
        resolve(null);
      }
    }
  });
  lines.on('close', () => {
    if (interactive) stop();
    if (first) {
      first(null);
      first = undefined;
    }
    for (const resolve of pending.values()) resolve(undefined);
  });
  try {
    const request = await initial;
    const [launcher, node, mode, ...extra] = process.argv.slice(2);
    if ((mode !== undefined && mode !== '--shared-read') || extra.length)
      throw 'unsupported';
    if (mode === '--shared-read' && request?.kind !== 'read')
      throw 'unsupported';
    interactive =
      request?.kind === 'providerLogin' || request?.kind === 'mcpLogin';
    if (interactive && lines.closed) throw 'cancelled';
    const boundary = await createBoundary({
      launcher,
      node,
      sharedRead: mode === '--shared-read',
      agentDir: process.env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi/agent'),
      cwd: process.cwd(),
      signal: controller.signal,
      emit,
      prompt: (interaction, signal) =>
        new Promise((resolve, reject) => {
          const cancel = () => {
            pending.delete(interaction.id);
            reject('cancelled');
          };
          pending.set(interaction.id, (value) => {
            pending.delete(interaction.id);
            signal?.removeEventListener('abort', cancel);
            if (value === undefined) reject('cancelled');
            else resolve(value);
          });
          signal?.addEventListener('abort', cancel, { once: true });
          emit({ kind: 'interaction', interaction });
          if (signal?.aborted || lines.closed) cancel();
        }),
    });
    emit({ kind: 'snapshot', snapshot: await boundary.execute(request) });
  } catch (e) {
    emit({
      kind: 'error',
      error: {
        code: codes.has(e)
          ? e
          : controller.signal.aborted
            ? 'cancelled'
            : e?.name === 'CredentialSynchronizationError'
              ? 'unconfirmed'
              : 'failed',
      },
    });
  } finally {
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
    lines.close();
  }
}
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
)
  await runCli();
