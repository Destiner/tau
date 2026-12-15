import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import sessionControllerFixture from '../../../../tests/support/session-controller';
import {
  nextRequestId,
  state,
  type SessionController,
} from '../../../composables/state';
import { startRpcSpan } from '../../telemetry';
import { abandonPendingRpcSpans } from '../rpc-bookkeeping';

import { handleRpc } from './events';
import { appendStream } from './history';
import {
  clearSessionReplacementWatch,
  registerConnectedSession,
  rpc,
} from './lifecycle';
import { appendOptimisticPrompt } from './prompts';
import handleResponse from './responses';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async () => undefined),
}));
vi.mock('../../telemetry', () => ({
  invokeTraced: vi.fn(async () => undefined),
  recordControllerTransition: vi.fn(),
  recordRpcResponseAnomaly: vi.fn(),
  recordStreamAggregate: vi.fn(),
  startRpcSpan: vi.fn(() => ({ context: undefined, end: vi.fn() })),
}));
vi.mock('./lifecycle', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./lifecycle')>()),
  registerConnectedSession: vi.fn(async () => undefined),
}));

const controllers: SessionController[] = [];
const user = (content: string): Record<string, unknown> => ({
  role: 'user',
  content,
});
const assistant = (text: string): Record<string, unknown> => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
});
const rows = (controller: SessionController): string[][] =>
  controller.messages.map((entry) => [entry.kind, entry.text]);

function makeController(): SessionController {
  const controller = sessionControllerFixture({
    generation: 1,
    ready: true,
    messagesLoaded: true,
    streaming: true,
    working: true,
  });
  controllers.push(controller);
  return controller;
}

async function readMessages(
  controller: SessionController,
  messages: unknown[],
): Promise<void> {
  const id = nextRequestId('response-test-messages');
  await rpc(controller, { id, type: 'get_messages' });
  await handleResponse(controller, {
    id,
    command: 'get_messages',
    success: true,
    data: { messages },
  });
}

async function startReply(controller: SessionController): Promise<void> {
  appendOptimisticPrompt(controller, 'next', 'optimistic-user-next');
  await rpc(controller, {
    id: nextRequestId('response-test-prompt'),
    type: 'prompt',
    message: 'next',
  });
  await handleRpc(controller, { type: 'agent_start' });
  await handleRpc(controller, {
    type: 'message_start',
    message: user('next'),
  });
  await handleRpc(controller, {
    type: 'message_start',
    message: assistant(''),
  });
  appendStream(controller, 'assistant', 'prefix', 0);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(registerConnectedSession).mockReset();
  vi.mocked(registerConnectedSession).mockResolvedValue(undefined);
  state.controllers.splice(0);
  state.ephemeralSessions.splice(0);
  state.extensionDialogs.splice(0);
  state.workspace = null;
  state.activeControllerKey = '';
});

afterEach(() => {
  for (const controller of controllers.splice(0)) {
    clearSessionReplacementWatch(controller);
    abandonPendingRpcSpans(
      controller.runtimeId,
      controller.generation,
      'abandoned_replacement',
    );
  }
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('same-owner hydration during a newer unfinished message', () => {
  it.each(
    ['abort acknowledgement', 'agent settlement'].flatMap((settlement) =>
      ['registration', 'messages'].map((delay) => ({ settlement, delay })),
    ),
  )(
    'keeps the live prefix after $settlement delayed at $delay',
    async ({ settlement, delay }) => {
      const controller = makeController();
      await handleRpc(controller, {
        type: 'message_start',
        message: user('earlier'),
      });
      await handleRpc(controller, {
        type: 'message_start',
        message: assistant(''),
      });
      appendStream(controller, 'assistant', 'discarded partial', 0);
      await handleRpc(controller, {
        type: 'message_end',
        message: { ...assistant('discarded partial'), stopReason: 'aborted' },
      });
      if (settlement === 'abort acknowledgement') {
        const id = nextRequestId('response-test-abort');
        controller.stopping = true;
        await rpc(controller, { id, type: 'abort' });
        await handleResponse(controller, {
          id,
          command: 'abort',
          success: true,
        });
      } else {
        await handleRpc(controller, { type: 'agent_settled' });
      }
      const stateId = controller.materializationStateRequestId;
      expect(stateId).not.toBe('');
      let releaseRegistration = (): void => {};
      const registration = new Promise<void>((resolve) => {
        releaseRegistration = resolve;
      });
      if (delay === 'registration') {
        vi.mocked(registerConnectedSession).mockReturnValueOnce(registration);
      }
      const stateResponse = handleResponse(controller, {
        id: stateId,
        command: 'get_state',
        success: true,
        data: {
          sessionId: controller.sessionId,
          sessionFile: controller.sessionPath,
          isStreaming: false,
        },
      });
      if (delay === 'messages') await stateResponse;
      expect(registerConnectedSession).toHaveBeenCalledOnce();
      expect(controller.streaming).toBe(false);
      expect(controller.syncing).toBe(true);
      const inFlightMessagesId = controller.materializationMessagesRequestId;
      await startReply(controller);
      const prefix = controller.messages.find(
        (entry) => entry.text === 'prefix',
      );
      expect(prefix).toBeDefined();
      releaseRegistration();
      await stateResponse;
      const messagesId =
        delay === 'messages'
          ? inFlightMessagesId
          : controller.materializationMessagesRequestId;
      expect(messagesId).not.toBe('');
      await handleResponse(controller, {
        id: messagesId,
        command: 'get_messages',
        success: true,
        data: {
          messages: [
            user('earlier'),
            assistant('authoritative earlier'),
            user('next'),
          ],
        },
      });
      expect(rows(controller)).toEqual([
        ['user', 'earlier'],
        ['assistant', 'authoritative earlier'],
        ['user', 'next'],
        ['assistant', 'prefix'],
      ]);
      expect(controller.messages.at(-1)?.id).toBe(prefix?.id);
      appendStream(controller, 'assistant', ' suffix', 0);
      expect(controller.messages.at(-1)?.text).toBe('prefix suffix');
      await readMessages(controller, [
        user('earlier'),
        assistant('authoritative earlier'),
        user('next'),
        assistant('prefix suffix'),
      ]);
      expect(
        controller.messages.filter((entry) => entry.kind === 'assistant'),
      ).toHaveLength(2);
      expect(controller.messages.at(-1)?.id).toBe(prefix?.id);
    },
  );

  it.each([
    'before user event',
    'after user event',
    'during assistant stream',
    'after run state',
  ])('keeps the repeated prompt when settlement arrives %s', async (gap) => {
    const controller = makeController();
    await handleRpc(controller, {
      type: 'message_start',
      message: user('same'),
    });
    await handleRpc(controller, {
      type: 'message_start',
      message: assistant(''),
    });
    appendStream(controller, 'assistant', 'discarded', 0);
    await handleRpc(controller, {
      type: 'message_end',
      message: { ...assistant('discarded'), stopReason: 'aborted' },
    });
    await handleRpc(controller, { type: 'agent_settled' });
    const settledState = {
      id: controller.materializationStateRequestId,
      command: 'get_state',
      success: true,
      data: {
        sessionId: controller.sessionId,
        sessionFile: controller.sessionPath,
        isStreaming: false,
      },
    };
    expect(settledState.id).not.toBe('');
    const delayedMessages = gap === 'during assistant stream';
    if (delayedMessages) await handleResponse(controller, settledState);
    const messagesId = controller.materializationMessagesRequestId;

    const optimisticId = 'optimistic-user-repeat';
    const requestId = nextRequestId('prompt');
    appendOptimisticPrompt(controller, 'same', optimisticId);
    controller.submittedPrompt = {
      requestId,
      generation: controller.generation,
      message: 'same',
      draft: 'same',
      accepted: false,
      optimisticId,
    };
    await rpc(controller, { id: requestId, type: 'prompt', message: 'same' });
    await handleRpc(controller, { type: 'agent_start' });
    expect(controller.submittedPrompt).toBeUndefined();
    if (gap === 'after run state') {
      await handleResponse(controller, {
        ...settledState,
        id: controller.runStateRequestId,
        data: { ...settledState.data, isStreaming: true },
      });
    }
    const userEvent = { type: 'message_start', message: user('same') };
    if (gap !== 'before user event') await handleRpc(controller, userEvent);
    if (delayedMessages) {
      await handleRpc(controller, {
        type: 'message_start',
        message: assistant(''),
      });
      appendStream(controller, 'assistant', 'prefix', 0);
    } else {
      await handleResponse(controller, settledState);
    }
    expect(controller.streaming).toBe(true);
    expect(controller.working).toBe(true);
    const id = delayedMessages
      ? messagesId
      : vi
          .mocked(startRpcSpan)
          .mock.calls.filter(([method]) => method === 'get_messages')
          .at(-1)?.[1];
    expect(id).toBeTruthy();
    await handleResponse(controller, {
      id,
      command: 'get_messages',
      success: true,
      data: { messages: [user('same'), assistant('refined')] },
    });
    if (gap === 'before user event') await handleRpc(controller, userEvent);
    if (!delayedMessages) {
      await handleRpc(controller, {
        type: 'message_start',
        message: assistant(''),
      });
      appendStream(controller, 'assistant', 'prefix', 0);
    }
    expect(controller.messages[2]?.id).toBe(optimisticId);
    expect(controller.messages[2]?.pendingUserEvent).toBeUndefined();
    expect(rows(controller)).toEqual([
      ['user', 'same'],
      ['assistant', 'refined'],
      ['user', 'same'],
      ['assistant', 'prefix'],
    ]);
    await readMessages(controller, [
      user('same'),
      assistant('refined'),
      user('same'),
      assistant('final'),
    ]);
    expect(controller.messages).toHaveLength(4);
    expect(controller.messages[2]?.id).toBe(optimisticId);
    expect(controller.messages[3]?.text).toBe('final');
  });

  it.each([false, true])(
    'keeps queued turns, finished blocks and tools newer than a delayed read (resumed=%s)',
    async (resumed) => {
      const controller = makeController();
      await handleRpc(controller, {
        type: 'message_start',
        message: user('prior'),
      });
      await handleRpc(controller, {
        type: 'message_start',
        message: assistant(''),
      });
      appendStream(controller, 'assistant', 'discarded', 0);
      await handleRpc(controller, { type: 'agent_settled' });
      const id = nextRequestId('delayed');
      await rpc(controller, { id, type: 'get_messages' });
      await handleRpc(controller, { type: 'agent_start' });
      await handleRpc(controller, {
        type: 'message_start',
        message: user('queued'),
      });
      await handleRpc(controller, {
        type: 'message_start',
        message: assistant(''),
      });
      appendStream(controller, 'assistant', 'visible', 0);
      await handleRpc(controller, {
        type: 'message_end',
        message: assistant('visible'),
      });
      await handleRpc(controller, {
        type: 'tool_execution_start',
        toolCallId: 'tool-1',
        toolName: 'read',
      });
      await handleRpc(controller, {
        type: 'tool_execution_end',
        toolCallId: 'tool-1',
        result: { content: [{ type: 'text', text: 'ok' }] },
      });
      if (resumed) {
        await handleRpc(controller, {
          type: 'message_start',
          message: assistant(''),
        });
        appendStream(controller, 'assistant', 'resumed', 0);
      }
      const live = controller.messages.slice(2);
      expect(live.map((entry) => entry.kind)).toEqual([
        'user',
        'assistant',
        'tool',
        ...(resumed ? ['assistant'] : []),
      ]);
      await handleResponse(controller, {
        id,
        command: 'get_messages',
        success: true,
        data: { messages: [user('prior'), assistant('refined')] },
      });
      expect(rows(controller).slice(0, 2)).toEqual([
        ['user', 'prior'],
        ['assistant', 'refined'],
      ]);
      expect(controller.messages.slice(2)).toEqual(live);
      expect(controller.messages[4]?.toolRunning).toBe(false);
    },
  );

  it.each([false, true])(
    'does not lose a fully intervening run (another active=%s)',
    async (another) => {
      const controller = makeController();
      await handleRpc(controller, { type: 'agent_settled' });
      const id = nextRequestId('delayed');
      await rpc(controller, { id, type: 'get_messages' });
      await handleRpc(controller, { type: 'agent_start' });
      await handleRpc(controller, {
        type: 'message_start',
        message: user('first queued'),
      });
      await handleRpc(controller, {
        type: 'message_start',
        message: assistant(''),
      });
      appendStream(controller, 'assistant', 'settled reply', 0);
      await handleRpc(controller, {
        type: 'message_end',
        message: assistant('settled reply'),
      });
      await handleRpc(controller, { type: 'agent_settled' });
      if (another) {
        await handleRpc(controller, { type: 'agent_start' });
        await handleRpc(controller, {
          type: 'message_start',
          message: user('second queued'),
        });
        await handleRpc(controller, {
          type: 'message_start',
          message: assistant(''),
        });
        appendStream(controller, 'assistant', 'still streaming', 0);
      }
      const live = controller.messages.slice();
      expect(live).toHaveLength(another ? 4 : 2);
      await handleResponse(controller, {
        id,
        command: 'get_messages',
        success: true,
        data: { messages: [] },
      });
      expect(controller.messages).toEqual(live);
      expect(controller.streaming).toBe(another);
      expect(controller.syncing).toBe(true);
    },
  );

  it('does not end a newer run on a late idle replacement probe', async () => {
    const controller = makeController();
    controller.streaming = false;
    controller.working = false;
    const id = nextRequestId('replacement-probe');
    controller.replacementProbeRequestId = id;
    await rpc(controller, { id, type: 'get_state' });
    await handleRpc(controller, { type: 'agent_start' });
    controller.stopping = true;
    await handleResponse(controller, {
      id,
      command: 'get_state',
      success: true,
      data: {
        sessionId: controller.sessionId,
        sessionFile: controller.sessionPath,
        isStreaming: false,
      },
    });
    expect(controller.streaming).toBe(true);
    expect(controller.working).toBe(true);
    expect(controller.stopping).toBe(true);
  });

  it('extends a hydrated prefix without duplicating the current source', async () => {
    const controller = makeController();
    await startReply(controller);
    const id = controller.messages.at(-1)?.id;
    await readMessages(controller, [user('next'), assistant('pre')]);
    expect(rows(controller)).toEqual([
      ['user', 'next'],
      ['assistant', 'prefix'],
    ]);
    expect(controller.messages.at(-1)?.id).toBe(id);
  });

  it('preserves pending optimistic admission and queue ownership', async () => {
    const controller = makeController();
    appendOptimisticPrompt(controller, 'next', 'optimistic-user-next');
    await handleRpc(controller, {
      type: 'message_start',
      message: assistant(''),
    });
    appendStream(controller, 'assistant', 'prefix', 0);
    await handleRpc(controller, {
      type: 'queue_update',
      steering: ['steer'],
      followUp: ['follow up'],
    });
    await readMessages(controller, []);
    expect(rows(controller)).toEqual([
      ['user', 'next'],
      ['assistant', 'prefix'],
    ]);
    expect(controller.messages[0]?.pending).toBe(true);
    expect(controller.queue).toEqual({
      steering: ['steer'],
      followUp: ['follow up'],
    });
  });

  it('keeps compaction reconciliation authoritative over older live rows', async () => {
    const controller = makeController();
    await startReply(controller);
    await handleRpc(controller, { type: 'compaction_end', result: {} });
    await handleRpc(controller, { type: 'agent_start' });
    await handleRpc(controller, {
      type: 'message_start',
      message: assistant(''),
    });
    appendStream(controller, 'assistant', 'after compaction', 0);
    await readMessages(controller, [
      { role: 'compactionSummary', summary: 'summary' },
    ]);
    expect(rows(controller)).toEqual([
      ['compaction', ''],
      ['assistant', 'after compaction'],
    ]);
    expect(controller.compactionReconciliationPending).toBe(false);
  });

  it('accepts authoritative refinement of the current message', async () => {
    const controller = makeController();
    await startReply(controller);
    await readMessages(controller, [user('next'), assistant('refined')]);
    expect(rows(controller)).toEqual([
      ['user', 'next'],
      ['assistant', 'refined'],
    ]);
  });

  it('does not carry a completed or settled provisional message', async () => {
    const controller = makeController();
    await startReply(controller);
    await handleRpc(controller, {
      type: 'message_end',
      message: assistant('prefix'),
    });
    await readMessages(controller, [user('next')]);
    expect(rows(controller)).toEqual([['user', 'next']]);
    appendStream(controller, 'assistant', 'interrupted', 0);
    await handleRpc(controller, { type: 'agent_settled' });
    await readMessages(controller, [user('next')]);
    expect(rows(controller)).toEqual([['user', 'next']]);
  });

  it('ignores an old identity response even with an active message', async () => {
    const controller = makeController();
    const id = nextRequestId('response-test-old-owner');
    await rpc(controller, { id, type: 'get_messages' });
    controller.sessionId = 'replacement';
    await startReply(controller);
    const before = rows(controller);
    await handleResponse(controller, {
      id,
      command: 'get_messages',
      success: true,
      data: { messages: [user('old identity')] },
    });
    expect(rows(controller)).toEqual(before);
  });
});
