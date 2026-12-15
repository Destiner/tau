import type { SettingsPackage } from './types';

type Extension = SettingsPackage['extensions'][number];

interface PackageRow {
  key: string;
  name: string;
  summary: string;
  item: SettingsPackage;
  extension?: Extension;
}

function extensionName(path: string, fallback: string): string {
  const parts = path.split(/[\\/]/);
  const file = parts.pop()?.replace(/\.[cm]?[jt]sx?$/i, '');
  if (file && file !== 'index') return file;
  const directory = parts.pop();
  return directory && directory !== 'extensions' ? directory : fallback;
}

function sourceInfo(item: SettingsPackage): { name: string; summary: string } {
  if (item.source === 'global:extensions')
    return { name: item.name, summary: 'Global' };
  let name = item.name;
  let origin = item.kind === 'local' ? 'Local' : 'npm';
  let version = item.version;
  if (item.kind === 'npm' && item.extensions.length > 1) {
    origin = `npm:${name}`;
  } else if (item.kind === 'git') {
    const spec = item.source
      .replace(/^git:/, '')
      .replace(/^(?:https?|ssh):\/\//, '');
    const pin = spec.lastIndexOf('@');
    const hasRef = item.pinned && pin > spec.indexOf('/');
    const repo = (hasRef ? spec.slice(0, pin) : spec).replace(/\.git$/, '');
    name = repo.split('/').at(-1) || name;
    origin = repo.replace(/^github\.com\//i, '');
    if (hasRef) version = spec.slice(pin + 1);
  } else if (item.kind === 'local' && /^[a-f0-9]{32,}$/i.test(item.name)) {
    // Content-addressed installs use the containing directory as the readable name.
    name = item.source.split(/[\\/]/).at(-2) || name;
    version = item.name;
  }
  if (version && /^[a-f0-9]{32,}$/i.test(version))
    version = version.slice(0, 7);
  return {
    name,
    summary: [
      origin,
      item.installed ? version : 'Missing',
      item.pinned && 'Pinned',
    ]
      .filter(Boolean)
      .join(' · '),
  };
}

// Rows are presentation only. Pi still updates/removes the source as a unit.
export default function packageRows(item: SettingsPackage): PackageRow[] {
  const { name, summary } = sourceInfo(item);
  if (!item.extensions.length) return [{ key: item.id, item, name, summary }];
  const names = item.extensions.map((extension) =>
    item.extensions.length === 1 &&
    (item.kind === 'npm' || (item.kind === 'local' && name !== item.name))
      ? name
      : extensionName(extension.name, name),
  );
  const unique = new Set(names);
  return item.extensions.map((extension, index) => ({
    key: `${item.id}:${extension.id}`,
    item,
    extension,
    name: unique.size === names.length ? names[index]! : extension.name,
    summary,
  }));
}
