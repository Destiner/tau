# Headless controller

Bun runs this TypeScript code in the GPUI host. There is no DOM, web app or
webview. The standalone `@vue/reactivity` package tracks state. Use
`lib/observation.ts` for batched watchers or synchronous ownership guards.

- `composables/state.ts` owns workspace, session, controller and draft state.
- `composables/useTau/` orchestrates actions for `gpui/session.ts`.
- `lib/pi/` manages the Pi RPC lifecycle, model scope, transcript hydration and
  error presentation. `rpc-bookkeeping.ts` correlates requests and timeouts.
- `lib/native-transport.ts` is the controller's command/event boundary. The
  host installs one endpoint for its lifetime. `dev/` provides synthetic
  transports and fixtures, never production persistence.

Key asynchronous work by controller, runtime generation and request identity.
Drop stale events before they mutate state. Preserve per-session drafts,
optimistic prompts, extension dialogs, and warm-runtime workflow context.
Transcript entries need stable identity across hydration and streaming.

Place focused Vitest tests beside the module as `*.test.ts`. Run one with
`bun x vitest run <path>`. Concurrency tests must prove a stale or cross-session
result cannot overwrite current state. Test projections and protocol changes
with `bun run test:gpui` and visible behavior in the appropriate GPUI window suite.
