import {
  watch as watchSource,
  type WatchCallback,
  type WatchEffect,
  type WatchSource,
  type WatchStopHandle,
} from '@vue/reactivity';

// The headless controller has no renderer to schedule updates. Coalesce writes
// in one turn so snapshots and draft saves never observe half an action.
const pending = new Set<() => void>();
let flushing: Promise<void> | undefined;

function schedule(job: () => void, initial: boolean): void {
  if (initial) return job();
  pending.add(job);
  flushing ??= Promise.resolve().then(() => {
    try {
      // Jobs can schedule further work in the same turn.
      for (const next of pending) {
        pending.delete(next);
        next();
      }
    } finally {
      pending.clear();
      flushing = undefined;
    }
  });
}

function afterChanges(): Promise<void> {
  return flushing ?? Promise.resolve();
}

function watch<T>(
  source: WatchSource<T>,
  callback: WatchCallback<T, T | undefined>,
  options: { immediate?: boolean; flush?: 'sync' } = {},
): WatchStopHandle {
  return watchSource(source, callback, {
    immediate: options.immediate,
    // Ownership guards must invalidate stale work before the next edit.
    scheduler: options.flush === 'sync' ? undefined : schedule,
  });
}

function watchEffect(effect: WatchEffect): WatchStopHandle {
  return watchSource(effect, null, { scheduler: schedule });
}

export { afterChanges, watch, watchEffect };
