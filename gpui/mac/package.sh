#!/bin/bash
set -eEuo pipefail

# Keep tool failures content-free, including paths in codesign diagnostics.
exec 3>&2
stage=preflight
trap 'printf "GPUI packaging failed: %s\n" "$stage" >&3' ERR

package() {
  [ "$#" -eq 1 ]
  local destination="$1"
  case "$destination" in
    /*/Tau\ GPUI.app) ;;
    *) return 1 ;;
  esac
  [ ! -e "$destination" ] && [ ! -L "$destination" ]
  [ "$(/usr/bin/uname -s)" = Darwin ]
  [ "$(/usr/bin/uname -m)" = arm64 ]
  local os_version
  os_version=$(/usr/bin/sw_vers -productVersion)
  [ "${os_version%%.*}" -ge 15 ]

  local repository native bun link
  repository=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)
  native="$repository/gpui/target/release/tau-gpui-spike"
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
  [ -f "$native" ] && [ -x "$native" ]
  [ -f "$bun" ] && [ -x "$bun" ]
  [ "$(/usr/bin/lipo -archs "$native")" = arm64 ]
  [ "$(/usr/bin/lipo -archs "$bun")" = arm64 ]
  stage=architectures
  # A newer deployment target would contradict the bundle's macOS 15.0 floor.
  local executable minimum
  for executable in "$native" "$bun"; do
    minimum=$(/usr/bin/otool -l "$executable" | /usr/bin/awk '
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
  [ "$(/usr/bin/env -i "$bun" --no-env-file --version)" = 1.3.14 ]

  stage=bundle
  # mkdir is exclusive: neither an existing bundle nor a dangling link is replaced.
  /bin/mkdir "$destination"
  local contents resources bundled_bun
  contents="$destination/Contents"
  resources="$contents/Resources"
  bundled_bun="$contents/MacOS/bun"
  /bin/mkdir "$contents" "$contents/MacOS" "$resources"
  /usr/bin/env -i PATH=/usr/bin:/bin "$bun" --no-env-file \
    "$repository/gpui/mac/bundle.ts" "$resources"
  /usr/bin/ditto "$native" "$contents/MacOS/TauGPUI"
  # Do not re-sign Bun: its existing JIT entitlements and signature are required.
  /usr/bin/ditto --rsrc --extattr "$bun" "$bundled_bun"
  /usr/bin/cmp -s "$bun" "$bundled_bun"
  /bin/cp "$repository/gpui/mac/Info.plist" "$contents/Info.plist"
  /bin/cp "$repository/src-tauri/icons/icon.icns" "$resources/icon.icns"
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
  /bin/cp "$modules/vue/LICENSE" "$resources/Notices/Vue-LICENSE"
  /usr/bin/plutil -lint "$contents/Info.plist"

  stage=signing
  # No --deep while signing: only the outer bundle/main executable is re-signed.
  /usr/bin/codesign --force --sign - --timestamp=none "$destination"
  /usr/bin/codesign --verify --strict "$contents/MacOS/TauGPUI"
  /usr/bin/codesign --verify --strict "$bundled_bun"
  /usr/bin/codesign --verify --deep --strict "$destination"
  /usr/bin/cmp -s "$bun" "$bundled_bun"
  [ "$(/usr/bin/env -i "$bundled_bun" --no-env-file --version)" = 1.3.14 ]
  stage=formatter
  /usr/bin/env -i PATH=/usr/bin:/bin "$bundled_bun" --no-env-file \
    "$repository/gpui/mac/bundle-check.ts" "$resources"
}

package "$@" >/dev/null 2>&1
printf '%s\n' 'GPUI package ready'
