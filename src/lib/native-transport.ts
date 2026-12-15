import { invoke as tauriInvoke, type InvokeArgs } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';

import type { PiBridgeEvent } from './pi/bridge';

interface NativeTransport {
  invoke: <T>(command: string, args?: InvokeArgs) => Promise<T>;
  listen: (handler: (event: PiBridgeEvent) => void) => UnlistenFn;
}

// Each controller host has one native endpoint for its entire lifetime.
let installed: NativeTransport | undefined;

function installNativeTransport(transport: NativeTransport): void {
  if (installed) throw new Error('Native transport already installed');
  installed = transport;
}

function invoke<T>(command: string, args?: InvokeArgs): Promise<T> {
  return installed
    ? installed.invoke<T>(command, args)
    : tauriInvoke<T>(command, args);
}

async function listenPi(
  handler: (event: PiBridgeEvent) => void,
): Promise<UnlistenFn> {
  if (installed) return installed.listen(handler);
  return listen<PiBridgeEvent>('pi-event', ({ payload }) => handler(payload));
}

export type { NativeTransport };
export { installNativeTransport, invoke, listenPi };
