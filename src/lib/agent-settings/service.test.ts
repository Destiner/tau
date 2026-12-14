import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { piOwnerArgs } from '../pi/ownership';
import { invokeTraced } from '../telemetry';

import { agentSettingsService, settingsRequest } from './service';
import type { SettingsRequest } from './types';

vi.mock('../telemetry', () => ({ invokeTraced: vi.fn() }));

const base = { targetId: 'target', revision: 'revision' };
const requests: SettingsRequest[] = [
  { kind: 'read' },
  { ...base, kind: 'setModels', models: ['provider/model', 'legacy/*:high'] },
  {
    ...base,
    kind: 'providerLogin',
    provider: 'provider',
    method: 'apiKey',
    value: 'fixture-api-secret',
  },
  { ...base, kind: 'providerLogin', provider: 'provider', method: 'oauth' },
  { ...base, kind: 'providerLogout', provider: 'provider' },
  { ...base, kind: 'mcpLogin', server: 'server' },
  { ...base, kind: 'mcpLogout', server: 'server' },
  { ...base, kind: 'setMcpEnabled', server: 'server', enabled: false },
  { ...base, kind: 'updatePackages', packages: ['package'] },
  { ...base, kind: 'removePackage', package: 'package' },
  {
    ...base,
    kind: 'setExtension',
    package: 'package',
    extension: 'extension',
    enabled: true,
  },
];

beforeEach(() => vi.mocked(invokeTraced).mockReset());
afterEach(() => vi.restoreAllMocks());

describe('agent settings private protocol projection', () => {
  it.each(requests)(
    'projects only allowlisted fields for $kind',
    async (request) => {
      const polluted = {
        ...request,
        argv: ['--unsafe'],
        command: 'arbitrary command',
        configPath: '/private/config',
        apiKey: 'fixture-extra-secret',
        auth: { token: 'fixture-token' },
        metadata: { rawError: 'fixture-private-error' },
      };
      const reply = { kind: 'error', error: { code: 'unsupported' } };
      vi.mocked(invokeTraced).mockResolvedValueOnce(reply);
      await expect(
        agentSettingsService.request('owner', polluted),
      ).resolves.toBe(reply);
      expect(invokeTraced).toHaveBeenCalledExactlyOnceWith(
        'agent_settings_request',
        {
          ...piOwnerArgs(),
          settingsId: 'owner',
          request,
        },
      );
      expect(settingsRequest(polluted)).toEqual(request);
      expect(settingsRequest(polluted)).not.toBe(polluted);
    },
  );

  it('does not let read smuggle mutation fields or credential values', async () => {
    await agentSettingsService.request('owner', {
      kind: 'read',
      ...base,
      provider: 'provider',
      method: 'apiKey',
      value: 'fixture-secret',
      models: ['injected'],
    } as SettingsRequest);
    expect(invokeTraced).toHaveBeenCalledExactlyOnceWith(
      'agent_settings_request',
      {
        ...piOwnerArgs(),
        settingsId: 'owner',
        request: { kind: 'read' },
      },
    );
  });

  it('copies mutable lists without changing legacy model rules', () => {
    const models = ['provider/model', 'legacy/*:high'];
    const packages = ['package-a', 'package-b'];
    const modelRequest = settingsRequest({
      ...base,
      kind: 'setModels',
      models,
    });
    const packageRequest = settingsRequest({
      ...base,
      kind: 'updatePackages',
      packages,
    });
    models.push('later-model');
    packages.push('later-package');
    expect(modelRequest).toEqual({
      ...base,
      kind: 'setModels',
      models: ['provider/model', 'legacy/*:high'],
    });
    expect(packageRequest).toEqual({
      ...base,
      kind: 'updatePackages',
      packages: ['package-a', 'package-b'],
    });
  });

  it('projects mutation-specific fields rather than forwarding other valid protocol fields', () => {
    expect(
      settingsRequest({
        ...base,
        kind: 'providerLogout',
        provider: 'provider',
        value: 'fixture-secret',
        method: 'apiKey',
        models: ['injected'],
        server: 'injected',
      } as SettingsRequest),
    ).toEqual({ ...base, kind: 'providerLogout', provider: 'provider' });
  });
});

describe('agent settings traced native boundary', () => {
  it('reopens with a fresh settings identity without reclaiming Pi', async () => {
    await agentSettingsService.request('first-open', { kind: 'read' });
    await agentSettingsService.close('first-open');
    await agentSettingsService.request('second-open', { kind: 'read' });
    expect(vi.mocked(invokeTraced).mock.calls).toEqual([
      [
        'agent_settings_request',
        {
          ...piOwnerArgs(),
          settingsId: 'first-open',
          request: { kind: 'read' },
        },
      ],
      ['agent_settings_close', { ...piOwnerArgs(), settingsId: 'first-open' }],
      [
        'agent_settings_request',
        {
          ...piOwnerArgs(),
          settingsId: 'second-open',
          request: { kind: 'read' },
        },
      ],
    ]);
    expect(piOwnerArgs().ownerId).not.toBe('first-open');
    expect(piOwnerArgs().ownerId).not.toBe('second-open');
  });

  it('uses dedicated commands and exact owner/operation identities for authentication and teardown', async () => {
    const state = { state: 'waiting' };
    vi.mocked(invokeTraced).mockResolvedValueOnce(state);
    await expect(agentSettingsService.poll('owner', 'operation')).resolves.toBe(
      state,
    );
    await agentSettingsService.reply(
      'owner',
      'operation',
      'prompt',
      'fixture-reply-secret',
    );
    await agentSettingsService.cancel('owner', 'operation');
    await agentSettingsService.close('owner');
    expect(vi.mocked(invokeTraced).mock.calls).toEqual([
      [
        'agent_settings_auth_poll',
        { ...piOwnerArgs(), settingsId: 'owner', operationId: 'operation' },
      ],
      [
        'agent_settings_auth_reply',
        {
          ...piOwnerArgs(),
          settingsId: 'owner',
          operationId: 'operation',
          promptId: 'prompt',
          value: 'fixture-reply-secret',
        },
      ],
      [
        'agent_settings_cancel',
        { ...piOwnerArgs(), settingsId: 'owner', operationId: 'operation' },
      ],
      ['agent_settings_close', { ...piOwnerArgs(), settingsId: 'owner' }],
    ]);
  });

  it('never writes credentials, auth answers, or raw native failures to the console', async () => {
    const logs = (
      ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const
    ).map((method) => vi.spyOn(console, method).mockImplementation(() => {}));
    await agentSettingsService.request('owner', {
      ...base,
      kind: 'providerLogin',
      provider: 'provider',
      method: 'apiKey',
      value: 'fixture-api-secret',
    });
    await agentSettingsService.reply(
      'owner',
      'operation',
      'prompt',
      'fixture-answer-secret',
    );
    const raw = new Error('fixture-private-native-failure');
    vi.mocked(invokeTraced).mockRejectedValueOnce(raw);
    await expect(
      agentSettingsService.request('owner', { kind: 'read' }),
    ).rejects.toBe(raw);
    for (const log of logs) expect(log).not.toHaveBeenCalled();
    // invokeTraced is the sole telemetry export in this mock: payloads must not
    // be copied into an event/span/logger call alongside the native invocation.
    expect(invokeTraced).toHaveBeenCalledTimes(3);
  });
});
