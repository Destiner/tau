# Tau GPUI · one-day Mac trial

Build **Tau GPUI.app** next to Tau, not over it. This is a local Apple Silicon build of the Rust/GPUI window with the existing TypeScript session controller in bundled Bun and the shared Rust backend. `bun run gpui` starts a different, synthetic preview. Tauri remains the product.

**Use a separate, trusted checkout.** Tau GPUI has its own project list, Pi agent directory, settings, sessions and draft journal. It does not import anything from Tau or your usual Pi profile. This separation is **not a security sandbox**: normal Pi sessions can use built-in tools, run commands, access the network and change files with your account's permissions. Real requests use your provider and may cost money.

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

## 2. Sign in locally

Quit **Tau GPUI** before running this command. Regular Tau can stay open.

```sh
"$HOME/Applications/Tau GPUI.app/Contents/MacOS/TauGPUI" --login
```

1. In the Pi terminal, use `/login` and complete your provider's sign-in. Decline optional MCP setup. Don't copy credentials from another profile or send them in feedback.
2. Run `/model`, highlight a model and press **Ctrl+S** to save it as the default. Enter alone selects it only for this temporary session.
3. With an empty input, press **Ctrl+D** to exit. Wait for Pi to return to the shell before opening the app. Do not send work in this setup session.

Pi writes to the candidate's `agent/` directory. The app does not inherit shell API keys, user shell configuration or your regular Pi agent directory. The `--offline` flag suppresses Pi background refresh; it does **not** block login or model requests. Providers requiring ambient credentials, proxy variables or dynamic catalogue refresh may not work.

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

- **Project instructions are not loaded automatically.** Check the checkout yourself, then explicitly ask Pi to read the relevant `AGENTS.md` before coding. Project trust is not granted. Discovered extensions, skills, templates, themes and MCP are disabled; Tau still supplies its own private helper.
- Use **⌘N** for a new session, **⌘P** to switch, **⌘K** for commands, **⌘,** for Settings and **⌘.** to stop. Settings can read the dedicated profile and edit its model shortlist. Manage sign-in only through `--login`, not disabled account controls.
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

- **No usable model:** quit the candidate and repeat step 2. If Pi configured MCP, move only the candidate's `agent/mcp.json` and `agent/mcp-auth.json`, if present, to a secure private backup while the app is closed. Nonempty MCP configuration, executable settings, unsafe paths or damaged storage are rejected, not silently repaired. Restore moved checkouts at the original path to recover their sessions. Never substitute another project's files at a saved path.
- **Interrupted installation:** this is not an atomic three-directory install. If the app and tools copied completely but setup failed, verify the app with `codesign --verify --deep --strict "$HOME/Applications/Tau GPUI.app"` and retry `--setup` above. Otherwise, with the app closed, move only the incomplete candidate destinations aside to private storage before retrying the script. Never erase a previous profile to get past the install guard.
- **Rollback:** quit Tau GPUI and use your existing Tau. No conversion, uninstall or restore is required. Before removing any trial data, preserve your work, including uncommitted changes, and use `/logout` in the candidate `--login` session if desired. You can move **Tau GPUI.app** and **Tau GPUI Tools** to the Trash separately. Leave **Tau GPUI** in Application Support intact until you have accounted for your checkouts, `workspace/sessions/`, `workspace/tau/gpui-drafts.json` and private `agent/` data. Native drafts cannot be dropped into Tauri.

## What the automated checks cover

The [branch workflow](../../.github/workflows/gpui-mac.yml) runs on hosted Apple Silicon. Check the individual steps for the revision you built. [Terminal](terminal-check.py) opens Pi in a fresh profile and sends only Ctrl+D. [Launch Services](launch-check.swift) checks two normal opens, an active window, a Bun child and termination. Those two probes are for fresh hosted runners only.

[Smoke checks](smoke.ts) use separate temporary profiles, poisoned inherited paths and a real external Pi with a scripted loopback provider and tools disabled. [Headless](../src/candidate_check.rs) covers project selection, model shortlist autosave, a single exact reply, draft and history restoration across a controller restart. [Window probes](../src/candidate_window.rs) use in-process input and AppKit termination, not physical keystrokes. They cover idle draft saving, cancellation during a held stream and a subsequent clean quit. The crash probe checks disappearance of the observed **direct** children after killing the disposable native process. Neither it nor the inherited-lease test proves arbitrary tool descendants or frozen processes always exit.

These checks do not authenticate a provider, send a paid request, establish long-term stability, benchmark macOS or verify a human's keyboard, IME, trackpad, clipboard or Retina experience. The trial is for finding those gaps, not an adoption decision.
