# Tau · GPUI spike

**Can native Tau use the current session controller instead of rebuilding it?** Yes, for the workflows below. GPUI Kit 1.0.0 renders the window on official GPUI 0.3.0 with no dependency patches. Bun runs the existing `useTau()` controller without a DOM or webview. This is a development executable, not a replacement for installed Tau.

| Vue in Chromium                      | GPUI on Linux                                |
| ------------------------------------ | -------------------------------------------- |
| [![Vue reference](vue.png)](vue.png) | [![Native window](preview.png)](preview.png) |

Same development seed, 1100 × 740. These are real captures, not a pixel-diff test. See the [desktop parity matrix](PARITY.md) for the full Vue inventory, native evidence and gaps. The native sidebar supports project rename, reorder and archive; adding/removing projects, external SSH, settings and attachment intake are not enabled.

## Run from the repository root

```sh
bun install
bun run gpui
```

Use rustup (the toolchain pin is local to `gpui/`) and Bun on `PATH`. On macOS use the Xcode toolchain. Linux needs a working X11 display, graphics drivers and development libraries, including `libxkbcommon-x11-dev` on Debian. The first Cargo build is substantial. Run `bun run dev` separately for the Vue reference.

- By default the workspace, replies and Pi transport are synthetic and in memory. No real Pi process, SSH connection, Tau profile or user session files are used. Closing the app discards the workspace, including drafts.
- Try switching sessions with an unsent multiline draft, starting a new conversation, or stopping a streaming reply. Use Cmd (Ctrl on Linux) + K for commands, + P for sessions and + N for a new session. Cmd/Ctrl + . stops Pi even while a draft replaces the Stop button with Queue. Enter sends or steers, Shift+Enter inserts a newline and Cmd/Ctrl+Enter queues a follow-up while busy. The sandbox displays queued work but does not simulate Pi consuming it.
- While Pi is working, the eight-dot indicator gives way to the assistant’s reply. The horizontal queue shows steering first and numbered follow-ups second. Hover or focus a chip to read its full text. The × clears pending messages; stopping Pi does not clear them. Cmd/Ctrl+Shift+D reviews rejected messages without overwriting a newer draft.
- Hover or focus an eligible saved session to reveal Archive in place of its timestamp. The footer archive button or Cmd/Ctrl+Shift+H switches lists. Opening an archived session does not restore it; use Unarchive or send a message.
- Click a composer selector for the local popover. Cmd/Ctrl+Shift+M and +Shift+E open the searchable model and effort pages. Type `/` in the composer to browse commands and Tab to complete without sending.
- Use Cmd/Ctrl+Shift+P to switch projects, Cmd/Ctrl+Shift+R to rename a session and Cmd/Ctrl+Shift+U to mark it read or unread. Right-click a project for New Session or Rename Project; a session offers read/unread and Archive when eligible. Shift+F10 opens the focused row’s menu. The palette includes Expand/Collapse Project and Move Project Up/Down. Right-click selected text in a draft, rename dialog or extension field for Cut, Copy and Paste. Drag the divider or use the arrow keys when focused; double-click resets it.
- Cmd/Ctrl+F searches the active transcript. Enter and Shift+Enter step through matches, Escape closes search. Scroll back to park, or use Jump to Latest to resume following. A muted dot marks a running tool. Hover or keyboard-focus an expandable tool to see its chevron; click to inspect arguments and results. Cmd/Ctrl+Shift+B requests earlier messages when available.
- Hover a code fence to copy it. A closed `mermaid` fence can become an inline diagram. Expand it to pan by dragging or scrolling and zoom with Cmd/Ctrl+wheel. Click or press Escape to return. Invalid or incomplete diagrams stay readable as code.
- Extension prompts replace normal composition. A single-line answer submits with Enter; in a multiline editor use Cmd/Ctrl+Enter. Escape cancels a prompt. While a local Pi runtime is disconnected, Retry replaces the composer without discarding its draft. Cmd/Ctrl+Q or +W asks for confirmation when work is in progress, including background sessions.
- `TAU_GPUI_SCENARIO=saved-session-conversation bun run gpui` expects exactly `Explain the fixture` and replies `Deterministic reply.`. Scenarios are strict scripts, not free-form chat. In gated scenarios F8 advances one fixture gate. See [window-check.ts](window-check.ts) for complete sequences.

## Verification

```sh
bun run test:gpui          # TypeScript, controller, projections, formatting, recovery and protocol checks
bun run test:gpui:window   # real windows via the Kit stdin driver; needs a display
(cd gpui && cargo fmt --check && cargo clippy --locked --all-targets -- -D warnings && cargo test --locked)
cargo test --manifest-path src-tauri/Cargo.toml --locked --no-default-features --lib
cargo test --manifest-path src-tauri/Cargo.toml --locked
```

[check.ts](check.ts) verifies draft isolation and stale actions, delivery, stale runtime output, steering/follow-up/clear/stop, a choice interrupting typing, process failure and retry, and delayed Plan → Implement replacement. Each scripted run must also satisfy the original [Pi scenario](../tests/support/pi-scenario) expectations. The window suite exercises actual keyboard and pointer input, focus, isolation of undo history, queuing, delivery, extension cancellation, recovery with two drafts, and navigating both workflow phases. It also checks sidebar archive eligibility, hover and keyboard focus, queue previews and scrolling at narrow widths, rejected draft recovery, activity labels, selector alignment, two-paragraph spacing and the transition from a full-height new-session editor to a docked composer.

[Presentation checks](mac-check.ts) test compact Rename and Retry padding, expanded session ages and the individual keys in palette shortcuts. Use `TAU_GPUI_MAC_PREVIEW=1 bun run test:gpui:window` to exercise the Mac labels in the driver on Linux; the dispatch modifier remains Ctrl. [Markdown window checks](markdown-check.ts) cover nested task layout, code clipboard round-trips and diagram interactions. [Rendering](rendering-check.ts) and [worker](format-check.ts) checks exercise fixtures without a display.

[Projection checks](projection-check.ts) cover display metadata, stale commands, rename ownership, superseded incidents and dialog identity. [Workflow checks](workflow-check.ts) include interrupted typing, rejected prompt answers, loading vs empty vs recovery states, compaction, history search and automatic retry. The window suite also exercises same-batch typing after Enter, tool disclosure, project switching, modal focus, resizing and busy quit. [Menu and dialog checks](polish-check.ts) and [option checks](options-check.ts) cover keyboard traps, target selection, editable text menus, rename limits, mixed-height slash lists, selector confirmation and palette dimensions. These are selected workflows, not exhaustive coverage of the [browser suite](../tests/e2e).

## Real local Pi

With Node, Bun, and Pi 1.10.0 installed, point `TAU_PI_PATH` at Pi's **bundled JavaScript entry point**, not a wrapper. Use a display and run the following from the repository root:

```sh
export TAU_PI_PATH=/absolute/path/to/@earendil-works/pi-coding-agent/dist/bundle/cli.js
bun run gpui:pi                 # interactive, real Pi + local echo model
bun run gpui:pi --reopen        # quit once to open the same workspace in a fresh app
bun run test:gpui:pi            # automated two-launch check; no input required
```

This mode runs Pi in RPC mode with the same Rust process manager, helper, workspace registry and saved transcripts as Tauri. [The launcher](isolated-pi.ts) creates a private temporary root, uses an allowlisted environment, disables tool and extension discovery, and serves scripted OpenAI-compatible replies on a random IPv4 loopback port. It does not load your provider credentials, import your projects or connect over SSH. Use synthetic inputs. Isolation is for development, not an OS sandbox. The launcher discards the directory on exit, **after** the optional second launch. Native recovery checkpoints use the launcher's private workspace, never Pi's session files.

[The canary](real-pi-check.ts) checks the untrusted-project shield and its hint without changing trust. It holds real streams at deterministic points, sends steering and follow-up messages, works in another session, aborts, and kills only the selected Pi child. It checks that Retry keeps a newer draft without replaying the failed turn. It creates a third session from the composer, archives a background session, closes the window, checks that Bun and Pi exited, relaunches, restores the archived session, opens all three histories and sends another message. It checks model submissions and the actual Pi JSONL prompt order, allowing an interrupted turn to be absent but never duplicated.

## Reliability checks

Use the same real-Pi environment as above. Run the window suites serially.

```sh
bun run test:gpui:reliability
TAU_GPUI_STRESS_SEED=13459 bun run test:gpui:reliability
bun run test:gpui:ssh  # Linux loopback only
```

- [Host recovery](recovery-check.ts) kills Bun, suspends it while typing and interrupts a queued turn. Restart is explicit. The replacement must preserve both sessions' drafts and make uncertain work reviewable, not automatically submit it. [Native crash](crash-check.ts) also checks competing instances, interrupted streams, child cleanup and a corrupt checkpoint that requires repair before restart.
- [Stress](stress-check.ts) randomizes the launch and completion order of three concurrent sessions and selects abort and process-kill targets from a repeatable seed. Each run checks 25 real model requests against synthetic answers, over 1,000 model deltas, four interruptions, cold-reopened drafts, JSONL turn order and process exit. This is a bounded fault test, not a long soak or a speed measurement. [Reading position](anchor-check.ts) exercises reflow above a parked reader, wheel input and Jump to Latest.
- [Loopback SSH](loopback.ts) requires Linux, OpenSSH client/server, Bubblewrap with unprivileged user namespaces and a Node version with `process.execve`. The fixture pins a disposable host key, binds to IPv4 loopback, and uses a fixed private SSH configuration and a separate remote home. No external destination is enabled. [The canary](ssh-check.ts) checks real Pi streaming, queues, dropped SSH, local work while disconnected, explicit Reconnect and cold reopening. [Attachment staging](attachment-check.ts) separately verifies exact file bytes through the real helper without submitting a prompt. This is an opt-in driver probe, not attachment UI.

## Long histories and desktop benchmarks

At 96 messages the transcript switches to GPUI's variable-height list. It renders a bounded region around the reader, estimates unknown heights and saves parked positions by message identity and offset, not by retaining old transcripts. Short conversations keep the continuous column. Find still searches the complete model.

- `bun run test:gpui:bench` checks synthetic fixture equality and Linux process accounting without running a desktop.
- `bun run test:gpui:history` uses the real-Pi prerequisites on Linux. It exercises 5,000 messages, bounded mounted rows, offscreen search, a draft, session switches, resizing, wheel input and Jump to Latest.
- [Desktop comparison](bench/README.md) describes the matched release workflows, isolated X11 requirements, measurement limits and adoption criteria. [Milestone 3 results](bench/RESULTS.md) cover Linux only.

## Architecture and limits

- [The Rust backend](../src-tauri/src/lib.rs) defaults to the `tauri-app` feature. The GPUI binary links the same package without that feature, so its dependency graph needs no Tauri, webview, or historical GPUI patches. The [alternate entry point](../src-tauri/src/runtime.rs) requires an isolated local profile even in optimized builds. Tauri keeps its existing profile selection and diagnostics.
- [session.ts](session.ts) calls [useTau](../src/composables/useTau/index.ts). The controller still owns RPCs, generations, queues, workflow replacement and recovery. In real mode [host.ts](host.ts) installs a [native transport](../src/lib/native-transport.ts); only fixtures use the mocked Tauri registry and browser globals. In Tauri the same calls default to the existing invoke and event APIs.
- [bridge.rs](src/bridge.rs) multiplexes actions, render frames, native commands, replies and Pi events over Bun's stdio. [Workers](src/backend.rs) serialize calls per runtime off the UI thread. Only display updates may be coalesced. Transcript updates reuse unchanged prefixes within the same target, and the reader applies every delta before replacing pending display frames.
- The [formatter](format.ts) delegates block parsing and language highlighting to one [Bun worker](render-worker.ts). It uses Marked, the Vue highlighter and Pele with [shared diagram limits](../src/lib/diagram-options.ts), not browser HTML. Only the latest target's results are applied. At most 128 distinct candidate texts (131,072 UTF-16 code units each) and an 8 MiB layout budget are considered per view. Work exceeding five seconds falls back rather than blocking the controller.
- [Diagram normalization](diagram.ts) resolves theme colors and validates SVG. [Rust rasterization](src/raster.rs) rechecks resources, disables image loading and runs off the UI thread. Up to 24 recent distinct drawings share a 16-megapixel cache, with a four-megapixel cap per drawing. Budget limits can leave older diagrams as code.
- Draft edits identify their owning controller; sends also check runtime generation, session identity and draft text. An acknowledgement means dispatch, **not** Pi completion. Each pipe has contiguous frame numbers and a 32 MiB frame cap. [Protocol checks](protocol-check.ts) inject malformed, premature, dropped and duplicated input. Reader failure or lost reliable delivery closes the host. A half-second heartbeat detects an unresponsive event loop after about six seconds; startup also has a 25-second first-view deadline. Stale callbacks cannot enter a new host epoch. Linux binds direct children to their launching threads; abrupt exit on macOS remains unverified.
- In isolated mode [the journal](src/drafts.rs) overlays pending native edits on [controller snapshots](drafts.ts). The bridge checkpoints a send as uncertain **before** writing it to Bun. [Storage](src/recovery_file.rs) uses a versioned, 8 MiB, private file with atomic replacement under a single workspace lease. The file is unencrypted and may contain synthetic message text. Invalid checkpoints block recovery rather than being overwritten. An abrupt native crash can recover the last committed checkpoint, not necessarily keystrokes still in memory. The journal covers text drafts, queued and failed messages, not open dialogs, files, or running tasks. Review the persisted history before manually retrying. No recovery across disposal of the launcher's test directory.

### Migration checkpoints

- [x] Unpatched native stack, shared controller and repeatable native workflow tests.
- [x] Open, create, send, queue, interrupt, recover and reopen local Pi sessions through shared Rust code in a disposable profile.
- [x] Inventory Vue components and correct major workspace, composer, transcript, extension, recovery and interaction deviations in the current local scope.
- [x] Exercise loopback SSH, host death, restart-safe text drafts, concurrent streaming and fault injection in isolated profiles.
- [ ] Compare complete release builds on macOS, including Bun. Measure typing during streaming, long transcripts and session switches before deciding whether the gains justify packaging another process.
- [ ] Close remaining [parity gaps](PARITY.md): first run, trust and project lifecycle, SSH UI, attachments and file viewing, rich rendering, large-list behavior, remaining extension/command variants, settings, updates, reporting and OS integration.
- [ ] Soak test interruption, cleanup, concurrency, cold restarts and long histories.
- [ ] Produce an independently installable macOS candidate with isolated storage and rollback. Keep Tauri runnable throughout.
