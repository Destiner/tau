import { invoke } from '@tauri-apps/api/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import sessionControllerFixture from '../../../tests/support/session-controller';
import { errorCopy } from '../../lib/error-copy';
import handleResponse from '../../lib/pi/runtime/responses';
import { state, type SessionController } from '../state';

import { renameSession, selectEffort, selectModel } from './settings';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('../../lib/telemetry', () => ({
  invokeTraced: vi.fn(async () => undefined),
  recordControllerTransition: vi.fn(),
  recordRpcResponseAnomaly: vi.fn(),
  recordStreamAggregate: vi.fn(),
  startActionSpan: vi.fn(() => ({ context: undefined, end: vi.fn() })),
  startRpcSpan: vi.fn(() => ({ context: undefined, end: vi.fn() })),
}));

function deferred(): {
  promise: Promise<void>;
  reject: () => void;
  resolve: () => void;
} {
  let reject!: () => void;
  let resolve!: () => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = (): void => fail(new Error('dispatch failed'));
  });
  return { promise, reject, resolve };
}

let controller: SessionController;

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(invoke).mockReset().mockResolvedValue(undefined);
  state.controllers.splice(0);
  state.ephemeralSessions.splice(0);
  state.workspace = null;
  state.workspaceFeedback = [];
  state.initializing = false;
  state.projectRemoval = null;
  state.projectRename = null;
  state.ownershipFailure = null;
  state.removingProjectPaths = [];
  state.remoteConnecting = false;
  state.remoteDialogOpen = false;
  state.controllers.push(
    sessionControllerFixture({
      generation: 1,
      ready: true,
      sessionName: 'Original',
      models: [
        { provider: 'test', id: 'model', name: 'Model', reasoning: true },
      ],
      efforts: ['off', 'high'],
    }),
  );
  controller = state.controllers[0]!;
  state.activeControllerKey = controller.key;
  state.activeProjectPath = controller.projectPath;
  state.activeSessionId = controller.sessionId;
  state.activeSessionPath = controller.sessionPath;
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

const actions = [
  {
    name: 'model',
    run: (): Promise<void> => selectModel('test/model'),
    error: errorCopy.modelChange,
  },
  {
    name: 'effort',
    run: (): Promise<void> => selectEffort('high'),
    error: errorCopy.effortChange,
  },
  {
    name: 'rename',
    run: (): Promise<void> => renameSession('Renamed'),
    error: errorCopy.sessionRename,
  },
];

describe.each([
  { command: 'set_model', run: (): Promise<void> => selectModel('test/model') },
  {
    command: 'set_thinking_level',
    run: (): Promise<void> => selectEffort('high'),
  },
])('$command response ownership', ({ command, run }) => {
  it.each([true, false])(
    'ignores superseded envelopes (success=%s)',
    async (success) => {
      await run();
      const id = controller.pendingSettingRequestId;
      expect(id).toBeTruthy();
      controller.pendingSettingRequestId = 'newer';
      controller.pendingEffort = 'off';
      const before = vi.mocked(invoke).mock.calls.length;
      await handleResponse(controller, { id, command, success });
      expect(controller.feedback).toEqual([]);
      expect(controller.pendingSettingRequestId).toBe('newer');
      expect(controller.pendingEffort).toBe('off');
      expect(vi.mocked(invoke)).toHaveBeenCalledTimes(before);
    },
  );
  it('still surfaces current Pi rejection', async () => {
    await run();
    const id = controller.pendingSettingRequestId;
    await handleResponse(controller, { id, command, success: false });
    expect(controller.feedback).toHaveLength(1);
    expect(controller.pendingSettingRequestId).toBe('');
  });
});

it('ignores a failed model verification dispatched before replacement', async () => {
  await selectModel('test/model');
  const dispatch = deferred();
  vi.mocked(invoke).mockReturnValueOnce(dispatch.promise);
  const response = handleResponse(controller, {
    id: controller.pendingSettingRequestId,
    command: 'set_model',
    success: true,
  });
  expect(controller.pendingSettingRequestId).toMatch(/^tau-model-state-/);
  controller.sessionId = 'replacement';
  controller.pendingSettingRequestId = 'newer';
  dispatch.reject();
  await response;
  expect(controller.feedback).toEqual([]);
  expect(controller.pendingSettingRequestId).toBe('newer');
});

it.each(['ack', 'readback', 'effort'])(
  'reconciles a late %s without disturbing a new run',
  async (late) => {
    const effort = late === 'effort';
    if (effort) await selectEffort('high');
    else await selectModel('test/model');
    const ack = {
      id: controller.pendingSettingRequestId,
      command: effort ? 'set_thinking_level' : 'set_model',
      success: true,
    };
    if (late === 'readback') await handleResponse(controller, ack);
    await vi.advanceTimersByTimeAsync(10001);
    expect(controller.pendingSettingRequestId).toBe('');
    controller.streaming = true;
    if (late !== 'readback') await handleResponse(controller, ack);
    const latest = vi.mocked(invoke).mock.calls.at(-1)?.[1] as {
      request: { id: string };
    };
    expect(latest.request.id).toMatch(/^tau-model-state-/);
    await handleResponse(controller, {
      id: latest.request.id,
      command: 'get_state',
      success: true,
      data: {
        sessionId: controller.sessionId,
        sessionFile: controller.sessionPath,
        isStreaming: false,
        model: { provider: 'test', id: 'model', name: 'Confirmed' },
        thinkingLevel: 'high',
      },
    });
    expect(controller.streaming).toBe(true);
    expect(controller.currentModelName).toBe('Confirmed');
    expect(controller.currentEffort).toBe('high');
    expect(controller.pendingSettingRequestId).toBe('');
  },
);

it('does not reconcile a timed-out readback after a newer setting', async () => {
  await selectModel('test/model');
  await handleResponse(controller, {
    id: controller.pendingSettingRequestId,
    command: 'set_model',
    success: true,
  });
  const id = controller.pendingSettingRequestId;
  await vi.advanceTimersByTimeAsync(10001);
  await selectEffort('high');
  await handleResponse(controller, {
    id: controller.pendingSettingRequestId,
    command: 'set_thinking_level',
    success: true,
  });
  expect(controller.currentEffort).toBe('high');
  await handleResponse(controller, {
    id,
    command: 'get_state',
    success: true,
    data: {
      sessionId: controller.sessionId,
      sessionFile: controller.sessionPath,
      thinkingLevel: 'off',
    },
  });
  expect(controller.currentEffort).toBe('high');
});

it('a late write failure does not replace confirmation timeout feedback', async () => {
  const dispatch = deferred();
  vi.mocked(invoke).mockReturnValueOnce(dispatch.promise);
  const action = selectEffort('high');
  await vi.advanceTimersByTimeAsync(10000);
  expect(controller.pendingSettingRequestId).toBe('');
  dispatch.reject();
  await action;
  expect(controller.feedback.map((item) => item.message)).toEqual([
    errorCopy.settingConfirmation,
  ]);
});

const replacements: {
  name: string;
  replace: (target: SessionController) => void;
}[] = [
  {
    name: 'generation',
    replace: (target): void => {
      target.generation += 1;
    },
  },
  {
    name: 'session identity',
    replace: (target): void => {
      target.sessionId = 'replacement';
    },
  },
  {
    name: 'session path',
    replace: (target): void => {
      target.sessionPath = '/tmp/replacement.jsonl';
    },
  },
  {
    name: 'disposal',
    replace: (target): void => {
      target.disposed = true;
    },
  },
];

describe.each(actions)('$name dispatch rejection', ({ run, error }) => {
  it.each(replacements)(
    'ignores a late rejection after $name replacement',
    async ({ replace }) => {
      const dispatch = deferred();
      vi.mocked(invoke).mockReturnValueOnce(dispatch.promise);
      const operation = run();
      expect(invoke).toHaveBeenCalledTimes(1);
      replace(controller);
      controller.pendingSettingRequestId = 'new-setting';
      controller.pendingEffort = 'low';
      controller.sessionName = 'Replacement';
      controller.pendingSessionRename = {
        requestId: 'new-rename',
        previousName: 'Replacement original',
        previousTitle: 'Replacement original',
      };
      const revision = controller.sessionNameRevision;
      dispatch.reject();
      await operation;
      expect(controller.feedback).toEqual([]);
      expect(controller.pendingSettingRequestId).toBe('new-setting');
      expect(controller.pendingEffort).toBe('low');
      expect(controller.sessionName).toBe('Replacement');
      expect(controller.pendingSessionRename?.requestId).toBe('new-rename');
      expect(controller.sessionNameRevision).toBe(revision);
      expect(invoke).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps a current request pending after dispatch succeeds', async () => {
    controller.generation += 1;
    const operation = run();
    const settingRequestId = controller.pendingSettingRequestId;
    const renameRequestId = controller.pendingSessionRename?.requestId;
    expect(settingRequestId || renameRequestId).toBeTruthy();
    await operation;
    expect(controller.pendingSettingRequestId).toBe(settingRequestId);
    expect(controller.pendingSessionRename?.requestId).toBe(renameRequestId);
    expect(controller.feedback).toEqual([]);
  });

  it('still handles a current rejection in a new generation', async () => {
    controller.generation += 1;
    const dispatch = deferred();
    vi.mocked(invoke).mockReturnValueOnce(dispatch.promise);
    const operation = run();
    expect(invoke).toHaveBeenCalledTimes(1);
    dispatch.reject();
    await operation;
    expect(
      controller.feedback.some((incident) => incident.message === error),
    ).toBe(true);
    expect(controller.pendingSettingRequestId).toBe('');
    expect(controller.pendingEffort).toBe('');
    expect(controller.pendingSessionRename).toBeUndefined();
    expect(controller.sessionName).toBe('Original');
  });
});

describe.each(actions.filter((action) => action.name !== 'rename'))(
  '$name same-session supersession',
  ({ run }) => {
    it('ignores rejection while another setting ID is pending', async () => {
      const dispatch = deferred();
      vi.mocked(invoke).mockReturnValueOnce(dispatch.promise);
      const operation = run();
      controller.pendingSettingRequestId = 'new-setting';
      controller.pendingEffort = 'low';
      dispatch.reject();
      await operation;
      expect(controller.feedback).toEqual([]);
      expect(controller.pendingSettingRequestId).toBe('new-setting');
      expect(controller.pendingEffort).toBe('low');
      expect(invoke).toHaveBeenCalledTimes(1);
    });

    it.each(['pending', 'completed'])(
      'ignores rejection after a newer setting is %s',
      async (status) => {
        const dispatch = deferred();
        vi.mocked(invoke).mockReturnValueOnce(dispatch.promise);
        const operation = run();
        const previousId = controller.pendingSettingRequestId;
        controller.pendingSettingRequestId = '';
        controller.pendingEffort = '';
        await run();
        const newerId = controller.pendingSettingRequestId;
        expect(newerId).toBeTruthy();
        expect(newerId).not.toBe(previousId);
        if (status === 'completed') {
          controller.pendingSettingRequestId = '';
          controller.pendingEffort = '';
        }
        const pendingId = controller.pendingSettingRequestId;
        const pendingEffort = controller.pendingEffort;
        dispatch.reject();
        await operation;
        expect(controller.feedback).toEqual([]);
        expect(controller.pendingSettingRequestId).toBe(pendingId);
        expect(controller.pendingEffort).toBe(pendingEffort);
        expect(invoke).toHaveBeenCalledTimes(2);
      },
    );
  },
);

it.each(['pending', 'completed'])(
  'ignores rename rejection after a newer rename is %s',
  async (status) => {
    const dispatch = deferred();
    vi.mocked(invoke).mockReturnValueOnce(dispatch.promise);
    const operation = renameSession('Renamed');
    Object.assign(controller, { pendingSessionRename: undefined });
    await renameSession('Latest');
    const newerId = controller.pendingSessionRename?.requestId;
    expect(newerId).toBeTruthy();
    if (status === 'completed') controller.pendingSessionRename = undefined;
    const revision = controller.sessionNameRevision;
    dispatch.reject();
    await operation;
    expect(controller.feedback).toEqual([]);
    expect(controller.sessionName).toBe('Latest');
    expect(controller.sessionNameRevision).toBe(revision);
    expect(controller.pendingSessionRename?.requestId).toBe(
      status === 'pending' ? newerId : undefined,
    );
    expect(invoke).toHaveBeenCalledTimes(2);
  },
);

it('drops rename feedback if the name revision changes during recovery refresh', async () => {
  const dispatch = deferred();
  const refresh = deferred();
  vi.mocked(invoke)
    .mockReturnValueOnce(dispatch.promise)
    .mockReturnValueOnce(refresh.promise);
  const operation = renameSession('Renamed');
  dispatch.reject();
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
  controller.sessionNameRevision += 1;
  controller.sessionName = 'Latest';
  refresh.resolve();
  await operation;
  expect(controller.feedback).toEqual([]);
  expect(controller.sessionName).toBe('Latest');
});

it('drops rename feedback if replacement happens during the recovery refresh', async () => {
  const dispatch = deferred();
  const refresh = deferred();
  vi.mocked(invoke)
    .mockReturnValueOnce(dispatch.promise)
    .mockReturnValueOnce(refresh.promise);
  const operation = renameSession('Renamed');
  dispatch.reject();
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
  controller.generation += 1;
  controller.sessionName = 'Replacement';
  refresh.resolve();
  await operation;
  expect(controller.feedback).toEqual([]);
  expect(controller.sessionName).toBe('Replacement');
});
