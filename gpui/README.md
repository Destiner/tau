# Tau · GPUI spike

**Can native Tau use the current session controller instead of rebuilding it?** Yes, for the workflows below. GPUI Kit 1.0.0 renders the window on official GPUI 0.3.0 with no dependency patches. Bun runs the existing `useTau()` controller without a DOM or webview. This is a development executable, not a replacement for installed Tau.

| Vue in Chromium                      | GPUI on Linux                                |
| ------------------------------------ | -------------------------------------------- |
| [![Vue reference](vue.png)](vue.png) | [![Native window](preview.png)](preview.png) |

Same development seed, 1100 × 740. These are earlier real Linux captures, not a pixel-diff test or evidence for later additions. The current Vue app is authoritative. See the [desktop parity matrix](PARITY.md) for the inventory, evidence levels and remaining gaps. [Milestone 4](https://tau-gpui-816bb86c44.pages.dev/#workflows) exercises isolated project, settings, attachment and file-viewer workflows on Linux. [Milestone 5](https://tau-gpui-816bb86c44.pages.dev/#soak) covers longer sessions, [updated Settings](https://tau-gpui-816bb86c44.pages.dev/#settings-update) and a [new release comparison](bench/MILESTONE-5.md). Tauri remains the product.

## Apple Silicon app

Follow the **[Tau GPUI.app install and use guide](mac/README.md)**. This separate app uses installed Pi and production Tau projects, sessions and metadata at normal paths, including normal trust, credentials, settings writes and SSH. Existing work and settings are real; there is no private login, profile selection or migration. Never run it alongside Tau or open the same Pi session elsewhere: there is no cross-app writer coordination. GPUI text recovery and sidebar width alone use `~/Library/Application Support/tau/gpui`; Vue and GPUI do not exchange drafts. Settings → Providers manages the local Pi account, including API keys and browser sign-in. Use Pi for MCP sign-in. Attachments and file previews are not yet enabled on Mac. Tauri remains unchanged; full parity is not claimed.

## Run the synthetic preview from the repository root

```sh
bun install
bun run gpui
```

Use rustup (the toolchain pin is local to `gpui/`) and Bun on `PATH`. On macOS use the Xcode toolchain. Linux needs a working X11 display, graphics drivers and development libraries, including `libxkbcommon-x11-dev` on Debian. The first Cargo build is substantial. Run `bun run dev` separately for the Vue reference.

- By default the workspace, replies and Pi transport are synthetic and in memory. No real Pi process, SSH connection, Tau profile or user session files are used. Closing the app discards this synthetic workspace, including drafts. Synthetic settings management is not provider authentication, package installation or live MCP authorization.
- Try switching sessions with an unsent multiline draft, starting a new conversation, or stopping a streaming reply. Use Cmd (Ctrl on Linux) + K for commands, + P for sessions and + N for a new session. Cmd/Ctrl + . stops Pi even while a draft replaces the Stop button with Queue. Enter sends or steers, Shift+Enter inserts a newline and Cmd/Ctrl+Enter queues a follow-up while busy. The sandbox displays queued work but does not simulate Pi consuming it.
- While Pi is working, the eight-dot indicator gives way to the assistant’s reply. The horizontal queue shows steering first and numbered follow-ups second. Hover or focus a chip to read its full text. The × clears pending messages; stopping Pi does not clear them. Cmd/Ctrl+Shift+D reviews rejected messages without overwriting a newer draft.
- Hover or focus an eligible saved session to reveal Archive in place of its timestamp. The footer archive button or Cmd/Ctrl+Shift+H switches lists. Opening an archived session does not restore it; use Unarchive or send a message.
- Click a composer selector for the local popover. Cmd/Ctrl+Shift+M and +Shift+E open the searchable model and effort pages. Type `/` in the composer to browse commands and Tab to complete without sending.
- Use Cmd/Ctrl+Shift+P to switch projects, Cmd/Ctrl+Shift+R to rename a session and Cmd/Ctrl+Shift+U to mark it read or unread. Right-click a project for New Session or Rename Project; a session offers read/unread and Archive when eligible. Shift+F10 opens the focused row’s menu. Drag the grip that appears on project hover to reorder the whole group; Escape cancels. The palette also offers Expand/Collapse Project and Move Project Up/Down. Right-click selected text in a draft, rename dialog or extension field for Cut, Copy and Paste. Drag the divider or use the arrow keys when focused; double-click resets it.
- Cmd/Ctrl+F searches the active transcript. Enter and Shift+Enter step through matches, Escape closes search. Scroll back to park, or use Jump to Latest to resume following. A muted dot marks a running tool. Hover or keyboard-focus an expandable tool to see its chevron; click to inspect arguments and results. Cmd/Ctrl+Shift+B requests earlier messages when available.
- Hover a code fence to copy it. A closed `mermaid` fence can become an inline diagram. Expand it to pan by dragging or scrolling and zoom with Cmd/Ctrl+wheel. Click or press Escape to return. Invalid or incomplete diagrams stay readable as code.
- Extension prompts replace normal composition. A single-line answer submits with Enter; in a multiline editor use Cmd/Ctrl+Enter. Escape cancels a prompt. While a local Pi runtime is disconnected, Retry replaces the composer without discarding its draft. Cmd/Ctrl+Q or +W and window close share the quit guard, including background work, unacknowledged sends, attachment reads and settings at risk. Pending operations block confirmation; cancellation restores a still-valid origin rather than focusing behind a modal.
- `TAU_GPUI_SCENARIO=saved-session-conversation bun run gpui` expects exactly `Explain the fixture` and replies `Deterministic reply.`. Scenarios are strict scripts, not free-form chat. In gated scenarios F8 advances one fixture gate. See [window-check.ts](window-check.ts) for complete sequences.

## M4 reproduction scope

Use synthetic inputs only. [PARITY.md](PARITY.md) distinguishes exercised behavior from source review and unavailable operations.

- **Workspace:** first run and project actions use scoped choices and the shared controller. Removal rejects outstanding drafts, queues, attachment reads and active work. Arbitrary folders, imports, trust escalation and production profiles are not enabled.
- **Settings:** use the sidebar gear or press `Cmd/Ctrl+,` even when no project is open. The dialog uses `useAgentSettings` and guards unsaved changes on close, including backdrop clicks. Configured providers appear first. Model edits autosave in order. You can move rules, aliases and models outside the catalogue but cannot remove them here. Fix duplicate shortlists in Pi.
- **Settings scope:** the isolated helper can read settings and change the disposable shortlist only. Provider, MCP and package changes use the in-memory fixture. Use synthetic input only: the fixture simulates key entry and OAuth without opening a browser. Each extension has its own toggle; Update Source and Remove Source affect the whole source, including extensions hidden by search. Update All excludes local, missing and pinned packages.
- **Attachments and files:** the file picker, text excerpts, staging and previews use existing attachment logic. OS paste/drop and rejected-work review still need broader end-to-end coverage. Isolated local path intake and descriptor-safe project file reads are Linux-only. Previews are bounded text/raster views, not arbitrary resource loading or general document/media viewers. New UI and recovery probes do not establish production-file coverage.
- **Remote:** the dialog uses shared destination/directory state through the disposable loopback adapter. No arbitrary SSH destination or real-host authentication is enabled. Remote-file probes do not establish general remote viewer parity.
- **Platform:** macOS application-menu wiring is source-level only. Linux windows and Apple-label previews do not verify AppKit, IME, clipboard, gestures, accessibility or Retina behavior.

## Verification

```sh
bun run test:gpui          # TypeScript, controller, projections, formatting, recovery and protocol checks
bun run test:gpui:window   # real windows via the Kit stdin driver; needs a display
bun run test:gpui:features # M4 feature probes; real isolated Pi prerequisites below
(cd gpui && cargo fmt --check && cargo clippy --locked --all-targets -- -D warnings && cargo test --locked)
cargo test --manifest-path src-tauri/Cargo.toml --locked --no-default-features --lib
cargo test --manifest-path src-tauri/Cargo.toml --locked
```

[check.ts](check.ts) verifies draft isolation and stale actions, delivery, stale runtime output, steering/follow-up/clear/stop, a choice interrupting typing, process failure and retry, and delayed Plan → Implement replacement. Each scripted run must also satisfy the original [Pi scenario](../tests/support/pi-scenario) expectations. The window suite exercises actual keyboard and pointer input, focus, isolation of undo history, queuing, delivery, extension cancellation, recovery with two drafts, and navigating both workflow phases. It also checks sidebar archive eligibility, hover and keyboard focus, queue previews and scrolling at narrow widths, rejected draft recovery, activity labels, selector alignment, two-paragraph spacing and the transition from a full-height new-session editor to a docked composer.

The [extension fixture](extension-success-check.ts) exercises 14 exact answers, cancellation, whitespace and stale prompts with keyboard and pointer input. [Selection checks](selection-check.ts) drag across headings, mixed and nested lists, code, wrapped lines and paragraph gaps in both directions. [Table checks](table-check.ts) copy full and partial table ranges in reading order. Simple inline tables use up to 512 separate text views with 128 KiB total cell data. Links, complex cells or larger layouts retain the original Markdown renderer and its single-cell selection limit.

[Presentation checks](mac-check.ts) test compact Rename and Retry padding, expanded session ages and the individual keys in palette shortcuts. Use `TAU_GPUI_MAC_PREVIEW=1 bun run test:gpui:window` to exercise the Mac labels in the driver on Linux; the dispatch modifier remains Ctrl. [Markdown window checks](markdown-check.ts) cover nested task layout, code clipboard round-trips and diagram interactions. [Rendering](rendering-check.ts) and [worker](format-check.ts) checks exercise fixtures without a display.

[Projection checks](projection-check.ts) cover display metadata, stale commands, rename ownership, superseded incidents and dialog identity. [Workflow checks](workflow-check.ts) include interrupted typing, rejected prompt answers, loading vs empty vs recovery states, compaction, history search and automatic retry. The window suite also exercises same-batch typing after Enter, tool disclosure, project switching, modal focus, resizing and busy quit. [Menu and dialog checks](polish-check.ts) and [option checks](options-check.ts) cover keyboard traps, target selection, editable text menus, rename limits, mixed-height slash lists, selector confirmation and palette dimensions. These are selected workflows, not exhaustive coverage of the [browser suite](../tests/e2e).

## Isolated Linux Pi fixture

This section and the reliability checks below describe disposable Linux development fixtures, not the Mac app's production services.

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

Use the same real-Pi environment as above. Run the window suites serially. Pass `--no-env-file` to the outer Bun process as well to avoid loading checkout dotenv files.

```sh
bun --no-env-file run test:gpui:reliability
TAU_GPUI_STRESS_SEED=13459 bun --no-env-file run test:gpui:reliability
bun --no-env-file run test:gpui:ssh  # Linux loopback only
```

- [Host recovery](recovery-check.ts) kills Bun, suspends it while typing and interrupts a queued turn. Restart is explicit. The replacement must preserve both sessions' drafts and make uncertain work reviewable, not automatically submit it. [Native crash](crash-check.ts) also checks competing instances, interrupted streams, child cleanup and a corrupt checkpoint that requires repair before restart.
- [Stress](stress-check.ts) randomizes the launch and completion order of three concurrent sessions and selects abort and process-kill targets from a repeatable seed. Each run checks 25 real model requests against synthetic answers, over 1,000 model deltas, four interruptions, cold-reopened drafts, JSONL turn order and process exit. This is a bounded fault test, not a long soak or a speed measurement. [Reading position](anchor-check.ts) exercises reflow above a parked reader, wheel input and Jump to Latest.
- [Loopback SSH](loopback.ts) requires Linux, OpenSSH client/server, Bubblewrap with unprivileged user namespaces and a Node version with `process.execve`. The fixture pins a disposable host key, binds to IPv4 loopback, and uses a fixed private SSH configuration and a separate remote home. No external destination is enabled. [The canary](ssh-check.ts) checks real Pi streaming, queues, dropped SSH, local work while disconnected, explicit Reconnect and cold reopening. [Attachment staging](attachment-check.ts) separately verifies exact file bytes through the real helper without submitting a prompt. That earlier evidence is an opt-in driver probe, not evidence for the new attachment UI. The SSH script also includes [remote dialog](remote-check.ts) and [remote file](remote-files-check.ts) probes; their presence does not establish external-host support.

### Milestone 5 · Extended reliability

See [the soak and matched release results](bench/MILESTONE-5.md). On a dedicated Linux desktop, with the real-Pi prerequisites above:

```bash
bun --no-env-file run test:gpui:extended
bun --no-env-file run test:gpui:soak  # three-round smoke only
(
  set -eo pipefail
  umask 077
  out=$(mktemp -d)
  echo "$out"
  TAU_GPUI_SOAK_ROUNDS=361 TAU_GPUI_SOAK_INTERVAL_MS=20000 \
    bun --no-env-file run test:gpui:soak > "$out/rounds.ndjson"
  bun --no-env-file gpui/soak-summary.ts < "$out/rounds.ndjson" > "$out/report.json"
  bun --no-env-file -e 'if (!(await Bun.file(process.argv[1]).json()).atLeastTwoHours) process.exit(1)' "$out/report.json"
)
```

Do not merge stderr into the NDJSON. The [summary](soak/summary.ts) requires complete ordered frames, valid counts and resource samples, but only `atLeastTwoHours` establishes the duration. Keep the exit status, build identity and logs together. Use a stable checkout: GPUI starts Bun from source. Run without other native or benchmark jobs.

- [Mixed workload](soak-check.ts): one debug window, four isolated Pi processes, concurrent replies, queues, session changes, Settings, diagrams, Find, a 5,000-message history and a cold reopen. This fixture includes a tall turn and a thinking disclosure. [Resource samples](soak/resources.ts) include the GPUI process, Bun and four Pi children. Recorded CPU covers intervals between samples, not launch, first-round work or final shutdown.
- Extended checks: [composer readiness](focus-check.ts), [one long streamed reply](long-stream-check.ts), [repeated host restarts](recovery-cycle-check.ts) and [idle eviction](eviction-check.ts). They include exact saved turns, user-controlled recovery and process identity checks. Pi can append an initial thinking-level change even without a prompt; [the guard](soak/unmodified.ts) otherwise requires byte-identical histories for untouched sessions.
- The soak fails if sampled PSS exceeds 1,400 MiB or the descriptor count exceeds the initial sample by more than 16. These are test guardrails, not production limits or a substitute for examining trends.

## Long histories and desktop benchmarks

At 96 messages the transcript switches to GPUI's variable-height list. It renders a bounded region around the reader, estimates unknown heights and saves parked positions by message identity and offset, not by retaining old transcripts. Short conversations keep the continuous column. Find still searches the complete model.

- `bun run test:gpui:bench` checks fixture equality, Linux process accounting and both benchmark and soak summaries without running a desktop.
- `bun run test:gpui:history` uses the real-Pi prerequisites on Linux. It exercises 5,000 messages, bounded mounted rows, offscreen search, a draft, session switches, resizing, wheel input and Jump to Latest.
- [Desktop comparison](bench/README.md) describes the matched release workflows, isolated X11 requirements, measurement limits and adoption criteria. [Milestone 3 results](bench/RESULTS.md) cover Linux only.

### Milestone 4 verification notes

Three **GPUI-only** optimized Linux launches after the feature work used the same scripted desktop workflow as Milestone 3. All completed the 5,000-message round trip, restored draft and process checks. Pooled key-to-drawable p95 was 24.9 ms idle (48 keys), 29.6 ms streaming (48 keys) and 26.4 ms in history (15 keys). Median whole-tree PSS was 418.8 MiB at one session and 690.3 MiB at four. This is a smoke check, not a new paired comparison. See [M5](bench/MILESTONE-5.md) for matched launches.

The M4 window, features, history, Pi, reliability and loopback SSH suites passed serially. These observations informed M5:

- A delayed-host reproduction confirmed that the startup spinner can appear before the session accepts fixture commands. The Retry test now waits for the session title; the restored-attachment test waits for Send to be enabled.
- Earlier composer-focus timeouts in history and a sandbox window have no confirmed cause. Check launch and navigation under load; do not infer a fix from passing reruns. M5 also revisited the stress timeout at `round-2/send-2-reply` and measured sustained wheel input.

## Architecture and limits

- [The Rust backend](../src-tauri/src/lib.rs) defaults to `tauri-app`. The Mac GPUI app links it with `--no-default-features --features gpui-app`, sharing production services without Tauri APIs or a webview. Only the `--no-default-features` fixture runtime uses `cfg(tau_isolated)` and requires an isolated profile, including optimized builds. The GPUI crate's desktop feature is `app`; its Bun controller receives `TAU_GPUI_RUNTIME=app`, not inherited mode flags. Tauri keeps its existing behavior.
- [session.ts](session.ts) calls [useTau](../src/composables/useTau/index.ts). The controller still owns RPCs, generations, queues, workflow replacement and recovery. In real mode [host.ts](host.ts) installs a [native transport](../src/lib/native-transport.ts); only fixtures use the mocked Tauri registry and browser globals. In Tauri the same calls default to the existing invoke and event APIs.
- [bridge.rs](src/bridge.rs) multiplexes actions, render frames, native commands, replies and Pi events over Bun's stdio. [Workers](src/backend.rs) serialize calls per runtime off the UI thread. Only display updates may be coalesced. Transcript updates reuse unchanged prefixes within the same target, and the reader applies every delta before replacing pending display frames.
- The [formatter](format.ts) delegates block parsing and language highlighting to one [Bun worker](render-worker.ts). It uses Marked, the Vue highlighter and Pele with [shared diagram limits](../src/lib/diagram-options.ts), not browser HTML. Session changes reuse the worker, reset target-specific caches and reject obsolete results. At most 128 distinct candidate texts (131,072 UTF-16 code units each) and an 8 MiB layout budget are considered per view. Work exceeding five seconds falls back rather than blocking the controller.
- [Diagram normalization](diagram.ts) resolves theme colors and validates SVG. [Rust rasterization](src/raster.rs) rechecks resources, disables image loading and runs off the UI thread. Up to 24 recent distinct drawings share a 16-megapixel cache, with a four-megapixel cap per drawing. Budget limits can leave older diagrams as code.
- Draft edits identify their owning controller; sends also check runtime generation, session identity and draft text. An acknowledgement means dispatch, **not** Pi completion. Each pipe has contiguous frame numbers and a 32 MiB frame cap. [Protocol checks](protocol-check.ts) inject malformed, premature, dropped and duplicated input. Reader failure or lost reliable delivery closes the host. A half-second heartbeat detects an unresponsive event loop after about six seconds; startup also has a 25-second first-view deadline. Stale callbacks cannot enter a new host epoch. Linux binds direct children to their launching threads; abrupt exit on macOS remains unverified.
- In isolated mode [the journal](src/drafts.rs) overlays pending native edits on [controller snapshots](drafts.ts). The bridge checkpoints a send as uncertain **before** writing it to Bun. [Storage](src/recovery_file.rs) uses a versioned, 8 MiB, private file with atomic replacement under a single workspace lease. The file is unencrypted and may contain synthetic message text. Invalid checkpoints block recovery rather than being overwritten. An abrupt native crash can recover the last committed checkpoint, not necessarily keystrokes still in memory. The journal covers text drafts, queued and failed messages, not open dialogs, files, or running tasks. Review the persisted history before manually retrying. No recovery across disposal of the launcher's test directory.

### Durable identity and shutdown

Recovery is scoped to the disposable profile, not transient controller keys alone. Attachment records bind project path, connection, working directory and saved-session identity/path (or the explicit phantom identity). [Recovery](attachment-recovery.ts) checks these against the current workspace and history before restoring bytes; unresolved or uncertain work is reviewable, never automatically replayed. [Attachment storage](attachment-drafts.ts) validates the complete bounded private snapshot before exposing entries. Text and attachment checkpoints are separate and unencrypted; they are not a backup after the launcher deletes its directory.

On normal isolated quit, [the bridge](src/bridge.rs) sends a drain **after** the last action, keeping both pipes available for backend replies. [Bun](host.ts) drains finite local actions and [Settings teardown](settings.ts) while replies can still arrive. It stops admitting Pi events before the final attachment flush, rechecks local work and sends the terminal action ID and a fresh draft snapshot. It does not wait for arbitrary Pi turns to complete. The window stays open until the reader receives it, the child exits successfully, cleanup completes and the native journal saves. Drain and cleanup have separate three- and five-second deadlines; those do not bound filesystem calls. A [blocked final checkpoint](quit-failure-check.ts) shows a warning and disables Restart. Quitting again requires explicit **Quit Anyway** confirmation.

On host failure, cancellation starts immediately off the UI thread. [Backend teardown](src/backend.rs) closes queues and cancels the shared runtime before joining workers. Only confirmed cleanup permits manual host replacement. [Repeated crash checks](attachment-crash-check.ts) cover two controller failures and a cold reopen with text, original bytes and a separate background draft.

### Migration checkpoints

- [x] Unpatched native stack, shared controller and repeatable native workflow tests.
- [x] Open, create, send, queue, interrupt, recover and reopen local Pi sessions through shared Rust code in a disposable profile.
- [x] Inventory Vue components and correct major workspace, composer, transcript, extension, recovery and interaction deviations in the current local scope.
- [x] Exercise loopback SSH, host death, restart-safe text drafts, concurrent streaming and fault injection in isolated profiles.
- [x] Compare complete release processes on Linux ([measurements and limits](bench/RESULTS.md)).
- [ ] Compare complete release builds on macOS, including Bun. Measure typing during streaming, long transcripts and session switches before deciding whether the gains justify packaging another process.
- [x] Exercise the [M4 isolated workflows](PARITY.md): project lifecycle, loopback SSH, attachments and recovery, file inspection, archive windowing, table selection, prompt and command variants, settings and guarded shutdown.
- [ ] Resolve adoption gaps: arbitrary project/import and trust workflows, production attachments, authentication, genuine MCP/package management, updates/reporting and macOS integration.
- [x] Run the [isolated Linux soak](bench/MILESTONE-5.md), fault injection, eviction, cold restarts and sustained scrolling checks.
- [ ] Repeat extended use on a packaged Mac build and investigate unresolved intermittent failures.
- [x] Provide a [separately installable Mac app](mac/README.md). It now shares production Tau data and installed Pi; only native text recovery and sidebar width are separate. Keep Tauri runnable, but never run both apps together.
