#!/bin/bash
set -eEuo pipefail

# Keep tool failures content-free, including paths in codesign diagnostics.
exec 3>&2
stage=preflight
trap 'printf "GPUI packaging failed: %s\n" "$stage" >&3' ERR

package() {
  local repository destination feature executable
  repository=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)
  if [ "$#" -eq 0 ]; then
    destination="$repository/gpui/target/bundle/Tau.app"
    feature=app
    executable=tau
  elif [ "$#" -eq 1 ] && [[ "$1" = /*/Tau\ GPUI.app ]]; then
    destination="$1"
    feature=preview
    executable=TauGPUI
  else
    return 1
  fi
  if [ -e "$destination" ] || [ -L "$destination" ]; then
    printf '%s\n' 'Move the existing app bundle aside before rebuilding.' >&3
    return 1
  fi
  [ "$(/usr/bin/uname -s)" = Darwin ]
  [ "$(/usr/bin/uname -m)" = arm64 ]
  local os_version
  os_version=$(/usr/bin/sw_vers -productVersion)
  [ "${os_version%%.*}" -ge 15 ]

  local native bun link
  native="$repository/gpui/target/release/tau-gpui"
  bun=$(command -v bun)
  case "$bun" in /*) ;; *) return 1 ;; esac
  # ditto must copy the executable, not a package manager's symlink.
  while [ -L "$bun" ]; do
    link=$(/usr/bin/readlink "$bun")
    case "$link" in
      /*) bun="$link" ;;
      *) bun="$(dirname "$bun")/$link" ;;
    esac
  done
  bun="$(cd "$(dirname "$bun")" && pwd -P)/$(basename "$bun")"
  [ -f "$bun" ] && [ -x "$bun" ]
  [ "$(/usr/bin/env -i "$bun" --no-env-file --version)" = 1.3.14 ]
  stage=version
  local version
  version=$(cd "$repository" && "$bun" --no-env-file scripts/release-version.mjs)
  [ "$(/usr/bin/plutil -extract CFBundleShortVersionString raw "$repository/gpui/mac/Info.plist")" = "$version" ]
  [ "$(/usr/bin/plutil -extract CFBundleVersion raw "$repository/gpui/mac/Info.plist")" = "$version" ]

  stage=build
  (cd "$repository/gpui" && MACOSX_DEPLOYMENT_TARGET=15.0 cargo build --locked --release --features "$feature" --target-dir target) >&3 2>&1
  [ -f "$native" ] && [ -x "$native" ]
  [ "$(/usr/bin/lipo -archs "$native")" = arm64 ]
  [ "$(/usr/bin/lipo -archs "$bun")" = arm64 ]
  stage=architectures
  # A newer deployment target would contradict the bundle's macOS 15.0 floor.
  local binary minimum
  for binary in "$native" "$bun"; do
    minimum=$(/usr/bin/otool -l "$binary" | /usr/bin/awk '
      $1 == "minos" || ($1 == "version" && legacy) { print $2; exit }
      $1 == "cmd" { legacy = ($2 == "LC_VERSION_MIN_MACOSX") }
    ')
    [ -n "$minimum" ]
    /usr/bin/awk -v version="$minimum" 'BEGIN {
      split(version, part, ".");
      exit !(part[1] < 15 || (part[1] == 15 && part[2] == 0));
    }'
  done
  stage=bun
  /usr/bin/codesign --verify --strict "$bun"

  stage=bundle
  /bin/mkdir -p "$(dirname "$destination")"
  # mkdir is exclusive: neither an existing bundle nor a dangling link is replaced.
  /bin/mkdir "$destination"
  local contents resources bundled_bun
  contents="$destination/Contents"
  resources="$contents/Resources"
  bundled_bun="$contents/MacOS/bun"
  /bin/mkdir "$contents" "$contents/MacOS" "$resources"
  /usr/bin/env -i PATH=/usr/bin:/bin "$bun" --no-env-file \
    "$repository/gpui/mac/bundle.ts" "$resources"
  /usr/bin/ditto "$native" "$contents/MacOS/$executable"
  # Do not re-sign Bun: its existing JIT entitlements and signature are required.
  /usr/bin/ditto --rsrc --extattr "$bun" "$bundled_bun"
  /usr/bin/cmp -s "$bun" "$bundled_bun"
  /bin/cp "$repository/gpui/mac/Info.plist" "$contents/Info.plist"
  if [ "$feature" = preview ]; then
    /usr/bin/plutil -replace CFBundleDisplayName -string 'Tau GPUI' "$contents/Info.plist"
    /usr/bin/plutil -replace CFBundleName -string 'Tau GPUI' "$contents/Info.plist"
    /usr/bin/plutil -replace CFBundleIdentifier -string com.destiner.tau.gpui "$contents/Info.plist"
    /usr/bin/plutil -replace CFBundleExecutable -string "$executable" "$contents/Info.plist"
  fi
  /bin/cp "$repository/gpui/mac/icon.icns" "$resources/icon.icns"
  /bin/mkdir "$resources/Notices"
  /bin/cp "$repository/LICENSE" "$resources/Notices/LICENSE"
  /bin/cp "$repository/gpui/assets/product-fonts/OFL.txt" "$resources/Notices/Inter-OFL.txt"
  /bin/cp "$repository/gpui/assets/product-icons/LICENSE" "$resources/Notices/Product-icons-LICENSE"
  stage=notices
  local modules="$repository/node_modules"
  /bin/cp "$modules/@pierre/highlights/LICENSE.md" "$resources/Notices/Highlights-LICENSE.md"
  /bin/cp "$modules/@pierre/highlights/NOTICE.md" "$resources/Notices/Highlights-NOTICE.md"
  /bin/cp "$modules/marked/LICENSE" "$resources/Notices/Marked-LICENSE"
  /bin/cp "$modules/pele/LICENSE" "$resources/Notices/Pele-LICENSE"
  /bin/cp "$modules/@vue/reactivity/LICENSE" "$resources/Notices/Vue-LICENSE"
  /usr/bin/plutil -lint "$contents/Info.plist"

  stage=signing
  # No --deep while signing: only the outer bundle/main executable is re-signed.
  /usr/bin/codesign --force --sign - --timestamp=none "$destination"
  /usr/bin/codesign --verify --strict "$contents/MacOS/$executable"
  /usr/bin/codesign --verify --strict "$bundled_bun"
  /usr/bin/codesign --verify --deep --strict "$destination"
  /usr/bin/cmp -s "$bun" "$bundled_bun"
  [ "$(/usr/bin/env -i "$bundled_bun" --no-env-file --version)" = 1.3.14 ]
  stage=formatter
  /usr/bin/env -i PATH=/usr/bin:/bin "$bundled_bun" --no-env-file \
    "$repository/gpui/mac/bundle-check.ts" "$resources"
}

package "$@" >/dev/null 2>&1
if [ "$#" -eq 0 ]; then
  printf '%s\n' 'Built gpui/target/bundle/Tau.app (ad-hoc signed, not for distribution).'
fi
