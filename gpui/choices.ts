import type useTau from '../src/composables/useTau';
import groupModelsByProvider from '../src/lib/model-selector';

interface ChoicesView {
  modelValue: string;
  effortValue: string;
  models: { value: string; label: string; group: string; searchText: string }[];
  sessions: { project: string; value: string }[];
  projects: { value: string; detail: string }[];
}

export default function choicesView(
  tau: ReturnType<typeof useTau>,
): ChoicesView {
  return {
    modelValue: `${tau.currentModelProvider.value}/${tau.currentModelId.value}`,
    effortValue: tau.currentEffort.value,
    sessions: (tau.state.workspace?.projects ?? []).flatMap((project) =>
      project.collapsed
        ? []
        : tau
            .projectSessions(project)
            .filter((session) => !session.archived)
            .map((session) => ({
              project: project.path,
              value: session.id,
            })),
    ),
    projects: (tau.state.workspace?.projects ?? []).map((project) => ({
      value: project.path,
      detail: project.connectionString ?? project.workingDirectory,
    })),
    models: groupModelsByProvider(tau.models.value).flatMap((group) =>
      group.models.map((model) => ({
        value: `${model.provider}/${model.id}`,
        label: model.name || model.id,
        group: group.label,
        searchText: model.id,
      })),
    ),
  };
}
