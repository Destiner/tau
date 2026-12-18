import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const bunDigest =
  'e0c90ec15d33363e6b70713d56bc3b2c7585c17f40a0fe0f8fd9305901d4e233';

function requireCheck(ok: unknown): asserts ok {
  if (!ok) throw new Error('Invalid GPUI release bundle');
}

function run(tool: string, args: string[]): string {
  return execFileSync(tool, args, {
    encoding: 'utf8',
    timeout: 180_000,
    env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function hash(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function inspect(
  app: string,
  version: string,
  stapled: boolean,
  publicKey?: string,
): string[] {
  const expected = [
    'Info.plist',
    'MacOS/tau',
    'MacOS/bun',
    '_CodeSignature/CodeResources',
    'Resources/host.js',
    'Resources/render-worker.js',
    'Resources/icon.icns',
    ...[
      'LICENSE',
      'Inter-OFL.txt',
      'Product-icons-LICENSE',
      'Highlights-LICENSE.md',
      'Highlights-NOTICE.md',
      'Marked-LICENSE',
      'Pele-LICENSE',
      'Vue-LICENSE',
    ].map((name) => `Resources/Notices/${name}`),
  ];
  if (stapled) expected.push('CodeResources');
  if (publicKey) {
    expected.push('Resources/updater.pub');
    requireCheck(
      readFileSync(join(app, 'Contents/Resources/updater.pub'), 'utf8') ===
        publicKey,
    );
  }
  const allowed = new Set([
    'Contents',
    'Contents/MacOS',
    'Contents/Resources',
    'Contents/Resources/Notices',
    'Contents/_CodeSignature',
    ...expected.map((name) => `Contents/${name}`),
  ]);

  requireCheck(lstatSync(app).isDirectory());
  const actual = readdirSync(app, { recursive: true, encoding: 'utf8' });
  requireCheck(actual.length === allowed.size);
  for (const name of actual) {
    requireCheck(allowed.has(name));
    const info = lstatSync(join(app, name));
    if (expected.includes(name.slice('Contents/'.length))) {
      requireCheck(info.isFile() && info.size > 0 && info.nlink === 1);
      requireCheck(
        Boolean(info.mode & 0o111) === name.startsWith('Contents/MacOS/'),
      );
    } else requireCheck(info.isDirectory());
  }
  const contents = join(app, 'Contents');

  const plist = join(contents, 'Info.plist');
  requireCheck(hash(plist) === hash('gpui/mac/Info.plist'));
  for (const key of ['CFBundleShortVersionString', 'CFBundleVersion'])
    requireCheck(
      run('/usr/bin/plutil', ['-extract', key, 'raw', plist]) === version,
    );

  requireCheck(hash(join(contents, 'MacOS/bun')) === bunDigest);
  for (const name of ['bun', 'tau']) {
    const binary = join(contents, 'MacOS', name);
    requireCheck(run('/usr/bin/lipo', ['-archs', binary]) === 'arm64');
    const libraries = run('/usr/bin/otool', ['-L', binary])
      .split('\n')
      .slice(1);
    requireCheck(
      libraries.length &&
        libraries.every((line) =>
          /^\s+\/(System\/Library|usr\/lib)\//.test(line),
        ),
    );
  }

  run('/usr/bin/codesign', ['--verify', '--deep', '--strict', app]);
  return expected.map((name) => hash(join(contents, name)));
}

export { hash, inspect };
