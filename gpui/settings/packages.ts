import packageRows from '../../src/lib/agent-settings/package-rows';
import type { SettingsPackage } from '../../src/lib/agent-settings/types';

type SourceAction = 'package-update' | 'package-remove';

interface PackageRow {
  key: string;
  id: string;
  name: string;
  summary: string;
  source: string;
  extension?: SettingsPackage['extensions'][number];
  count: number;
  standalone: boolean;
  updatable: boolean;
  disabled: boolean;
  feedback: boolean;
}

function standalone(item: SettingsPackage): boolean {
  return item.kind === 'local' && item.source === 'global:extensions';
}

function updatable(item: SettingsPackage): boolean {
  return item.installed && !item.pinned && item.kind !== 'local';
}

function projectPackage(
  item: SettingsPackage,
  query: string,
  disabled: boolean,
  failure?: string,
  pending?: { id: string; enabled: boolean },
): PackageRow[] {
  const rows = packageRows(item);
  const errorRow = rows.find((row) => row.extension?.id === failure) ?? rows[0];
  const term = query.trim().toLowerCase();
  return rows.flatMap((row) => {
    const feedback = failure !== undefined && row === errorRow;
    const search = [
      item.source,
      item.name,
      row.name,
      row.summary,
      row.extension?.name,
    ].join(' ');
    if (!feedback && !search.toLowerCase().includes(term)) return [];
    const extension =
      pending && row.extension?.id === pending.id
        ? { ...row.extension, enabled: pending.enabled }
        : row.extension;
    return [
      {
        key: row.key,
        name: row.name,
        summary: row.summary,
        id: item.id,
        source: item.source,
        extension,
        count: item.extensions.length,
        standalone: standalone(item),
        updatable: updatable(item),
        disabled,
        feedback,
      },
    ];
  });
}

// Search affects only the rows. Pi always changes a whole source.
function sourcePrompt(
  verb: SourceAction,
  items: SettingsPackage[],
): {
  label: string;
  sources: { source: string; extensions: string[] }[];
  warning: string;
} {
  const remove = verb === 'package-remove';
  return {
    label: remove
      ? 'Remove this source?'
      : items.length === 1
        ? 'Update this source?'
        : 'Update these sources?',
    sources: items.map((item) => ({
      source: item.source,
      extensions: item.extensions.length
        ? packageRows(item).map((row) => row.name)
        : [],
    })),
    warning: remove
      ? 'Remove this package and its extensions from configuration? Local source files are never deleted.'
      : 'Updating packages may execute third-party code.',
  };
}

function sameSource(
  before: SettingsPackage,
  current: SettingsPackage,
): boolean {
  return (
    before.id === current.id &&
    before.name === current.name &&
    before.source === current.source &&
    before.extensions.length === current.extensions.length &&
    before.extensions.every(
      (extension, index) =>
        extension.id === current.extensions[index]?.id &&
        extension.name === current.extensions[index]?.name,
    )
  );
}

export {
  type PackageRow,
  type SourceAction,
  projectPackage,
  standalone,
  updatable,
  sourcePrompt,
  sameSource,
};
