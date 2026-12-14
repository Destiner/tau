import type { Page } from '@playwright/test';

import type {
  SettingsAuthState,
  SettingsReply,
  SettingsRequest,
  SettingsSnapshot,
} from '../../src/lib/agent-settings/types';

type SafeCall = {
  command: string;
  ownerId?: string;
  settingsId?: string;
  args: string[];
  fields: string[];
  kind?: SettingsRequest['kind'];
  models?: string[];
  server?: string;
  packages?: string[];
};
interface SettingsMock {
  snapshot: SettingsSnapshot;
  calls: SafeCall[];
  claims: number;
  home: boolean;
  remote: boolean;
  failRead: boolean;
  failMutation: boolean;
  delayRead: boolean;
  delayMutation: boolean;
  releaseReads: () => void;
  releaseMutation: () => void;
}
declare global {
  interface Window {
    __tauSettingsMock: SettingsMock;
  }
}

export default async function installAgentSettingsMock(
  page: Page,
): Promise<void> {
  await page.addInitScript(() => {
    type Invoke = (
      command: string,
      args?: Record<string, unknown>,
    ) => Promise<unknown>;
    type Internals = { invoke?: Invoke };
    const mock: SettingsMock = (window.__tauSettingsMock = {
      home: false,
      remote: false,
      failRead: false,
      failMutation: false,
      delayRead: false,
      delayMutation: false,
      calls: [],
      claims: 0,
      releaseReads: (): void => {},
      releaseMutation: (): void => {},
      snapshot: {
        targetId: 'local-agent',
        revision: '1',
        version: '1.0.0',
        errors: {},
        providers: [
          {
            id: 'sample',
            name: 'Sample AI',
            status: 'none',
            methods: [{ id: 'key', label: 'API Key', kind: 'apiKey' }],
          },
          {
            id: 'account',
            name: 'Sample Account',
            status: 'none',
            methods: [{ id: 'oauth', label: 'Sign In', kind: 'oauth' }],
          },
          {
            id: 'external',
            name: 'Environment AI',
            status: 'external',
            methods: [],
          },
        ],
        models: [
          {
            key: 'sandbox/tau-dev',
            provider: 'sandbox',
            id: 'tau-dev',
            name: 'Tau Dev',
          },
          ...Array.from({ length: 600 }, (_, i) => ({
            key: `sample/model-${i}`,
            provider: 'sample',
            id: `model-${i}`,
            name: `Catalogue Model ${String(i).padStart(3, '0')}`,
          })),
        ],
        enabledModels: [],
        servers: [
          {
            id: 'web',
            name: 'Web Tools',
            transport: 'http',
            enabled: true,
            auth: 'oauth',
            status: 'none',
          },
          {
            id: 'provider',
            name: 'Account Tools',
            transport: 'http',
            enabled: true,
            auth: 'provider',
            provider: 'sample',
            status: 'none',
          },
          {
            id: 'stdio',
            name: 'Local Tools',
            transport: 'stdio',
            enabled: true,
            auth: 'unsupported',
            status: 'none',
          },
        ],
        packages: [
          {
            id: 'tools',
            name: 'Sample Tools',
            source: 'npm:sample-tools',
            version: '1.0.0',
            kind: 'npm',
            installed: true,
            pinned: false,
            extensions: [{ id: 'review', name: 'Review', enabled: true }],
          },
          {
            id: 'pinned',
            name: 'Pinned Tools',
            source: 'npm:pinned-tools@1.0.0',
            version: '1.0.0',
            kind: 'npm',
            installed: true,
            pinned: true,
            extensions: [],
          },
          {
            id: 'local',
            name: 'Local Extensions',
            source: '/synthetic/extensions',
            kind: 'local',
            installed: true,
            pinned: false,
            extensions: [],
          },
          {
            id: 'missing',
            name: 'Missing Tools',
            source: 'npm:missing-tools',
            kind: 'npm',
            installed: false,
            pinned: false,
            extensions: [],
          },
        ],
      },
    });
    const clone = <T>(value: T): T => structuredClone(value);
    const snapshotReply = (): SettingsReply => ({
      kind: 'snapshot',
      snapshot: clone(mock.snapshot),
    });
    const readReleases: Array<() => void> = [];
    mock.releaseReads = (): void =>
      readReleases.splice(0).forEach((release) => release());
    let auth: SettingsAuthState = { state: 'working' };
    let authTarget: { provider: string } | { server: string } | undefined;
    let authNumber = 0;
    let claimedOwner: unknown;
    const settings = new Map<string, { owner: unknown; operation?: string }>();
    let internals: Internals;
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      configurable: true,
      get: () => internals,
      set: (next: Internals) => {
        internals = next;
        let invoke: Invoke;
        Object.defineProperty(next, 'invoke', {
          configurable: true,
          get: () => invoke,
          set: (sandboxInvoke: Invoke) => {
            invoke = async (command, args = {}): Promise<unknown> => {
              if (command.startsWith('agent_settings_')) {
                const request = args.request as SettingsRequest | undefined;
                // Never retain credential values, auth answers, URLs, or raw payloads.
                mock.calls.push({
                  command,
                  ownerId: args.ownerId as string | undefined,
                  settingsId: args.settingsId as string | undefined,
                  args: Object.keys(args).sort(),
                  fields: Object.keys(request ?? {}).sort(),
                  kind: request?.kind,
                  ...(request?.kind === 'setModels'
                    ? { models: [...request.models] }
                    : {}),
                  ...(request && 'server' in request
                    ? { server: request.server }
                    : {}),
                  ...(request?.kind === 'updatePackages'
                    ? { packages: [...request.packages] }
                    : {}),
                });
                if (!claimedOwner || args.ownerId !== claimedOwner)
                  throw new Error('Settings requires the claimed Pi owner');
                const settingsId = args.settingsId;
                if (typeof settingsId !== 'string' || !settingsId)
                  throw new Error('Settings requires a per-open identity');
                if (command === 'agent_settings_request') {
                  if (!settings.has(settingsId))
                    settings.set(settingsId, { owner: claimedOwner });
                }
                const lifetime = settings.get(settingsId);
                if (!lifetime || lifetime.owner !== claimedOwner)
                  throw new Error('Stale settings lifetime');
                const active = (): boolean =>
                  settings.get(settingsId) === lifetime &&
                  lifetime.owner === claimedOwner;
                if (command === 'agent_settings_close') {
                  settings.delete(settingsId);
                  return null;
                }
                if (
                  command !== 'agent_settings_request' &&
                  args.operationId !== lifetime.operation
                )
                  throw new Error('Stale settings operation');
                if (command === 'agent_settings_cancel') {
                  auth = { state: 'error', error: { code: 'cancelled' } };
                  return null;
                }
                if (command === 'agent_settings_auth_reply') {
                  const target = authTarget;
                  if (target && 'provider' in target)
                    mock.snapshot.providers.find(
                      (p) => p.id === target.provider,
                    )!.status = 'oauth';
                  if (target && 'server' in target)
                    mock.snapshot.servers.find(
                      (s) => s.id === target.server,
                    )!.status = 'stored';
                  mock.snapshot.revision = String(
                    Number(mock.snapshot.revision) + 1,
                  );
                  auth = { state: 'done', snapshot: clone(mock.snapshot) };
                  return null;
                }
                if (command === 'agent_settings_auth_poll') return clone(auth);
                if (command !== 'agent_settings_request' || !request)
                  throw new Error('Unexpected settings command');
                if (request.kind === 'read') {
                  const reply = snapshotReply();
                  if (mock.delayRead)
                    await new Promise<void>((resolve) =>
                      readReleases.push(resolve),
                    );
                  if (!active())
                    return { kind: 'error', error: { code: 'cancelled' } };
                  return mock.failRead
                    ? { kind: 'error', error: { code: 'unavailable' } }
                    : reply;
                }
                if (
                  request.targetId !== mock.snapshot.targetId ||
                  request.revision !== mock.snapshot.revision
                )
                  return { kind: 'error', error: { code: 'conflict' } };
                if (mock.delayMutation)
                  await new Promise<void>((resolve) => {
                    mock.releaseMutation = resolve;
                  });
                if (!active())
                  return { kind: 'error', error: { code: 'cancelled' } };
                if (mock.failMutation)
                  return { kind: 'error', error: { code: 'failed' } };
                switch (request.kind) {
                  case 'setModels':
                    mock.snapshot.enabledModels = [...request.models];
                    break;
                  case 'providerLogin':
                    if (request.method === 'oauth') {
                      authTarget = { provider: request.provider };
                      auth = {
                        state: 'waiting',
                        interaction: {
                          id: 'answer',
                          kind: 'input',
                          label: 'Authorization Code',
                          secret: true,
                        },
                      };
                      lifetime.operation = `auth-${++authNumber}`;
                      return {
                        kind: 'auth',
                        operationId: lifetime.operation,
                        auth: clone(auth),
                      };
                    }
                    mock.snapshot.providers.find(
                      (p) => p.id === request.provider,
                    )!.status = 'apiKey';
                    break;
                  case 'providerLogout':
                    mock.snapshot.providers.find(
                      (p) => p.id === request.provider,
                    )!.status = 'none';
                    break;
                  case 'mcpLogin':
                    authTarget = { server: request.server };
                    auth = {
                      state: 'waiting',
                      interaction: {
                        id: 'answer',
                        kind: 'input',
                        label: 'Authorization Code',
                        secret: true,
                      },
                    };
                    lifetime.operation = `auth-${++authNumber}`;
                    return {
                      kind: 'auth',
                      operationId: lifetime.operation,
                      auth: clone(auth),
                    };
                  case 'mcpLogout':
                    mock.snapshot.servers.find(
                      (s) => s.id === request.server,
                    )!.status = 'none';
                    break;
                  case 'setMcpEnabled':
                    mock.snapshot.servers.find(
                      (s) => s.id === request.server,
                    )!.enabled = request.enabled;
                    break;
                  case 'setExtension':
                    mock.snapshot.packages
                      .find((p) => p.id === request.package)!
                      .extensions.find(
                        (e) => e.id === request.extension,
                      )!.enabled = request.enabled;
                    break;
                  case 'removePackage':
                    mock.snapshot.packages = mock.snapshot.packages.filter(
                      (p) => p.id !== request.package,
                    );
                    break;
                  case 'updatePackages':
                    for (const item of mock.snapshot.packages)
                      if (request.packages.includes(item.id))
                        item.version = '1.1.0';
                    break;
                }
                mock.snapshot.revision = String(
                  Number(mock.snapshot.revision) + 1,
                );
                return snapshotReply();
              }
              const result = await sandboxInvoke(command, args);
              if (command === 'claim_pi_frontend') {
                claimedOwner = args.ownerId;
                mock.claims++;
              }
              if (command === 'load_workspace') {
                const workspace = result as {
                  projects: Array<{
                    connectionString?: string;
                    workingDirectory: string;
                  }>;
                  activeProjectPath: string | null;
                };
                if (mock.home) {
                  workspace.projects = [];
                  workspace.activeProjectPath = null;
                } else if (mock.remote) {
                  workspace.projects[0]!.connectionString =
                    'ssh dev@synthetic.example';
                  workspace.projects[0]!.workingDirectory = '/synthetic/remote';
                }
              }
              return result;
            };
          },
        });
      },
    });
  });
}
