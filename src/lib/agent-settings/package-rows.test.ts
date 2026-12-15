import { describe, expect, it } from 'vitest';

import packageRows from './package-rows';
import type { SettingsPackage } from './types';

const repo = 'git:github.com/example/tools@' + '1a2b'.repeat(10);
const item: SettingsPackage = {
  id: 'repo',
  source: repo,
  name: repo,
  kind: 'git',
  pinned: true,
  installed: true,
  extensions: [
    { id: 'a', name: 'extensions/one/index.ts', enabled: true },
    { id: 'b', name: 'extensions/two.ts', enabled: false },
  ],
};

describe('package rows', () => {
  it('uses resolved resources, including disabled entries, without inventing separate sources', () => {
    const rows = packageRows(item);
    expect(rows.map((r) => r.name)).toEqual(['one', 'two']);
    expect(rows.map((r) => r.extension)).toEqual(item.extensions);
    expect(rows.every((r) => r.item === item)).toBe(true);
    expect(rows[0]?.summary).toBe('example/tools · 1a2b1a2 · Pinned');
    expect(rows[0]?.key).not.toBe(rows[1]?.key);
  });

  it('keeps the package identity on multi-extension npm sources', () => {
    const tool = {
      ...item,
      kind: 'npm',
      name: '@demo/tools',
      source: 'npm:@demo/tools',
      pinned: false,
    } as const;
    expect(packageRows(tool).map((r) => [r.name, r.summary])).toEqual([
      ['one', 'npm:@demo/tools'],
      ['two', 'npm:@demo/tools'],
    ]);
  });

  it('disambiguates duplicate resource names with relative paths', () => {
    const extensions = item.extensions.map((e) => ({
      ...e,
      name: e.id + '/tools/index.ts',
    }));
    expect(packageRows({ ...item, extensions }).map((r) => r.name)).toEqual(
      extensions.map((e) => e.name),
    );
  });

  it('keeps standalone files, local caches, and packages without extensions readable', () => {
    const hash = 'ab'.repeat(32);
    const local: SettingsPackage = {
      ...item,
      name: hash,
      kind: 'local',
      pinned: false,
      source: '~/.pi/agent/packages/aliases/' + hash,
      extensions: [{ id: 'local', name: 'index.ts', enabled: true }],
    };
    expect(packageRows(local)[0]).toMatchObject({
      name: 'aliases',
      summary: 'Local · abababa',
    });
    expect(
      packageRows({
        ...local,
        source: 'global:extensions',
        extensions: [
          { id: 'global', name: 'extensions/example.js', enabled: true },
        ],
      })[0],
    ).toMatchObject({ name: 'example', summary: 'Global' });
    const missing = packageRows({ ...item, extensions: [], installed: false });
    expect(missing).toHaveLength(1);
    expect(missing[0]).toMatchObject({
      name: 'tools',
      summary: 'example/tools · Missing · Pinned',
    });
    expect(missing[0]?.extension).toBeUndefined();
  });
});
