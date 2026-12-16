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
        id: 'synthetic-oauth',
        name: 'Synthetic OAuth',
        status: 'unknown',
        methods: [{ id: 'account', label: 'Sign In', kind: 'oauth' }],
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

/** In-memory only: synthetic inputs are discarded; no helpers or browser are opened. */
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
  type Operation = {
    owner: string;
    step: 'input' | 'select' | 'working' | 'done' | 'cancelled';
    opened: boolean;
    polled: boolean;
  };
  const operations = new Map<string, Operation>();
  let sequence = 0;
  const copy = (): SettingsSnapshot => structuredClone(snapshot);
  const operationFor = (owner: string, id: string): Operation | undefined => {
    const operation = operations.get(id);
    return !closed.has(owner) && operation?.owner === owner
      ? operation
      : undefined;
  };
  const cancelled = (): SettingsAuthState => ({
    state: 'error',
    error: { code: 'cancelled' },
  });
  const authState = (operation: Operation): SettingsAuthState => {
    switch (operation.step) {
      case 'input':
        return {
          state: 'waiting',
          interaction: {
            id: 'synthetic-code',
            kind: 'input',
            label: 'Enter the synthetic authorization code',
            secret: true,
            url: 'https://example.invalid/synthetic-auth',
          },
        };
      case 'select':
        return {
          state: 'waiting',
          interaction: {
            id: 'synthetic-choice',
            kind: 'select',
            label: 'Complete synthetic sign in',
            options: [
              { value: 'continue', label: 'Continue' },
              { value: 'cancel', label: 'Cancel sign in' },
            ],
          },
        };
      case 'working':
        return { state: 'working' };
      case 'done':
        return { state: 'done', snapshot: copy() };
      case 'cancelled':
        return cancelled();
    }
  };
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
          const provider = snapshot.providers.find(
            (item) => item.id === request.provider,
          );
          const method = provider?.methods.find(
            (item) => item.id === request.method,
          );
          if (!provider || !method)
            return { kind: 'error', error: { code: 'unsupported' } };
          if (method.kind === 'apiKey') {
            if (!request.value?.trim())
              return { kind: 'error', error: { code: 'failed' } };
            provider.status = 'apiKey';
            break;
          }
          if (request.value !== undefined)
            return { kind: 'error', error: { code: 'unsupported' } };
          if (provider.id === 'synthetic-oauth') {
            const operationId = `synthetic-auth-${++sequence}`;
            const operation: Operation = {
              owner,
              step: 'input',
              opened: false,
              polled: false,
            };
            operations.set(operationId, operation);
            return { kind: 'auth', operationId, auth: authState(operation) };
          }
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
    async poll(owner, operationId): Promise<SettingsAuthState> {
      const operation = operationFor(owner, operationId);
      if (!operation) return cancelled();
      if (operation.step === 'working') {
        if (!operation.polled) operation.polled = true;
        else {
          const provider = snapshot.providers.find(
            (item) => item.id === 'synthetic-oauth',
          );
          if (provider) provider.status = 'oauth';
          snapshot.revision = String(Number(snapshot.revision) + 1);
          operation.step = 'done';
        }
      }
      return authState(operation);
    },
    async reply(owner, operationId, promptId, value) {
      const operation = operationFor(owner, operationId);
      if (!operation) throw new Error('Synthetic authorization unavailable');
      if (operation.step === 'input' && promptId === 'synthetic-code') {
        if (!operation.opened || !value.trim())
          throw new Error('Synthetic authorization incomplete');
        operation.step = 'select';
      } else if (
        operation.step === 'select' &&
        promptId === 'synthetic-choice' &&
        (value === 'continue' || value === 'cancel')
      ) {
        operation.step = value === 'continue' ? 'working' : 'cancelled';
      } else throw new Error('Synthetic authorization unavailable');
    },
    async openAuth(owner, operationId, promptId) {
      const operation = operationFor(owner, operationId);
      if (operation?.step !== 'input' || promptId !== 'synthetic-code')
        throw new Error('Synthetic authorization unavailable');
      operation.opened = true;
    },
    async cancel(owner, operationId) {
      const operation = operationFor(owner, operationId);
      if (operation) operations.delete(operationId);
    },
    async close(owner) {
      closed.add(owner);
      for (const [id, operation] of operations)
        if (operation.owner === owner) operations.delete(id);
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
