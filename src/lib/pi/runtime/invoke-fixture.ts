// Test-only native transport fixture shared by the runtime suites.
// oxlint-disable-next-line import-policy/no-extraneous-dependencies
import { vi } from 'vitest';

import type { invoke } from '../../native-transport';

// Keep RPC dispatch assertions separate from native service command assertions.
const rpcInvoke = vi.fn<typeof invoke>(async () => undefined as never);
const commandInvoke = vi.fn<typeof invoke>(async () => undefined as never);
const nativeTransportFixture = {
  invoke: (command: string, args?: Record<string, unknown>): Promise<unknown> =>
    (command === 'send_pi' ? rpcInvoke : commandInvoke)(command, args),
};

export { rpcInvoke, commandInvoke, nativeTransportFixture };
