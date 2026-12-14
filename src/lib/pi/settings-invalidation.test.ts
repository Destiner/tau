import { beforeEach, expect, it, vi } from 'vitest';

beforeEach(() => vi.resetModules());

it('independently fences scope snapshots and resource inheritance with defensive scope copies', async () => {
  const settings = await import('./settings-invalidation');
  expect(settings.savedLocalModelScope()).toBeUndefined();
  const resources = settings.localSettingsResourceRevision();
  const scope = settings.localModelScopeRevision();
  const patterns = ['fixture/*:high', 'unavailable/model'];
  settings.confirmLocalModelScope(patterns);
  patterns.pop();
  settings.savedLocalModelScope()!.push('must-not-persist');
  expect(settings.savedLocalModelScope()).toEqual([
    'fixture/*:high',
    'unavailable/model',
  ]);
  expect(settings.localModelScopeRevision()).not.toBe(scope);
  expect(settings.localSettingsResourceRevision()).toBe(resources);
  const savedRevision = settings.localModelScopeRevision();
  settings.invalidateLocalSettingsResources();
  expect(settings.localSettingsResourceRevision()).not.toBe(resources);
  expect(settings.localModelScopeRevision()).toBe(savedRevision);
  settings.confirmLocalModelScope([]);
  expect(settings.savedLocalModelScope()).toEqual([]);
});
