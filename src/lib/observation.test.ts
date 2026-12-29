import { ref } from '@vue/reactivity';
import { describe, expect, it } from 'vitest';

import { afterChanges, watch, watchEffect } from './observation';

describe('headless controller observation', () => {
  it('publishes only the final value of a batch, including dependent writes', async () => {
    const draft = ref('initial');
    const saved = ref('');
    const snapshots: string[] = [];
    const stop = watch(
      draft,
      (value) => {
        saved.value = value;
      },
      { immediate: true },
    );
    const stopEffect = watchEffect(() => {
      snapshots.push(saved.value);
    });
    draft.value = 'intermediate';
    draft.value = 'final';
    expect(snapshots).toEqual(['initial']);
    await afterChanges();
    expect(snapshots).toEqual(['initial', 'final']);
    draft.value = 'discarded';
    stop();
    await afterChanges();
    expect(saved.value).toBe('final');
    stopEffect();
  });

  it('invalidates work synchronously even if the owner switches back in one turn', () => {
    const owner = ref('a');
    const stale: string[] = [];
    const stop = watch(
      owner,
      (value, _, onCleanup) => {
        onCleanup(() => {
          stale.push(value);
        });
      },
      { immediate: true, flush: 'sync' },
    );
    owner.value = 'b';
    owner.value = 'a';
    expect(stale).toEqual(['a', 'b']);
    stop();
    expect(stale).toEqual(['a', 'b', 'a']);
  });
});
