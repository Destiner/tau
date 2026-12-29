# Tau

GPUI Mac desktop app for the Pi coding agent. Rust renders the window and owns
native services; a Bun TypeScript controller runs headlessly with reactive state.
There is no web frontend or mobile app.

## Commands

- `bun install --frozen-lockfile` - Install tooling with the Bun version pinned in `package.json`.
- `bun run gpui` - Run the synthetic GPUI workspace. Use the Rust toolchain pinned in `gpui/`.
- `bun run lint` - Check TypeScript and formatting. Use `bun run lint:fix` and `bun run format` for fixes.
- `bun run typecheck` - Check controller and tooling TypeScript.
- `bun run test` - Run Vitest unit tests and Node settings-helper tests.
- `bun run test:gpui` - Typecheck and test controller/projection/protocol behavior without a display.
- `bun run test:gpui:bench` - Check benchmark fixtures, accounting and summaries without a display.
- `cd gpui && cargo test --locked --features app` - Test the desktop shell.
- `cargo fmt --check --manifest-path native/Cargo.toml` - Check native Rust formatting.
- `cargo clippy --manifest-path native/Cargo.toml --all-targets -- -D warnings` - Lint native services.
- `cargo test --manifest-path native/Cargo.toml` - Run native service tests.
- `bun run build:macos` - Build the ad-hoc GPUI `Tau.app` on Apple Silicon without installing it. It uses production storage. Never run multiple copies of Tau together.
- `bun run release:macos` - Protected workflow only: assemble release assets from a signed candidate. For a signed build without a release, see `docs/releases.md`.
- `bun run verify:macos-release -- /path/to/assets` - Verify release assets against the pinned updater key on Apple Silicon.

Linux PR CI runs controller and native service checks, aggregated by `check`.
The separate GPUI Mac workflow builds and tests on Apple Silicon. See
`docs/ci-testing.md` for display-dependent and installed-Pi checks.

## Structure

- `gpui/` - Rust GPUI shell, Bun host/controller, fixtures and Mac packaging. See `gpui/README.md` and `gpui/mac/README.md`.
- `native/` - Rust service library for Pi/SSH process management, storage and native operations; `gpui-app` enables production desktop services. `pi-extensions/` contains bundled Pi helpers.
- `src/composables/` and `src/lib/` - Headless reactive session state, Pi RPC client and supporting controller logic, retained for Bun.
- `tests/support/pi-scenario/` - Typed deterministic Pi protocol scenarios used by GPUI checks.
- `scripts/` - Pi compatibility checks, validation and release utilities.

## Project rules

- Treat `docs/quality.md` as the product-quality contract. Fix rubric violations with regression tests.
- Pi owns extension execution and session files. Preserve Pi compatibility rather than creating a parallel runtime or data model.
- Each live session owns an isolated Pi runtime. Session switching, stale responses, failures, and idle eviction must not leak state or lose drafts/workflow context.
- Diagnostics must be bounded, content-free and best-effort. Never record prompts, transcripts, drafts, payloads, paths, credentials, stderr or raw errors. Do not claim the GPUI app exposes a cloud reporter or telemetry setup; see `docs/observability.md`.
- Prefer deterministic fake-based tests. Real-Pi and window checks must use disposable fixtures, not production profiles or external accounts.

## Documentation

- `docs/ci-testing.md` - CI gates and local validation.
- `docs/development-storage.md` - Synthetic/isolated fixtures, production data and recovery boundaries.
- `docs/pi.md` - Pi compatibility, runtime lifetime and session replacement behavior.
- `docs/observability.md` - Diagnostic privacy and historical cloud-report boundaries.
- `docs/quality.md` - Product principles and verification rubric for UI work.
- `docs/keyboard.md` - Keyboard and command palette behavior.
- `docs/releases.md` - Signing infrastructure, updater trust, migration and release recovery; publication uses `.agents/skills/release/SKILL.md`.
- `docs/reproduction.md` - GPUI regression reproduction and opt-in Pi helper checks.
