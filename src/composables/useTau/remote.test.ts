import { invoke } from '@tauri-apps/api/core';
import { describe, expect, it, vi } from 'vitest';

import { state } from '../state';

import {
  closeRemoteProjectDialog,
  openRemoteProjectDialog,
  submitRemoteConnection,
} from './remote';

vi.mock('../../lib/native-target', () => ({ default: true }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const fingerprint = `SHA256:${'a'.repeat(43)}`;

function beginLookup(): {
  submitting: Promise<void>;
  resolve: (host: { fingerprint: string; trusted: boolean }) => void;
} {
  openRemoteProjectDialog();
  state.remoteConnectionString = 'dev@example -p 2222';
  let resolve!: (host: { fingerprint: string; trusted: boolean }) => void;
  vi.mocked(invoke).mockImplementation((command) => {
    if (command === 'ios_ssh_host') {
      return new Promise((finish) => {
        resolve = finish;
      });
    }
    return Promise.resolve(null);
  });
  return { submitting: submitRemoteConnection(), resolve };
}

describe('iOS SSH host discovery', () => {
  it('does not probe an unknown host on another implicit form submission', async () => {
    vi.mocked(invoke).mockResolvedValue(null);
    const { submitting, resolve } = beginLookup();
    resolve({ fingerprint, trusted: false });
    await submitting;
    expect(state.remoteIosChallenge).toEqual({ kind: 'trust', fingerprint });

    await submitRemoteConnection();
    expect(invoke).not.toHaveBeenCalledWith(
      'probe_remote_project',
      expect.anything(),
    );

    closeRemoteProjectDialog();
    openRemoteProjectDialog();
    expect(state.remoteIosChallenge).toBeUndefined();
    expect(state.remoteConnectionString).toBe('dev@example -p 2222');
    closeRemoteProjectDialog();
  });

  it.each(['edit', 'reopen'])(
    'ignores a late trusted lookup after %s',
    async (change) => {
      vi.mocked(invoke).mockReset().mockResolvedValue(null);
      const { submitting, resolve } = beginLookup();
      if (change === 'edit') {
        state.remoteConnectionString = 'dev@example -p 2223';
      } else {
        state.remoteDialogOpen = false;
        openRemoteProjectDialog();
      }

      resolve({ fingerprint, trusted: true });
      await submitting;
      expect(state.remoteDialogStep).toBe('connection');
      expect(state.remoteIosChallenge).toBeUndefined();
      expect(state.remoteConnectionError).toBe('');
      expect(state.remoteConnecting).toBe(false);
      expect(invoke).not.toHaveBeenCalledWith(
        'probe_remote_project',
        expect.anything(),
      );
      closeRemoteProjectDialog();
    },
  );
});
