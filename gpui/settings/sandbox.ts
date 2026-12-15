import type { SettingsService } from '../../src/lib/agent-settings/service';
import type {
  SettingsAuthState,
  SettingsReply,
  SettingsSnapshot,
} from '../../src/lib/agent-settings/types';

function settingsFixture(): SettingsSnapshot {
  return {
    targetId: 'sandbox-global-agent',
    revision: '1',
    version: '1.0.0',
    errors: {},
    providers: [
      {
        id: 'sample',
        name: 'Sample AI',
        status: 'none',
        methods: [
          { id: 'key', label: 'API Key', kind: 'apiKey' },
          { id: 'account', label: 'Sign In', kind: 'oauth' },
        ],
      },
      {
        id: 'external',
        name: 'Environment AI',
        status: 'external',
        methods: [],
      },
    ],
    models: Array.from({ length: 24 }, (_, i) => ({
      key: `sample/model-${i}`,
      id: `model-${i}`,
      provider: 'sample',
      name: `Sample Model ${String(i + 1).padStart(2, '0')}`,
    })),
    enabledModels: ['sample/model-0', 'sample/model-1'],
    servers: [
      {
        id: 'tools',
        name: 'Sample Tools',
        transport: 'http',
        enabled: true,
        auth: 'oauth',
        status: 'none',
      },
      {
        id: 'local',
        name: 'Local Tools',
        transport: 'stdio',
        enabled: false,
        auth: 'none',
        status: 'none',
      },
      {
        id: 'account',
        name: 'Account Tools',
        transport: 'http',
        enabled: true,
        auth: 'provider',
        provider: 'sample',
        status: 'none',
      },
    ],
    packages: [
      {
        id: 'sample',
        name: 'Sample Extensions',
        source: 'npm:sample-extensions',
        version: '1.0.0',
        kind: 'npm',
        installed: true,
        pinned: false,
        extensions: [
          { id: 'review', name: 'extensions/Review/index.ts', enabled: true },
          { id: 'tasks', name: 'extensions/tasks/index.ts', enabled: true },
        ],
      },
      {
        id: 'pinned',
        name: 'Pinned Extensions',
        source: 'npm:pinned-extensions@1.0.0',
        version: '1.0.0',
        kind: 'npm',
        installed: true,
        pinned: true,
        extensions: [],
      },
      {
        id: 'extras',
        name: 'tools',
        source: 'git:github.com/example/tools',
        kind: 'git',
        installed: true,
        pinned: false,
        extensions: [
          {
            id: 'aliases',
            name: 'extensions/aliases/index.ts',
            enabled: false,
          },
        ],
      },
      {
        id: 'global',
        name: 'Global extensions',
        source: 'global:extensions',
        kind: 'local',
        installed: true,
        pinned: false,
        extensions: [
          { id: 'review', name: 'extensions/aliases.ts', enabled: true },
        ],
      },
    ],
  };
}

/** In-memory only: never starts helpers, opens URLs, or accepts credentials. */
function createSandboxSettings(): {
  service: SettingsService;
  failRead(): void;
  failWrite(): void;
  opaque(): void;
} {
  const snapshot = settingsFixture();
  let failRead = false;
  let failWrite = false;
  const closed = new Set<string>();
  const copy = (): SettingsSnapshot => structuredClone(snapshot);
  const service: SettingsService = {
    async request(owner, request): Promise<SettingsReply> {
      if (closed.has(owner))
        return { kind: 'error', error: { code: 'cancelled' } };
      if (request.kind === 'read') {
        if (failRead) {
          failRead = false;
          return { kind: 'error', error: { code: 'failed' } };
        }
        return { kind: 'snapshot', snapshot: copy() };
      }
      if (failWrite) {
        failWrite = false;
        return { kind: 'error', error: { code: 'failed' } };
      }
      if (
        request.targetId !== snapshot.targetId ||
        request.revision !== snapshot.revision
      )
        return { kind: 'error', error: { code: 'conflict' } };
      switch (request.kind) {
        case 'setModels':
          snapshot.enabledModels = [...request.models];
          break;
        case 'providerLogin': {
          if (request.value !== undefined)
            return { kind: 'error', error: { code: 'unsupported' } };
          const provider = snapshot.providers.find(
            (item) => item.id === request.provider,
          );
          if (
            !provider?.methods.some(
              (method) =>
                method.id === request.method && method.kind === 'oauth',
            )
          )
            return { kind: 'error', error: { code: 'unsupported' } };
          provider.status = 'oauth';
          break;
        }
        case 'providerLogout': {
          const item = snapshot.providers.find(
            (item) => item.id === request.provider,
          );
          if (item) item.status = 'none';
          break;
        }
        case 'setMcpEnabled': {
          const item = snapshot.servers.find(
            (item) => item.id === request.server,
          );
          if (item) item.enabled = request.enabled;
          break;
        }
        case 'mcpLogin':
        case 'mcpLogout': {
          const item = snapshot.servers.find(
            (item) => item.id === request.server,
          );
          if (item)
            item.status = request.kind === 'mcpLogin' ? 'stored' : 'none';
          break;
        }
        case 'setExtension': {
          const item = snapshot.packages
            .find((item) => item.id === request.package)
            ?.extensions.find((item) => item.id === request.extension);
          if (item) item.enabled = request.enabled;
          break;
        }
        case 'removePackage':
          snapshot.packages = snapshot.packages.filter(
            (item) => item.id !== request.package,
          );
          break;
        case 'updatePackages':
          for (const item of snapshot.packages)
            if (
              request.packages.includes(item.id) &&
              !item.pinned &&
              item.kind !== 'local'
            )
              item.version = '1.0.1';
          break;
      }
      snapshot.revision = String(Number(snapshot.revision) + 1);
      return { kind: 'snapshot', snapshot: copy() };
    },
    async poll(): Promise<SettingsAuthState> {
      return { state: 'error', error: { code: 'unsupported' } };
    },
    async reply() {
      /* No synthetic credential exchange. */
    },
    async cancel() {
      /* No external operations. */
    },
    async close(owner) {
      closed.add(owner);
    },
  };
  return {
    service,
    failRead: (): void => {
      failRead = true;
    },
    failWrite: (): void => {
      failWrite = true;
    },
    opaque: (): void => {
      snapshot.enabledModels = ['sample/*:high', 'saved-alias'];
      snapshot.revision = String(Number(snapshot.revision) + 1);
    },
  };
}

export { settingsFixture, createSandboxSettings };
