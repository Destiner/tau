import type { ModelOption } from './pi/model-scope';

const providerLabels: Record<string, string> = {
  'amazon-bedrock': 'Amazon Bedrock',
  'github-copilot': 'GitHub Copilot',
  'google-vertex': 'Google Vertex',
  openai: 'OpenAI',
  'openai-codex': 'OpenAI Codex',
  opencode: 'OpenCode',
  'opencode-go': 'OpenCode Go',
  openrouter: 'OpenRouter',
  'pi-claude': 'Pi Claude',
  xai: 'xAI',
};

function providerLabel(provider: string): string {
  if (Object.hasOwn(providerLabels, provider)) return providerLabels[provider]!;
  return provider
    .replaceAll('-', ' ')
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

interface ModelProviderGroup {
  id: string;
  label: string;
  models: ModelOption[];
}

export default function groupModelsByProvider(
  models: readonly ModelOption[],
): ModelProviderGroup[] {
  const groups = new Map<string, ModelProviderGroup>();
  for (const model of models) {
    let group = groups.get(model.provider);
    if (!group) {
      group = {
        id: model.provider,
        label: providerLabel(model.provider),
        models: [],
      };
      groups.set(model.provider, group);
    }
    group.models.push(model);
  }
  return [...groups.values()];
}

export { providerLabel };
