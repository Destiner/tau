# Tau · GPUI desktop

GPUI Kit 1.0.0 renders the Mac desktop window on GPUI 0.3.0. Bun runs the `useTau()` session controller with standalone `@vue/reactivity` for state tracking. There is no Vue app, DOM or webview.

## Apple Silicon app

Follow the **[Mac build and use guide](mac/README.md)**. The production-identity `Tau.app` and the separate `Tau GPUI.app` preview both use installed Pi and production Tau projects, sessions and metadata at normal paths, including normal trust, credentials, settings writes and SSH. Existing work and settings are real; there is no private login, profile selection or migration. Never run two copies of Tau or open the same Pi session elsewhere: there is no cross-app writer coordination. GPUI text and attachment recovery and sidebar width use `~/Library/Application Support/tau/gpui`. Legacy drafts are not imported; save unsent work before upgrading. Settings → Providers manages the local Pi account, including API keys and browser sign-in. Use Pi for MCP sign-in. The Mac build supports file attachments and local text/PNG links.

## Run the synthetic preview from the repository root

```sh
bun install --frozen-lockfile
bun run gpui
```

Use rustup (the toolchain pin is local to `gpui/`) and Bun on `PATH`. On macOS use the Xcode toolchain. Linux needs a working X11 display, graphics drivers and development libraries, including `libxkbcommon-x11-dev` on Debian. The first Cargo build is substantial.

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

## Synthetic and isolated fixture scope

Use synthetic inputs only. These restrictions describe the fixtures, not the production Mac app.

- **Workspace:** first run and project actions use scoped choices and the shared controller. Removal rejects outstanding drafts, queues, attachment reads and active work. Arbitrary folders, imports, trust escalation and production profiles are not enabled.
- **Settings:** use the sidebar gear or press `Cmd/Ctrl+,` even when no project is open. The dialog uses `useAgentSettings` and guards unsaved changes on close, including backdrop clicks. Configured providers appear first. Model edits autosave in order. You can move rules, aliases and models outside the catalogue but cannot remove them here. Fix duplicate shortlists in Pi.
- **Settings scope:** the isolated helper can read settings and change the disposable shortlist only. Provider, MCP and package changes use the in-memory fixture. Use synthetic input only: the fixture simulates key entry and OAuth without opening a browser. Each extension has its own toggle; Update Source and Remove Source affect the whole source, including extensions hidden by search. Update All excludes local, missing and pinned packages.
- **Attachments and files:** the file picker, text excerpts, staging and previews use existing attachment logic. OS paste/drop and rejected-work review still need broader end-to-end coverage. The Mac app uses native descriptor-based snapshots; the isolated Linux fixture remains restricted to its own projects. Previews are bounded text/raster views, not arbitrary resource loading or general document/media viewers.
- **Remote:** the dialog uses shared destination/directory state through the disposable loopback adapter. No arbitrary SSH destination or real-host authentication is enabled. Remote-file probes do not establish support for arbitrary remote file viewing.
- **Platform:** test packaged macOS application-menu wiring on Mac. Linux windows and Apple-label previews do not verify AppKit, IME, clipboard, gestures, accessibility or Retina behavior.

## Verification

```sh
bun run test:gpui          # TypeScript, controller, projections, formatting, recovery and protocol checks
bun run test:gpui:window   # real windows via the Kit stdin driver; needs a display
bun run test:gpui:features # feature probes; real isolated Pi prerequisites below
(cd gpui && cargo fmt --check && cargo clippy --locked --all-targets -- -D warnings && cargo test --locked)
cargo test --manifest-path native/Cargo.toml --locked
```

[check.ts](check.ts) verifies draft isolation and stale actions, delivery, stale runtime output, steering/follow-up/clear/stop, a choice interrupting typing, process failure and retry, and delayed Plan → Implement replacement. Each scripted run must also satisfy the original [Pi scenario](../tests/support/pi-scenario) expectations. The window suite exercises actual keyboard and pointer input, focus, isolation of undo history, queuing, delivery, extension cancellation, recovery with two drafts, and navigating both workflow phases. It also checks sidebar archive eligibility, hover and keyboard focus, queue previews and scrolling at narrow widths, rejected draft recovery, activity labels, selector alignment, two-paragraph spacing and the transition from a full-height new-session editor to a docked composer.

The [extension fixture](extension-success-check.ts) exercises 14 exact answers, cancellation, whitespace and stale prompts with keyboard and pointer input. [Selection checks](selection-check.ts) drag across headings, mixed and nested lists, code, wrapped lines and paragraph gaps in both directions. [Table checks](table-check.ts) copy full and partial table ranges in reading order. Simple inline tables use up to 512 separate text views with 128 KiB total cell data. Links, complex cells or larger layouts retain the original Markdown renderer and its single-cell selection limit.

[Presentation checks](mac-check.ts) test compact Rename and Retry padding, expanded session ages and the individual keys in palette shortcuts. Use `TAU_GPUI_MAC_PREVIEW=1 bun run test:gpui:window` to exercise the Mac labels in the driver on Linux; the dispatch modifier remains Ctrl. [Markdown window checks](markdown-check.ts) cover nested task layout, code clipboard round-trips and diagram interactions. [Rendering](rendering-check.ts) and [worker](format-check.ts) checks exercise fixtures without a display.

[Projection checks](projection-check.ts) cover display metadata, stale commands, rename ownership, superseded incidents and dialog identity. [Workflow checks](workflow-check.ts) include interrupted typing, rejected prompt answers, loading vs empty vs recovery states, compaction, history search and automatic retry. The window suite also exercises same-batch typing after Enter, tool disclosure, project switching, modal focus, resizing and busy quit. [Menu and dialog checks](polish-check.ts) and [option checks](options-check.ts) cover keyboard traps, target selection, editable text menus, rename limits, mixed-height slash lists, selector confirmation and palette dimensions. These are selected workflows, not exhaustive product or platform coverage.

## Isolated Linux Pi fixture

This section and the reliability checks below describe disposable Linux development fixtures, not the Mac app's production services.

With Node, Bun, and Pi 1.10.0 installed, point `TAU_PI_PATH` at Pi's **bundled JavaScript entry point**, not a wrapper. Use a display and run the following from the repository root:

```sh
export TAU_PI_PATH=/absolute/path/to/@earendil-works/pi-coding-agent/dist/bundle/cli.js
bun run gpui:pi                 # interactive, real Pi + local echo model
bun run gpui:pi --reopen        # quit once to open the same workspace in a fresh app
bun run test:gpui:pi            # automated two-launch check; no input required
```

This mode runs Pi in RPC mode with the native Rust process manager, helper, workspace registry and saved transcripts. [The launcher](isolated-pi.ts) creates a private temporary root, uses an allowlisted environment, disables tool and extension discovery, and serves scripted OpenAI-compatible replies on a random IPv4 loopback port. It does not load your provider credentials, import your projects or connect over SSH. Use synthetic inputs. Isolation is for development, not an OS sandbox. The launcher discards the directory on exit, **after** the optional second launch. Native recovery checkpoints use the launcher's private workspace, never Pi's session files.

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

### Extended reliability

On a dedicated Linux desktop, with the real-Pi prerequisites above:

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

## Long histories

At 96 messages the transcript switches to GPUI's variable-height list. It renders
a bounded region around the reader, estimates unknown heights and saves parked
positions by message identity and offset, not by retaining old transcripts. Short
conversations keep the continuous column. Find still searches the complete model.

`bun run test:gpui:history` uses the real-Pi prerequisites on Linux. It exercises
5,000 messages, bounded mounted rows, offscreen search, a draft, session switches,
resizing, wheel input and Jump to Latest. `bun run test:gpui:bench` checks fixtures,
process accounting and summaries without running a desktop. Benchmark tooling is
GPUI-only; do not treat old cross-app results as current Mac performance evidence.

Composer-focus and scenario timing failures seen in earlier isolated runs have no
confirmed common root cause. Check launch/navigation under load rather than
inferring a fix from passing reruns. Wait for actual session/composer readiness,
not just a startup spinner, before sending fixture commands.

## Architecture and limits

- [The Rust service library](../native/src/lib.rs) has no application frontend. The Mac GPUI app enables `gpui-app` for production services. The default isolated fixture runtime uses `cfg(tau_isolated)` and requires an isolated profile, including optimized builds. The GPUI crate's desktop feature is `app`; its Bun controller receives `TAU_GPUI_RUNTIME=app`, not inherited mode flags.
- [session.ts](session.ts) calls [useTau](../src/composables/useTau/index.ts). The headless reactive controller owns RPCs, generations, queues, workflow replacement and recovery. In real mode [host.ts](host.ts) installs a [native transport](../src/lib/native-transport.ts); fixtures use their own synthetic command/event adapters. No DOM or webview is involved.
- [bridge.rs](src/bridge.rs) multiplexes actions, render frames, native commands, replies and Pi events over Bun's stdio. [Workers](src/backend.rs) serialize calls per runtime off the UI thread. Only display updates may be coalesced. Transcript updates reuse unchanged prefixes within the same target, and the reader applies every delta before replacing pending display frames.
- The [formatter](format.ts) delegates block parsing and language highlighting to one [Bun worker](render-worker.ts). It uses Marked, the shared highlighter and Pele with [shared diagram limits](../src/lib/diagram-options.ts), not HTML. Session changes reuse the worker, reset target-specific caches and reject obsolete results. At most 128 distinct candidate texts (131,072 UTF-16 code units each) and an 8 MiB layout budget are considered per view. Work exceeding five seconds falls back rather than blocking the controller.
- [Diagram normalization](diagram.ts) resolves theme colors and validates SVG. [Rust rasterization](src/raster.rs) rechecks resources, disables image loading and runs off the UI thread. Up to 24 recent distinct drawings share a 16-megapixel cache, with a four-megapixel cap per drawing. Budget limits can leave older diagrams as code.
- Draft edits identify their owning controller; sends also check runtime generation, session identity and draft text. An acknowledgement means dispatch, **not** Pi completion. Each pipe has contiguous frame numbers and a 32 MiB frame cap. [Protocol checks](protocol-check.ts) inject malformed, premature, dropped and duplicated input. Reader failure or lost reliable delivery closes the host. A half-second heartbeat detects an unresponsive event loop after about six seconds; startup also has a 25-second first-view deadline. Stale callbacks cannot enter a new host epoch. Linux binds direct children to their launching threads; abrupt exit on macOS remains unverified.
- In isolated mode [the journal](src/drafts.rs) overlays pending native edits on [controller snapshots](drafts.ts). The bridge checkpoints a send as uncertain **before** writing it to Bun. [Storage](src/recovery_file.rs) uses a versioned, 8 MiB, private file with atomic replacement under a single workspace lease. The file is unencrypted and may contain synthetic message text. Invalid checkpoints block recovery rather than being overwritten. An abrupt native crash can recover the last committed checkpoint, not necessarily keystrokes still in memory. The journal covers text drafts, queued and failed messages, not open dialogs, files, or running tasks. Review the persisted history before manually retrying. No recovery across disposal of the launcher's test directory.

### Durable identity and shutdown

Recovery is scoped to the current profile, not transient controller keys alone. On Mac the [native store](../native/src/runtime/attachment_store.rs) checks the leased recovery directory and streams bounded chunks over the bridge. The isolated Linux fixture uses its own disposable directory. Attachment records bind project path, connection, working directory and saved-session identity/path (or the explicit phantom identity). [Recovery](attachment-recovery.ts) checks these against the current workspace and history before restoring bytes; unresolved or uncertain work is reviewable, never automatically replayed. [Attachment storage](attachment-drafts.ts) validates the complete bounded private snapshot before exposing entries. Text and attachment checkpoints are separate, private and unencrypted. They are not backups.

On normal isolated quit, [the bridge](src/bridge.rs) sends a drain **after** the last action, keeping both pipes available for backend replies. [Bun](host.ts) drains finite local actions and [Settings teardown](settings.ts) while replies can still arrive. It stops admitting Pi events before the final attachment flush, rechecks local work and sends the terminal action ID and a fresh draft snapshot. It does not wait for arbitrary Pi turns to complete. The window stays open until the reader receives it, the child exits successfully, cleanup completes and the native journal saves. Drain and cleanup have separate three- and five-second deadlines; those do not bound filesystem calls. A [blocked final checkpoint](quit-failure-check.ts) shows a warning and disables Restart. Quitting again requires explicit **Quit Anyway** confirmation.

On host failure, cancellation starts immediately off the UI thread. [Backend teardown](src/backend.rs) closes queues and cancels the shared runtime before joining workers. Only confirmed cleanup permits manual host replacement. [Repeated crash checks](attachment-crash-check.ts) cover two controller failures and a cold reopen with text, original bytes and a separate background draft.

### Further verification

Packaged Mac checks must cover typing during streaming, long transcripts, session
switches, native clipboard/drop, IME, gestures, accessibility and extended use.
Linux fixtures, label previews and source review do not establish those properties.
Use disposable profiles for failure injection. See the [Mac guide](mac/README.md)
for current app behavior and [CI gates](../docs/ci-testing.md) for automated checks.
