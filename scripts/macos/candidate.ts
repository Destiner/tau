import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';

import notarize from './notary.ts';

const production = process.argv[2] === 'sign';
const env = process.env;
const bundleId = 'com.destiner.tau';
const bunDigest =
  'e0c90ec15d33363e6b70713d56bc3b2c7585c17f40a0fe0f8fd9305901d4e233';
const helper = join(env.RUNNER_TEMP ?? '', 'tau-keychain');
const parent = join(
  homedir(),
  'Library/Keychains',
  `tau-ci-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`,
);
const owned = join(parent, 'owned');
const input = resolve('gpui/target/bundle/Tau.app');
const output = resolve('gpui/target/candidate');
const codesign = '/usr/bin/codesign';
let stage = 'preflight';

function requireCheck(ok: unknown): asserts ok {
  if (!ok) throw new Error('Candidate check failed');
}

function run(tool: string, args: string[], stdin?: string): string {
  const result = spawnSync(tool, args, {
    input: stdin,
    encoding: 'utf8',
    timeout: 180_000,
    env: {
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      HOME: homedir(),
      TMPDIR: env.TMPDIR,
    },
  });
  if (result.status !== 0) {
    const action =
      tool === helper ||
      tool === codesign ||
      tool === '/usr/bin/hdiutil' ||
      tool === '/usr/bin/xcrun'
        ? args[0]
        : '';
    console.error(
      `${basename(tool)} ${action} failed (exit ${result.status ?? 'unknown'})`,
    );
    throw new Error('Candidate command failed');
  }
  return result.stdout.trim();
}

function hash(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function inspect(app: string, version: string, stapled: boolean): string[] {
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
  const allowed = new Set([
    'Contents',
    'Contents/MacOS',
    'Contents/Resources',
    'Contents/Resources/Notices',
    'Contents/_CodeSignature',
    ...expected.map((name) => `Contents/${name}`),
  ]);
  stage = 'bundle inventory';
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
  stage = 'Info.plist verification';
  const plist = join(contents, 'Info.plist');
  requireCheck(hash(plist) === hash('gpui/mac/Info.plist'));
  for (const key of ['CFBundleShortVersionString', 'CFBundleVersion'])
    requireCheck(
      run('/usr/bin/plutil', ['-extract', key, 'raw', plist]) === version,
    );
  stage = 'pinned Bun verification';
  requireCheck(hash(join(contents, 'MacOS/bun')) === bunDigest);
  for (const name of ['bun', 'tau']) {
    stage = `${name} architecture and library verification`;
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
  stage = 'bundle signature verification';
  run(codesign, ['--verify', '--deep', '--strict', app]);
  return expected.map((name) => hash(join(contents, name)));
}

function synthetic(dir: string): { certificate: string; password: string } {
  const password = randomBytes(32).toString('hex');
  const key = join(dir, 'test.pem');
  const cert = join(dir, 'test.crt');
  const config = join(dir, 'test.cnf');
  const p12 = join(dir, 'test.p12');
  writeFileSync(
    config,
    '[req]\ndistinguished_name=subject\nx509_extensions=signing\n[subject]\n[signing]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=codeSigning\n',
  );
  run(
    '/usr/bin/openssl',
    [
      'req',
      '-new',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-sha256',
      '-days',
      '1',
      '-subj',
      '/CN=Tau Synthetic Smoke/OU=SYNTHETIC1',
      '-config',
      config,
      '-keyout',
      key,
      '-out',
      cert,
      '-passout',
      'stdin',
    ],
    `${password}\n`,
  );
  run(
    '/usr/bin/openssl',
    [
      'pkcs12',
      '-export',
      '-inkey',
      key,
      '-in',
      cert,
      '-out',
      p12,
      '-passin',
      'stdin',
      '-passout',
      'stdin',
    ],
    `${password}\n${password}\n`,
  );
  return { certificate: readFileSync(p12).toString('base64'), password };
}

function cleanup(): void {
  if (existsSync(owned)) run(helper, ['remove', owned]);
  if (existsSync(parent)) rmdirSync(parent);
}

async function staple(path: string, submission: string): Promise<string> {
  const id = await notarize(submission);
  stage = `stapling ${basename(path)}`;
  for (let attempt = 1; ; attempt++) {
    try {
      run('/usr/bin/xcrun', ['stapler', 'staple', path]);
      break;
    } catch (error) {
      if (attempt === 3) throw error;
      run('/bin/sleep', ['15']);
    }
  }
  run('/usr/bin/xcrun', ['stapler', 'validate', path]);
  run('/usr/sbin/spctl', [
    '--assess',
    '--type',
    ...(path.endsWith('.app')
      ? ['execute']
      : ['open', '--context', 'context:primary-signature']),
    path,
  ]);
  return id;
}

async function candidate(work: string, version: string): Promise<void> {
  const payload = join(work, 'volume');
  mkdirSync(payload);
  const app = join(payload, 'Tau.app');
  const dmg = join(work, `tau-${version}-apple-silicon.dmg`);
  stage = 'bundle inspection';
  inspect(input, version, false);
  run('/usr/bin/ditto', [input, app]);
  stage = 'keychain import';
  const credentials = production
    ? {
        certificate: env.APPLE_CERTIFICATE,
        password: env.APPLE_CERTIFICATE_PASSWORD,
      }
    : synthetic(work);
  requireCheck(credentials.certificate && credentials.password);
  mkdirSync(parent, { mode: 0o700 });
  const { identity, teamId, keychain, name } = JSON.parse(
    run(helper, ['create', owned], JSON.stringify(credentials)),
  );
  requireCheck(
    /^[A-F0-9]{40}$/.test(identity) &&
      /^[A-Z0-9]{10}$/.test(teamId) &&
      keychain === join(owned, 'signing.keychain-db'),
  );
  if (production)
    requireCheck(
      name.startsWith('Developer ID Application: ') &&
        name.endsWith(` (${teamId})`),
    );
  else requireCheck(teamId === 'SYNTHETIC1');
  run(helper, ['activate', owned]);
  const sign = (path: string): void => {
    stage = `signing ${basename(path)}`;
    // Bun is already signed with the vendor's hardened runtime and JIT entitlements.
    run(codesign, [
      '--force',
      '--sign',
      identity,
      '--keychain',
      keychain,
      '--identifier',
      bundleId,
      '--options',
      'runtime',
      production ? '--timestamp' : '--timestamp=none',
      path,
    ]);
    const requirement = production
      ? `anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "${teamId}"`
      : `certificate leaf = H"${identity}"`;
    run(codesign, [
      '--verify',
      '--strict',
      '--test-requirement',
      `=${requirement} and identifier "${bundleId}"`,
      path,
    ]);
  };
  sign(app);
  let appReceipt, dmgReceipt;
  if (production) {
    stage = 'app notarization';
    const zip = join(work, 'Tau.zip');
    run('/usr/bin/ditto', ['-c', '-k', '--keepParent', app, zip]);
    appReceipt = await staple(app, zip);
  }
  stage = 'signed app inspection';
  const hashes = inspect(app, version, production);
  symlinkSync('/Applications', join(payload, 'Applications'));
  stage = 'disk image creation';
  run('/usr/bin/hdiutil', [
    'create',
    '-fs',
    'HFS+',
    '-format',
    'UDZO',
    '-volname',
    'Tau',
    '-srcfolder',
    payload,
    dmg,
  ]);
  sign(dmg);
  stage = 'keychain cleanup';
  cleanup();
  if (production) {
    stage = 'DMG notarization';
    dmgReceipt = await staple(dmg, dmg);
  }
  stage = 'disk image verification';
  run(codesign, ['--verify', '--strict', dmg]);
  const mount = join(work, 'mount');
  mkdirSync(mount);
  run('/usr/bin/hdiutil', [
    'attach',
    '-readonly',
    '-nobrowse',
    '-noautoopen',
    '-mountpoint',
    mount,
    dmg,
  ]);
  try {
    requireCheck(
      readdirSync(mount).sort().join(',') === 'Applications,Tau.app',
    );
    requireCheck(readlinkSync(join(mount, 'Applications')) === '/Applications');
    const mounted = inspect(join(mount, 'Tau.app'), version, production);
    stage = 'mounted app byte comparison';
    requireCheck(JSON.stringify(mounted) === JSON.stringify(hashes));
  } finally {
    run('/usr/bin/hdiutil', ['detach', mount]);
    rmdirSync(mount);
  }
  if (production) {
    stage = 'candidate staging';
    mkdirSync(output);
    const receipt = {
      commit: env.GITHUB_SHA,
      version,
      bundleId,
      appReceipt,
      dmgReceipt,
      sha256: hash(dmg),
    };
    writeFileSync(
      join(output, 'receipt.json'),
      JSON.stringify(receipt, null, 2) + '\n',
    );
    renameSync(dmg, join(output, basename(dmg)));
  }
}

async function main(): Promise<void> {
  requireCheck(
    process.platform === 'darwin' &&
      process.arch === 'arm64' &&
      env.RUNNER_ENVIRONMENT === 'github-hosted' &&
      env.GITHUB_ACTIONS === 'true',
  );
  requireCheck(
    [env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT].every(
      (x) => x && /^[1-9]\d*$/.test(x),
    ),
  );
  requireCheck(process.argv.length === 3 && env.RUNNER_TEMP);
  if (process.argv[2] === 'cleanup') return cleanup();
  if (production)
    requireCheck(
      env.GITHUB_EVENT_NAME === 'workflow_dispatch' &&
        env.GITHUB_REF === 'refs/heads/main' &&
        env.GITHUB_SHA === env.SIGN_COMMIT &&
        /^[a-f0-9]{40}$/.test(env.SIGN_COMMIT ?? ''),
    );
  else requireCheck(process.argv[2] === 'rehearse');
  requireCheck(!existsSync(output) && !existsSync(parent));
  const version = run(process.execPath, ['scripts/release-version.mjs']);
  const work = mkdtempSync(join(realpathSync(env.RUNNER_TEMP), 'tau-sign-'));
  try {
    await candidate(work, version);
  } finally {
    cleanup();
    // Never recurse into a mount if attachment or detachment failed.
    if (!existsSync(join(work, 'mount'))) rmSync(work, { recursive: true });
  }
  console.log(
    production
      ? 'Verified signed and notarized GPUI candidate'
      : 'Synthetic signing and DMG rehearsal passed',
  );
}

main().catch(() => {
  console.error(`GPUI candidate failed: ${stage}`);
  process.exitCode = 1;
});
