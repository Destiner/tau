# Tau GPUI · one-day Mac trial

Build **Tau GPUI.app** next to Tau, not over it. This is a local Apple Silicon build of the Rust/GPUI window with the existing TypeScript session controller in bundled Bun and the shared Rust backend. `bun run gpui` starts a different, synthetic preview. Tauri remains the product.

**Already signed in to Pi?** [Use your existing Pi profile](#use-existing-pi) after installing. No second login or credential copy is needed for supported file-backed accounts. The default is still a private profile.

**Use a separate, trusted checkout.** In either mode, Tau GPUI has its own project list, sessions and draft journal. It does not import regular Tau projects, transcripts or drafts. This separation is **not a security sandbox**: normal Pi sessions can use built-in tools, run commands, access the network and change files with your account's permissions. Real requests use your provider and may cost money.

## 1. Build and install once

Use a native arm64 Terminal on **macOS 15+**, full **Xcode** with the Metal toolchain selected, [rustup](https://rustup.rs/) on `PATH`, and native **Node 24+** with npm. You need network access and space for a release build. No global Bun or Pi install, signing identity or `sudo` is needed.

```sh
git clone --depth 1 --branch spike/gpui-kit-1 https://github.com/Destiner/tau.git "$HOME/tau-gpui-build" &&
  bash "$HOME/tau-gpui-build/gpui/mac/install.sh"
```

The [installer](install.sh) uses Rust 1.100.1, locked Cargo dependencies, a frozen Bun lockfile, Bun 1.3.14 and a private npm install of Pi 1.10.0. It builds and verifies an ad-hoc signed app, exercises the bundled controller with a disposable Pi and loopback model, then copies to new destinations and runs `--setup`. It does not download a prebuilt Tau, change the default Rust toolchain or use release credentials. This is **not** a Developer ID signed or notarized release. Don't switch off Gatekeeper.

| Location                                       | Keep for                                                                        |
| ---------------------------------------------- | ------------------------------------------------------------------------------- |
| `~/Applications/Tau GPUI.app`                  | App, Bun, controller and formatter. Bundle ID `com.destiner.tau.gpui`.          |
| `~/Library/Application Support/Tau GPUI Tools` | Separate npm installation. Keep it and the selected Node installation in place. |
| `~/Library/Application Support/Tau GPUI`       | Private profile, including **your trial checkouts and changes**.                |

The installer refuses existing destinations, including symlinks. The build checkout is not required at runtime. Do not use it as your trial project.

### If you already installed the earlier trial

If your app predates `--use-existing-pi` (for example `35b7aba`), quit **Tau GPUI** and **move just the previous Tau GPUI.app** out of `~/Applications` to a safe backup location in Finder. Leave Tau, both trial support folders and all checkouts alone. In the original, unmodified build clone:

```sh
git -C "$HOME/tau-gpui-build" pull --ff-only &&
  bash "$HOME/tau-gpui-build/gpui/mac/install.sh" --app-only
```

This builds a new app at the now-empty location without replacing an app, reinstalling tools or changing the trial profile. To restore the old app, switch to private mode with the **new** executable first, then move the new app aside and put the backup back. Older versions do not understand the shared profile selection.

## 2. Choose a Pi profile

Quit **Tau GPUI** before choosing or changing profiles. Regular Tau can stay open. Your choice persists for launches from Finder.

### Use existing Pi

This is **live access**, not an import. Pi can refresh or create credential records shared with regular Tau and Pi. Configured credential commands and enabled global MCP servers can run programs and contact services automatically, including when reopening a session. Each session starts its own connections, even for servers with hidden tools. Only use a profile you trust.

```sh
"$HOME/Applications/Tau GPUI.app/Contents/MacOS/TauGPUI" --use-existing-pi
```

Skip `--login` and go straight to [opening a project](#3-open-a-project).

- This selects the exported `PI_CODING_AGENT_DIR` from this Terminal, otherwise `~/.pi/agent`. The folder must already exist under your home, be a physical directory owned by you and contain Pi configuration. No directory redirects, linked config files, group/world-writable agent directory or config files, or config files over 1 MiB. Tau GPUI saves the directory reference and identity, **not credentials**. Normal launches ignore inherited profile selectors.
- The pinned Pi 1.10.0 SDK reads provider sign-ins, custom models, your default model, thinking preferences, shortlist, other compatible global settings, and global `mcp.json` and `mcp-auth.json`. It skips CLI startup migrations and ignores shared session locations. Session preferences are in memory; shared Settings are read-only. A saved account does not prove a service is connected. Manage changes and any required reauthentication in your usual Pi, then quit and reopen Tau GPUI.
- Only the Pi runtime gets your normal home. It has a limited PATH including the selected Node directory, Homebrew and system commands, not your shell environment. Global stdio servers and credential commands start relative to a temporary directory, not the checkout, unless a server specifies its own working directory. Use absolute paths. Pi's built-in MCP, codemode and tool-search extensions respect global disable rules. Integrations depending on third-party extensions, shell-only variables, older URL-only MCP credentials or catalogue refresh may not work.
- To stop sharing, quit Tau GPUI and run `"$HOME/Applications/Tau GPUI.app/Contents/MacOS/TauGPUI" --use-private-pi`. This works even if the agent directory has disappeared. It does **not** sign you out of Pi. Both modes use the **same trial sessions and drafts**, so check the active provider before continuing a conversation.

### Use a separate login instead

This is the initial mode. If previously sharing, switch back with `--use-private-pi` first. Global MCP is disabled in this mode.

```sh
"$HOME/Applications/Tau GPUI.app/Contents/MacOS/TauGPUI" --login
```

1. In the Pi terminal, use `/login` and complete your provider's sign-in. Decline optional MCP setup. Don't copy credentials from another profile or send them in feedback.
2. Run `/model`, highlight a model and press **Ctrl+S** to save it as the default. Enter alone selects it only for this temporary session.
3. With an empty input, press **Ctrl+D** to exit. Wait for Pi to return to the shell before opening the app. Do not send work in this setup session.

Pi writes to the candidate's `agent/` directory. This mode does not use your regular Pi agent directory. Neither mode imports shell API keys or shell configuration. The `--offline` flag suppresses Pi background refresh; it does **not** block login or model requests. Providers requiring ambient credentials, proxy variables or dynamic catalogue refresh may not work.

## 3. Open a project

Put a clean, independent clone directly in the candidate's projects folder. For example, to try a separate checkout of Tau:

```sh
projects="$HOME/Library/Application Support/Tau GPUI/workspace/tau/projects"
(umask 077; git clone https://github.com/Destiner/tau.git "$projects/tau") &&
  open "$HOME/Applications/Tau GPUI.app"
```

Choose **tau** in the first-project dialog. Use **Reload Folders** if you added a folder while the chooser was open. You can substitute another trusted repository. Use your own real directory, not a symlink, an existing working tree moved from elsewhere or a shared Git worktree. The project root must not be writable by other users. Removing a project from the sidebar removes its registration, not its files.

**For subsequent launches**, open **Tau GPUI** from `~/Applications` or repeat just the `open` command. Do not rerun the installer.

## During the trial

- **Project instructions are not loaded automatically.** Check the checkout yourself, then explicitly ask Pi to read the relevant `AGENTS.md` before coding. Project trust is not granted. Discovered extensions, skills, templates, themes and project MCP are disabled. Tau still supplies its private helper.
- Use **⌘N** for a new session, **⌘P** to switch, **⌘K** for commands, **⌘,** for Settings and **⌘.** to stop. Use the model picker for a session change. Only a private profile's shortlist is editable in Settings.
- SSH projects, attachment intake and recovery, local file previews, updates and issue reporting are not part of this trial. The isolated Linux demos have different capabilities.
- Try an ordinary task, leave a draft, switch sessions, quit with **⌘Q** and reopen. During a reply, try Quit then Cancel. Pay particular attention to scrolling, text input, shortcuts, focus and whether work returns to the right session. Compare with installed Tau; Linux measurements do not predict Mac performance.
- If saving fails, copy any important unsent text somewhere safe before choosing **Quit Anyway**. After a crash, inspect history and recovered messages before resending. Unconfirmed work is not replayed automatically; a crash can lose edits since the last checkpoint.
- For feedback, include the build revision (`git -C "$HOME/tau-gpui-build" rev-parse --short HEAD`), macOS version, action, expected result, actual result and whether a relaunch helped. Report lost, duplicated or cross-session work first. Don't attach profiles, shell logs, raw conversations or credentials.

## Troubleshooting and rollback

- **Nothing opens:** run `"$HOME/Applications/Tau GPUI.app/Contents/MacOS/TauGPUI"` in Terminal. If the profile is busy, finish the login session or let the previous app and children exit. Don't bypass the lock. Force Quit cannot guarantee that every child or running tool has stopped.
- **Node changed:** quit the candidate, select a working arm64 Node 24+ and run the following. This reselects the two external executables without replacing your profile:

  ```sh
  "$HOME/Applications/Tau GPUI.app/Contents/MacOS/TauGPUI" --setup "$(command -v node)" \
    "$HOME/Library/Application Support/Tau GPUI Tools/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"
  ```

- **Shared Pi unavailable:** verify the profile used by your normal Pi and repeat `--use-existing-pi` in its Terminal. If the directory moved or was replaced, select it again explicitly. There is no fallback to another account. Do not copy authentication files or change permissions blindly. To start without it, use `--use-private-pi`.
- **Private mode, no usable model:** quit the candidate and repeat the separate login. If private Pi configured MCP, move only the candidate's `agent/mcp.json` and `agent/mcp-auth.json`, if present, to a secure private backup while the app is closed. Nonempty MCP configuration, executable settings, unsafe paths or damaged storage are rejected, not silently repaired. Restore moved checkouts at the original path to recover their sessions. Never substitute another project's files at a saved path.
- **Interrupted installation:** this is not an atomic three-directory install. If the app and tools copied completely but setup failed, verify the app with `codesign --verify --deep --strict "$HOME/Applications/Tau GPUI.app"` and retry `--setup` above. Otherwise, with the app closed, move only the incomplete candidate destinations aside to private storage before retrying the script. Never erase a previous profile to get past the install guard.
- **Rollback:** quit Tau GPUI and use your existing Tau. No conversion, uninstall or restore is required. Before removing any trial data, preserve your work, including uncommitted changes, and, only for a separate login, use `/logout` in the private `--login` session if desired. **Do not log out of your usual Pi to remove Tau GPUI.** You can move **Tau GPUI.app** and **Tau GPUI Tools** to the Trash separately. Leave **Tau GPUI** in Application Support intact until you have accounted for your checkouts, `workspace/sessions/`, `workspace/tau/gpui-drafts.json` and private `agent/` data. Native drafts cannot be dropped into Tauri.

## What the automated checks cover

The [branch workflow](../../.github/workflows/gpui-mac.yml) runs on hosted Apple Silicon. Check the individual steps for the revision you built. [Terminal](terminal-check.py) opens Pi in a fresh profile and sends only Ctrl+D. [Launch Services](launch-check.swift) checks two normal opens, an active window, a Bun child and termination. [Selection](selection-check.py) uses only newly created synthetic agent directories on that runner and checks default and custom selection, the login guard, relaunch and rollback. These probes are for fresh hosted runners only.

[Smoke checks](smoke.ts) use separate temporary profiles, poisoned inherited paths and a real external Pi with a scripted loopback provider. The [shared test](shared-smoke.ts) uses synthetic provider and MCP credentials, a nonce-bearing direct MCP call and a Pi read of one fixture file. It checks for a second MCP connection after restart, unchanged fixture account files, no writes to shared session storage, and no project MCP calls. The other probes disable tools. [Headless](../src/candidate_check.rs) covers project selection, model shortlist autosave, a single exact reply, draft and history restoration across a controller restart. [Window probes](../src/candidate_window.rs) use in-process input and AppKit termination, not physical keystrokes. They cover idle draft saving, cancellation during a held stream and a subsequent clean quit. The crash probe checks disappearance of the observed **direct** children after killing the disposable native process. Neither it nor the inherited-lease test proves arbitrary tool descendants or frozen processes always exit.

These checks do not authenticate a provider, send a paid request, establish long-term stability, benchmark macOS or verify a human's keyboard, IME, trackpad, clipboard or Retina experience. The trial is for finding those gaps, not an adoption decision.
