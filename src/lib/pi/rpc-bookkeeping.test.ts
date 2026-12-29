import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  abandonPendingRpcs,
  discardCommandDispatch,
  finishPendingRpc,
  oldestPendingRpcAgeMs,
  pendingRpcCount,
  registerPendingRpc,
  retainCommandDispatch,
  rpcRequestKey,
  takeCommandDispatch,
  type RpcDispatchSnapshot,
} from './rpc-bookkeeping';

const snapshot: RpcDispatchSnapshot = {
  generation: 1,
  sessionId: 'session-a',
  sessionPath: '/fixture/session-a',
  messagesHydrationSequence: 0,
  streamSequence: 0,
  replacementProbeRequestId: '',
  sessionNameRevision: 0,
  materializationBarrierRequestId: '',
  materializationStateRequestId: '',
  materializationMessagesRequestId: '',
  pendingPrompt: undefined,
  submittedPrompt: undefined,
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});

afterEach(() => {
  for (const runtime of ['runtime-a', 'runtime-b']) {
    for (const generation of [1, 2]) abandonPendingRpcs(runtime, generation);
  }
  vi.useRealTimers();
});

describe('RPC request bookkeeping', () => {
  it('correlates responses once without mixing runtimes or generations', () => {
    const first = rpcRequestKey('runtime-a', 1, 'request');
    const second = rpcRequestKey('runtime-a', 2, 'request');
    const third = rpcRequestKey('runtime-b', 1, 'request');
    const timeout = vi.fn();
    registerPendingRpc(first, snapshot, 'get_state', timeout);
    registerPendingRpc(second, { ...snapshot, generation: 2 }, 'get_messages');
    registerPendingRpc(third, snapshot, 'get_commands');

    vi.advanceTimersByTime(250);
    expect(pendingRpcCount()).toBe(3);
    expect(oldestPendingRpcAgeMs()).toBe(250);
    expect(finishPendingRpc(first)).toEqual({
      matched: true,
      method: 'get_state',
      dispatchSnapshot: snapshot,
    });
    expect(finishPendingRpc(first)).toEqual({ matched: false });
    abandonPendingRpcs('runtime-a', 2);
    expect(pendingRpcCount()).toBe(1);
    expect(finishPendingRpc(third).method).toBe('get_commands');
    vi.runAllTimers();
    expect(timeout).not.toHaveBeenCalled();
    expect(oldestPendingRpcAgeMs()).toBe(0);
  });

  it('replaces duplicate timers and expires only the current request', () => {
    const key = rpcRequestKey('runtime-a', 1, 'request');
    const oldTimeout = vi.fn();
    const currentTimeout = vi.fn();
    registerPendingRpc(key, snapshot, 'get_state', oldTimeout);
    vi.advanceTimersByTime(100);
    registerPendingRpc(key, snapshot, 'get_messages', currentTimeout);
    vi.advanceTimersByTime(10 * 60 * 1000 - 1);
    expect(oldTimeout).not.toHaveBeenCalled();
    expect(currentTimeout).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(currentTimeout).toHaveBeenCalledOnce();
    expect(pendingRpcCount()).toBe(0);
    expect(finishPendingRpc(key)).toEqual({ matched: false });
  });

  it('keeps command correlation past timeout until a reply or runtime release', () => {
    const key = rpcRequestKey('runtime-a', 1, 'command');
    registerPendingRpc(key, snapshot, 'prompt');
    retainCommandDispatch(key);
    vi.runAllTimers();
    expect(pendingRpcCount()).toBe(0);
    expect(takeCommandDispatch(key)).toBe(true);
    expect(takeCommandDispatch(key)).toBe(false);

    retainCommandDispatch(key);
    abandonPendingRpcs('runtime-a', 1);
    expect(takeCommandDispatch(key)).toBe(false);
    retainCommandDispatch(key);
    discardCommandDispatch(key);
    expect(takeCommandDispatch(key)).toBe(false);
  });

  it('retains only the named request during a session replacement', () => {
    const keep = rpcRequestKey('runtime-a', 1, 'keep');
    const discard = rpcRequestKey('runtime-a', 1, 'discard');
    registerPendingRpc(keep, snapshot, 'prompt');
    registerPendingRpc(discard, snapshot, 'get_state');
    retainCommandDispatch(keep);
    retainCommandDispatch(discard);
    abandonPendingRpcs('runtime-a', 1, 'keep');
    expect(pendingRpcCount()).toBe(1);
    expect(takeCommandDispatch(keep)).toBe(true);
    expect(takeCommandDispatch(discard)).toBe(false);
    expect(finishPendingRpc(keep).matched).toBe(true);
    expect(finishPendingRpc(discard).matched).toBe(false);
  });
});
