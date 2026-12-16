#!/bin/bash
# Never replace an app, a Pi installation or a user profile.
set -euo pipefail
umask 077

fail() { printf 'Tau GPUI: %s\n' "$1" >&2; exit 1; }
absent() { [ ! -e "$1" ] && [ ! -L "$1" ]; }
require_fresh() {
  if [ "$app_only" = 1 ]; then
    absent "$app" || fail 'Existing app. Nothing will be replaced. See gpui/mac/README.md.'
    for dir in "$tools" "$profile"; do
      [ -d "$dir" ] && [ -O "$dir" ] && [ ! -L "$dir" ] && [ "$(cd "$dir" && pwd -P)" = "$dir" ] ||
        fail 'Missing or unsafe trial installation.'
    done
    [ -f "$profile/runtime.json" ] && [ ! -L "$profile/runtime.json" ] && [ -f "$tools/$cli" ] ||
      fail 'Missing trial setup or tools.'
  else
    absent "$app" && absent "$tools" && absent "$profile" ||
      fail 'Existing app, tools or profile. Nothing will be replaced. See gpui/mac/README.md.'
  fi
}

app_only=0
if [ "$#" -eq 1 ] && [ "$1" = --app-only ]; then app_only=1; shift; fi
[ "$#" -eq 0 ] && [ "$(/usr/bin/uname -s)" = Darwin ] && [ "$(/usr/bin/uname -m)" = arm64 ] ||
  fail 'Run install.sh [--app-only] on an Apple Silicon Mac.'
version=$(/usr/bin/sw_vers -productVersion)
[ "${version%%.*}" -ge 15 ] || fail 'macOS 15 or later required.'
[ "$EUID" -ne 0 ] || fail 'Run as your regular user, not with sudo.'
repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)
cd "$repo"
unset NODE_OPTIONS NODE_PATH BUN_OPTIONS RUSTUP_TOOLCHAIN CARGO_BUILD_TARGET CARGO_TARGET_DIR
node=$(command -v node) && npm=$(command -v npm) || fail 'Install Node 24 or later with npm.'
case "$node" in /*) ;; *) fail 'Node must be an executable on PATH.' ;; esac
case "$npm" in /*) ;; *) fail 'npm must be an executable on PATH.' ;; esac
/usr/bin/env -i "$node" -e 'process.exit(process.arch === "arm64" && Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' ||
  fail 'Use native arm64 Node 24 or later.'
home=$(/usr/bin/env -i "$node" -p 'require("node:os").homedir()')
[ "$home" = "$HOME" ] && [ -d "$home" ] && [ -O "$home" ] && [ "$(cd "$home" && pwd -P)" = "$home" ] ||
  fail 'Use the normal, physical macOS home folder.'
support="$home/Library/Application Support"
app="$home/Applications/Tau GPUI.app"
profile="$support/Tau GPUI"
tools="$support/Tau GPUI Tools"
cli=node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js
require_fresh
command -v rustup >/dev/null && command -v cargo >/dev/null || fail 'Install Rust with rustup first.'
/usr/bin/xcodebuild -version >/dev/null && /usr/bin/xcrun --find metal >/dev/null && /usr/bin/xcrun --find metallib >/dev/null ||
  fail 'Select full Xcode with the Metal toolchain, not just Command Line Tools.'
for parent in "$home/Library" "$support" "$home/Applications"; do
  if absent "$parent"; then /bin/mkdir "$parent"; fi
  [ -d "$parent" ] && [ -O "$parent" ] && [ ! -L "$parent" ] && [ "$(cd "$parent" && pwd -P)" = "$parent" ] ||
    fail 'Unsafe application or support directory.'
done

stage=$(/usr/bin/mktemp -d "${TMPDIR:-/tmp}/tau-gpui-build.XXXXXXXX")
trap '/bin/rm -rf -- "$stage"' EXIT
printf '%s\n' 'Preparing private Pi 1.10.0 and Bun 1.3.14…'
(
  cd "$stage"
  /usr/bin/env -i HOME="$stage" PATH="$(dirname "$node"):/usr/bin:/bin" \
    "$npm" install --prefix "$stage/tools" --ignore-scripts --no-audit --no-fund --no-save \
    @earendil-works/pi-coding-agent@1.10.0 @oven/bun-darwin-aarch64@1.3.14
)
modules="$stage/tools/node_modules"
bin="$modules/@oven/bun-darwin-aarch64/bin"
[ -x "$bin/bun" ] && [ -f "$stage/tools/$cli" ] || fail 'Incomplete npm installation.'
export PATH="$bin:$PATH" MACOSX_DEPLOYMENT_TARGET=15.0
/usr/bin/env -i HOME="$stage" PATH="$PATH" "$bin/bun" --no-env-file install --frozen-lockfile
printf '%s\n' 'Building Tau GPUI. The first release build can take several minutes…'
(cd gpui && cargo build --locked --release --features candidate --target-dir target)
bash gpui/mac/package.sh "$stage/Tau GPUI.app"
"$bin/bun" --no-env-file gpui/mac/smoke.ts "$stage/Tau GPUI.app" "$stage/tools/$cli"
"$bin/bun" --no-env-file gpui/mac/smoke.ts "$stage/Tau GPUI.app" "$stage/tools/$cli" --shared

# Claim each destination with mkdir; ditto or mv alone could merge into another app.
require_fresh
if [ "$app_only" = 0 ]; then
  /bin/mkdir "$tools"
  /usr/bin/ditto "$modules" "$tools/node_modules"
fi
/bin/mkdir "$app"
/usr/bin/ditto "$stage/Tau GPUI.app" "$app"
/usr/bin/codesign --verify --deep --strict "$app"
if [ "$app_only" = 0 ]; then
  absent "$profile" || fail 'Profile appeared during installation. Setup stopped.'
  "$app/Contents/MacOS/TauGPUI" --setup "$node" "$tools/$cli"
fi
printf '%s\n' 'Installed ~/Applications/Tau GPUI.app. Existing Pi is opt-in.' \
  'To reuse your Pi sign-in and enable global MCP servers, run:' \
  '"$HOME/Applications/Tau GPUI.app/Contents/MacOS/TauGPUI" --use-existing-pi' \
  'Shared Pi can refresh credentials and run your configured commands.' \
  'For separate sign-in instead, use --login in private mode.'
