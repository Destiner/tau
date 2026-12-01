# Personal iPhone install

Tau targets **iOS 26.0 or later**. The app opens its workspace from bundled assets, with persistent storage inside Tau’s app container. iOS has no local Pi runtime. Tau uses embedded SSH to browse and open a remote project and run Pi on its host, without Vite, OpenSSH, or a running Mac after installation.

## On a Mac with the iPhone connected

Use an Apple Silicon Mac with full Xcode and the iOS platform installed. The build toolchain used here was Xcode 27.0 (27A266a), Rust 1.99.0, Node 24.22.1, Bun 1.4.4, XcodeGen 2.49.0, and CocoaPods 1.17.0. The lockfile pins the Tauri CLI to 2.11.4. Install XcodeGen and CocoaPods with `brew install xcodegen cocoapods` if they’re missing. Make sure `node`, `bun`, `cargo`, and `rustup` are on `PATH`.

From the checkout root:

```sh
bun install --frozen-lockfile
rustup target add aarch64-apple-ios
```

The tracked project is `src-tauri/gen/apple/tau.xcodeproj`, scheme `tau_iOS`. You do not need to run `ios init` on a fresh checkout. If changing the XcodeGen spec (`src-tauri/gen/apple/project.yml`), regenerate with `mkdir -p assets && xcodegen generate` from that directory. Do not commit personal signing changes.

1. In **Xcode → Settings → Accounts**, sign in with your Apple Account. Connect and unlock your iPhone, accept **Trust This Computer**, and wait for it to appear in **Window → Devices and Simulators**. Enable **Settings → Privacy & Security → Developer Mode** on the phone, restart, and confirm the prompt. Pair with Xcode first if Developer Mode is not listed.
2. From the checkout root, start the Release launcher and leave it running through the build:

   ```sh
   bun tauri ios run --release --open --config '{"identifier":"com.example.yourname.tau"}'
   ```

   Use an unused personal reverse-DNS identifier to test a fresh workspace without deleting an existing install. Keep the identifier, signing team, and installed app for the relaunch checks. If Xcode does not open the tracked project, open it manually while the launcher is running. The launcher bundles `dist/`; it does not serve the frontend or change Tau’s desktop identity.

3. Select target **tau_iOS → Signing & Capabilities**, enable **Automatically manage signing**, and pick your **Personal Team** (or another team you own). Select **tau_iOS** and the connected iPhone as the run destination; check **Edit Scheme → Run → Build Configuration → release**. Choose **Product → Run**. If iOS asks you to trust your developer identity, follow its prompt under **Settings → General → VPN & Device Management** and open Tau again. Personal Team provisioning expires periodically; repeat the signed Run to refresh it.
4. Stop Xcode’s Run and the terminal launcher. Disconnect the phone, take it offline, force-quit Tau from the app switcher, and launch it from the Home Screen. Expect the empty workspace with **Open Remote Project**, not a dev-server error. The **SSH Connection** dialog should open offline; cancel it. An unsigned archive or simulator launch does not count as this check.

## Build without signing credentials

```sh
# Unsigned physical-device archive (not installable by itself)
bun tauri ios build --target aarch64 --no-sign --archive-only
```

Use the repo’s `bun tauri` launcher: it selects the SwiftPM backend required by the locked Rust–Swift bridge on Xcode 27. The launcher builds `dist/` and Xcode’s **Build Rust Code** phase builds the Rust static library with those assets embedded. The CLI prints the archive path under `src-tauri/gen/apple/build/`.

### Optional simulator smoke test

A simulator is not needed for the device checklist. On a Mac with an Apple Silicon simulator runtime, build separately:

```sh
rustup target add aarch64-apple-ios-sim
bun tauri ios build --target aarch64-sim --no-sign
```

Build the device and simulator sequentially in a checkout; they share generated paths. Before repeating the simulator export, move aside the existing `src-tauri/gen/apple/build/arm64-sim/Tau.app`; the CLI does not overwrite it. With a simulator booted, install using `xcrun simctl install booted <path-to-Tau.app>` and launch using `xcrun simctl launch booted com.destiner.tau` (use the override if you supplied one).

An unsigned simulator build can link and launch without being able to use its app-private Keychain. On the iOS 27 simulator, the `--no-sign` build was denied Keychain access and stopped before connecting. Use the signed device check below to verify the identity and SSH exchange; Tau never falls back to an ephemeral identity.

## Provision the remote host

Use a VM reachable from the phone. Know the explicit SSH user, host and port (if not 22), and allow Local Network access if the VM is on the LAN.

1. From the VM console or another independently trusted channel, obtain the host's Ed25519 fingerprint:

   ```sh
   ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub -E sha256
   ```

   Keep the `SHA256:` fingerprint for comparison. Do not use `ssh-keyscan` as trust evidence. Only the bare Ed25519 host key is supported, not a host certificate.

2. From a login shell as the intended remote user, `cd` into the repository, run `pwd -P` to note the expected path, and run `pi --version`. Pi must be on that user’s login-shell `PATH`. As that user, confirm Pi can complete a test request using an authenticated model.
3. On the phone, open **Open Remote Project**, enter the **SSH Connection String**, and tap **Connect**. Use `user@host` or `ssh -p 2222 user@host` for a nondefault port. Executable paths, advanced desktop SSH options, appended commands and invalid ports are not supported. For an unknown host, compare the displayed Ed25519 fingerprint with the one from the VM console. Tap **Trust and Connect** only if they match. A known host skips the confirmation and is checked against its saved key.
4. If authentication fails, tap **Copy Public Key**. On the VM as the intended user, prepare the authorized-keys file:

   ```sh
   umask 077; mkdir -p ~/.ssh; chmod 700 ~/.ssh; touch ~/.ssh/authorized_keys; chmod 600 ~/.ssh/authorized_keys
   ```

   Append the copied public line on its own line, preserving existing keys, then tap **Retry** on the phone. Tau generates an Ed25519 identity; its private key stays on the device in an app-scoped, nonsynchronizing `WhenUnlockedThisDeviceOnly` Keychain item. This is protection at rest, not Secure Enclave signing. Tau does not silently replace an inaccessible or corrupt identity.

5. After a successful connection, the directory picker opens at the remote user’s home. Browse to the repository and select it. Tau remembers the last successfully checked destination and the verified key for each trusted host and port.

## Physical iPhone and VM owner check

After the offline launch check, reconnect the phone to the network that reaches the VM. Leave Xcode Run and the launcher stopped.

### 1. Verify host trust and save a completed turn

1. For a fresh install, follow the provisioning steps through **Trust and Connect**, **Copy Public Key**, and **Retry**. Confirm that the picker opens at the remote home directory. Cancel before importing.
2. Force-quit Tau and reopen it from the Home Screen. **Open Remote Project** should prefill the last destination. Tap **Connect** and confirm the picker opens without another trust prompt.
3. On a disposable VM only, test a changed Ed25519 host key at the same address and port. Expect **Connect** to stop with a host verification error: no directory listing, no key copy, and no option to trust the replacement. Restore the original key before continuing. If a key unexpectedly changes, verify the cause through a trusted channel; Tau does not offer an in-app override.
4. Select the repository and choose **New Session**. Send “Use a tool to run `pwd`, then tell me the directory.” Confirm visible tool activity, the expected directory, a completed assistant reply, and one saved session row.

### 2. Cold reopen and continue the same session

- Force-quit Tau from the app switcher without uninstalling, rebuilding, or changing the identifier. Relaunch from the Home Screen and open the same project and session row. If the conversation is already open, use **Back to Sessions** and tap that row.
- Check that the completed exchange is present. Submit a distinct follow-up and wait for its reply. Both turns should appear in the same conversation, with no duplicate row and no re-import.

Tau keeps the workspace registry (`projects.json`) in its app container. It records the remote project and session identity and the path to Pi’s session file. Pi owns the transcript under the remote user’s Pi agent directory (`~/.pi/agent/sessions/` by default). A fresh install has no registry from another install, and Tau does not scan the VM to discover those conversations.

### 3. Recover from an SSH disconnect without replay

- In the saved conversation, start a harmless turn that stays in flight long enough to interrupt. Disable the phone’s network route to the VM, keep Tau in the foreground, and wait for the connection-lost state.
- Restore the route. Neither restoring connectivity nor navigating away and back should resend the prompt. When enabled, tap the session’s **Reconnect** once. Confirm the previously completed exchange is still available, the interrupted prompt is not resent, and only a deliberately submitted follow-up starts new work. An interrupted turn or in-memory workflow need not survive.

Record the build, iOS and Pi versions, and pass/fail for each check. Leave out machine and host details, keys, provider credentials, transcripts, and raw connection errors.

## Automated evidence and its limits

Run `bun run build` before the native tests:

```sh
TAURI_ENV_PLATFORM=ios bun run test:e2e tests/e2e/ios-first-run.e2e.ts
cargo test --manifest-path src-tauri/Cargo.toml saved_remote_session_projects_one_selected_row_after_registry_reload
cargo test --manifest-path src-tauri/Cargo.toml embedded_session_real_pi -- --ignored
```

Chromium exercises iOS UI and reconnect behavior with mocked native IPC, not a cold app launch or SSH. The registry test checks Tau’s local saved row, not Pi’s transcript. The opt-in loopback test checks live Pi RPC over local SSH without a provider request. None substitutes for signed Keychain access, a real VM turn, or recovery on a physical iPhone.

## Native transport handoff and boundaries

The initial fingerprint check for an unknown host does not authenticate. The directory check verifies the host key again, authenticates, and lists the remote home without launching Pi. It rejects listings over 512 entries or 512 KiB of expanded path text. Later browsing, imports, settings reads and session starts use the key saved for that host and effective port. Checking a different destination does not retarget previously imported projects.

Each session owns a dedicated, non-PTY connection. Pi’s stdout carries JSONL RPC; stderr is drained separately. Quiet sessions have no one-shot read deadline. EOF without an exit status is treated as a disconnect. Stopping confirms only local transport teardown, not that remote descendants exited. There is no background execution or automatic replay.

Host verification precedes authentication. With russh 0.65.4 the host-key callback cannot recheck the key on rekey. Tau closes the connection on rekey rather than accepting an unchecked key or disabling rekey. Use **Reconnect** to resume from Pi’s saved session. Desktop continues to use OpenSSH and its existing options.
