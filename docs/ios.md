# Personal iPhone install

Tau targets **iOS 26.0 or later**. This build opens the existing workspace from bundled assets, with persistent storage inside Tau’s app container. The local Pi runtime and SSH connections are not available on iOS yet. The phone does not need Vite, Pi, OpenSSH, or a running Mac after installation.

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
4. Check that Tau shows its version and **Open Remote Project**. Open the **SSH Connection** dialog, then dismiss it with **Cancel** without connecting. Stop Xcode’s Run and the terminal launcher. Disconnect the phone, turn on Airplane Mode, force-quit Tau, and tap its Home Screen icon. Verify the same screen and dialog again. Record the physical iPhone’s iOS version; an unsigned archive or a simulator launch does not count as this check.

## Build without signing credentials

```sh
# Unsigned physical-device archive (not installable by itself)
bun tauri ios build --target aarch64 --no-sign --archive-only

# Bundled Apple Silicon simulator app
bun tauri ios build --target aarch64-sim --no-sign
```

The CLI prints the archive or simulator `.app` path under `src-tauri/gen/apple/build/`. The Rust static library and embedded `dist/` are built through Xcode’s **Build Rust Code** phase. Build the device and simulator sequentially in a checkout; they share generated paths. Before repeating the simulator export, move aside the existing `src-tauri/gen/apple/build/arm64-sim/Tau.app`; the CLI does not overwrite it. Use the repo’s `bun tauri` launcher: it selects the SwiftPM backend required by the locked Rust–Swift bridge on Xcode 27. Install the simulator app with `xcrun simctl install booted <path-to-Tau.app>` and launch it with `xcrun simctl launch booted com.destiner.tau` (use the override if you supplied one).

Use the bundled Release path for install and offline checks, not `ios dev`, desktop `bun tauri dev`, or the browser fixtures. To run the iOS UI regression in Chromium with mocked native IPC:

```sh
TAURI_ENV_PLATFORM=ios bun run test:e2e tests/e2e/ios-first-run.e2e.ts
```
