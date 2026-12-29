import { reactive, ref, shallowRef, type Ref } from '@vue/reactivity';

import {
  agentSettingsService,
  type SettingsMutation,
  type SettingsService,
} from '../lib/agent-settings/service';
import type {
  SettingsAuthState,
  SettingsError,
  SettingsSnapshot,
} from '../lib/agent-settings/types';

interface SettingsOperation {
  pending: boolean;
  error: string;
  uncertain: boolean;
}
interface SettingsEvents {
  scopeSaved?: (models: string[]) => void;
  resourcesChanged?: () => void;
}
const READ_MS = 20_000;
const WRITE_MS = 120_000;
const AUTH_MS = 180_000;
function bounded<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('deadline')), ms);
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}
function readFailure(error: SettingsError): string {
  if (error.code === 'unavailable')
    return 'Pi is unavailable. Install Pi or set TAU_PI_PATH to its launcher, then try again.';
  if (error.code === 'unsupported')
    return 'This Pi launcher is unsupported. Set TAU_PI_PATH to a supported direct Pi launcher, then try again.';
  if (error.code === 'invalidConfig')
    return 'Pi configuration is invalid. Fix the global Pi configuration, then try again.';
  return 'Settings could not be read. Try again.';
}
function copy(key: string, error: SettingsError): string {
  if (error.code === 'unsupported')
    return 'This change is unsupported by the installed Pi version. Use Pi to manage this setting.';
  if (error.code === 'unavailable' || error.code === 'invalidConfig')
    return readFailure(error);
  if (error.code === 'conflict')
    return 'Settings changed elsewhere. Check the saved state before trying again.';
  if (error.code === 'unconfirmed' || error.code === 'timeout')
    return 'The change could not be verified. Check the saved state before trying again.';
  if (error.code === 'cancelled')
    return 'Sign-in was cancelled. You can try again.';
  if (key === 'models')
    return 'The shortlist could not be saved. Your changes are kept. Try again.';
  if (key.startsWith('package:'))
    return 'The package change failed. Check the saved state before trying again.';
  if (key.startsWith('mcp:')) return 'The server change failed. Try again.';
  return 'The connection could not be changed. Try again.';
}
interface AgentSettingsStore {
  snapshot: Ref<SettingsSnapshot | null>;
  operations: Record<string, SettingsOperation>;
  auth: Ref<{
    key: string;
    operationId: string;
    state: SettingsAuthState;
  } | null>;
  loading: Ref<boolean>;
  error: Ref<string>;
  open(): Promise<void>;
  close(): Promise<void>;
  refresh(): Promise<void>;
  mutate(key: string, request: SettingsMutation): Promise<boolean>;
  replyAuth(promptId: string, value: string): Promise<void>;
  cancelAuth(): Promise<void>;
}
function useAgentSettings(
  events: SettingsEvents = {},
  service: SettingsService = agentSettingsService,
): AgentSettingsStore & { openAuth(promptId: string): Promise<void> } {
  const snapshot = shallowRef<SettingsSnapshot | null>(null);
  const operations = reactive<Record<string, SettingsOperation>>({});
  const auth = shallowRef<{
    key: string;
    operationId: string;
    state: SettingsAuthState;
  } | null>(null);
  const loading = ref(false);
  const error = ref('');
  let owner: string | null = null;
  let teardown: Promise<void> | undefined;
  let generation = 0;
  let readSequence = 0;
  let writes = 0;
  let tail = Promise.resolve();
  let replyPending = false;
  let cancelling: string | null = null;
  let submittedPrompt: string | null = null;
  let reconcileReply = false;
  let pollSequence = 0;
  let reconcileAfter = 0;
  const unconfirmed = new Map<string, SettingsMutation['kind']>();
  const operationRuns = new WeakMap<SettingsOperation, symbol>();
  let authEpoch = 0;
  const valid = (id: string, epoch: number): boolean =>
    owner === id && generation === epoch;
  function op(key: string): SettingsOperation {
    return (
      operations[key] ??
      (operations[key] = { pending: false, error: '', uncertain: false })
    );
  }
  function accept(next: SettingsSnapshot): void {
    snapshot.value = next;
  }
  async function refresh(): Promise<void> {
    if (!owner) return;
    const id = owner,
      epoch = generation,
      sequence = ++readSequence,
      writeVersion = writes;
    loading.value = true;
    error.value = '';
    try {
      const reply = await bounded(
        service.request(id, { kind: 'read' }),
        READ_MS,
      );
      if (
        !valid(id, epoch) ||
        sequence !== readSequence ||
        writeVersion !== writes
      )
        return;
      if (reply.kind === 'error') {
        error.value = readFailure(reply.error);
        return;
      }
      if (reply.kind !== 'snapshot') throw new Error('read');
      accept(reply.snapshot);
      reconcile(reply.snapshot);
    } catch {
      if (valid(id, epoch) && sequence === readSequence)
        error.value = 'Settings could not be read. Try again.';
    } finally {
      if (valid(id, epoch) && sequence === readSequence) loading.value = false;
    }
  }
  function reconcile(next: SettingsSnapshot): void {
    const capabilityFailed = (key: string): boolean =>
      key === 'models'
        ? Boolean(next.errors.scope || next.errors.models)
        : Boolean(
            next.errors[
              key.startsWith('provider:')
                ? 'providers'
                : key.startsWith('mcp:')
                  ? 'mcp'
                  : 'packages'
            ],
          );
    for (const [key, kind] of unconfirmed) {
      if (operations[key]?.pending || capabilityFailed(key)) continue;
      if (kind === 'setModels') {
        events.scopeSaved?.([...next.enabledModels]);
      } else {
        events.resourcesChanged?.();
      }
      unconfirmed.delete(key);
    }
    for (const [key, operation] of Object.entries(operations)) {
      if (!operation.pending && !capabilityFailed(key)) {
        operation.uncertain = false;
        operation.error = '';
      }
    }
  }
  async function open(): Promise<void> {
    if (teardown) await teardown;
    if (owner) return;
    owner = crypto.randomUUID();
    generation++;
    snapshot.value = null;
    await refresh();
  }
  function close(): Promise<void> {
    const id = owner;
    owner = null;
    generation++;
    readSequence++;
    authEpoch++;
    auth.value = null;
    snapshot.value = null;
    loading.value = false;
    error.value = '';
    replyPending = false;
    cancelling = null;
    submittedPrompt = null;
    reconcileReply = false;
    tail = Promise.resolve();
    for (const key of Object.keys(operations)) delete operations[key];
    if (id) {
      teardown = (async (): Promise<void> => {
        try {
          await bounded(service.close(id), READ_MS);
          if (!unconfirmed.size) return;
          // Read only after the old helper has stopped; never replay a mutation.
          const reconciliationId = crypto.randomUUID();
          try {
            const reply = await bounded(
              service.request(reconciliationId, { kind: 'read' }),
              READ_MS,
            );
            if (reply.kind === 'snapshot') reconcile(reply.snapshot);
          } finally {
            await bounded(service.close(reconciliationId), READ_MS);
          }
        } catch {
          // Keep uncertain writes for the next successful Settings read.
        }
      })();
    }
    return teardown ?? Promise.resolve();
  }
  async function mutate(
    key: string,
    request: SettingsMutation,
  ): Promise<boolean> {
    if (
      !owner ||
      !snapshot.value ||
      error.value ||
      cancelling ||
      op(key).pending ||
      op(key).uncertain
    )
      return false;
    const id = owner,
      epoch = generation;
    const operation = op(key);
    const run = Symbol();
    operationRuns.set(operation, run);
    operation.pending = true;
    operation.error = '';
    const previous = tail;
    let release!: () => void;
    tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      if (!valid(id, epoch) || !snapshot.value) return false;
      if (
        cancelling ||
        error.value ||
        Object.values(operations).some((item) => item.uncertain)
      ) {
        operation.error = 'Check the saved state before making another change.';
        return false;
      }
      const current = snapshot.value;
      writes++;
      readSequence++;
      loading.value = false;
      unconfirmed.set(key, request.kind);
      const reply = await bounded(
        service.request(id, {
          ...request,
          targetId: current.targetId,
          revision: current.revision,
        }),
        WRITE_MS,
      );
      if (!valid(id, epoch)) return false;
      let next: SettingsSnapshot;
      if (reply.kind === 'error') {
        operation.uncertain = [
          'conflict',
          'unconfirmed',
          'timeout',
          'cancelled',
        ].includes(reply.error.code);
        operation.error = copy(key, reply.error);
        if (!operation.uncertain) unconfirmed.delete(key);
        return false;
      }
      if (reply.kind === 'auth') {
        const pollEpoch = ++authEpoch;
        submittedPrompt = null;
        reconcileReply = false;
        auth.value = { key, operationId: reply.operationId, state: reply.auth };
        let state = reply.auth;
        const deadline = Date.now() + AUTH_MS;
        while (state.state === 'working' || state.state === 'waiting') {
          if (Date.now() >= deadline) throw new Error('deadline');
          await new Promise((resolve) => setTimeout(resolve, 350));
          if (!valid(id, epoch) || pollEpoch !== authEpoch) return false;
          const pollNumber = ++pollSequence;
          state = await bounded(service.poll(id, reply.operationId), READ_MS);
          if (!valid(id, epoch) || pollEpoch !== authEpoch) return false;
          if (state.state === 'working' || state.state === 'waiting') {
            if (
              (reconcileReply && pollNumber > reconcileAfter) ||
              (state.interaction && state.interaction.id !== submittedPrompt)
            ) {
              submittedPrompt = null;
              reconcileReply = false;
            } else if (submittedPrompt)
              state = { ...state, interaction: undefined };
          }
          auth.value = { key, operationId: reply.operationId, state };
        }
        auth.value = null;
        if (state.state === 'error') {
          operation.error = copy(key, state.error);
          operation.uncertain = [
            'unconfirmed',
            'timeout',
            'conflict',
            'cancelled',
          ].includes(state.error.code);
          if (!operation.uncertain) unconfirmed.delete(key);
          return false;
        }
        if (state.state !== 'done') throw new Error('auth');
        next = state.snapshot;
      } else next = reply.snapshot;
      const modelsConfirmed =
        request.kind !== 'setModels' ||
        (!next.errors.scope &&
          JSON.stringify(next.enabledModels) ===
            JSON.stringify(request.models));
      const mcpConfirmed =
        request.kind !== 'setMcpEnabled' ||
        (!next.errors.mcp &&
          next.servers.some(
            (server) =>
              server.id === request.server &&
              server.enabled === request.enabled,
          ));
      const extensionConfirmed =
        request.kind !== 'setExtension' ||
        (!next.errors.packages &&
          next.packages.some(
            (item) =>
              item.id === request.package &&
              item.extensions.some(
                (extension) =>
                  extension.id === request.extension &&
                  extension.enabled === request.enabled,
              ) &&
              (
                current.packages.find((before) => before.id === item.id)
                  ?.extensions ?? []
              ).every(
                (before) =>
                  before.id === request.extension ||
                  item.extensions.some(
                    (extension) =>
                      extension.id === before.id &&
                      extension.enabled === before.enabled,
                  ),
              ),
          ));
      writes++;
      readSequence++;
      loading.value = false;
      accept(next);
      const capabilityConfirmed =
        !(
          ['providerLogin', 'providerLogout'].includes(request.kind) &&
          next.errors.providers
        ) &&
        !(
          ['mcpLogin', 'mcpLogout'].includes(request.kind) && next.errors.mcp
        ) &&
        !(
          ['updatePackages', 'removePackage'].includes(request.kind) &&
          next.errors.packages
        );
      if (
        !modelsConfirmed ||
        !mcpConfirmed ||
        !extensionConfirmed ||
        !capabilityConfirmed
      ) {
        operation.uncertain = true;
        operation.error = copy(key, { code: 'unconfirmed' });
        unconfirmed.set(key, request.kind);
        return false;
      }
      unconfirmed.delete(key);
      if (request.kind === 'setModels')
        events.scopeSaved?.([...next.enabledModels]);
      if (
        [
          'providerLogin',
          'providerLogout',
          'mcpLogin',
          'mcpLogout',
          'updatePackages',
          'removePackage',
          'setExtension',
        ].includes(request.kind)
      )
        events.resourcesChanged?.();
      return true;
    } catch {
      if (valid(id, epoch)) {
        operation.uncertain = true;
        operation.error = copy(key, { code: 'unconfirmed' });
        unconfirmed.set(key, request.kind);
        const active = auth.value;
        authEpoch++;
        auth.value = null;
        if (active)
          void bounded(service.cancel(id, active.operationId), READ_MS).catch(
            () => {},
          );
      }
      return false;
    } finally {
      if (
        valid(id, epoch) &&
        cancelling !== key &&
        operationRuns.get(operation) === run
      )
        operation.pending = false;
      release();
    }
  }
  async function openAuth(promptId: string): Promise<void> {
    const active = auth.value;
    if (
      !service.openAuth ||
      !owner ||
      !active ||
      replyPending ||
      submittedPrompt === promptId ||
      active.state.state !== 'waiting' ||
      active.state.interaction?.id !== promptId ||
      !active.state.interaction.url
    )
      throw new Error('Sign-in link unavailable');
    await bounded(
      service.openAuth(owner, active.operationId, promptId),
      READ_MS,
    );
  }
  async function replyAuth(promptId: string, value: string): Promise<void> {
    const active = auth.value,
      id = owner;
    if (
      !active ||
      !id ||
      replyPending ||
      submittedPrompt === promptId ||
      !('interaction' in active.state) ||
      active.state.interaction?.id !== promptId
    )
      return;
    replyPending = true;
    submittedPrompt = promptId;
    const epoch = generation;
    const pollEpoch = authEpoch;
    try {
      await bounded(
        service.reply(id, active.operationId, promptId, value),
        READ_MS,
      );
    } catch {
      if (valid(id, epoch) && pollEpoch === authEpoch) {
        reconcileReply = true;
        reconcileAfter = pollSequence;
      }
      throw new Error(
        'Your answer could not be sent. Checking the current sign-in step.',
      );
    } finally {
      if (valid(id, epoch) && pollEpoch === authEpoch) {
        replyPending = false;
        const current = auth.value;
        if (
          current &&
          'interaction' in current.state &&
          current.state.interaction?.id === promptId
        )
          auth.value = {
            ...current,
            state: { ...current.state, interaction: undefined },
          };
      }
    }
  }
  async function cancelAuth(): Promise<void> {
    const active = auth.value,
      id = owner;
    if (!active || !id) return;
    const epoch = generation;
    cancelling = active.key;
    authEpoch++;
    auth.value = null;
    const operation = op(active.key);
    operation.uncertain = true;
    operation.error = 'Checking the saved state after cancellation.';
    try {
      await bounded(service.cancel(id, active.operationId), READ_MS);
    } catch {
      if (valid(id, epoch)) {
        operation.uncertain = true;
        operation.error =
          'Cancellation could not be verified. Check the saved state.';
      }
    } finally {
      if (valid(id, epoch)) {
        cancelling = null;
        operation.pending = false;
        await refresh();
      }
    }
  }
  return {
    snapshot,
    operations,
    auth,
    loading,
    error,
    open,
    close,
    refresh,
    mutate,
    openAuth,
    replyAuth,
    cancelAuth,
  };
}
export { useAgentSettings, type AgentSettingsStore, type SettingsOperation };
