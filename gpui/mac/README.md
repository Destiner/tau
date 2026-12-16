# Tau GPUI for Mac

**Tau GPUI.app** is a separate Apple Silicon app, not a replacement for Tauri Tau. It uses your installed Pi and the same projects, sessions and Tau metadata at normal production paths. **Your work, credentials and settings changes are real.** Pi launches as it does in Tau, including project trust, extensions, credentials, settings writes and SSH. This is not a sandbox or a promise of full parity.

**Never run Tau and Tau GPUI at the same time, or open the same Pi session elsewhere.** GPUI checks for the installed Tau app at startup, but cannot prevent another app or terminal from opening a session later.

## Install

Requires **Apple Silicon, macOS 15+**, full **Xcode with the Metal toolchain**, [rustup](https://rustup.rs/), your normal installed Pi, and **Bun 1.3.14** on `PATH`. If the pinned Bun isn’t available, the installer fetches it temporarily with npm. The Rust version is selected by the checkout without changing your default toolchain. If Xcode cannot find `metallib`, run `xcodebuild -downloadComponent metalToolchain`. The build requires network access and disk space. Run as your normal user, without `sudo`.

```sh
git clone --depth 1 --branch spike/gpui-kit-1 https://github.com/Destiner/tau.git "$HOME/tau-gpui-build" &&
  bash "$HOME/tau-gpui-build/gpui/mac/install.sh"
```

The [installer](install.sh) builds and verifies an ad-hoc signed app at `~/Applications/Tau GPUI.app`. It does not install a private Pi or require login/setup switches. This is not a Developer ID signed or notarized release; do not disable Gatekeeper.

## Update an existing build

1. Finish active work, save important unsent text, and quit Tau GPUI with **⌘Q**. Keep regular Tau closed.
2. In Finder, move **only** `~/Applications/Tau GPUI.app` to a backup folder. The installer refuses to overwrite it. Leave all profiles, tools, and the build checkout in place.
3. From Terminal, update the existing checkout and launch the verified app:

```sh
(
  set -e
  cd "$HOME/tau-gpui-build"
  test "$(git branch --show-current)" = spike/gpui-kit-1
  git pull --ff-only
  git rev-parse --short HEAD
  bash gpui/mac/install.sh
  open "$HOME/Applications/Tau GPUI.app"
)
```

Keep the printed revision for feedback. To roll back, quit the new app, move it aside, then return the previous app to `~/Applications`. This rolls back the executable, not changes to projects, sessions, or Pi settings.

## Use

Quit Tau, then open **Tau GPUI** from `~/Applications`. Your existing Tau projects and sessions are available; no separate checkout list or profile selection is needed. In **Settings → Providers**, you can sign in, use an API key, sign out or remove a saved key where supported by Pi. Choose **Open Browser** for browser authorization. Pi manages credentials for the local account, including when viewing an SSH project. MCP sign-in and project trust changes still use Pi or Tau.

Tau reads `~/Library/Application Support/tau/projects.json`. Local session metadata stays in each project’s `.tau.json` under Pi’s sessions directory, alongside the JSONL transcripts. Remote records stay in `projects.json`. No import, export or sync step is involved.

To open a project, use **File → Open Local Project…** (**⌘O**) or **File → Open Remote Project…** (**⌥⌘O**). Use **⌘N** for a new session, **⌘P** to switch sessions, **⌘K** for commands, **⌘,** for Settings and **⌘.** to stop. Attachments and file previews are not yet enabled in the Mac app. Linux fixture coverage does not establish Mac parity or performance.

Only text recovery and sidebar width live in `~/Library/Application Support/tau/gpui`. Drafts are not transferred between Vue and GPUI. Save important unsent work before switching apps. After a crash, check history and recovered text before resending; uncertain work is not automatically replayed.

To return to Tau, quit Tau GPUI first, then open Tau. No data conversion or restore is required. Preserve your work and older trial data; removing the app does not require deleting profiles or signing out of Pi.

## Verification

The [Mac workflow](../../.github/workflows/gpui-mac.yml) compiles a test-only probe and uses a disposable `HOME` with Tau's normal metadata layout, genuine Pi with a loopback provider, a Mac window probe, and Launch Services startup of the installed bundle. Tests must not use real accounts, profiles or external services. Check the workflow for the result at your revision.

See the [parity inventory](../PARITY.md#m6-verification-boundary) for historical evidence and limits. Automated probes do not verify paid providers, physical keyboard/IME, trackpad, accessibility, Retina rendering or long-term stability. For feedback, give the revision, macOS version, action and expected/actual behavior; do not attach credentials, profiles or raw conversations.
