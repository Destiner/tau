# Pi

## Desktop settings

Settings always addresses the account running Tau, including from Home and SSH
workspaces. It never writes project or remote Pi configuration. `⌘,` / `Ctrl+,`,
the application menu, palette and Settings buttons share one guarded action.
iOS does not expose this local-process surface.

The private bundled `agent-settings.mjs` helper runs in a neutral temporary
working directory against the SDK belonging to the resolved Pi launcher. It
uses the same Node/PATH and `PI_CODING_AGENT_DIR` resolution as local launches,
with project trust disabled. The helper validates the manifest's CLI/export,
installation identity, capabilities and configuration revision before writes.
Direct Node launchers and symlinks to them are supported. Ambiguous shell
wrappers are rejected rather than guessed; set `TAU_PI_PATH` to the installation's
direct Pi CLI. `NODE_OPTIONS` preloads are rejected for this boundary. An older
SDK can leave individual pages unavailable without blocking other capabilities.

The catalogue includes built-in providers/models and global `models.json`
entries, not session-only extension registrations. Browsing uses credential
metadata without executing command-backed keys. Providers with stored API keys,
accounts or external key configuration appear first under Configured. This is
not proof of live access, and selecting a default model does not count as a
connection. Pi owns credentials;
Tau passes interactive answers privately over helper stdin, never RPC transcripts,
arguments, telemetry or persistent Tau storage. OAuth links open externally.

Model shortlists autosave ordered canonical IDs without changing the current
conversation model. Existing patterns, thinking suffixes and unavailable entries
are retained when editing known models. Entries outside the catalogue can be
reordered but not removed here. Duplicate scopes must be edited in Pi.
Confirmed scope changes fence stale reads and update both local pickers. Auth and
resource changes invalidate inheritance into fresh local sessions, not warm
runtimes, SSH sessions, retained drafts or existing commands. Use a fresh session
or an intentional existing `/reload` when loaded resources need refreshing.

MCP browsing projects safe global metadata; it never runs `pi mcp list` or starts
servers. Eligible HTTP OAuth uses Pi's matching MCP manager callbacks; stdio,
fixed headers and provider-managed servers do not get fictitious sign-in actions.
Package browsing never installs missing sources or executes extensions. Updates,
removal and individual extension toggles use Pi's global package/resource semantics;
skills, prompts, themes and sibling filters are preserved. Each resolved extension
has its own row, including disabled ones. Updates and removal apply to the entire
source, even if search hides some of its extensions. Packages without extensions
retain a source row. Standalone global extensions have no source actions.
Installation, server-definition editing and project/SSH settings are out of scope.
Legacy global npm lookup is disabled rather than running an unbounded lookup.

The installed Pi **1.10.0** isolated settings contract is verified by
`bun run test:pi-settings-contract`; see [reproduction](reproduction.md). It does
not verify live accounts, remote providers, browser callbacks or every Pi release.
Reads, authentication and package work have separate bounded lifetimes. Closing
an owner cancels private work; uncertain writes require readback, not blind replay.

## Extensions

Tau delegates extension discovery and execution to Pi rather than implementing a separate extension runtime. Tau drives that runtime over Pi's RPC protocol.

This matrix describes Tau's extension compatibility with Pi 0.84.1. Queue controls additionally require Pi 0.84.4 or later for `clear_queue`. "Supported" means Tau either renders the feature or preserves Pi's runtime behavior. It does not mean every TUI-only presentation API has a Tau equivalent.

### Support matrix

- **Global and project extension discovery (supported):** Pi loads trusted extensions, settings, skills, models, authentication, and other resources.
- **Extension slash commands (supported):** Tau discovers them through `get_commands` and invokes them through `prompt`. Pi executes them instead of sending them to the model, so Tau does not show them as user messages.
- **Steering and follow-up messages (supported):** While Pi works, Enter steers at the next eligible boundary and Cmd+Enter (Ctrl+Enter on other platforms) queues a follow-up. Pi owns scheduling; the queue above the composer shows Pi's snapshots, not transcript entries.
- **Custom tools and tool lifecycle events (supported):** Tau renders normal tool start, update, end, and result events.
- **Tool hooks, including blocked calls (supported):** Pi runs extension hooks; blocked tools appear as failed tool results.
- **`select`, `confirm`, `input`, and `editor` (supported):** Tau renders the prompt at the end of the originating session's transcript, hides that session's composer until it resolves, and routes the response back to that runtime. The nonmodal prompt takes initial focus once unless a modal or command palette is open; it does not defer a focus grab until that surface closes. Updates and response failures preserve unrelated focus. Re-enabling a prompt repairs focus lost from its own disabled control only if focus has not moved elsewhere and no modal is open. Escape cancels the prompt when one of its controls is focused. Titles and messages render as markdown, with web links and local file paths clickable.
- **Repeated and background-session dialogs (supported):** Each session keeps its own prompt while hidden, so users can switch sessions freely. Stale requests are discarded after timeout, process exit, or generation changes.
- **`notify` (supported):** Tau renders transcript-local notices with their project and session origin, rendered as markdown. Successful compaction clears notices from the replaced transcript; notices raised afterward retain their position among continued output.
- **`setStatus` (deferred):** Tau ignores ordinary Pi TUI footer statuses. Tau's bundled helper uses one reserved status key to report effective project trust.
- **`setEditorText` / `set_editor_text` (supported):** Tau updates the originating session's draft even when that session is hidden.
- **Session replacement (`newSession`, `switchSession`, `withSession`) (supported):** Tau detects replacement identity, keeps it ephemeral until an assistant `message_end` plus an identity-scoped RPC barrier proves Pi persisted it, retires legacy rows Pi never saved, and does not force UI selection to follow the runtime.
- **Prompt reconciliation after a session replacement (supported):** Pi emits no replacement event, so Tau re-checks session identity when a command resolves, when a dialog is answered, and for a few seconds after a run settles.
- **Persistent custom session entries (preserved):** Pi owns the session file. Tau does not render custom entries in the transcript.
- **Session names (`setSessionName`) (supported):** Pi owns the name. Tau renames through `set_session_name`, treats `session_info_changed` as an invalidation, and reads the name with Pi's current session identity before adopting it. The session file's name remains authoritative over Tau's stored title.
- **Session lifecycle events and extension rebinding (supported):** Pi's runtime tears down and rebinds extensions around replacement.
- **Extension state held across a phase (supported):** An idle runtime is kept warm rather than stopped with its session, so a workflow keeps the session-opening context it can only hold in its own process.
- **Model registry/control and `pi.exec()` (supported):** These run inside Pi's normal services and credential environment.
- **`extension_error` (supported):** Tau shows reviewed generic failure copy in the session-owned fallback dialog; it does not expose raw event details.
- **`setWidget` and `setTitle` (deferred):** Pi may emit these RPC requests, but Tau currently ignores them.
- **`ctx.ui.custom()` and TUI components (deferred):** RPC returns `undefined`; Tau does not emulate Pi's terminal component system.
- **Custom message, entry, and tool renderers (deferred):** Tau uses its standard transcript and tool presentation.
- **Custom footer, header, editor, working indicator, and themes (deferred):** These are TUI presentation APIs.
- **Extension shortcuts, flags, and autocomplete providers (deferred):** Tau has no extension-facing controls for these APIs.
- **Extension installation or management UI (deferred):** Install extensions through Pi's normal global, project, package, or settings mechanisms.
- **Dedicated workflow dashboard (deferred):** Workflow phases appear as ordinary Tau sessions.

### Reloading Pi resources

Tau exposes **`/reload`** in the slash-command menu for the current session. Type the standalone command (surrounding whitespace is allowed) or select it from the menu. It reloads Pi's extensions, skills, prompts, and context files through Pi's own `ctx.reload()` API, without restarting Pi, replacing the conversation, or requiring model authentication. Arguments and similarly named commands retain their ordinary command/prompt behavior.

Tau bundles a private, versioned extension and explicitly passes it to local and SSH Pi launches. The visible alias is Tau-owned; the helper never registers Pi's native `reload` command. Nothing is installed into Pi's global/project discovery directories or settings, and ordinary Pi launches remain unchanged. Tau verifies helper discovery before dispatch and fails closed if it is missing or ambiguous. The helper's source is embedded in the native binary; it needs no separate package installation.

Reload is unavailable during generation, compaction, or another incompatible transition. Tau never queues or automatically replays it. The owning composer shows progress, remains editable, and blocks mutating submissions until acknowledgement and state/history/resource-control refreshes finish. Other sessions remain usable, including extension prompts raised by the reloaded runtime. Reload does not recover failed intended model setup or submit a retained draft.

Pi deliberately invalidates and recreates its extension runtime. Extension closures and workflow continuations may be lost, just as with native Pi `/reload`; session files and conversation history remain Pi-owned. Terminal themes, shortcuts, and other TUI-only presentation are not emulated. Reload hooks can themselves change session identity; Tau preserves its normal replacement handling.

Command rejection restores the submitted text without replacing newer draft text. Extension errors remain visible even when Pi acknowledges the command as handled. A dispatch deadline (30 seconds) or resource-refresh deadline (10 seconds) means the outcome is **unknown**, not cancelled or rolled back. Supported extension input pauses that deadline. Tau keeps mutations blocked until late completion is reconciled or **Recover Pi Runtime** explicitly stops/reopens the runtime; recovery never replays the command. Read-refresh failures also require explicit recovery rather than retrying reload.

Reload compatibility is exercised with `bun run test:pi-reload-contract` (see [reproduction](reproduction.md)). The real-Pi reload check was verified on Pi 1.4.0; the older 0.84.x baseline and a real SSH host have not been empirically verified for this feature.

### Desktop file attachments

Drop regular files on the conversation or paste a screenshot in the composer. Tau snapshots the selection (up to eight files, 16 MiB each, 32 MiB combined); duplicates and empty files are allowed. Folders aren't traversed. Nothing goes to Pi before Send, Steer or Follow Up. A file alone is sendable. Remove attachments before standalone `/reload`.

The bundled helper runs on **Pi's host**, local or SSH. Tau checks fresh command discovery before sending `/tau-internal-attachments-v1 <random-batch-uuid>`. Private Pi UI input requests ask for a manifest, then base64 chunks of up to 256 KiB of raw data over the existing RPC connection. Bytes never appear in the command or model prompt. Both ends check order, sizes and SHA-256. The helper atomically publishes the batch outside the project, with private, numbered filenames. Tau requires both a matching status and command completion; transfer limits are 15 seconds idle and 120 seconds total. A failed or cancelled transfer doesn't submit the message.

After staging, Tau appends `Attached files:` and the ordered absolute Pi-host paths, one per line, to the user's text. A bare slash command gets a space before the suffix so Pi passes it to the command handler. Commands with arguments and ordinary messages get a blank line first. Tau shows attachment chips instead of this suffix. Pi can retain paths and tool results in history. These are files for tools to read, not inline image blocks or a promise of model support. Published files survive Pi resource reloads and session changes in that process, **not** a runtime restart. A process accepts up to 256 batches and 512 MiB of published files.

Tau releases its draft after actual message admission, not when staging ends. Rejected sends preserve the original draft separately from newer edits. Check Pi's history before restoring and resending an uncertain submission. No message is replayed automatically. See [draft storage](development-storage.md#attachment-drafts).

#### Optional extension handoff

Before returning staging success, the helper emits `tau:attachments:staged:v1` on `pi.events`. The payload is:

```ts
{
  sessionId: string;
  batchId: string; // UUID v4
  files: {
    name: string;
    path: string;
    size: number;
    sha256: string;
  }
  [];
  suffix: string; // "Attached files:\n" + files.map(f => f.path).join("\n")
}
```

Names are sanitized, sizes are bytes and SHA-256 is lowercase hex. This event is **not authorization to start work**. An extension routing tools to another filesystem (e.g. Boat) must correlate a fresh batch with the originating submission and session, transfer and verify those specific files, and substitute sandbox paths before use. Never upload arbitrary paths from user text or history. Pi resolves extension commands before the input hook: capture the batch in the `/implement` handler before replacing the session, then transfer once the target sandbox is known. Tau does not provision or upload to a second sandbox.

### Project trust

An amber shield means the active Pi process reports that the project is untrusted. It does not mean there is no saved grant. Tau shows no shield for trusted sessions or when trust is unknown, including sessions that are not running. Trust controls whether Pi loads project resources such as skills and executable extensions; it is not a tool sandbox.

**Trust** saves a decision in Pi's own trust store for the exact canonical folder on the machine and account running Pi, including the SSH account for remote projects. Tau checks the folder, Pi installation, and agent directory (including `PI_CODING_AGENT_DIR`) against the live runtime before using that installation's public SDK. If the runtime or target changes after inspection, the confirmation cannot be reused. Pi can inherit decisions from parent folders and apply nearer decisions. Tau does not write to a parent folder or maintain its own trust store.

Saving does not reload or restart Pi, interrupt work, or change any running session's effective trust. The shield remains while that process reports untrusted, even after `/reload`. A fresh process evaluates trust again and discovers its own commands; an existing grant is not a guarantee that launch or extension overrides will permit project resources.

The indicator requires Pi's effective-trust extension API. Saving also requires a supported launcher and trust-store SDK; if Tau cannot establish compatibility, use interactive Pi's `/trust` on the same machine and account where available. If a save outcome is unconfirmed, recheck the saved decision before retrying. The [opt-in trust canary](reproduction.md#opt-in-project-trust-canary) verifies the local helper and runtime contract on Pi 1.5.2, not older Pi versions or a live SSH connection.

### Initial model setup recovery

Before sending a new session's first ordinary message or skill, Tau applies its selected model and effort. A rejected or timed-out setup preserves the editable draft and shows a session-local notice above the composer, not a dialog or persisted transcript entry. Tau reads actual state and effort capabilities without sending a prompt or hydrating history; those reads never silently accept a fallback model as the intended selection.

Ordinary messages and skills stay blocked until **Retry Setup** or a deliberate model-picker change succeeds and readback confirms the settings and capabilities. Recovery never sends the draft; submit it deliberately afterward. Independent extension commands remain available because Pi executes them without a model request. Authentication guidance refers to the Pi provider login on the machine running Pi (local or remote); Tau does not manage OAuth or infer token expiry. Provider failures that occur only when a request reaches the provider remain Pi's responsibility.

### Local compaction failures

Tau-local compaction failures remain in the live session's transcript across later runs and history refreshes. Successful compaction or session identity replacement clears them. They are not persisted to Pi session files and do not survive app restart.

### Queue delivery and lifetime

While a saved session is working, Tau sends ordinary `prompt` requests with `streamingBehavior: "steer"` or `"followUp"`. Pi decides whether the message is queued or starts an ordinary run if it became idle. Steering messages are delivered as separate user messages together at Pi's next eligible turn boundary; follow-ups run one at a time after the current work. Shift+Enter inserts a newline. Idle submissions use the ordinary prompt path; extension slash commands are not run immediately from the busy queue path.

Queueing remains available during threshold or overflow compaction only when Tau observed compaction begin during an active run. Manual, pre-run automatic, and unknown compaction (including compaction discovered only from a state snapshot) keep the composer editable but block sending. The draft can be sent deliberately after compaction and transcript reconciliation finish; Tau never replays it automatically. Queue admission is checked again after asynchronous mode preparation. If Pi's state changed, Tau recovers the draft instead of falling back to an ordinary prompt. Once a request crosses the bridge, Pi may become idle before handling it; Tau waits for its acknowledgement without resending or projecting an ordinary transcript row.

Before a session's first queue submission, Tau checks Pi's `get_state` modes and sets steering to `all` and follow-ups to `one-at-a-time` if necessary. Pi persists these mode changes as defaults for the relevant local or remote account; they can affect other Pi processes. Tau does not restore old modes because doing so could race with those processes.

**Clear All** issues Pi's `clear_queue` once for both groups. It does not stop the current run, undo messages Pi already selected for delivery, or re-add remaining text. A rejected command shows an in-place upgrade/retry message rather than simulating removal. **Stop** aborts only current work and never clears either queue. Pending messages survive switching between live, warm sessions, but are not stored by Tau or automatically replayed after a process exit, replacement, reconnect, or app restart. Lost queue work gets session-local feedback. A queued but idle runtime is protected from idle eviction.

### Runtime lifetime

Pi supplies `ExtensionCommandContext` (which can open sessions) only to command handlers and `withSession` callbacks. Tool/event handlers receive `ExtensionContext`, which cannot. Workflows must retain the opening context in the Pi process across phases. Reopening a session file restores transcript, marker entries, and name, **not** this handoff. Tau keeps idle runtimes warm and evicts least-recently-active ones only past a limit. After app exit, SSH loss, or eviction, the workflow must resume through its own command.

A new webview claims the application-wide Pi runtime before workspace/session loading. Replacing a claim fences its commands and cancels pending embedded SSH launches. It waits for managed direct children and embedded transports to close; cleanup failure blocks startup to prevent dual frontend ownership. Reinitializing the same document retains its warm runtimes.

Orderly stops, including app exit, eviction and frontend ownership replacement, close Pi’s input first and allow up to one second for the runtime to exit. Cleanup then kills and reaps remaining direct children or shuts down embedded SSH connections, with a three-second total budget shared across a bulk stop. App-exit cleanup remains best-effort. Success confirms only local teardown, not the exit of remote Pi or tool descendants. This policy does not cover force-quit, crashes, sleep, or network partitions.

Remote Pi runtimes use dedicated SSH connections and 15-second server-alive probes with a count limit of three. Desktop uses OpenSSH with connection sharing disabled. iOS uses a pinned embedded transport that closes if the peer requests rekeying; see [iOS provisioning and verification](ios.md). Short-lived remote inspection commands have separate timeouts.

After a local Pi connection fails or an established remote connection exits, Tau keeps the session, draft, and interrupted transcript, clears live activity, and offers a session-local **Retry** or **Reconnect** action. Recovery waits for the old runtime to stop; selecting the session does not restart it. Recovery never resends prompts, queued work, or extension responses. Verified session files restore persisted history; unwritten sessions start fresh without replay. Initial local launch and setup failures retain their separate handling. A responsive SSH server cannot reveal a Pi process that is itself hung, and reopening cannot restore lost in-memory extension continuations.

### Live ownership of saved sessions

When a workflow command resumes an existing saved identity in a different
runtime, that live controller owns the saved row ahead of stopped or disconnected
copies. If two runtimes are live or starting, the most recent identity adoption
wins; navigation and late activity do not change ownership. Tau does not stop the
other runtime or move its extension dialogs: responses remain bound to the
originating controller and generation. Disposed controllers cannot own rows.
Drafts from inactive duplicates are appended to the owner's composer without
replacing its existing draft; drafts in other live runtimes remain untouched.

### Sessions Tau had archived

A workflow resumed by its own command re-attaches to the phase session that is already on disk, which may be a session the user archived in the meantime. Registering that identity is Tau adopting a session Pi handed it, so the row comes back out of the archive: a session Tau is showing has to be one the user can select and return to.

Adoption is limited to the identities Pi hands over — a replacement, the session a prompt just created, and the session an extension command leaves behind. Bootstraps and run-state polls only re-state a session Tau already opened, so a hidden session that keeps working does not put its row back on its own. Until Tau's registry agrees, the unregistered row stays in the sidebar, because it is the only handle on a session Pi is running.

Local registration stores the transcript path in the owning project's Tau registry, even when an extension saves the transcript outside that project's default Pi session directory. Tau lists only registered paths whose on-disk Pi header matches the registered identity. Older registry entries without a path still discover files in the default directory; a missing or mismatched explicit path never falls back to a different file. Pi continues to own the transcript itself.

### Sessions Pi never saved

Pi buffers new sessions until a finalized assistant message. `AgentSession` emits assistant `message_end` immediately before synchronously appending and flushing it to JSONL. Tau sends an identity-scoped RPC request at that event; its response is an ordering barrier after the append. Registration requires the same runtime generation, session id, and path on response. This also proves remote durability (Tau does not inspect remote files) and can make a tool-driven first run reopenable before settlement.

Command-created and replacement identities remain ephemeral before that boundary. User history, assistant start, streaming updates, custom entries, extension UI, notifications, and command-only runs such as `/usage` keep the live transcript usable but do not make the row reopenable. Navigation and idle eviction preserve a submitted extension command's provisional row and runtime until its reply and identity/history reconciliation finish. Failed reconciliation retains the row and retries only the reads when selected again, never the command. An empty same-identity command-only session is removed when left after successful reconciliation. A command that changes identity is a replacement instead: its empty successor remains selectable and warm even if command reconciliation overlaps settlement or another identity read. An empty history response does not prove that the replacement is finished or disposable. Post-settlement hydration remains a fallback when the earlier barrier was missed or failed, and settlement replacement checks still preserve a completed predecessor under its captured identity. Materialization verification makes bounded attempts; exhausting them does not prove that a real replacement will never start. Its provisional row remains selectable and its live runtime joins the ordinary warm-idle cache rather than being stopped immediately. The six-idle-runtime limit still applies: eviction, process loss, and app exit cannot preserve an in-memory workflow continuation. Ordinary unused and reconciled command-only sessions remain disposable; releasing a runtime can discard an identity that never crossed either verified boundary.

Opening one does not fail. Pi answers `--session` for a file it cannot find by starting a fresh session under the path it was given, reporting that path with a new session id, so the row reads back as an empty session wearing a different identity. Registering that identity would file a second session at the same path, and the row would mint one more on every visit.

Tau treats the requested path coming back under another id as Pi reporting that the session was never saved: it archives the row and presents the empty session Pi did open as an unsent session, which leaves no trace unless it is used. A replacement always brings its own path, so it is unaffected.
