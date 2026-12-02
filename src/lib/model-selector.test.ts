import { expect, test } from 'vitest';

import groupModelsByProvider from './model-selector';

test('keeps first-seen provider and model order without merging identical labels or IDs', () => {
  const models = Object.freeze(
    [
      { provider: 'openai', id: 'vendor/shared', name: 'Shared' },
      { provider: 'openai-codex', id: 'vendor/shared', name: 'Shared' },
      { provider: 'team-gateway', id: 'one', name: 'One' },
      { provider: 'openai', id: 'newer', name: 'Newer' },
      { provider: 'team gateway', id: 'two', name: 'Two' },
    ].map((model) => ({ ...model, reasoning: false })),
  );

  expect(groupModelsByProvider(models)).toEqual([
    { id: 'openai', label: 'OpenAI', models: [models[0], models[3]] },
    { id: 'openai-codex', label: 'OpenAI Codex', models: [models[1]] },
    { id: 'team-gateway', label: 'Team Gateway', models: [models[2]] },
    { id: 'team gateway', label: 'Team Gateway', models: [models[4]] },
  ]);
});
