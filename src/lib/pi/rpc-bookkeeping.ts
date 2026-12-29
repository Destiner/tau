import type { SessionController } from '../../composables/state';

// Each request owns its timeout; runtime/generation keys fence concurrent sessions.
const RPC_REQUEST_TIMEOUT_MS = 10 * 60 * 1000;
interface PendingRpc {
  dispatchSnapshot: RpcDispatchSnapshot;
  method: string;
  timeoutHandle: ReturnType<typeof setTimeout>;
  startedAt: number;
}
const pendingRpcs = new Map<string, PendingRpc>();
// Command execution may outlive its request timeout. Keep only its dispatch
// correlation until Pi replies or the owning runtime is released.
const commandDispatches = new Set<string>();

function retainCommandDispatch(key: string): void {
  commandDispatches.add(key);
}

function takeCommandDispatch(key: string): boolean {
  const matched = commandDispatches.has(key);
  commandDispatches.delete(key);
  return matched;
}

function discardCommandDispatch(key: string): void {
  commandDispatches.delete(key);
}
function rpcRequestKey(
  runtimeId: string,
  generation: number,
  requestId: string,
): string {
  return `${runtimeId}:${generation}:${requestId}`;
}
function registerPendingRpc(
  key: string,
  dispatchSnapshot: RpcDispatchSnapshot,
  method: string,
  onTimeout?: () => void,
): void {
  finishPendingRpc(key);
  const timeoutHandle = setTimeout(() => {
    finishPendingRpc(key);
    onTimeout?.();
  }, RPC_REQUEST_TIMEOUT_MS);
  pendingRpcs.set(key, {
    dispatchSnapshot,
    method,
    timeoutHandle,
    startedAt: Date.now(),
  });
}

function pendingRpcCount(): number {
  return pendingRpcs.size;
}

function oldestPendingRpcAgeMs(): number {
  const now = Date.now();
  let oldest = 0;
  for (const pending of pendingRpcs.values()) {
    const age = now - pending.startedAt;
    if (age > oldest) oldest = age;
  }
  return oldest;
}

interface EndPendingRpcResult {
  matched: boolean;
  dispatchSnapshot?: RpcDispatchSnapshot;
  method?: string;
}
function finishPendingRpc(key: string): EndPendingRpcResult {
  const pending = pendingRpcs.get(key);
  if (!pending) return { matched: false };
  pendingRpcs.delete(key);
  clearTimeout(pending.timeoutHandle);
  return {
    matched: true,
    dispatchSnapshot: pending.dispatchSnapshot,
    method: pending.method,
  };
}
function abandonPendingRpcs(
  runtimeId: string,
  generation: number,
  retainedRequestId?: string,
): void {
  const prefix = `${runtimeId}:${generation}:`;
  for (const key of pendingRpcs.keys()) {
    if (key.startsWith(prefix) && key !== `${prefix}${retainedRequestId}`)
      finishPendingRpc(key);
  }
  for (const key of commandDispatches) {
    if (key.startsWith(prefix) && key !== `${prefix}${retainedRequestId}`)
      commandDispatches.delete(key);
  }
}

interface RpcDispatchSnapshot {
  generation: number;
  sessionId: string;
  sessionPath: string;
  messagesHydrationSequence: number;
  streamSequence: number;
  replacementProbeRequestId: string;
  sessionNameRevision: number;
  materializationBarrierRequestId: string;
  materializationStateRequestId: string;
  materializationMessagesRequestId: string;
  pendingPrompt: SessionController['pendingPrompt'];
  submittedPrompt: SessionController['submittedPrompt'];
}

export {
  rpcRequestKey,
  registerPendingRpc,
  pendingRpcCount,
  oldestPendingRpcAgeMs,
  finishPendingRpc,
  abandonPendingRpcs,
  retainCommandDispatch,
  takeCommandDispatch,
  discardCommandDispatch,
  type RpcDispatchSnapshot,
};
