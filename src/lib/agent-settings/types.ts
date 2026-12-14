interface SettingsError {
  code:
    | 'unavailable'
    | 'unsupported'
    | 'invalidConfig'
    | 'conflict'
    | 'timeout'
    | 'cancelled'
    | 'failed'
    | 'unconfirmed';
}

interface SettingsProvider {
  id: string;
  name: string;
  status: 'none' | 'apiKey' | 'oauth' | 'external' | 'unknown';
  methods: Array<{ id: string; label: string; kind: 'apiKey' | 'oauth' }>;
}

interface SettingsModel {
  key: string;
  id: string;
  provider: string;
  name: string;
}

interface SettingsServer {
  id: string;
  name: string;
  transport: 'stdio' | 'http' | 'unknown';
  enabled: boolean;
  auth: 'oauth' | 'provider' | 'external' | 'none' | 'unsupported';
  provider?: string;
  status: 'stored' | 'none' | 'unknown';
}

interface SettingsPackage {
  id: string;
  name: string;
  source: string;
  version?: string;
  kind: 'npm' | 'git' | 'local';
  installed: boolean;
  pinned: boolean;
  extensions: Array<{ id: string; name: string; enabled: boolean }>;
}

interface SettingsSnapshot {
  targetId: string;
  revision: string;
  version: string;
  providers: SettingsProvider[];
  models: SettingsModel[];
  enabledModels: string[];
  servers: SettingsServer[];
  packages: SettingsPackage[];
  errors: Partial<
    Record<'providers' | 'models' | 'scope' | 'mcp' | 'packages', SettingsError>
  >;
}

type SettingsRequest =
  | { kind: 'read' }
  | { kind: 'setModels'; targetId: string; revision: string; models: string[] }
  | {
      kind: 'providerLogin';
      targetId: string;
      revision: string;
      provider: string;
      method: string;
      value?: string;
    }
  | {
      kind: 'providerLogout';
      targetId: string;
      revision: string;
      provider: string;
    }
  | {
      kind: 'mcpLogin' | 'mcpLogout';
      targetId: string;
      revision: string;
      server: string;
    }
  | {
      kind: 'setMcpEnabled';
      targetId: string;
      revision: string;
      server: string;
      enabled: boolean;
    }
  | {
      kind: 'updatePackages';
      targetId: string;
      revision: string;
      packages: string[];
    }
  | {
      kind: 'removePackage';
      targetId: string;
      revision: string;
      package: string;
    }
  | {
      kind: 'setExtension';
      targetId: string;
      revision: string;
      package: string;
      extension: string;
      enabled: boolean;
    };

interface SettingsInteraction {
  id: string;
  kind: 'browser' | 'input' | 'select' | 'message';
  label: string;
  url?: string;
  secret?: boolean;
  options?: Array<{ value: string; label: string }>;
}

type SettingsAuthState =
  | { state: 'working' | 'waiting'; interaction?: SettingsInteraction }
  | { state: 'done'; snapshot: SettingsSnapshot }
  | { state: 'error'; error: SettingsError };

type SettingsReply =
  | { kind: 'snapshot'; snapshot: SettingsSnapshot }
  | { kind: 'auth'; operationId: string; auth: SettingsAuthState }
  | { kind: 'error'; error: SettingsError };

export type {
  SettingsError,
  SettingsProvider,
  SettingsModel,
  SettingsServer,
  SettingsPackage,
  SettingsSnapshot,
  SettingsRequest,
  SettingsInteraction,
  SettingsAuthState,
  SettingsReply,
};
