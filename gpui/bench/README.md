# GPUI desktop benchmarks · Linux X11

Opt-in engineering measurements of an optimized GPUI/Bun window, real Pi and a scripted loopback model. No provider calls or production profiles. The executable reads source and dependencies from the checkout; it is not a bundled candidate. These measurements are not a shipping target or CI timing gate, and do not establish macOS performance.

## Run

Use a disposable Linux X11 desktop **dedicated to this test**. The probe injects real pointer and keyboard events, changes focus and window geometry, and assumes the reference light theme, US keyboard, scale 1, 96 dpi and at least 1440 × 1000. Do not interact while it runs. Requires XTest, Xlib headers, `cc`, `xdotool`, readable `/proc/*/smaps_rollup`, Node, Bun, Pi 1.10.0 and GPUI build prerequisites. The disposable home and workspace do not isolate display or session sockets.

```sh
bun install
(cd gpui && cargo build --release --locked)
export TAU_PI_PATH=/absolute/path/to/pi-coding-agent/dist/bundle/cli.js
export TAU_BENCH_X11=1
bun --no-env-file gpui/bench/run.ts
```

Preflight, then measure at least ten runs serially with builds and other tests stopped. Capture each JSON result, preserve failures separately and never silently discard slow runs. Each run creates a fresh private four-history fixture and fresh processes, with potentially warm OS caches; this is not a machine cold boot.

```bash
(
  set -e
  umask 077
  results=$(mktemp -d)
  echo "$results"
  for i in {1..10}; do
    printf -v n '%02d' "$i"
    bun --no-env-file gpui/bench/run.ts > "$results/$n-gpui.json"
  done
  bun --no-env-file gpui/bench/summarize.ts "$results"/*.json
)
```

The summary accepts one or more GPUI run files and reports sample count, median and nearest-rank p95 for each metric. It rejects incomplete timing, primary PSS and CPU coverage. If discovery is incomplete only at the post-return memory checkpoint, it warns and omits that metric for the entire series, never dropping individual runs. Repeated observations are pooled within each workload. With ten launches, p95 for a once-per-launch metric is the maximum. Each sample verifies distinct sessions, Pi process ancestry and stable process identities. Group rows attribute cost: Bun runs the controller and formatting workers.

## Checks

`bun run test:gpui:bench` runs display-free synthetic fixture, process accounting and summary checks (plus soak-summary checks). Fixture generation itself is portable; the actual measurement runner requires Linux. `gpui/bench/reflow-check.ts` and `gpui/bench/window-check.ts` retain the separate GPUI mixed-history and window checks; follow their environment prerequisites.

## What is measured

- Launch starts just before spawning the app. Report first visible window separately from the first saved response and the model control. Startup includes window discovery and observation overhead. The content area is 1100 × 740.
- For individual interactions the X11 probe timestamps dispatch and polls small regions of the app's drawable about every 2 ms. `gaps` records the final observation intervals. `maxGaps` includes the largest interval anywhere in each action, including repeated keys. Both can increase under contention. This does **not** measure physical scanout. Regions are fixture-specific; inspect the windows after visual changes. Time the switched conversation's text, not an optimistic click or the title. Repeated response regions and the restored 16-character draft must reproduce the same binary glyph mask (32-bit fingerprint). These fixture-specific checks detect visible differences; they are not OCR or proof that every element has finished rendering. Reflow uses 830 and 1100 px widths. Diagram timing includes opening its saved session and waiting for rendered shapes, not just code or the parser.
- Type 16 glyphs at a nominal 105 ms interval, then submit. Repeat while Pi streams 120 scripted deltas spaced by at least 32 ms plus a distinctive final line. Wait for each glyph before issuing another; this is isolated key latency, not saturation throughput. Require an overlapping stream, one exact model request and matching persisted reply. Report actual emission duration. The final line's observed latency includes probe completion and scheduling. Return to the unsent draft after opening other sessions.
- Open a 5,000-message transcript of short plain-text turns, type five more glyphs and time the first visible change after a wheel step. This isn't sustained frame rate, a search benchmark or an archive benchmark.
- Sum proportional set size (MiB) across descendants, including Pi and Bun helpers. Sample with one, two and four live Pi processes. PSS divides shared pages among users and is not peak memory, GPU memory or private allocations. CPU is observed user + system time between snapshots, expressed as a percentage of **one core**. The idle interval is two seconds; the active interval covers the send, streamed reply and concurrent typing. The model, X server, compositor and measurement harness are outside the tree. Short-lived children absent at both endpoints cannot be measured. Coverage fields expose incomplete snapshots and process churn; don’t interpret missing PSS as zero.

## Sustained scrolling

Use the same prerequisites, but run a **separate series**:

```sh
TAU_BENCH_SUSTAIN=1 bun --no-env-file gpui/bench/run.ts
```

Set `TAU_BENCH_X11=1` as above. The regular workload continues up to typing in the long history. Instead of the single wheel action, the probe requests 160 upward XTest steps on a 50 ms schedule, without replaying missed slots or intentionally issuing catch-up pairs less than 45 ms apart. It checks window bounds before each dispatch attempt, then verifies ownership, focus and the pointer target under an X server grab. Use a dedicated, unobscured display. Server grabs, captures and synchronization can perturb the result. Injection time does not include every check under the grab.

The probe compares a 380 × 180 transcript region with the preceding sample, scheduling the next sample 7 ms after each capture, plus a final sample at least 250 ms after the last injection. It requires ≥144 steps sent, ≥16 changed samples, and >100 pixels different between the first and last samples. These are workload checks, **not** one-to-one event delivery, direction, distance, frame presentation, or proof of final settling. A change can be a redraw, frames can be missed, and motion beyond the tail is unobserved.

Retain `countSent`, `missed`, `samples`, `changedSamples`, dispatch intervals, maximum capture, injection and observation times, the longest unchanged interval during dispatch and the quiet tail. Compare change gaps with the actual dispatch schedule. Report the median of **per-run** p95 gaps, not a pooled percentile. CPU snapshots bracket the helper run, including setup, the observation tail and teardown. They cover the application tree, not the helper itself. A separate `scroll` result cannot be included in the latency summary. Never combine this workload with debug driver runs, screen recordings or a real trackpad trace.
