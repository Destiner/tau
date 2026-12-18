import { invoke } from '../native-transport';
import { piOwnerArgs } from '../pi/ownership';
import { invokeTraced } from '../telemetry';

import type {
  SettingsAuthState,
  SettingsReply,
  SettingsRequest,
} from './types';

type Mutation<T> = T extends { kind: 'read' }
  ? never
  : Omit<T, 'targetId' | 'revision'>;
type SettingsMutation = Mutation<SettingsRequest>;
interface SettingsService {
  request(ownerId: string, request: SettingsRequest): Promise<SettingsReply>;
  poll(ownerId: string, operationId: string): Promise<SettingsAuthState>;
  reply(
    ownerId: string,
    operationId: string,
    promptId: string,
    value: string,
  ): Promise<void>;
  openAuth?(
    ownerId: string,
    operationId: string,
    promptId: string,
  ): Promise<void>;
  cancel(ownerId: string, operationId: string): Promise<void>;
  close(ownerId: string): Promise<void>;
}

// Project only the fields accepted by the private native protocol.
function settingsRequest(request: SettingsRequest): SettingsRequest {
  if (request.kind === 'read') return { kind: 'read' };
  const base = { targetId: request.targetId, revision: request.revision };
  switch (request.kind) {
    case 'setModels':
      return { ...base, kind: request.kind, models: [...request.models] };
    case 'providerLogin':
      return {
        ...base,
        kind: request.kind,
        provider: request.provider,
        method: request.method,
        ...(request.value === undefined ? {} : { value: request.value }),
      };
    case 'providerLogout':
      return { ...base, kind: request.kind, provider: request.provider };
    case 'mcpLogin':
    case 'mcpLogout':
      return { ...base, kind: request.kind, server: request.server };
    case 'setMcpEnabled':
      return {
        ...base,
        kind: request.kind,
        server: request.server,
        enabled: request.enabled,
      };
    case 'updatePackages':
      return { ...base, kind: request.kind, packages: [...request.packages] };
    case 'removePackage':
      return { ...base, kind: request.kind, package: request.package };
    case 'setExtension':
      return {
        ...base,
        kind: request.kind,
        package: request.package,
        extension: request.extension,
        enabled: request.enabled,
      };
  }
}
const agentSettingsService: SettingsService = {
  request: (ownerId, request) =>
    invokeTraced('agent_settings_request', {
      ...piOwnerArgs(),
      settingsId: ownerId,
      request: settingsRequest(request),
    }),
  poll: (ownerId, operationId) =>
    invokeTraced('agent_settings_auth_poll', {
      ...piOwnerArgs(),
      settingsId: ownerId,
      operationId,
    }),
  reply: (ownerId, operationId, promptId, value) =>
    invokeTraced('agent_settings_auth_reply', {
      ...piOwnerArgs(),
      settingsId: ownerId,
      operationId,
      promptId,
      value,
    }),
  openAuth: (ownerId, operationId, promptId) =>
    invoke('agent_settings_auth_open', {
      ...piOwnerArgs(),
      settingsId: ownerId,
      operationId,
      promptId,
    }),
  cancel: (ownerId, operationId) =>
    invokeTraced('agent_settings_cancel', {
      ...piOwnerArgs(),
      settingsId: ownerId,
      operationId,
    }),
  close: (ownerId) =>
    invokeTraced('agent_settings_close', {
      ...piOwnerArgs(),
      settingsId: ownerId,
    }),
};

export {
  agentSettingsService,
  settingsRequest,
  type SettingsMutation,
  type SettingsService,
};
