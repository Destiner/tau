# Reproduction

Use synthetic GPUI scenarios for UI/controller regressions, fake stdio for native
process behavior, and explicit real-Pi canaries for installed-Pi contract drift.
See [CI and test execution](ci-testing.md), [development storage](development-storage.md)
and [GPUI development](../gpui/README.md) for the fixture boundaries.

## GPUI scenarios

```sh
TAU_GPUI_SCENARIO=saved-session-conversation bun run gpui
```

This strict scenario expects exactly `Explain the fixture` and replies
`Deterministic reply.`. In gated scenarios F8 releases one fixture gate. Inspect
`tests/support/pi-scenario/catalogue.ts` and the chosen tape for exact requests and
gates; [window-check.ts](../gpui/window-check.ts) shows complete native sequences.
The ordinary `bun run gpui` workspace is a free synthetic preview, not a scenario.
Neither uses production Pi data.

## Authoring a regression

1. Gather evidence without copying private prompts, transcripts or raw errors into
   fixtures or diagnostics. Minimize the causal RPC exchange to a deterministic
   tape under `tests/support/pi-scenario/`.
2. Use fixed runtime generations, ordered requests/outputs and required gates.
   Register the tape once in `catalogue.ts`. Never silently ignore unexpected
   requests or hide a race with arbitrary retries/delays.
3. Add a focused controller/projection check where appropriate, and a GPUI window
   check for visible behavior, focus, selection, scrolling or draft preservation.
   Follow the existing Kit stdin-driver checks in `gpui/`. Lower-layer assertions
   do not replace interaction coverage.
4. Prove the regression fails before the fix and passes after it. Use fake stdio
   for spawning, JSONL, event tagging and process cleanup. Use the disposable
   real-Pi fixtures for transport and history durability, not production profiles.

## Pi helper compatibility

### Desktop settings

`bun run test` includes deterministic settings-helper tests with isolated fake
SDK/CLI homes. GPUI settings checks cover controller lifetime, stale actions,
ordered autosave and window focus with synthetic inputs. These do not verify
live provider accounts or authorization callbacks.

`bun run test:pi-settings-contract` is opt-in. It requires a manifest-bound direct
Pi Node launcher, accepting `--pi <direct CLI>` or `TAU_PI_PATH`. It creates a
disposable agent directory and local package, runs no provider requests, passes
no real credentials and removes its temporary files. It checks Pi 1.10.0 global
catalogue/configuration, scope writes/readback, and package/resource sibling
preservation. Unknown wrappers (including the Boat ASCII harness shim) fail
safely; selecting the direct CLI tests the installed SDK, not the wrapper.

A live account smoke test is optional and user-controlled. Before manual native
experiments, explicitly isolate the HOME, agent and session directories; a source
build of the Mac app otherwise uses real global Pi configuration. Check existing local and SSH
sessions, retained drafts, prompts and selected models before/after settings;
settings must never submit, reload or restart them automatically.

### Desktop attachments

GPUI attachment controller and window checks cover bytes, staging order,
admission, cancellation, queueing and recovery with synthetic files. The
disposable loopback SSH suite separately verifies transport; neither establishes
Finder or clipboard behavior on Mac.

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
is not part of default test suites.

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
