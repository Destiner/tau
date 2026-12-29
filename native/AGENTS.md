# Native services

Rust library used by Tau's GPUI shell. It owns Pi processes, OpenSSH integration,
persistence, saved transcripts, and synthetic preview fixtures; it is not a standalone app.

## Commands

Run from the repository root with the GPUI Rust toolchain (currently `+1.100.1`):

- `cargo fmt --manifest-path native/Cargo.toml --check` — Check formatting.
- `cargo clippy --manifest-path native/Cargo.toml --locked --all-targets -- -D warnings` — Lint the isolated preview and tests.
- `cargo test --manifest-path native/Cargo.toml --locked` — Test the isolated preview.
- `cargo clippy --manifest-path native/Cargo.toml --locked --all-targets --features gpui-app -- -D warnings` — Lint production services and tests.
- `cargo test --manifest-path native/Cargo.toml --locked --features gpui-app` — Test production services.

The library has no default features. `gpui-app` selects production storage and desktop
integrations; without it, `build.rs` enables the isolated synthetic preview even in release builds.
Keep `native/Cargo.lock` and `gpui/Cargo.lock` independently valid after dependency changes.

## Structure

- `src/runtime.rs` / `src/runtime/` — GPUI bridge, production/preview policy, attachments, and synthetic workspace handling.
- `src/pi/` — Local/remote Pi lifecycle, JSONL RPC, runtime ownership, project trust, and private agent settings transport.
- `src/ssh.rs` — System OpenSSH parsing, probing, bounded remote commands, and login-shell environment handling.
- `src/storage/` / `src/settings.rs` — Compatible workspace/session registries and Pi settings.
- `src/saved_transcript.rs` — Bounded local/remote saved-session projection.
- `src/profile.rs` / `src/dev_workspace.rs` / `fixtures/` — Production paths and explicitly isolated synthetic fixtures.
- `pi-extensions/` — Bundled Pi-side reload, trust, settings, and saved-transcript helpers.

## Patterns

- Expose user-reachable failures as actionable `Result` values; do not panic across the runtime bridge.
- Keep Pi processes keyed by runtime ID and generation. Bound child output and ignore output from replaced generations.
- Preserve Pi's JSONL protocol, request IDs, extension execution, and session-file ownership.
- Remote projects use system OpenSSH non-interactively. Preserve aliases/options and login-shell `PATH` resolution.
- Preserve historical Tau and Pi storage compatibility; production and synthetic preview data must remain isolated.
- Synthetic previews must fail closed on redirected paths and may not use real projects or credentials.
- Keep focused deterministic fake-based Rust tests beside each module. Process fixtures use `scripts/pi-stdio-adapter.ts`.
