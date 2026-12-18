import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  releaseArtifactNames,
  updaterPublicKeyFingerprint,
  validateUpdaterArchiveListing,
  verifyUpdaterSignature,
  writeUpdateManifest,
} from '../updater-release.ts';

import { inspect } from './bundle.ts';

function productionKey(): string {
  const key = process.env.TAU_UPDATER_PUBLIC_KEY?.trim();
  const pin = readFileSync('scripts/updater-public-key.sha256', 'utf8').trim();
  if (!key || updaterPublicKeyFingerprint(key) !== pin)
    throw new Error('Missing or untrusted updater public key');
  return key;
}

// Only the signer needs the updater secret. Never forward the Apple environment,
// invoke a package manager with credentials, or log signer output.
function signer(args: string[], privateKey?: string, password = ''): void {
  const result = spawnSync(
    process.execPath,
    [resolve('node_modules/@tauri-apps/cli/tauri.js'), 'signer', ...args],
    {
      stdio: 'ignore',
      timeout: 120_000,
      env: {
        PATH: '/usr/bin:/bin',
        HOME: process.env.HOME,
        CI: 'true',
        ...(privateKey
          ? {
              TAURI_SIGNING_PRIVATE_KEY: privateKey,
              TAURI_SIGNING_PRIVATE_KEY_PASSWORD: password,
            }
          : {}),
      },
    },
  );
  if (result.status !== 0) throw new Error('Updater signer failed');
}

function rehearsalKey(work: string): string {
  const path = join(work, 'synthetic.key');
  signer(['generate', '--ci', '-w', path]);
  return readFileSync(`${path}.pub`, 'utf8').trim();
}

function tar(args: string[]): string {
  return execFileSync('/usr/bin/tar', args, {
    encoding: 'utf8',
    env: { COPYFILE_DISABLE: '1', PATH: '/usr/bin:/bin' },
    timeout: 120_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function createArchive(
  directory: string,
  volume: string,
  version: string,
  privateKey: string,
  password: string,
): void {
  if (!privateKey.trim()) throw new Error('Missing updater signing key');
  const archive = join(directory, releaseArtifactNames(version).archive);
  // The installed Tauri updater expects one top-level app, never the DMG link or metadata.
  tar(['-czf', archive, '-C', volume, 'Tau.app']);
  signer(['sign', archive], privateKey, password);
  writeUpdateManifest(directory, version);
}

function verifyArchive(
  directory: string,
  version: string,
  key: string,
  hashes: string[],
  stapled: boolean,
): void {
  const names = releaseArtifactNames(version);
  const archive = join(directory, names.archive);
  verifyUpdaterSignature(
    archive,
    readFileSync(join(directory, names.signature), 'utf8'),
    key,
  );
  const entries = validateUpdaterArchiveListing(
    tar(['-tzf', archive]),
    tar(['-tvzf', archive]),
  );
  if (
    new Set(entries).size !== entries.length ||
    entries.some(
      (entry) =>
        !entry.startsWith('Tau.app/') || entry.split('/').includes('..'),
    )
  )
    throw new Error('Unexpected updater archive layout');
  const temp = mkdtempSync(join(tmpdir(), 'tau-updater-'));
  try {
    tar(['-xzf', archive, '-C', temp]);
    const extracted = inspect(join(temp, 'Tau.app'), version, stapled, key);
    if (JSON.stringify(extracted) !== JSON.stringify(hashes))
      throw new Error('Updater does not contain the exact app from the DMG');
  } finally {
    rmSync(temp, { recursive: true });
  }
}

function rehearseArchive(
  work: string,
  volume: string,
  version: string,
  key: string,
  hashes: string[],
): void {
  const directory = join(process.env.RUNNER_TEMP!, 'tau-update-test');
  mkdirSync(directory);
  writeFileSync(join(directory, 'test.pub'), key);
  createArchive(
    directory,
    volume,
    version,
    readFileSync(join(work, 'synthetic.key'), 'utf8').trim(),
    '',
  );
  verifyArchive(directory, version, key, hashes, false);
}

export {
  createArchive,
  productionKey,
  rehearseArchive,
  rehearsalKey,
  verifyArchive,
};
