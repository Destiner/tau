// Pi 1.10.0's RPC server without the CLI startup migrations. Native Tau
// supplies a pinned SDK, one helper and an explicit candidate session directory.
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';

function fail() {
  throw new Error('Existing Pi profile unavailable');
}

function preferences(agent) {
  let fd;
  try {
    fd = openSync(
      join(agent, 'settings.json'),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    fail();
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) fail();
    const data = Buffer.alloc(stat.size + 1);
    if (readSync(fd, data) !== stat.size) fail();
    const settings = JSON.parse(
      data.toString('utf8', 0, stat.size).replace(/^\uFEFF/, ''),
    );
    if (!settings || typeof settings !== 'object' || Array.isArray(settings))
      fail();
    return settings;
  } finally {
    closeSync(fd);
  }
}

// Loading a legacy URL-only credential normally transfers it to the first
// server that connects. Refuse that implicit migration; leave it to regular Pi.
// Token refresh still uses Pi's own lock and write path for current records.
function mcpCredentials(
  agent,
  FileAuthStorageBackend,
  McpOAuthCredentialStore,
) {
  const path = join(agent, 'mcp-auth.json');
  const file = new FileAuthStorageBackend(path);
  const store = new McpOAuthCredentialStore(file, agent);
  const reader = new McpOAuthCredentialStore({
    withLock(fn) {
      if (!existsSync(path)) return undefined;
      return file.withLock((current) => {
        const result = fn(current);
        if (result.next !== undefined) fail();
        return result;
      });
    },
  });
  return {
    tokens: reader.tokens.bind(reader),
    forServer(name, url) {
      return {
        ...store.forServer(name, url),
        load: reader.forServer(name, url).load,
      };
    },
  };
}

async function sharedMcp(pi, sdk, agent, scratch) {
  const { FileAuthStorageBackend } = await import(
    new URL('core/auth-storage.js', sdk)
  );
  const { createDefaultTransport, McpOAuthCredentialStore } = await import(
    new URL('extensions/mcp/runtime.js', sdk)
  );
  const mcp = pi.createMcpExtension({
    credentials: mcpCredentials(
      agent,
      FileAuthStorageBackend,
      McpOAuthCredentialStore,
    ),
    // Never auto-start a global stdio command relative to a trial repository.
    createTransport: (entry, _cwd, auth) =>
      createDefaultTransport(entry, scratch, auth),
    logPath: '/dev/null',
    updateConfig: fail,
    openUrl: fail,
  });
  return (api) =>
    mcp({
      ...api,
      // /mcp includes login, logout and configuration writes. Manage those in Pi.
      registerCommand() {},
      on(event, handler) {
        api.on(event, (data, ctx) =>
          handler(data, {
            ...ctx,
            // Startup diagnostics may include server stderr, URLs and config values.
            ui: {
              ...ctx.ui,
              notify(_message, level) {
                ctx.ui.notify(
                  level === 'info'
                    ? 'MCP servers are still connecting.'
                    : 'Check your MCP connections in Pi.',
                  level,
                );
              },
            },
          }),
        );
      },
    });
}

async function start() {
  const [entry, ...args] = process.argv.slice(2);
  if (process.env.TAU_GPUI_RUNTIME !== 'candidate' || !isAbsolute(entry))
    fail();
  const cwd = process.cwd();
  const scratch = mkdtempSync(join(tmpdir(), 'tau-shared-'));
  process.on('exit', () => {
    try {
      rmSync(scratch, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });
  // Configured credential commands run outside the checkout. Pi tools get the
  // real project cwd from the session manager instead of relying on process.cwd().
  process.chdir(scratch);
  const sdk = pathToFileURL(entry);
  const pi = await import(sdk);
  const { mode, sessionDir, session, extensions, noMcp } = pi.parseArgs(args);
  const agent = pi.getAgentDir();
  if (
    pi.VERSION !== '1.10.0' ||
    mode !== 'rpc' ||
    !isAbsolute(sessionDir) ||
    (session && dirname(session) !== sessionDir) ||
    extensions?.length !== 1 ||
    !isAbsolute(extensions[0]) ||
    agent !== process.env.PI_CODING_AGENT_DIR
  )
    fail();
  const sessionManager = session
    ? pi.SessionManager.open(session, sessionDir)
    : pi.SessionManager.create(cwd, sessionDir);
  if (sessionManager.getCwd() !== cwd) fail();

  const agentDir = join(scratch, 'resources');
  mkdirSync(agentDir);
  const settings = preferences(agent);
  const settingsManager = pi.SettingsManager.inMemory(
    {
      ...settings,
      sessionDir,
      packages: [],
      skills: [],
      themes: [],
      prompts: [],
      extensions: (settings.extensions ?? []).filter(
        (entry) => typeof entry === 'string' && /^[-!+]/.test(entry),
      ),
    },
    { projectTrusted: false },
  );
  const http = await import(new URL('core/http-dispatcher.js', sdk));
  http.applyHttpProxySettings(settings.httpProxy);
  http.configureHttpDispatcher(settingsManager.getHttpIdleTimeoutMs());
  const modelRuntime = await pi.ModelRuntime.create({
    authPath: join(agent, 'auth.json'),
    modelsPath: join(agent, 'models.json'),
    modelsStorePath: join(agentDir, 'models-store.json'),
    allowModelNetwork: false,
  });
  const resourceLoader = new pi.DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noSkills: true,
    noThemes: true,
    noPromptTemplates: true,
    noContextFiles: true,
    additionalExtensionPaths: extensions,
    disabledBuiltinExtensions: noMcp ? ['mcp'] : [],
    extensionFactories: [
      {
        name: 'codemode',
        builtin: true,
        factory: pi.createCodemodeExtension(),
      },
      {
        name: 'tool-search',
        builtin: true,
        factory: pi.createToolSearchExtension(),
      },
      {
        name: 'mcp',
        builtin: true,
        factory: await sharedMcp(pi, sdk, agent, scratch),
      },
    ],
  });
  // Pi 1.10.0 scans ~/.agents/skills even with noSkills. Suppress discovery
  // only on this loader, including reloads, keeping Pi's builtin override rules.
  const manager = resourceLoader.packageManager;
  if (typeof manager?.addAutoDiscoveredResources !== 'function') fail();
  manager.addAutoDiscoveredResources = () => {};
  await resourceLoader.reload();
  if (
    resourceLoader.getExtensions().errors.length ||
    settingsManager.isProjectTrusted()
  )
    fail();
  const services = {
    cwd,
    agentDir,
    settingsManager,
    modelRuntime,
    resourceLoader,
    diagnostics: [],
  };
  const { scopedModels } = await pi.resolveModelScopeWithDiagnostics(
    settingsManager.getEnabledModels() ?? [],
    modelRuntime,
    { signal: AbortSignal.timeout(15_000) },
  );
  // For a saved session let Pi restore its own model and thinking level.
  const initial = !sessionManager.buildSessionContext().messages.length
    ? (scopedModels.find(
        ({ model }) =>
          model.provider === settingsManager.getDefaultProvider() &&
          model.id === settingsManager.getDefaultModel(),
      ) ?? scopedModels[0])
    : undefined;
  const runtime = await pi.createAgentSessionRuntime(
    async (target) => {
      if (target.sessionManager !== sessionManager || target.cwd !== cwd)
        fail();
      const created = await pi.createAgentSessionFromServices({
        services,
        sessionManager,
        scopedModels,
        model: initial?.model,
        thinkingLevel: initial?.thinkingLevel,
      });
      return { ...created, services, diagnostics: services.diagnostics };
    },
    { cwd, agentDir, sessionManager },
  );
  await pi.runRpcMode(runtime);
}

try {
  await start();
} catch {
  process.stderr.write('Could not start Pi with the selected profile.\n');
  process.exit(1);
}
