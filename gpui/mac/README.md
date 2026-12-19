# Tau GPUI for Mac

**Tau.app** is the GPUI desktop build. **Tau GPUI.app** is a separately installable preview. Both use your installed Pi and the same projects, sessions and Tau metadata at normal production paths. **Your work, credentials and settings changes are real.** Pi launches as it does in Tau, including project trust, extensions, credentials, settings writes and SSH. This is not a sandbox or a promise of full parity.

**Never run two copies of Tau at the same time, or open the same Pi session elsewhere.** GPUI checks for both app identities at startup, but cannot prevent another app or terminal from opening a session later.

## Build Tau.app

Requires **Apple Silicon, macOS 15+**, full **Xcode with the Metal toolchain**, [rustup](https://rustup.rs/), your normal installed Pi, and **Bun 1.3.14** on `PATH`. If the pinned Bun isn’t available, the installer fetches it temporarily with npm. The Rust version is selected by the checkout without changing your default toolchain. If Xcode cannot find `metallib`, run `xcodebuild -downloadComponent metalToolchain`. The build requires network access and disk space. Run as your normal user, without `sudo`.

From the repository root:

```sh
bun install --frozen-lockfile
bun run build:macos
```

This creates `gpui/target/bundle/Tau.app` with the production identity `com.destiner.tau` and an ad-hoc signature. It does not install or replace anything. Move the previous build aside before rebuilding. This is not a signed and notarized distribution. Save unsent work and quit the installed app before opening the build.

### Updates

The signed release in `/Applications` or `~/Applications` checks for updates automatically. Click the version in the sidebar to see update status, download progress, or **Check for Updates**. You can also choose **Tau → Check for Updates…**. An accent dot marks a verified update. Click the version and choose **Restart** to install it. Tau saves drafts before installing. If the folder is not writable, install the new DMG manually. Source builds and previews do not update automatically.

## Install a separate preview

```sh
git clone --depth 1 --branch main https://github.com/Destiner/tau.git "$HOME/tau-gpui-build" &&
  bash "$HOME/tau-gpui-build/gpui/mac/install.sh"
```

The [installer](install.sh) builds and verifies an ad-hoc signed app at `~/Applications/Tau GPUI.app`. It does not install a private Pi or require login/setup switches. This is not a Developer ID signed or notarized release; do not disable Gatekeeper.

## Update a preview

1. Finish active work, save important unsent text, and quit Tau GPUI with **⌘Q**. Keep regular Tau closed.
2. In Finder, move **only** `~/Applications/Tau GPUI.app` to a backup folder. The installer refuses to overwrite it. Leave all profiles, tools, and the build checkout in place.
3. From Terminal, update the existing checkout and launch the verified app:

```sh
(
  set -e
  cd "$HOME/tau-gpui-build"
  test "$(git branch --show-current)" = main
  git pull --ff-only
  git rev-parse --short HEAD
  bash gpui/mac/install.sh
  open "$HOME/Applications/Tau GPUI.app"
)
```

Keep the printed revision for feedback. To roll back, quit the new app, move it aside, then return the previous app to `~/Applications`. This rolls back the executable, not changes to projects, sessions, or Pi settings.

## Use

Quit any running copy of Tau, then open the new build or the installed preview. Your existing Tau projects and sessions are available; no separate checkout list or profile selection is needed. In **Settings → Providers**, you can sign in, use an API key, sign out or remove a saved key where supported by Pi. Choose **Open Browser** for browser authorization. Pi manages credentials for the local account, including when viewing an SSH project. MCP sign-in and project trust changes still use Pi or Tau.

Tau reads `~/Library/Application Support/tau/projects.json`. Local session metadata stays in each project’s `.tau.json` under Pi’s sessions directory, alongside the JSONL transcripts. Remote records stay in `projects.json`. No import, export or sync step is involved.

To open a project, use **File → Open Local Project…** (**⌘O**) or **File → Open Remote Project…** (**⌥⌘O**). Use **⌘N** for a new session, **⌘P** to switch sessions, **⌘K** for commands, **⌘,** for Settings and **⌘.** to stop.

## Attachments and previews

Choose **Attach Files** (the **+** button or **⌘⇧C**) or drop files onto the composer. You can also paste images (2 MiB per paste). Attach up to 8 files, 16 MiB each and 32 MiB total. Select an attachment to preview supported text or images. Tau keeps a snapshot of the file, so remove and reattach it to pick up later changes. Sending to an SSH session transfers the files to the remote Pi host.

Select a file link in an assistant reply to preview text or PNG files inside the active local project. Tau does not follow symlinks or load remote project files. Some private or shared-writable paths are unavailable.

Text and attachment recovery data and sidebar width live in `~/Library/Application Support/tau/gpui`. Drafts are not transferred between Vue and GPUI. Save important unsent work before switching apps. After a crash, check history and recovered attachments and text before resending; uncertain work is not automatically replayed.

To return to Tauri, quit the GPUI app first, then open your previous Tau installation. No data conversion or restore is required. Preserve your work and older trial data; removing the app does not require deleting profiles or signing out of Pi.

## Verification

The [Mac workflow](../../.github/workflows/gpui-mac.yml) compiles a test-only probe and uses a disposable `HOME` with Tau's normal metadata layout, genuine Pi with a loopback provider (including attachment transfer, draft recovery and local link preview), a Mac window probe, and Launch Services startup of the installed bundle. Tests must not use real accounts, profiles or external services. Check the workflow for the result at your revision.

See the [parity inventory](../PARITY.md#m6-verification-boundary) for historical evidence and limits. Automated probes do not verify paid providers, physical keyboard/IME, trackpad, accessibility, Retina rendering or long-term stability. For feedback, give the revision, macOS version, action and expected/actual behavior; do not attach credentials, profiles or raw conversations.
