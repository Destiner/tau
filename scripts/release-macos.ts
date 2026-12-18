#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  rmdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { hash, inspect } from './macos/bundle.ts';
import {
  createArchive,
  productionKey,
  verifyArchive,
} from './macos/updates.ts';
import {
  releaseArtifactNames,
  validateReleaseAssets,
} from './updater-release.ts';

function run(tool: string, ...args: string[]): string {
  return execFileSync(tool, args, {
    encoding: 'utf8',
    timeout: 180_000,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: process.env.HOME },
  }).trim();
}

function verifyApple(path: string, app: boolean): void {
  run(
    '/usr/bin/codesign',
    '--verify',
    '--strict',
    '--test-requirement',
    '=anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and identifier "com.destiner.tau"',
    path,
  );
  run('/usr/bin/xcrun', 'stapler', 'validate', path);
  run(
    '/usr/sbin/spctl',
    '--assess',
    '--type',
    ...(app ? ['execute'] : ['open', '--context', 'context:primary-signature']),
    path,
  );
}

function processAssets(
  directory: string,
  version: string,
  create: boolean,
): void {
  const names = releaseArtifactNames(version);
  const dmg = join(directory, names.dmg);
  const key = productionKey();
  if (create) {
    const source = resolve('gpui/target/candidate');
    const receipt = JSON.parse(
      readFileSync(join(source, 'receipt.json'), 'utf8'),
    );
    if (
      !process.env.GITHUB_SHA ||
      receipt.commit !== process.env.GITHUB_SHA ||
      receipt.version !== version ||
      receipt.bundleId !== 'com.destiner.tau' ||
      !receipt.appReceipt ||
      !receipt.dmgReceipt ||
      receipt.appReceipt === receipt.dmgReceipt
    )
      throw new Error('Wrong GPUI candidate provenance');
    copyFileSync(join(source, names.dmg), dmg);
    if (hash(dmg) !== receipt.sha256)
      throw new Error('Signed candidate digest mismatch');
  }
  verifyApple(dmg, false);
  const mount = mkdtempSync(join(tmpdir(), 'tau-release-'));
  run(
    '/usr/bin/hdiutil',
    'attach',
    '-quiet',
    '-readonly',
    '-nobrowse',
    '-noautoopen',
    '-mountpoint',
    mount,
    dmg,
  );
  try {
    if (
      readdirSync(mount).sort().join(',') !== 'Applications,Tau.app' ||
      readlinkSync(join(mount, 'Applications')) !== '/Applications'
    )
      throw new Error('Invalid drag-install layout');
    const app = join(mount, 'Tau.app');
    const hashes = inspect(app, version, true, key);
    verifyApple(app, true);
    if (create)
      createArchive(
        directory,
        mount,
        version,
        process.env.TAURI_SIGNING_PRIVATE_KEY ?? '',
        process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? '',
      );
    validateReleaseAssets(directory, version);
    for (const name of Object.values(names)) {
      const info = lstatSync(join(directory, name));
      if (!info.isFile() || !info.size)
        throw new Error('Missing or invalid release asset');
    }
    verifyArchive(directory, version, key, hashes, true);
  } finally {
    run('/usr/bin/hdiutil', 'detach', '-quiet', mount);
    rmdirSync(mount);
  }
  for (const name of Object.values(names))
    console.log(`${hash(join(directory, name))}  ${name}`);
}

function main(): void {
  if (process.platform !== 'darwin' || process.arch !== 'arm64')
    throw new Error('Apple Silicon macOS required');
  const version = run(process.execPath, 'scripts/release-version.mjs');
  const root = resolve('gpui/target/release-assets');
  const destination = join(root, version);
  if (process.argv[2] === '--verify-only' && process.argv.length <= 4) {
    processAssets(resolve(process.argv[3] ?? destination), version, false);
    return;
  }
  if (
    process.argv.length !== 2 ||
    process.env.GITHUB_REF !== 'refs/heads/main' ||
    process.env.GITHUB_EVENT_NAME !== 'workflow_dispatch'
  )
    throw new Error('Use the protected Release workflow');
  if (existsSync(destination)) throw new Error('Release assets already exist');
  mkdirSync(root, { recursive: true });
  const stage = mkdtempSync(join(root, `.${version}-`));
  try {
    processAssets(stage, version, true);
    renameSync(stage, destination);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

main();
