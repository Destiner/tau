# Tau

A minimal, focused interface for [Pi](https://pi.dev). The Mac desktop app uses GPUI.

[Download](https://github.com/Destiner/tau/releases/download/v0.5.3/tau-0.5.3-apple-silicon.dmg) · macOS (Apple Silicon) · v0.5.3 (GPUI)

For the GPUI build, see [Build for Mac](gpui/mac/README.md). Quit all other copies of Tau before opening it. Existing projects and sessions remain available. Save unsent work before upgrading from an older app; legacy drafts are not imported.

<img width="1806" height="1169" alt="Screenshot 2026-09-09 at 21 45 44" src="https://github.com/user-attachments/assets/f6dc8915-b74c-40c3-b9e3-9c7600295f2d" />

## Features

- Projects with persistent sessions
- Remote projects via SSH
- Support for [Pi Extensions](https://pi.dev/docs/latest/extensions)
- Archived sessions
- Mermaid diagram rendering
- Steering
- Command palette and session search
- [Attachments and local file previews](gpui/mac/README.md#attachments-and-previews)

## Development

```sh
bun install --frozen-lockfile
bun run gpui         # Synthetic workspace, no real Pi or Tau data
bun run build:macos  # Apple Silicon: build gpui/target/bundle/Tau.app without installing it
```

See [GPUI development and tests](gpui/README.md). The Mac bundle uses installed Pi and real Tau data. The synthetic workspace does not.

The [keyboard and command palette inventory](docs/keyboard.md) documents the
keymap. See [development storage](docs/development-storage.md) for isolation and
recovery boundaries, and [CI and test execution](docs/ci-testing.md) for validation.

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
