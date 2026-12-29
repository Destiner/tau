# Diagnostics and historical cloud reports

## Current app boundary

The GPUI app does not expose the legacy cloud issue reporter, Linear/Grafana
connection setup or admin-mode telemetry UI. Do not direct users to a sidebar
reporter, a hidden unlock sequence or development-profile credential setup.
There is no local report inbox, telemetry archive, outbox or historical backfill.
Existing legacy files are not evidence of new collection and must not be deleted
as part of upgrading the app.

For current feedback, provide the app revision/version, macOS version, action,
expected behavior and actual behavior. Avoid credentials, profiles, raw
conversations, private paths and raw connection/provider errors. Automated
fixtures must use synthetic data and disposable accounts/profiles.

## Historical reports

Existing Linear reports and any retained Grafana diagnostics can still be useful.
Use the [triage skill](../.agents/skills/triage/SKILL.md) for authorized investigation.
Linear is the report/status source of truth; Grafana is read-only evidence, not a
local store to reconstruct. Agent MCP authorization is separate from app upload
credentials. Never inspect Keychain or ask for tokens in chat.

Legacy reports can include a stable report UUID, original UTC timestamp and Unix
nanoseconds, app version/environment and an explicitly included Pi session ID.
Their metadata footer starts with `Tau issue report`. Report descriptions were
separate from telemetry. Missing diagnostics do not establish that an operation
never happened: collection required both admin mode and a configured connection,
delivery was bounded/best-effort, and cloud retention may have expired. Do not
promise a fresh GPUI reproduction will populate those legacy streams.

## Privacy contract

Any diagnostics must remain bounded, content-free and best-effort. Never record
prompts, transcripts, drafts, tool/extension payloads, report descriptions,
file/clipboard contents, private paths, SSH commands or connection strings,
stderr, credentials, owner tokens or raw errors. Use reviewed operation names,
lifecycle states, timings, outcomes and counts. Reviewed session/runtime IDs are
log/span context, not high-cardinality metric labels.

Do not add persistent upload queues, local report mirrors, silent backfill or
simulated delivery. New collection or reporting would need an explicit product
and privacy design rather than restoring obsolete UI guidance.
