# Development storage

## Synthetic workspace

`bun run gpui` starts an in-memory synthetic workspace. It does not start Pi, open
SSH, load a production Tau profile or use user session files. Closing it discards
its workspace and drafts. Settings management is simulated: use invented values,
not credentials. Scenarios selected with `TAU_GPUI_SCENARIO` are strict scripts;
see [reproduction](reproduction.md).

## Isolated Pi fixtures

`bun run gpui:pi` and the Linux real-Pi suites use a private temporary root and a
loopback provider. The launcher allowlists the environment and disables unrelated
tool/extension discovery. It does not import user projects or provider credentials.
The optional `--reopen` launch reuses that fixture only until the launcher exits;
then the temporary directory is discarded. Loopback SSH fixtures use disposable
host keys, configuration and a separate remote home, not arbitrary hosts.

Isolation is for development, not an OS sandbox. Follow the prerequisites and
limits in [GPUI development](../gpui/README.md#isolated-linux-pi-fixture). Contract
canaries use their own disposable HOME/agent/session directories. A manually
launched Pi with your ordinary environment is not equivalent isolation.

## Mac app and production data

`bun run build:macos` builds an app, not a disposable development profile. Both
`Tau.app` and the separately installable `Tau GPUI.app` preview use installed Pi
and real Tau projects, sessions, credentials, trust and settings writes. Never run
two copies together or open the same Pi session in another client. There is no
cross-app writer coordination. Do not use production profiles for automated probes.

Workspace metadata is in `~/Library/Application Support/tau/projects.json`.
Local project session metadata is `.tau.json` in Pi's sessions directory, beside
Pi-owned JSONL transcripts; remote records remain in `projects.json`. Existing
projects and sessions need no import/export step. Legacy app drafts are not
imported: save unsent work before upgrading. Preserve old profiles; app removal
or replacement is not permission to delete user data or sign out of Pi.

## Attachment drafts

Text and attachment recovery checkpoints and sidebar width live in
`~/Library/Application Support/tau/gpui`. They are private, unencrypted local
recovery data, not backups or transcript archives. Attachments are snapshots:
remove and reattach a file to pick up changes. Recovered entries are validated
against durable project/connection/session identity before bytes are restored.

A send is checkpointed as uncertain before dispatch. After a crash, inspect Pi's
history and recovered work before manually resending. Tau never automatically
replays uncertain messages. A native crash can recover the last committed
checkpoint, not necessarily keystrokes still in memory. Invalid checkpoints block
recovery rather than being silently overwritten. Text and attachment checkpoints
are separate; neither preserves arbitrary open dialogs or running Pi continuations.

Normal shutdown drains controller work and saves drafts before exiting. A failed
final checkpoint leaves a warning and requires explicit Quit Anyway; quitting is
not proof that every remote Pi/tool descendant exited. See
[durable identity and shutdown](../gpui/README.md#durable-identity-and-shutdown).
