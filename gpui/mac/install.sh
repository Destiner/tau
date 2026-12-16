#!/bin/bash
# Install the separate bundle only. Never launch Pi or initialize Tau storage.
set -euo pipefail
umask 077
fail() { printf 'Tau GPUI: %s\n' "$1" >&2; exit 1; }
physical() {
  [ -d "$1" ] && [ -O "$1" ] && [ ! -L "$1" ] && [ "$(cd "$1" && pwd -P)" = "$1" ]
}

[ "$#" -eq 0 ] || fail 'Run install.sh without arguments.'
[ "$(/usr/bin/uname -s)" = Darwin ] && [ "$(/usr/bin/uname -m)" = arm64 ] ||
  fail 'Use an Apple Silicon Mac with a native arm64 Terminal.'
version=$(/usr/bin/sw_vers -productVersion)
[ "${version%%.*}" -ge 15 ] || fail 'macOS 15 or later is required.'
[ "$EUID" -ne 0 ] && physical "$HOME" || fail 'Run as your regular user, without sudo.'
app="$HOME/Applications/Tau GPUI.app"
[ ! -e "$app" ] && [ ! -L "$app" ] || fail 'Move the existing Tau GPUI.app aside first. Nothing will be replaced.'

cd "$(dirname "${BASH_SOURCE[0]}")/../.."
unset NODE_OPTIONS NODE_PATH BUN_OPTIONS RUSTUP_TOOLCHAIN CARGO_BUILD_TARGET CARGO_TARGET_DIR
export PATH="$HOME/.cargo/bin:/opt/homebrew/opt/rustup/bin:$PATH" MACOSX_DEPLOYMENT_TARGET=15.0
command -v rustup >/dev/null && command -v cargo >/dev/null || fail 'Install Rust with rustup first.'
/usr/bin/xcodebuild -version >/dev/null || fail 'Select full Xcode first.'
/usr/bin/xcrun --find metal >/dev/null && /usr/bin/xcrun --find metallib >/dev/null ||
  fail 'Install the Metal Toolchain: xcodebuild -downloadComponent metalToolchain'

stage=$(/usr/bin/mktemp -d "${TMPDIR:-/tmp}/tau-gpui-build.XXXXXXXX")
trap '/bin/rm -rf -- "$stage"' EXIT
if [ "$(bun --no-env-file --version 2>/dev/null || true)" != 1.3.14 ]; then
  command -v npm >/dev/null || fail 'Install arm64 Bun 1.3.14 or provide npm for a temporary Bun download.'
  (cd "$stage" && /usr/bin/env -i HOME="$stage" PATH="$PATH" npm install \
    --ignore-scripts --no-audit --no-fund --no-save @oven/bun-darwin-aarch64@1.3.14)
  export PATH="$stage/node_modules/@oven/bun-darwin-aarch64/bin:$PATH"
fi

/usr/bin/env -i HOME="$stage" PATH="$PATH" bun --no-env-file install --frozen-lockfile
printf '%s\n' 'Building Tau GPUI. The first release build can take several minutes…'
(cd gpui && cargo build --locked --release --features app --target-dir target)
bash gpui/mac/package.sh "$stage/Tau GPUI.app"

/bin/mkdir -p "$HOME/Applications"
physical "$HOME/Applications" || fail 'Use a physical, user-owned Applications folder.'
# Exclusive mkdir prevents merging into an existing app, even after a long build.
/bin/mkdir "$app"
/usr/bin/ditto "$stage/Tau GPUI.app" "$app"
/usr/bin/codesign --verify --deep --strict "$app"
printf '%s\n' 'Installed ~/Applications/Tau GPUI.app. Quit Tau before opening Tau GPUI; they share the same data.'
