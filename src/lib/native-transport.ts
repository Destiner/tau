import type { PiBridgeEvent } from './pi/bridge';

type InvokeArgs = Record<string, unknown>;
type UnlistenFn = () => void;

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
  if (!installed)
    return Promise.reject(new Error('Native transport not installed'));
  return installed.invoke<T>(command, args);
}

async function listenPi(
  handler: (event: PiBridgeEvent) => void,
): Promise<UnlistenFn> {
  if (!installed) throw new Error('Native transport not installed');
  return installed.listen(handler);
}

export type { InvokeArgs, NativeTransport, UnlistenFn };
export { installNativeTransport, invoke, listenPi };
