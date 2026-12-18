# Milestone 5 · Reliability and release comparison

**Keep Tauri as the product.** A development snapshot passed the two-hour scripted test; the integrated revision passed a separate 36-round repeat. In ten matched release pairs, GPUI used 21.2% less memory with one session but 19.1% less with four, just below the [20% screening target](README.md#decision-rule). Typing and switching were faster in the matched Linux runs. During sustained scrolling GPUI used less CPU but showed longer gaps between visible changes. Neither workload establishes macOS performance or everyday reliability.

[Session demo](https://ce4c9265.tau-gpui-816bb86c44.pages.dev/#soak) · [Release comparison](https://ce4c9265.tau-gpui-816bb86c44.pages.dev/#release) · [Aggregate CSV](https://ce4c9265.tau-gpui-816bb86c44.pages.dev/milestone-5.csv) · [Offline gallery](https://ce4c9265.tau-gpui-816bb86c44.pages.dev/tau-gpui-review.zip)

All runs used isolated Linux sessions with the installed Pi 1.10.0 and scripted loopback replies. No external model or real account was involved. The 45-second demo is a separate recording, not footage of a timed run.

## What ran

- **Timed debug run.** One GPUI window and four Pi runtimes. 361 rounds at a nominal 20-second cadence, **7,205.186 seconds** between the first and last resource samples. 868 turns, 1,736 streamed deltas, 146 queued messages, 91 Settings visits and 362 diagram checks. The driver exercised independent drafts, session changes, history navigation, Find and clean exit, then checked the restored draft and two conversation tails after reopening. Across all four saved histories, the test checked original bytes, record links, user/assistant text and turn order. The 868 turns include the queued messages.
- **Build boundary.** The two-hour run used a development snapshot based on `6893aa0`. It included worker reuse, lifetime-bound observers and the focus change, plus preliminary Settings and history guards. The debug binary SHA-256 matched before and after (`ac2da349509fd1e704812b061690289b6b17f92b345f14a354620df3b45f8bd2`). The bounded reader, final RPC handling, attachment limits and shutdown changes were **not** all in that snapshot.
- **Integrated repeat.** On `23d5e8d`, 36 rounds without scheduled pauses covered 88 turns, 176 deltas, 16 queued messages, nine Settings visits and 36 diagram checks. The saved-turn check now also rejects extra non-text content blocks. Bun held at 20 descriptors; median whole-tree PSS was 712.7 MiB. This was 145.683 seconds between checkpoints, not an additional two-hour result. An independent calculation matched both [soak summaries](../soak/summary.ts), including elapsed time and CPU weighting.
- **Fault injection.** Eight initial stress runs, eleven during integration and one final run on `23d5e8d`: 500 submissions, 22,720 deltas and 80 interruptions across those 20 runs. The ten additional integration schedules included three repeats of `20260328`. Host stop/kill, native crash, failed journal save, explicit Quit Anyway, file recovery and isolated loopback SSH checks ran separately. Normal exit requires a final checkpoint. The [blocked save](../quit-failure-check.ts) kept the window open and left the old checkpoint intact. A different failure, a directory sync error [after atomic replacement](../src/recovery_file.rs), would leave the new file visible but its durability uncertain.
- **Other native checks.** All seven native suites (window, features, history, Pi, reliability, loopback SSH and extended) passed serially on `23d5e8d`. A 32-paragraph Unicode stream was checked at three delivery gates, including a background session switch, Find, exact saved text and a cold reopen. The accessibility row describes the whole reply; this is not a pixel check of every paragraph or a test of unbounded messages. The ten-history eviction check made 60 visits over two launches with 40 observed respawns. Each full sweep settled at seven Pi processes with complete memory coverage; immediate revisits reused the runtime. These are sampled counts, not instantaneous peaks. No prompts were submitted during eviction.

### Two-hour run · resources

One snapshot per round. Memory is proportional set size (PSS) in MiB, not peak RSS. Early and late columns are medians of two groups of 178 rounds after discarding five warmup rounds **only for this comparison**.

| Whole process tree | First | Median | Maximum |  Last | Early |  Late |
| :----------------- | ----: | -----: | ------: | ----: | ----: | ----: |
| PSS (MiB)          | 762.5 |  644.7 |   762.5 | 659.2 | 686.5 | 639.3 |
| File descriptors   |   145 |    147 |     149 |   145 |   147 |   147 |
| Threads            |   102 |    101 |     102 |   101 |   101 |   101 |

Early → late PSS: GPUI 284.2 → 204.8 MiB, Bun 107.4 → 109.1 MiB, Pi collectively 316.3 → 325.7 MiB. Bun stayed at **20 descriptors** throughout. The same six processes were observed across all 361 checkpoints. Two process-discovery samples needed a retry; no rounds were dropped. Time-weighted CPU was 24.5% of one core, including idle gaps. Median work time was 2,768 ms, p95 5,741 ms; neither measures individual UI latency. These samples do not prove an absence of leaks in other workloads.

### Defects and limits

- A pilot grew from 146 to 224 descriptors by round 50. Replacing Bun formatting workers on each target change retained descriptors. The formatter now invalidates stale work and reuses a worker with target-specific caches reset. Search and theme observers also follow their owning UI lifetime.
- A delayed settled-history response could erase a newer prompt and partial reply in the shared controller. A [gated Chromium scenario](../../tests/e2e/pi-scenario-delayed-hydration.e2e.ts) failed before the fix and passed afterward. The controller preserves newer rows by identity and stream position, retires stale probes and ignores superseded registration, model, effort and rename results. A late, still-owned model confirmation can refresh the actual selection without ending a newer run.
- Delaying drafting permission with an unchanged owner left the previous native build unfocused. The [fix](../src/composer_focus.rs) delivered the next edit to the intended controller. This reproduction does **not** prove the cause of the older intermittent focus timeouts or the earlier `20260328` stress timeout at `round-2/send-2-reply`. An early eviction attempt also timed out at composer readiness, and a repeated-restart check failed once during the second restart. Later passes do not explain those failures.
- The shared backend bounds stdout and stderr before decoding, draining the remainder of oversized records instead of splitting them into subsequent messages. Malformed or stalled children can still fail work. Submission remains distinct from durable delivery.
- Recovery reserves capacity for attachment drafts, including asynchronous intake and the promotion of interrupted sends. The existing storage byte limits still apply. This does not prove that arbitrary live owner merges fit. Normal shutdown now awaits Settings helper close and read-only reconciliation before sealing the bridge. Slow teardown can exceed the drain deadline; final filesystem calls have no hard timeout. Abrupt crashes recover committed checkpoints, not necessarily the latest keystroke; uncertain work needs review.

## Matched release builds

Both shells used clean revision `23d5e8d` on the spike branch, not a pristine build of `main` or the installed Mac app. Tauri uses the checkout's Vue UI, including its older Settings presentation; GPUI incorporates the [Settings follow-up](../PARITY.md#settings-follow-up). Neither timed workflow opens Settings. Both share controller and Rust backend fixes. GPUI still loads Bun code from the checkout.

- Linux x86-64, kernel 7.0.0-44-generic, X11 at 1×, Mesa llvmpipe software rendering, WebKitGTK 2.52.3, Bun 1.3.14, Node 24.22.1. Real optimized windows, not the Kit debug driver. The harness, local model and display server are outside the process tree.
- [Method](README.md): four preflights, then ten alternating pairs and four more sustained-scroll pairs. Tauri first in odd pairs. One application at a time, fresh isolated profiles and potentially warm OS caches. No launch discarded. Source revision and executable hashes checked around both series.
- PSS covers the whole tree including Pi and Bun or WebKit, except where noted. `single`: first session; `before` and `after`: two sessions around a streamed reply; `loaded`: four with 5,000 short plain-text messages open; `final`: back at the draft. All checkpoints and CPU intervals passed coverage checks. Endpoint sampling cannot see children that start and exit between samples.
- Latency measures X11 drawable changes, not physical presentation. `shown`, `readable` and `modelReady` are time from launch to window, saved reply and model control respectively. `last reply` starts at the last scripted emission. `type`, `streamType` and `longType` measure individual keys idle, streaming and in the long history. The mixed-history driver checks are **not** timed by this series.
- Independent recalculation matched all 30 aggregate rows, including nearest-rank p95 and per-pair comparisons of run medians. A once-per-run p95 over ten observations is the maximum. Pooled keys are not independent launches.

| Metric                     | n per app | Tauri median | GPUI median | Tauri p95 | GPUI p95 | Lower in GPUI (pairs) |
| :------------------------- | --------: | -----------: | ----------: | --------: | -------: | --------------------: |
| single (MiB)               |        10 |        537.8 |       423.8 |     541.5 |    427.2 |                 10/10 |
| before (MiB)               |        10 |        621.8 |       496.2 |     632.2 |    499.7 |                 10/10 |
| after (MiB)                |        10 |        657.3 |       481.0 |     667.0 |    522.4 |                 10/10 |
| loaded (MiB)               |        10 |        858.6 |       694.7 |     876.9 |    739.7 |                 10/10 |
| final (MiB)                |        10 |        870.0 |       696.8 |     887.0 |    742.8 |                 10/10 |
| single excluding Pi (MiB)  |        10 |        387.9 |       273.2 |     390.3 |    274.2 |                 10/10 |
| single WebKit / Bun (MiB)  |        10 |        278.5 |        78.8 |     281.2 |     80.8 |                 10/10 |
| loaded excluding Pi (MiB)  |        10 |        523.6 |       384.9 |     530.2 |    399.7 |                 10/10 |
| loaded WebKit / Bun (MiB)  |        10 |        387.6 |       136.4 |     393.4 |    151.0 |                 10/10 |
| idle (% core)              |        10 |          2.0 |         2.5 |       3.0 |      3.5 |                  1/10 |
| busy (% core)              |        10 |         64.3 |        48.0 |      74.0 |     62.8 |                 10/10 |
| busy WebKit / Bun (% core) |        10 |         54.9 |        12.2 |      63.8 |     16.3 |                 10/10 |
| shown (ms)                 |        10 |        346.3 |       153.2 |     538.2 |    169.1 |                 10/10 |
| readable (ms)              |        10 |       1112.6 |       819.5 |    1403.9 |    964.7 |                 10/10 |
| modelReady (ms)            |        10 |       1248.2 |       821.6 |    1553.9 |    966.6 |                 10/10 |
| openSecond (ms)            |        10 |        110.3 |        41.2 |     121.9 |     59.4 |                 10/10 |
| narrow (ms)                |        10 |         24.0 |        11.5 |      28.8 |     20.6 |                 10/10 |
| wide (ms)                  |        10 |         26.3 |        10.8 |      27.3 |     12.1 |                 10/10 |
| switch (ms)                |        50 |         30.6 |        25.4 |      44.7 |     31.4 |                  9/10 |
| type (ms)                  |       160 |         19.3 |        14.9 |      27.7 |     24.0 |                 10/10 |
| firstReply (ms)            |        10 |        135.8 |        74.5 |     186.8 |     93.3 |                 10/10 |
| streamType (ms)            |       160 |         19.3 |        16.3 |      40.2 |     26.0 |                 10/10 |
| diagram (ms)               |        10 |        321.6 |       271.1 |     415.8 |    325.9 |                  9/10 |
| openLong (ms)              |        10 |        239.2 |       158.9 |     313.1 |    235.5 |                 10/10 |
| longType (ms)              |        50 |         20.6 |        13.1 |      28.7 |     25.2 |                  8/10 |
| wheel (ms)                 |        10 |         81.7 |        58.2 |      88.6 |     72.8 |                  6/10 |
| leaveLong (ms)             |        10 |         62.2 |        21.9 |      72.4 |     26.3 |                 10/10 |
| returnDraft (ms)           |        10 |         40.7 |        14.0 |      51.8 |     28.2 |                 10/10 |
| model emission (ms)        |        10 |       3887.9 |      3886.6 |    3896.1 |   3900.0 |                  6/10 |
| last reply (ms)            |        10 |         33.1 |        24.6 |      59.7 |     30.3 |                 10/10 |

### Interpretation

- **Memory:** using unrounded medians, GPUI saved 113.9 MiB at one session and 163.9 MiB at four. Both were lower in every pair. Individual four-session savings ranged from 13.5% to 23.6%, with only four pairs reaching 20%; one-session savings ranged from 19.3% to 21.7%, with nine pairs reaching 20%. The [M3 confirmation](RESULTS.md) remains historical, not additional samples for this comparison.
- **Input and CPU:** no observed key exceeded 50 ms. The slowest streaming key was 49.9 ms in Tauri and 38.0 ms in GPUI. GPUI's median streaming CPU was lower by 16.3 points of one core; idle CPU was 0.5 points higher. Startup and switching met the screening rule. The largest within-action observation gaps were 11.1 ms in Tauri and 13.3 ms in GPUI.
- **Scroll:** GPUI responded sooner to a single wheel step in six pairs, not reliably in all ten. Do not interpret the lower median as a smoothness result.

### Sustained scrolling · separate release workload

Four runs per shell, each requesting 160 steps over eight seconds with a short observation tail. [Method and limitations](README.md#sustained-scrolling). The p95 rows are medians of per-run p95s. Maximum and minimum rows use the extremes across runs.

| Measure                    | Tauri |  GPUI |
| :------------------------- | ----: | ----: |
| Steps sent, of 640         |   614 |   637 |
| Missed slots, total        |    26 |     3 |
| Samples, total             |  3991 |  4204 |
| Changed samples, total     |  1490 |   637 |
| Median CPU · % of one core | 105.2 |  42.9 |
| Change gap p95 · ms        |  39.1 |  67.4 |
| Longest change gap · ms    |  79.9 | 108.4 |
| Dispatch gap p95 · ms      |  73.0 |  52.5 |
| Largest dispatch gap · ms  | 102.4 |  95.6 |
| Max observation gap · ms   |  23.8 |  16.1 |
| Max injection · ms         |   4.2 |   3.8 |
| Max capture · ms           |   7.4 |   6.4 |
| Shortest quiet tail · ms   | 163.3 | 227.4 |

The longest unchanged intervals during dispatch were 79.9 and 108.4 ms respectively. The higher GPUI change-gap p95 came with fewer changed samples despite more steps sent. The shells may animate wheel steps differently; the probe also missed more dispatch slots in Tauri. Matching counts in GPUI do not prove one change per input. Pixel changes do not establish scrolling distance, frames per second or input loss. Test trackpad scrolling through growing mixed histories under acceleration before making a product decision.

### Release executable SHA-256

```text
d05baa0c72e3fceefff03e7cf6a95efa8098200f3d7920eafc6f9f7c91f95192  gpui/target/release/tau-gpui-spike
3b7620d6af2f5227e05afc2340f0666a9ee519fe497b8a8e7eb347e28fca9682  src-tauri/target/release/tau
```

## Before a Mac candidate

Keep Tauri independently runnable. Test a separately packaged build with its own storage, bundled controller and rollback before touching real data. Validate native quit, child cleanup after abrupt death, recovery under storage failures, text input and IME, file paste/drop, Retina layout and sustained use. Compare complete processes again on Mac hardware. Production authentication, unrestricted projects, SSH, updates and reporting remain [outside the isolated build](../PARITY.md).
