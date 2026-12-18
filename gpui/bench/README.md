# Desktop comparison · Linux X11

This is an opt-in engineering benchmark, not a shipping target or a CI timing gate. It compares **actual optimized Tauri/WebKitGTK and GPUI/Bun windows**, with real Pi and a scripted loopback model. No Kit driver, browser sandbox, instrumentation in the apps, provider calls or production profiles. The GPUI executable still reads source and dependencies from the checkout. It is not a bundled candidate.

[Milestone 5 results and limits](MILESTONE-5.md) · [Historical Milestone 3 results](RESULTS.md) · [Milestone 3 desktop recording](https://tau-gpui-816bb86c44.pages.dev/#performance)

## Decision rule

For this investigation, a persuasive result would mean **at least 20% less total proportional resident memory** with one and four live Pi sessions, **p95 key-to-drawable latency ≤50 ms** even while streaming and in a long transcript, and no material regression in startup, switching or stream CPU. Flag a median slowdown if it exceeds both 10% and the noise allowance (10 ms for warm actions, 50 ms for first opens, five percentage points of one core for CPU). Inspect paired variation, stalls, missing processes and correctness failures before interpreting an average. These are screening criteria, not product requirements. A win on Linux is not sufficient for adoption; the relevant macOS release comparison, parity work, reliability soak and rollback remain separate gates.

## Run

Use a disposable Linux X11 desktop **dedicated to this test**. The probe uses real pointer and keyboard events, changes focus and window geometry, and assumes the reference light theme, US keyboard, scale 1, 96 dpi, at least 1440 × 1000 and the 25 px Adwaita GTK menu. Do not use a shared display or interact while it runs. Requires XTest, Xlib headers, `cc`, `xdotool`, readable `/proc/*/smaps_rollup`, Node, Bun, Pi 1.10.0 and both shells' build prerequisites. There are no privilege or WebKit sandbox overrides. The disposable home and workspace do not isolate display or session sockets.

```sh
bun install
bun tauri build --no-bundle
(cd gpui && cargo build --release --locked)
export TAU_PI_PATH=/absolute/path/to/pi-coding-agent/dist/bundle/cli.js
export TAU_BENCH_X11=1
bun --no-env-file gpui/bench/run.ts tauri
bun --no-env-file gpui/bench/run.ts gpui
```

Preflight both shells, then measure at least ten pairs in alternating order, serially, with builds and other tests stopped. Capture the JSON lines, record failures separately and don't silently discard slow runs. Fresh profiles mean **fresh application processes with potentially warm OS caches**, not a machine cold boot. Each run creates a new matched four-history fixture. The filename in the session registry differs intentionally: Tauri release uses `.tau.json`, while the alternate runtime always sets `cfg(dev)` and reads `.tau-dev.json`. Both operate on synthetic saved sessions, not an initial blank profile.

For a complete series, use Bash in the same environment after preflighting both commands. Keep the results private. A failure stops the series; preserve the partial files and diagnostic separately.

```bash
(
  set -e
  umask 077
  results=$(mktemp -d)
  echo "$results"
  sample=0
  for i in {1..10}; do
    if ((i % 2)); then order=(tauri gpui); else order=(gpui tauri); fi
    for app in "${order[@]}"; do
      printf -v n '%02d' "$((++sample))"
      bun --no-env-file gpui/bench/run.ts "$app" > "$results/$n-$app.json"
    done
  done
  bun --no-env-file gpui/bench/summarize.ts "$results"/*.json
)
```

The summary expects complete alternating pairs in launch order, starting with Tauri. It rejects incomplete timing, primary PSS or CPU coverage. If discovery is incomplete only at the additional post-return memory checkpoint, it warns and omits that metric for the entire series. It never drops individual pairs to compute a result. Medians and nearest-rank p95 pool observations within each workload. Pair wins compare each run's median to its partner's, not every keystroke independently. With ten launches per app, p95 for a once-per-launch metric is just the maximum. At each sample the runner checks that the expected distinct sessions launched, that their Pi processes are in the tree and that their start ticks have not changed. Use the group rows for cost attribution, not as independent equivalents of each other: WebKit renders and runs the controller, while Bun runs the controller and formatting workers.

## What is measured

- Launch starts just before spawning the app. Report first visible window separately from the first saved response and the model control. Startup includes window discovery and observation overhead. GTK gets 25 extra pixels for its menu so the content area in both shells is 1100 × 740.
- For individual interactions the X11 probe timestamps dispatch and polls small regions of that app's drawable about every 2 ms. `gaps` records the final observation intervals. `maxGaps` includes the largest interval anywhere in each action, including repeated keys. Both can increase under contention. This does **not** measure physical scanout. Regions are fixture-specific; inspect the windows after visual changes. Time the switched conversation's text, not an optimistic click or the title. Repeated response regions and the restored 16-character draft must reproduce the same binary glyph mask (32-bit fingerprint). These fixture-specific checks detect visible differences; they are not OCR or proof that every element has finished rendering. Reflow uses 830 and 1100 px widths. Diagram timing includes opening its saved session and waiting for rendered shapes, not just code or the parser.
- Type 16 glyphs at a nominal 105 ms interval, then submit. Repeat while Pi streams 120 scripted deltas spaced by at least 32 ms plus a distinctive final line. Wait for each glyph before issuing another; this is isolated key latency, not saturation throughput. Require an overlapping stream, one exact model request and matching persisted reply. Report actual emission duration. The final line's observed latency includes probe completion and scheduling. Return to the unsent draft after opening other sessions.
- Open a 5,000-message transcript of short plain-text turns, type five more glyphs and time the first visible change after a wheel step. This isn't sustained frame rate, a search benchmark or an archive benchmark.
- Sum proportional set size (MiB) across descendants, including Pi, Bun or WebKit helpers. Sample with one, two and four live Pi processes. PSS divides shared pages among users and is not peak memory, GPU memory or private allocations. CPU is observed user + system time between snapshots, expressed as a percentage of **one core**. The idle interval is two seconds; the active interval covers the send, streamed reply and concurrent typing. The model, X server, compositor and measurement harness are outside the tree. Short-lived children absent at both endpoints cannot be measured. Coverage fields expose incomplete snapshots and process churn; don’t interpret missing PSS as zero.

## Sustained scrolling

Use the same prerequisites and launch order, but run a **separate series**:

```sh
TAU_BENCH_SUSTAIN=1 bun --no-env-file gpui/bench/run.ts tauri
TAU_BENCH_SUSTAIN=1 bun --no-env-file gpui/bench/run.ts gpui
```

Set `TAU_BENCH_X11=1` as above. The regular workload continues up to typing in the long history. Instead of the single wheel action, the probe requests 160 upward XTest steps on a 50 ms schedule, without replaying missed slots or intentionally issuing catch-up pairs less than 45 ms apart. It checks window bounds before each dispatch attempt, then verifies ownership, focus and the pointer target under an X server grab. Use a dedicated, unobscured display. Server grabs, captures and synchronization can perturb the result. Injection time does not include every check under the grab.

The probe compares a 380 × 180 transcript region with the preceding sample, scheduling the next sample 7 ms after each capture, plus a final sample at least 250 ms after the last injection. It requires ≥144 steps sent, ≥16 changed samples, and >100 pixels different between the first and last samples. These are workload checks, **not** one-to-one event delivery, direction, distance, frame presentation, or proof of final settling. A change can be a redraw, frames can be missed, and motion beyond the tail is unobserved.

Retain `countSent`, `missed`, `samples`, `changedSamples`, dispatch intervals, maximum capture, injection and observation times, the longest unchanged interval during dispatch and the quiet tail. Compare change gaps with the actual dispatch schedule. Report the median of **per-run** p95 gaps, not a pooled percentile. CPU snapshots bracket the helper run, including setup, the observation tail and teardown. They cover the application tree, not the helper itself. A separate `scroll` result cannot be included in the latency summary. Never combine this workload with debug driver runs, screen recordings or a real trackpad trace.
