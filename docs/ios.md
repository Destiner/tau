# Personal iPhone install

Tau targets **iOS 26.0 or later**. The app opens its workspace from bundled assets, with persistent storage inside Tau’s app container. iOS has no local Pi runtime: the embedded SSH connection check reaches a remote host directly, without Vite, OpenSSH, or a running Mac after installation. Remote project import and Pi sessions are not yet available on iOS; a successful check does not enable them.

## On a Mac with the iPhone connected

Use an Apple Silicon Mac with full Xcode and the iOS platform installed. The build toolchain used here was Xcode 27.0 (27A266a), Rust 1.99.0, Node 24.22.1, Bun 1.4.4, XcodeGen 2.49.0, and CocoaPods 1.17.0. The lockfile pins the Tauri CLI to 2.11.4. Install XcodeGen and CocoaPods with `brew install xcodegen cocoapods` if they’re missing. Make sure `node`, `bun`, `cargo`, and `rustup` are on `PATH`.

From the checkout root:

```sh
bun install --frozen-lockfile
rustup target add aarch64-apple-ios aarch64-apple-ios-sim
```

The tracked project is `src-tauri/gen/apple/tau.xcodeproj`, scheme `tau_iOS`. You do not need to run `ios init` on a fresh checkout. If changing the XcodeGen spec (`src-tauri/gen/apple/project.yml`), regenerate with `mkdir -p assets && xcodegen generate` from that directory. Do not commit personal signing changes.

1. In **Xcode → Settings → Accounts**, sign in with your Apple Account. Connect and unlock your iPhone, accept **Trust This Computer**, and wait for it to appear in **Window → Devices and Simulators**. Enable **Settings → Privacy & Security → Developer Mode** on the phone, restart, and confirm the prompt. Pair with Xcode first if Developer Mode is not listed.
2. From the checkout root, start the Release launcher and leave it running through the build:

   ```sh
   bun tauri ios run --release --open --config '{"identifier":"com.example.yourname.tau"}'
   ```

   Replace the example with an available reverse-DNS identifier and reuse it for future installs. The iOS-only override keeps Xcode and Tauri on the same bundle ID and does not change the desktop identity. If Xcode does not open the project, open `src-tauri/gen/apple/tau.xcodeproj` while the launcher is running. The launcher builds `dist/` and supplies build options to Xcode; it does not serve the frontend.

3. Select target **tau_iOS → Signing & Capabilities**, enable **Automatically manage signing**, and pick your **Personal Team** (or another team you own). Select **tau_iOS** and the connected iPhone as the run destination; check **Edit Scheme → Run → Build Configuration → release**. Choose **Product → Run**. If iOS asks you to trust your developer identity, follow its prompt under **Settings → General → VPN & Device Management** and open Tau again. Personal Team provisioning expires periodically; repeat the signed Run to refresh it.
4. Check that Tau shows its version and **Open Remote Project**. Open the **SSH Connection** dialog, then dismiss it with **Cancel** without connecting. Stop Xcode’s Run and the terminal launcher. Disconnect the phone, turn on Airplane Mode, force-quit Tau, and tap its Home Screen icon. Verify the same screen and dialog again. Record the physical iPhone’s iOS version; an unsigned archive or a simulator launch does not count as this check. For the separate SSH and Pi proof, use the smoke build and owner check below.

## Build without signing credentials

```sh
# Unsigned physical-device archive (not installable by itself)
bun tauri ios build --target aarch64 --no-sign --archive-only

# Bundled Apple Silicon simulator app with the opt-in Pi proof
bun tauri ios build --target aarch64-sim --no-sign --features ios-ssh-smoke
```

The CLI prints the archive or simulator `.app` path under `src-tauri/gen/apple/build/`. The Rust static library and embedded `dist/` are built through Xcode’s **Build Rust Code** phase. Build the device and simulator sequentially in a checkout; they share generated paths. Before repeating the simulator export, move aside the existing `src-tauri/gen/apple/build/arm64-sim/Tau.app`; the CLI does not overwrite it. Use the repo’s `bun tauri` launcher: it selects the SwiftPM backend required by the locked Rust–Swift bridge on Xcode 27. Install the simulator app with `xcrun simctl install booted <path-to-Tau.app>` and launch it with `xcrun simctl launch booted com.destiner.tau` (use the override if you supplied one).

An unsigned simulator build can link and launch without being able to use its app-private Keychain. On the iOS 27 simulator, the `--no-sign` build was denied Keychain access and stopped before connecting. Use the signed device check below to verify the identity and SSH exchange; Tau never falls back to an ephemeral identity.

The ordinary build has no Pi smoke exchange. The `ios-ssh-smoke` feature is opt-in and is intended for verification, not a permanent product control. Use the bundled Release path for install and offline checks, not `ios dev`, desktop `bun tauri dev`, or the browser fixtures. To run the iOS UI regression in Chromium with mocked native IPC (this does not exercise SSH):

```sh
TAURI_ENV_PLATFORM=ios bun run test:e2e tests/e2e/ios-first-run.e2e.ts
```

## Provision the remote host

1. From the VM console or another independently trusted channel, obtain the host's Ed25519 fingerprint:

   ```sh
   ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub -E sha256
   ```

   Keep the `SHA256:` fingerprint for the phone. Do not use `ssh-keyscan` as trust evidence. A different destination, port, or deliberate host-key rotation requires independent verification; Tau must not learn or replace the pin from the network. Only the bare Ed25519 host key is supported, not a host certificate.

2. As the intended remote user, confirm the absolute project directory with `cd` and `pwd -P`, and run `pi --version`. Pi must be installed and configured on that user's login-shell PATH for the smoke proof.
3. In **Open Remote Project → SSH Connection**, use **Copy Public Key**. On the VM as that user, prepare the authorized-keys file:

   ```sh
   umask 077; mkdir -p ~/.ssh; chmod 700 ~/.ssh; touch ~/.ssh/authorized_keys; chmod 600 ~/.ssh/authorized_keys
   ```

   Append the copied public line on its own line, preserving existing keys. The phone generates an Ed25519 identity; its private key stays on the device in an app-scoped, nonsynchronizing `WhenUnlockedThisDeviceOnly` Keychain item. This is protection at rest, not Secure Enclave signing. An inaccessible or corrupt identity must not be silently replaced.

4. Enter an explicit `user@host`, optionally with `-p PORT` (for example, `ssh -p 2222 user@host`), the independently verified fingerprint, and an absolute project directory. Executable paths, advanced desktop SSH options, appended commands and invalid ports are not supported. Allow Local Network access if the VM is on the LAN. At most one nonsecret setup is retained in the native app profile, and only after a successful check. The saved destination is rendered from the parsed user, host and port.

## Physical iPhone and VM owner check

This is an owner-run acceptance check, not an assertion that it has been performed. Use the signing and device setup above, then from the checkout root run:

```sh
bun tauri ios run --release --open --features ios-ssh-smoke --config '{"identifier":"com.example.yourname.tau"}'
```

Use your stable personal identifier. Select **tau_iOS**, your team, the release configuration and the unlocked iPhone, then **Product → Run**. Stop Xcode Run and the launcher, reopen the bundled app from the Home Screen, and ensure the phone has a network route to the VM; the Mac is not an intermediary.

After provisioning the host, submit the existing connection form. In the smoke build, a directory listing signifies both a successful short directory check and a correlated, successful Pi `get_state` reply in that directory. No prompt or saved session is expected. Force-quit and relaunch, verify that the public key is unchanged, and repeat. Try a deliberately incorrect but valid-format pin: expect rejection, no listing and no automatic replacement. Restore the verified pin and retry. Briefly make the VM unreachable and check for bounded failure and deliberate retry, not replay.

Report the build and iOS version and pass/fail without host details, keys, transcripts or raw errors. Keep the physical check pending unless actually observed. A scripted SSH fixture, an actual Pi process, a simulator launch and a signed phone run are distinct evidence; none by itself proves the others.

## Native transport handoff and boundaries

The embedded transport contract is `ssh::embedded::Endpoint::parse` for the restricted endpoint, `run_command` for a bounded one-shot command, and `ExecChannel::{open, write, next, close}` for non-PTY full-duplex exec. `next` exposes stdout and stderr separately, exit status, EOF, closure and errors. A quiet channel waits for the next event without a read deadline; one-shot commands and the smoke exchange impose their own deadlines. Dropping the channel shuts down its socket. Callers must handle partial output and never assume EOF implies a successful exit.

The normal directory check uses the existing remote directory command and listing parser and does not launch Pi. On iOS it rejects listings over 512 entries or 512 KiB of expanded text, including each child’s full path, rather than returning a partial list. Only `proof::check_pi`, compiled with `ios-ssh-smoke`, starts the existing remote Pi command, keeps stdin open, frames stdout, drains stderr separately, and requires a matching successful `get_state` response with meaningful state. It is a smoke proof, not a session runtime or an arbitrary-shell IPC surface.

Host verification precedes authentication and binds the independently supplied fingerprint to the host and effective port. With russh 0.65.4 the host-key callback cannot recheck the key on rekey, so a second `kex_done` fails closed and shuts down the proof transport rather than accepting an unchecked key or disabling rekey. Long-lived session integration must account for that limitation.

Task 3 owns project operations and attaching `start_pi_remote`, send, events and stop to Tau's existing owner- and generation-scoped session logic. This check does not implement session creation, transcripts, reconnect, background execution or replay. Desktop continues to use its existing OpenSSH transport and options.
