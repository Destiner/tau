# Desktop performance · milestone 3

**Continue the GPUI investigation. Do not switch the installed app.** The two Linux series with a virtualized transcript cleared the [screening criteria](README.md#decision-rule). The confirmation series used 22.3% less memory with one session and 23.5% less with four, including Bun, WebKit and Pi as applicable. None of the startup, switching or stream CPU medians regressed materially. This does not establish a win over WKWebView on a Mac.

## Confirmation · 10 alternating pairs

We ran optimized desktop windows at `5755cdd`, one app at a time. GPUI runs the existing controller in Bun. Tauri uses the existing production Vue build. [Reproduce the comparison](README.md#run) with the same synthetic histories. The separate [side-by-side recording](https://tau-gpui-816bb86c44.pages.dev/desktop.mp4) illustrates behavior, not timing. The [aggregate CSV](https://tau-gpui-816bb86c44.pages.dev/comparison.csv) includes all three series.

Values are medians except where marked. A pair win compares the median for one GPUI run with its paired Tauri run, even for the typing rows. P95 is nearest rank across all keystrokes for the given workload, not the average of ten p95s.

| Measure                                      | Tauri / Vue | GPUI / Bun | Lower in GPUI |
| :------------------------------------------- | ----------: | ---------: | ------------: |
| PSS, 1 session (MiB)                         |       534.4 |      415.2 |         10/10 |
| PSS, 2 sessions before stream (MiB)          |       621.2 |      487.8 |         10/10 |
| PSS, 2 sessions after stream (MiB)           |       653.8 |      480.8 |         10/10 |
| PSS, 4 sessions with long history open (MiB) |       856.2 |      655.1 |         10/10 |
| Idle CPU (% of one core)                     |         2.0 |        2.5 |          4/10 |
| Streaming and typing CPU (% of one core)     |        62.6 |       46.3 |          9/10 |
| First visible window (ms)                    |       335.9 |      141.2 |         10/10 |
| First saved reply visible (ms)               |      1001.5 |      455.9 |         10/10 |
| Model control visible (ms)                   |      1149.2 |      754.6 |          9/10 |
| Open second session (ms)                     |       112.6 |       32.8 |          9/10 |
| Switch between open sessions (ms)            |        32.4 |       12.2 |         10/10 |
| Key to drawable, 160 keys (p95 ms)           |        28.0 |       23.6 |         10/10 |
| First streamed reply (ms)                    |       130.3 |       73.5 |         10/10 |
| Key during stream, 160 keys (p95 ms)         |        36.9 |       24.4 |          8/10 |
| Open session with rendered diagram (ms)      |       297.0 |      248.6 |          7/10 |
| Open 5,000 messages (ms)                     |       207.3 |      154.2 |         10/10 |
| Key in long history, 50 keys (p95 ms)        |        34.4 |       27.0 |          9/10 |
| First response to wheel step (ms)            |        56.5 |       55.9 |          4/10 |
| Leave long history (ms)                      |        54.1 |       22.4 |         10/10 |
| Return to unsent draft (ms)                  |        39.8 |       15.7 |         10/10 |

- **Bun overhead.** It contributed 73.2 MiB with one session, 100.2 MiB with four, and 11.8% of one core during the stream. Removing only Pi from both totals leaves 386.4 vs 266.0 MiB with one session and 523.1 vs 346.7 MiB with four. This separates process costs, not causal effects; there is no identical GPUI app without Bun.
- **Variation.** Four-session savings ranged from 16.4% to 24.5%, with 8/10 pairs at or above 20%. The threshold applies to the ratio of medians. Excluding the first pair gives 22.4% and 23.5% savings with one and four sessions. Four-session savings were 23.8% for Tauri-first pairs and 23.1% for GPUI-first pairs. The slowest GPUI key took 41.7 ms. GPUI was slower in six of ten wheel pairs and had a 174 ms wheel outlier. Its first open of a second session reached 337 ms once. Small differences may reflect observation or scheduling noise.
- **Coverage.** All 20 measured launches completed. Each checked the scripted prompt, persisted reply, overlapping input and per-session process counts. Repeated text regions had matching glyph masks. All primary memory checkpoints and CPU intervals passed coverage checks. One extra post-return sample (pair 9, GPUI) reported an unreadable system-wide process stat. All six expected processes were present, but the missing PID’s identity is unknown. The updated [summary tool](summarize.ts) omits that optional metric for the entire confirmation series, not just the affected pair. The maximum gap between observations was 29.6 ms for Tauri and 18.7 ms for GPUI, including dispatch. Median emission times for the 121 scripted chunks were 3884.6 and 3884.2 ms; this is not a model speed test.

## Why the implementation changed

- **Before virtualization** (`c63f45f`, three pairs): typing in the long history took a median **1,591 ms** in GPUI versus 25.3 ms in Tauri. GPUI rebuilt the entire conversation on edits and used 1,046.9 MiB with four sessions, more than Tauri’s 860.4 MiB. This workload would have ruled out the original approach.
- **First virtual list** (`1a2b452`, ten pairs): 410.0 vs 530.8 MiB with one session and 663.6 vs 861.0 MiB with four (GPUI vs Tauri). GPUI typing p95 was 23.2 ms at rest, 22.0 ms streaming and 24.0 ms in long history. The unusually slow first Tauri launch (1,422 ms to its window) is included. VM speed varied between series: compare matched apps within each series, not absolute speeds across them.
- **Confirmation**: after correcting Find across tall predecessors and retaining expanded activity IDs, reran both apps with stronger glyph-mask checks and maximum polling gaps. The timed fixture stayed unchanged. The separate [native regression](window-check.ts) adds a tall message and a thinking disclosure to verify those interactions.

## Scope

Linux x86-64 VM, two CPUs, about 4 GiB RAM, 1920 × 1080 X11, 96 dpi, 1100 × 740 app content. Mesa reported llvmpipe without acceleration. WebKitGTK 2.52.3, Bun 1.3.14, Pi 1.10.0 on Node 24.22.1, Rust 1.97.1 (Tauri) and 1.100.1 (GPUI). Fresh app processes and profiles with potentially warm OS caches, not cold boots. No recording, concurrent builds, production data or external model requests during timing.

PSS is a checkpoint, not a peak. CPU covers two seconds of idle time and the roughly four-second streamed turn, not startup or scrolling. Neither includes the display server, external model fixture or GPU. The GPUI executable still loads the controller from the checkout. Children that live entirely between samples are not counted. X11 detects an expected pixel change, not physical display latency, sustained FPS or proof of a completed layout. Long histories here use short plain-text turns.

Before adoption, repeat with a packaged Mac app, real hardware, large mixed Markdown and tool histories, sustained scrolling and multiple simultaneous streams. Complete missing workflows and a longer reliability soak first. Keep Tauri available for rollback.
