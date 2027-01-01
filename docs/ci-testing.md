# CI and test execution

## Pull-request gates

[PR CI](../.github/workflows/ci.yml) runs on GitHub-hosted Ubuntu runners.
Its parallel lanes are:

- `controller`: frozen Bun install, `bun run lint`, `bun run typecheck`, `bun run test`
  (Vitest unit tests and Node settings-helper tests), `bun run test:gpui` and
  `bun run test:gpui:bench`. No display or browser installation is needed.
- `native`: Rust formatting, Clippy with warnings denied, and Cargo tests in `native/`.
  Native process tests also need Bun and the workflow's SSH/shell test tools.

`check` runs even after failures or skipped lanes and succeeds only when both lanes
succeed. PR concurrency cancels older runs for the same PR, not another PR. Installs
remain frozen; Bun caches downloads, not `node_modules`. Rust cache identity includes
compiler, platform and dependency inputs. Cache warmth, host contention and runner
availability affect timings; the topology is not a speed guarantee.

## Apple Silicon checks

Pull requests run only on Linux. The [GPUI Mac workflow](../.github/workflows/gpui-mac.yml)
runs only during releases or on manual dispatch. For a check without release credentials, run
`gh workflow run gpui-mac.yml --ref main` without `sign_commit`. It checks the
production and preview bundles, Launch Services and the desktop runtime using a
disposable `HOME` and loopback Pi provider. It is not part of the Linux `check`
aggregate. See [Mac verification](../gpui/mac/README.md#verification) and
[release infrastructure](releases.md) for signing/notarization boundaries.

From the repository root, controller/service checks can be run with:

```sh
bun install --frozen-lockfile
bun run lint
bun run typecheck
bun run test
bun run test:gpui
bun run test:gpui:bench
cargo fmt --check --manifest-path native/Cargo.toml
cargo clippy --manifest-path native/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path native/Cargo.toml
(cd gpui && cargo fmt --check && cargo clippy --locked --features app --all-targets -- -D warnings && cargo test --locked --features app)
```

The production GPUI feature needs the Apple toolchain. Use the toolchain pinned in
`gpui/`. A Linux fixture build is not proof that the packaged Mac app works.

## Window, recovery and installed-Pi checks

[GPUI development](../gpui/README.md#verification) describes the display-dependent
window suites and disposable real-Pi fixtures. Run window suites serially with the
fixture's prerequisites; use `bun --no-env-file` for isolated process checks.
Installed-Pi contract canaries are opt-in; see [reproduction](reproduction.md).

Assert visible behavior, focus, reachability, session ownership, draft preservation
and process cleanup. Do not replace these with projection assertions alone, pin
cosmetic pixels, hide races with arbitrary delays/retries, or call a shortened
failing run a performance improvement. Use stable synthetic inputs and record the
revision, build mode, host/power conditions and complete process tree for timings.
Automated probes do not establish physical IME, trackpad, accessibility or full-day
reliability; those require separate Mac validation.
