# Tau

A minimal, focused interface for [Pi](https://pi.dev). The Mac desktop app uses GPUI.

[Download](https://github.com/Destiner/tau/releases/download/v0.5.0/tau-0.5.0-apple-silicon.dmg) · macOS (Apple Silicon) · v0.5.0 (GPUI)

For the GPUI build, see [Build for Mac](gpui/mac/README.md). Quit all other copies of Tau before opening it. Projects and sessions are shared, but unsent drafts do not transfer between Tauri and GPUI.

<img width="1806" height="1169" alt="Screenshot 2026-09-09 at 21 45 44" src="https://github.com/user-attachments/assets/f6dc8915-b74c-40c3-b9e3-9c7600295f2d" />

## Features

- Projects with persistent sessions
- Remote projects via SSH
- Support for [Pi Extensions](https://pi.dev/docs/latest/extensions)
- Archived sessions
- Mermaid diagram rendering
- Steering
- Command palette and session search

The development build supports [attachments and local file previews](gpui/mac/README.md#attachments-and-previews). These are not included in v0.5.0.

## Development

```sh
bun install --frozen-lockfile
bun run gpui         # Synthetic workspace, no real Pi or Tau data
bun run build:macos  # Apple Silicon: build gpui/target/bundle/Tau.app without installing it
```

See [GPUI development and tests](gpui/README.md). The Mac bundle uses installed Pi and real Tau data. The synthetic workspace does not.

### Tauri and browser development

```sh
bun install
bun tauri dev
```

Requires Node.js 22.18+ and Pi on `PATH` or `TAU_PI_PATH`. Each checkout/worktree starts its own
Vite server on an available port and passes that URL to Tauri; HMR uses the
same port. Use `bun tauri dev` (not `bunx tauri dev`) so the launcher manages
the server and URL together. Other commands, including `bun tauri build`,
pass through to the Tauri CLI unchanged.

Every Tauri dev process starts with disposable storage seeded with two sample
projects (`atlas` and `notes`) and five sessions. Pi still runs normally with your
existing auth, models, and extensions, but local transcripts and all Tau-owned
state belong to that process. Closing the app discards them; native restarts
(including Rust rebuilds) start fresh. Frontend HMR does not reset native storage.
Production builds always retain the existing persistent store.

`bun run dev` opens the same seed in a browser-only, in-memory playground with
local mock replies; each tab/reload starts fresh and needs no Pi installation.
`bun run repro -- <scenario>` keeps its explicit deterministic scenarios. Both
commands also use an available port. Playwright defaults to port 1420, builds and owns a fresh preview server for each automated run, and fails if that port is occupied; set `TAU_PLAYWRIGHT_PORT` to an unused port when needed.
See [development storage](docs/development-storage.md) for lifetime and isolation
boundaries. The staged [keyboard and command palette inventory](docs/keyboard.md)
documents the approved target keymap.

For a bundled build on an iPhone, see [personal iOS installation](docs/ios.md).

## Roadmap

- Search
- File explorer

## Non goals

- Support for other harnesses
- Integrated terminal and browser
- Debugging tools
- File editor

## Philosophy

Pi is good because it's lean, stable, and extensible. Instead of forcing opinions on you, it provides a solid core for the agent loop and an API surface for everything else. By saying no to a hundred things, it delivers something that everyone finds usable. For everything else, "There's an extension for that". That gives you a sense of ownership and doesn't lock you into bad decisions.

Tau builds on that idea and attempts to do the same at the UI level. Instead of shipping every feature, it focuses on the core things — sessions, models, and transcripts — and does them well. Something that you use 10 hours a day has to be fast, reliable, and provide a feeling of ownership.

Coding is changing every month now. The best coding tools are simple at the core and extensible at the edges. A lot of agent orchestration tools make a mistake of rushing to ship as many features with LLMs as physically possible. Half of those features become redundant within a month. The work is getting increasingly high level every month. Things like sophisticated code review tools, subagent visibility, and built-in VCS and project management integrations make less sense as models become more capable.

Also, no tabs.

## Inspirations

- [Zed](https://zed.dev)
- [Linear](https://linear.app)
- [iA Writer](https://ia.net/writer)
