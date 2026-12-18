import { readFileSync } from 'node:fs';

const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
if (
  typeof version !== 'string' ||
  !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)
) {
  throw new Error(
    'Release version must be a stable major.minor.patch version.',
  );
}

function requireVersion(path, actual) {
  if (actual !== version)
    throw new Error(`Release version mismatch in ${path}`);
}

const tauri = 'src-tauri/tauri.conf.json';
requireVersion(tauri, JSON.parse(readFileSync(tauri, 'utf8')).version);
const plist = 'gpui/mac/Info.plist';
const info = readFileSync(plist, 'utf8');
for (const key of ['CFBundleShortVersionString', 'CFBundleVersion']) {
  const expression = new RegExp(
    `<key>${key}</key>\\s*<string>([^<]+)</string>`,
  );
  requireVersion(plist, info.match(expression)?.[1]);
}
for (const [directory, name] of [
  ['src-tauri', 'tau'],
  ['gpui', 'tau-gpui'],
]) {
  const manifest = `${directory}/Cargo.toml`;
  requireVersion(
    manifest,
    readFileSync(manifest, 'utf8').match(/^version = "([^"]+)"$/m)?.[1],
  );
  const lock = `${directory}/Cargo.lock`;
  const contents = readFileSync(lock, 'utf8');
  for (const dependency of new Set([name, 'tau'])) {
    const entry = new RegExp(
      `^name = "${dependency}"\\nversion = "([^"]+)"$`,
      'm',
    );
    requireVersion(lock, contents.match(entry)?.[1]);
  }
}
console.log(version);
