# Reproduction

Use deterministic browser fixtures for UI/protocol regressions, fake stdio for native process behavior, and explicit real-Pi canaries for installed-Pi contract drift. See [CI and test execution](ci-testing.md) for test strategy and [development storage](development-storage.md) for native profiles and browser sandbox behavior.

## Scenarios

Checked-in Pi scenarios run the real Tau app against development-only mocked Tauri IPC/events. Playwright and the interactive runner share typed tapes and a browser adapter; production bundles exclude both.

```sh
bun run repro -- --list
bun run repro -- saved-session-stale-generation
```

The runner validates the name, opens Vite's `?test-scenario=<name>`, and stops with Ctrl-C. Plain `bun run dev` uses a generic in-memory sandbox, not a scenario; it resets on reload. Playwright navigates directly to the scenario URL.

Use `--list` for the authoritative names and descriptions; `tests/support/pi-scenario/catalogue.ts` registers them. Inspect gates through the console API below. Read the selected tape and matching `tests/e2e/pi-scenario-*.e2e.ts` for exact prompts and gate order rather than maintaining a second walkthrough here. Coverage includes first run, archives, session replacement/registration, queues, prompt admission, interruption, compaction/history, extension prompts, retries, reload, and local/remote process failure. The `reload-resources`, `reload-rejected`, and `reload-busy` scenarios cover discovery, repeat reload, catalogue refresh, draft preservation, session switching, and busy rejection.

Control the selected scenario from the browser console:

```js
const repro = window.__TAU_PI_SCENARIO__;
repro.scenario();
repro.gates();
repro.timeline();
await repro.waitForGate('before-stale-generation-output');
await repro.releaseGate('before-stale-generation-output');
repro.verify();
```

`timeline()` shows ordered requests, outputs, and transitions; `verify()` stays incomplete until required requests, outputs, and gates finish. `nativeInvocationCount('register_session')` and `hasRegisteredSession('session-id')` inspect native fixture effects.

For `saved-session-stale-generation`, submit exactly `Explain the fixture`, wait for `Deterministic reply.`, then release the gate above. The stale delta must not change the UI. This minimized race deliberately has no prompt response or `agent_settled`; use `saved-session-conversation` for normal settlement.

## Authoring a regression

1. Inspect failure/journal context without copying private content into fixtures or diagnostics. Minimize the causal RPC exchange into a tape under `tests/support/pi-scenario/`.
2. Give it stable metadata, fixed runtime generations, ordered requests/outputs, and required gates. Match only meaningful fields; the engine captures generated request/runtime IDs and correlates responses. Never silently ignore unexpected requests.
3. Register it once in `catalogue.ts`. Native command fixtures belong in `src/dev/pi-scenario-adapter.ts`, outside the protocol engine.
4. Reproduce with `bun run repro`, then add a full-app test importing `tests/e2e/fixtures.ts` for completion and browser-error checks. Assert visible behavior, not controller internals; retain the scenario after proving it fails before the fix and passes afterward.

For gate/event-driven tapes, set `test.use({ pausedClock: true })` before navigation: real-time probes can otherwise overtake assertions and send unexpected `get_state`. Advance `page.clock` for timer behavior and between separate prompts so timestamps differ. Extension expiry and delayed replacement need an explicit clock policy. Use fake stdio—not browser mocks—to test native spawning, JSONL, event tagging, and process cleanup.

## Manual fixtures

- **Archive:** open `/?fixture=archive` in Vite for 2,500 synthetic sessions across three projects. Show Archived Sessions appends batches of 50; reopening resets the window. No real transcripts/metadata are used. Coverage lives in `archive-window.e2e.ts` and the isolated Chromium `archive-performance.e2e.ts`.
- **File previews:** check token colors in both appearances for short source and files above 20,000 characters, including the last line near 512 KiB. Also check wide code, Markdown links, image/PDF/media, local and remote directories, scrolling, Escape/close focus return, missing-file feedback, and snapshot cleanup. Regular files use private read-only snapshots and revoke access on close/replacement; local directories open in the OS, while remote directories copy their path. SSH needs non-interactive connections with quiet stdout. Format limits live in `src/lib/file-preview.ts` and `src-tauri/src/file_preview.rs`; browser coverage is in `tests/e2e/file-preview-*.e2e.ts`, `transcript-preview.e2e.ts`, and `markdown-preview.e2e.ts`.

## Real Pi compatibility canary

```sh
bun run test:pi-contract
```

Requires Pi on `PATH` or `TAU_PI_PATH`; reports the version and fails if missing/incompatible. It is excluded from default Bun, Playwright, and Cargo suites. It uses isolated temporary working/config/session directories in offline mode, disables tools and extension/resource loading, and passes no provider credentials.

Only read-only RPCs are sent: `get_available_models`, `get_commands`, `get_state`, `get_available_thinking_levels`, and `get_messages`. No prompts, command execution, model/provider calls, SSH, or external services. Assertions cover JSONL/process usability, dynamic response IDs, and consumed fields—not catalogue contents, provider names, paths, optional fields, or ordering. See `scripts/pi-contract.ts` for the exact isolation and checks.

### Desktop settings

`bun run test` includes deterministic settings-helper tests with isolated fake
SDK/CLI homes. `bun run test:e2e tests/e2e/agent-settings.e2e.ts` exercises the
production modal with a safe native mock: Home/workspace/SSH entry, private auth
prompts, cancellation, ordered autosave, stale read/reopen fencing, package
recovery and prompt/focus preservation. No real global files or accounts are used.

`bun run test:pi-settings-contract` is opt-in. It requires a manifest-bound direct
Pi Node launcher, accepting `--pi <direct CLI>` or `TAU_PI_PATH`. It creates a
disposable agent directory and local package, runs no provider requests, passes
no real credentials and removes its temporary files. It checks Pi 1.10.0 global
catalogue/configuration, scope writes/readback, and package/resource sibling
preservation. Unknown wrappers (including the Boat ASCII harness shim) fail
safely; selecting the direct CLI tests the installed SDK, not the wrapper.

A desktop browser/account smoke test is optional and user-controlled. Before
native experiments, explicitly isolate `PI_CODING_AGENT_DIR`; `bun tauri dev`
otherwise keeps real global Pi configuration. Check existing local and SSH
sessions, retained drafts, prompts and selected models before/after settings;
settings must never submit, reload or restart them automatically.

### Desktop attachments

Run `bun run test:e2e tests/e2e/attachments.e2e.ts` for deterministic local and
SSH browser peers. These check bytes, staging order, admission, cancellation,
queueing and failure recovery, not native drag or SSH transport.

`bun run test:pi-attachment-contract` launches an isolated local Pi, not a model.
It checks discovery, binary transfer, the optional event, command arguments,
temporary-file reads, retention through replacement/reload and EOF cleanup.
Verified with Pi 1.10.0; use `TAU_PI_PATH` to check another installation.

For a native smoke test, drop a screenshot and a file with spaces from Finder
into a new chat, paste another screenshot, browse and remove one, switch away
and back, then send. Compare file hashes on the Pi host, check original files
are unchanged and the checkout is clean. Repeat with desktop-only files in an
authorized SSH project, including Steer, Follow Up and a text command. Interrupt
the connection while sending and verify no partial or duplicate message, no
wrong-session delivery, and recovery without replay. Check temporary directory
cleanup on orderly shutdown.

### Opt-in reload compatibility canary

```sh
bun run test:pi-reload-contract
```

This separate, command-executing check explicitly loads Tau's bundled helper in
an isolated offline Pi process, with temporary HOME/config/session directories,
no inherited provider credentials, no tools, and unrelated resource discovery
disabled. It never modifies the installed Pi package or user settings. Controlled
fixture changes verify extension implementations, skill/prompt catalogue additions
and removals, an explicitly appended context file, repeat helper availability,
and unchanged identity/history. Context coverage uses `--append-system-prompt`,
not AGENTS.md discovery. Process shutdown and forced cleanup are bounded.
See `scripts/pi-reload-contract.ts` for the precise assertions. This is opt-in and
is not part of the read-only canary or default test suites.

For native manual verification, use disposable projects and resources: add/remove
an extension command, skill, prompt, and AGENTS.md, invoke `/reload` through the
menu and by typing, and confirm changes without a process/session restart. Check
conversation/reader position, another session, failed hooks, and reload-time
extension input. A real SSH host requires separate approved end-to-end validation;
local execution of generated SSH bootstrap scripts is not equivalent.

### Opt-in project trust canary

```sh
bun run test:pi-trust-contract
```

Requires a supported Node-based Pi installation on `PATH` (or selected with
`TAU_PI_PATH`) and `node` on `PATH`. The canary uses an offline Pi process with
disposable HOME, agent and session directories, no provider credentials or
tools, and one inert project-local skill. It checks the private report from Tau's
bundled extension and uses the native trust helper to inspect, grant, and read
back trust in the isolated Pi store. The initial process reports untrusted and
omits the skill from `get_commands`; it stays that way after saving and after
an explicit private reload. A fresh process reports trusted and lists the skill.
The skill is never invoked; only the known private reload command is executed.
No model is called, and no real Pi settings or trust store are modified.

This is a local compatibility check, not part of the default suites and not an
SSH or native UI test. For manual UI verification, use a disposable project and
agent directory: cancel without saving, then trust the folder and confirm that
the same session stays open with its shield. Reopen the dialog to check the saved
decision, then start a fresh Pi process to check skill discovery. Verify a live
SSH target separately using disposable paths and an isolated agent directory on
the remote account.
