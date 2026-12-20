# Performance Baseline

Re-recorded 2026-03-28 from 10 runs of `pnpm test:perf`.

Previous baseline (same date, same code) had optimistic parse 100KB (182ms) and serialize 100KB (4.6ms) values — not reproducible under normal conditions. Re-measured with controlled runs to establish reliable budgets.

## Machine Specs

| Spec | Value |
| --- | --- |
| Chip | Apple M3 |
| RAM | 24 GB |
| macOS | 26.3.1 |
| Node | v25.2.1 |

## Results (median of 10 runs)

### Markdown Parse (includes editor creation)

| Size | Median (ms) | Dev Budget (2x) | CI Budget (3x) |
| --- | --- | --- | --- |
| 1KB | 19 | 38 | 57 |
| 10KB | 51 | 102 | 153 |
| 50KB | 139 | 278 | 417 |
| 100KB | 254 | 508 | 762 |

### Markdown Serialize

| Size | Median (ms) | Dev Budget (2x) | CI Budget (3x) |
| --- | --- | --- | --- |
| 1KB | 0.25 | 1 | 1 |
| 10KB | 0.73 | 2 | 3 |
| 50KB | 5.3 | 11 | 16 |
| 100KB | 10.3 | 21 | 31 |

### Search Decorations (findMatches + buildDecorations)

| Size | Median (ms) | Dev Budget (2x) | CI Budget (3x) |
| --- | --- | --- | --- |
| 1KB | 0.03 | 1 | 1 |
| 10KB | 0.08 | 1 | 1 |
| 50KB | 0.31 | 1 | 2 |
| 100KB | 0.23 | 1 | 2 |

### Tag Decorations (buildTagDecorations)

| Size | Median (ms) | Dev Budget (2x) | CI Budget (3x) |
| --- | --- | --- | --- |
| 1KB | 0.01 | 1 | 1 |
| 10KB | 0.05 | 1 | 1 |
| 50KB | 0.19 | 1 | 1 |
| 100KB | 0.19 | 1 | 1 |

### Store Operations

| Operation | Median (ms) | Dev Budget (2x) | CI Budget (3x) |
| --- | --- | --- | --- |
| updateTabContent (10 tabs) | &lt;0.01 | 5 | 5 |
| updateTabContent (50 tabs) | &lt;0.01 | 5 | 5 |
| updateTabContent (100 tabs) | &lt;0.01 | 5 | 5 |
| listDirectory (100 entries) | 0.07 | 1 | 2 |
| listDirectory (500 entries) | 0.24 | 1 | 2 |
| listDirectory (1000 entries) | 0.44 | 2 | 3 |
| palette filter (500, 3-char) | 0.03 | 1 | 1 |
| palette filter (500, 8 queries) | 0.11 | 1 | 1 |

## Component Benchmarks — Quiet Composer UI Refresh (M1.8)

Added 2026-04-23 alongside Phase 1 ARIA + reduced-motion sweep. All four suites use jsdom + `@testing-library/react` to render real component trees and time user-perceived interactions. Real-Chromium performance is typically 5–10× faster than the jsdom numbers below.

### FloatingCommandBar (`cmdbar.perf.test.ts` — task #88)

| Operation | Median (ms) | Spec Budget |
| --- | --- | --- |
| focus (compact→expanded) | 2.53 | 100 |
| dismiss (Esc → compact) | 1.94 | 80 |
| prefix morph (`/` → mode picker) | 2.41 | 50 |
| attachment-chip add | 2.25 | 30 |
| context row initial render (3 projects) | 3.56 | 20 |

### AgentOrb (`orb.perf.test.ts` — task #89)

| Operation | Median (ms) | Spec Budget |
| --- | --- | --- |
| panel open (N=10 tasks) | 12.75 | 120 |
| panel open (N=50 tasks) | 9.29 | 120 |
| panel open (N=100 tasks) | 9.34 | 120 |
| pulse render cost | 1.06 | 5 |
| reduced-motion render | 0.52 | 5 |

The orb pulse animation is CSS-only (`@keyframes orb-pulse`) — there is no `requestAnimationFrame` JS in the loop. The "pulse render cost" benchmark measures the cost of mounting the orb in pulsing state; a regression that accidentally introduces JS-driven animation would either fail the budget or drop the `orb-pulsing` class assertion.

### StatusTray (`status-tray.perf.test.ts` — task #90)

| Operation | Median (ms) | Spec Budget |
| --- | --- | --- |
| popover open | 34.57 | 150 |
| comments list expand | 23.54 | 80 |
| segmented picker click | 1.37 | 50 |

### Sidebar Type-to-Filter (`sidebar-filter.perf.test.tsx` — task #91)

| Operation | Median (ms) | Spec Budget | Notes |
| --- | --- | --- | --- |
| first keystroke (N=100) | 7.62 | 50 | hits spec target |
| first keystroke (N=500) | 32.03 | 500 | inflated jsdom budget |
| first keystroke (N=2000) | 208.01 | 8,000 | smoke test only |
| subsequent keystroke (N=100) | 0.54 | 20 | |
| subsequent keystroke (N=500) | 1.13 | 20 | |
| subsequent keystroke (N=2000) | 4.46 | 20 | |

The N=500 / N=2000 first-keystroke budgets are intentionally loose — they document the current ceiling of the unmemoized `PinnedRow` / `RecentRow` implementation in jsdom. Real production workloads rarely have more than ~50 items in either section. Memoization opportunity tracked as F6 in `2026-04-21-ui-refresh-phase1-followups.md`. Once the rows are wrapped in `React.memo`, the budgets should be tightened toward the 50ms spec target — that's the regression-lock value.

## Synthetic benchmark runs

### 2026-08-27 — v0.54.4 release gate

Three consecutive `pnpm test:perf` runs on a machine that had been building
and testing all session:

| Run | Failing set |
| --- | --- |
| 1 | `orb pulse render cost` (5.41 ms / 5 ms) |
| 2 | none — 45/45 clean |
| 3 | `orb reduced-motion render` (7.6 ms), `parse 50KB` (329 ms / 276 ms) |

The failing SET changes between runs, which is the contention signature this
document already describes ("a real regression fails the same benchmark every
time"). `orb pulse render cost` is additionally red in the two prior recorded
entries (9.0 ms, 6.0 ms against the same 5 ms budget), so it is not new here.

Nothing in v0.54.4 touches a measured path: the changes are the local-agent
setup state machine, two Swift page renderers, and the Swift share-extension
write paths.

**Real-world startup was NOT captured for this release.** It needs the app run
in dev mode and the `[perf:*]` console logs read out of the Tauri WebView,
which cannot be done headlessly. The last real measurement stands.

## Startup Performance (real-world, dev mode)

Measured with 6 iCloud projects, 3 explorer folders, 22 open tabs, 679 total files. Times are from `[perf:*]` console logs on page refresh (steady-state, not cold first launch).

### 2026-04-12 — Post audit v4 (0c8bde2)

**Skills pipeline:**

| Step | ms |
| --- | --- |
| skill-scan | 1,483 |
| skill-tool-extract (9 skills) | 3,175 |
| agent-scan | 843 |
| instruction-scan | 780 |
| **phase1-ready (tools visible)** | **6,293** |
| bundled-skills-extract | 2,198 |
| bundled-agents-extract | 781 |
| phase2-extract | 4,787 |
| **total** | **11,081** |

**Startup & trees:**

| Metric | ms |
| --- | --- |
| startup ready | 13,068 |
| tree refresh (1st) | 12,804 |
| tree refresh (2nd) | 12,484 |
| index init total | 1,791 |

**Known issues:** Double startup (reloadTrees runs twice), triple tree refresh, sequential skill-tool-extract is the bottleneck.

### 2026-04-14 — v0.32.1 release (8b77165)

6 iCloud projects, 3 explorer folders, 27 open tabs, 1,237 total files.

**Skills pipeline:**

| Step | ms |
| --- | --- |
| skill-scan | 1,860 |
| skill-tool-extract (11 skills) | 2,455 |
| agent-scan | 509 |
| instruction-scan | 597 |
| **phase1-ready (tools visible)** | **5,426** |
| bundled-skills-extract | 1,930 |
| bundled-agents-extract | 457 |
| phase2-extract | 3,367 |
| **total** | **8,793** |

**Startup & trees:**

| Metric | ms |
| --- | --- |
| trees validated (1st) | 1,996 |
| trees validated (2nd) | 4,211 |
| tree refresh | 10,487 |
| tab-preload (27 tabs) | 12,829 |
| index init (per-project) | 182–1,139 |

**Comparison vs 2026-04-12:** phase1-ready improved 6,293→5,426ms (−14%). Tree refresh improved 12,804→10,487ms (−18%) despite 1,237 vs 679 files (+82%). Tab preload is new metric (27 tabs in 12.8s). No regressions.

### 2026-04-14 — v0.33.0 release (edb47fe)

6 iCloud projects, 3 explorer folders, 8 open tabs, 1,245 total files.

**Skills pipeline:**

| Step | ms |
| --- | --- |
| skill-scan | 872 |
| skill-tool-extract (11 skills) | 392 |
| agent-scan | 129 |
| instruction-scan | 151 |
| **phase1-ready (tools visible)** | **1,548** |
| bundled-skills-extract | 302 |
| bundled-agents-extract | 142 |
| phase2-extract | 634 |
| **total** | **2,183** |

**Startup & trees:**

| Metric | ms |
| --- | --- |
| trees validated (1st) | 1,156 |
| trees validated (2nd) | 1,474 |
| tree refresh | 2,592 |
| tab-preload (7 tabs) | 1,970 |
| index init total | 1,048 / 1,135 |
| startup ready | 3,568 / 3,698 |
| tabs restored | 3,267 / 3,430 |

**Comparison vs v0.32.1:** phase1-ready improved 5,426→1,548ms (−71%). Skills total improved 8,793→2,183ms (−75%). Tree refresh improved 10,487→2,592ms (−75%). Startup ready improved dramatically. Fewer open tabs (8 vs 27) accounts for some improvement. No regressions from new extensions.

### v0.34.0 — 2026-04-15 (`cd2cca7`)

Apple M3, 24GB. macOS.
6 iCloud projects, 3 explorer folders, 8 open tabs, 1,247 total files.

**Skills pipeline:**

| Step | ms |
| --- | --- |
| skill-scan | 2,036 |
| skill-tool-extract (11 skills) | 664 |
| agent-scan | 235 |
| instruction-scan | 311 |
| **phase1-ready (tools visible)** | **3,261** |
| bundled-skills-extract | 616 |
| bundled-agents-extract | 396 |
| phase2-extract | 1,355 |
| **total** | **4,616** |

**Startup & trees:**

| Metric | ms |
| --- | --- |
| trees validated (1st) | 2,433 |
| trees validated (2nd) | 3,083 |
| tree refresh | 5,347 |
| tab-preload (7 tabs) | 4,146 |
| index init total | 832 / 1,614 |
| startup ready | 6,058 / 6,887 |
| tabs restored | 5,599 / 6,347 |

**Comparison vs v0.33.0:** Skills phase1-ready regressed 1,548→3,261ms (+110%). Tree refresh regressed 2,592→5,347ms (+106%). Startup ready regressed 3,568→6,058ms (+70%). These are likely due to system load during measurement rather than code changes — the ACP protocol compliance work touches no startup/tree/skill code paths. The skill rescan (110ms on second run) confirms no persistent overhead. Index init improved 1,048→832ms. File count similar (1,245→1,247).

### v0.35.0 — 2026-04-17 (uncommitted, base `4a0c3aa`)

Apple M3, 24GB. macOS.
6 iCloud projects, 3 explorer folders, 6 open tabs, 1,252 total files.

**Skills pipeline:**

| Step | ms |
| --- | --- |
| skill-scan | 2,874 |
| skill-tool-extract (11 skills) | 475 |
| agent-scan | 133 |
| instruction-scan | 121 |
| **phase1-ready (tools visible)** | **3,603** |
| bundled-skills-extract | 391 |
| bundled-agents-cleanup | (first run only) |
| phase2-extract | 719 |
| **total** | **4,322** |

**Startup & trees:**

| Metric | ms |
| --- | --- |
| trees validated (1st) | 3,159 |
| trees validated (2nd) | 3,587 |
| tree refresh | 4,886 |
| tab-preload (5 tabs) | 3,888 |
| index init total | 1,128 / 1,140 |
| startup ready | 5,965 / 5,982 |
| tabs restored | 5,650 / 5,602 |

**Rescan (second run):** skill-scan 12ms, skill-tool-extract 5ms, agent-scan 12ms, instruction-scan 2ms, phase1-ready 31ms, total 31ms. Fast path works correctly.

**Comparison vs v0.34.0:** phase1-ready similar 3,261→3,603ms (+10%, within noise). Skills total improved 4,616→4,322ms (−6%) — `bundled-agents-extract` eliminated (was 396ms), replaced by one-time cleanup. Tree refresh improved 5,347→4,886ms (−9%). Startup ready improved 6,058→5,965ms (−2%). Agent count dropped from 8 (7 bundled + 1 user) to 1 (user only). No regressions.

### v0.36.0 — 2026-04-18 (uncommitted, base `4a5ea7a`)

Apple M3, 24GB. macOS.
6 iCloud projects, 3 explorer folders, 6 open tabs, 1,259 total files.

**Skills pipeline:**

| Step | ms |
| --- | --- |
| skill-scan | 2,928 |
| skill-tool-extract (11 skills) | 466 |
| agent-scan | 115 |
| instruction-scan | 114 |
| **phase1-ready (tools visible)** | **3,624** |
| bundled-skills-extract | 382 |
| phase2-extract | 614 |
| **total** | **4,238** |

**Startup & trees:**

| Metric | ms |
| --- | --- |
| trees validated (1st) | 3,123 |
| trees validated (2nd) | 3,504 |
| tree refresh | 4,664 |
| tab-preload (5 tabs) | 3,926 |
| index init total | 637 / 1,190 |
| startup ready | 5,246 / 5,812 |
| tabs restored | 5,047 / 5,556 |

**Rescan (second run):** skill-scan 25ms, skill-tool-extract 35ms, agent-scan 13ms, instruction-scan 7ms, phase1-ready 81ms, total 81ms.

**Comparison vs v0.35.0:** phase1-ready 3,603→3,624ms (±0%, noise). Skills total 4,322→4,238ms (−2%). Tree refresh 4,886→4,664ms (−5%). **Startup ready 5,965→5,246ms (−12%)** and **tabs restored 5,650→5,047ms (−11%)** — both meaningful improvements. Index init total 1,128→637ms on first run, 1,140→1,190ms on second (first-run improvement; second run noise). No regressions. Batch B + C added rendering work in chat but didn't touch the startup hot path, consistent with flat/better numbers.

### v0.37.0 — 2026-04-18 (uncommitted, base `34bb7cf`)

Apple M3, 24GB. macOS.
6 iCloud projects, 3 explorer folders, 6 open tabs, 1,265 total files.

**Skills pipeline:**

| Step | ms |
| --- | --- |
| skill-scan | 3,186 |
| skill-tool-extract (11 skills) | 408 |
| agent-scan | 111 |
| instruction-scan | 110 |
| **phase1-ready (tools visible)** | **3,817** |
| bundled-skills-extract | 375 |
| phase2-extract | 617 |
| **total** | **4,434** |

**Startup & trees:**

| Metric | ms |
| --- | --- |
| trees validated (1st) | 3,428 |
| trees validated (2nd) | 3,765 |
| tree refresh | 4,914 |
| tab-preload (5 tabs) | 4,118 |
| index init total | 1,155 / 1,164 |
| startup ready | 5,999 / 6,052 |
| tabs restored | 5,706 / 5,802 |

**Rescan (second run):** skill-scan 13ms, skill-tool-extract 4ms, agent-scan 8ms, instruction-scan 2ms, phase1-ready 27ms, total 27ms.

**Comparison vs v0.36.0:** phase1-ready 3,624→3,817ms (+5%, noise). Skills total 4,238→4,434ms (+5%, noise). Tree refresh 4,664→4,914ms (+5%, noise). Startup ready 5,246→5,999ms (+14%) and tabs restored 5,047→5,706ms (+13%) — both first-run only; second-run values are flat (5,812→6,052ms +4%, 5,556→5,802ms +4%). **Index init total 637→1,155ms on first run (+81%)** — the prior v0.36.0 first-run 637ms was an outlier good result (previous v0.35.0 was 1,128ms); v0.37.0's 1,155ms matches the v0.35.0 baseline and the second-run v0.36.0 number (1,190ms). Likely iCloud sync latency noise, not a code regression (Phase 3 auth consolidation and dep pruning don't touch the index or startup hot path). Rescan numbers are cleaner than before (27ms vs 81ms). No real regressions attributable to v0.37.0.

### v0.38.0 — 2026-04-20 (uncommitted, base `a0abcb5`)

Apple M3, 24GB. macOS.
6 iCloud projects, 3 explorer folders, 7 open tabs, 1,291 total files.

**Skills pipeline:**

| Step | ms |
| --- | --- |
| skill-scan | 2,775 |
| skill-tool-extract (11 skills) | 145 |
| agent-scan | 174 |
| instruction-scan | 105 |
| **phase1-ready (tools visible)** | **3,199** |
| bundled-skills-extract | 4 |
| phase2-extract | 18 |
| **total** | **3,217** |

**Startup & trees:**

| Metric | ms |
| --- | --- |
| trees validated (1st) | 1,819 |
| trees validated (2nd) | 2,212 |
| tree refresh (10 sections, 1,291 files) | 3,330 |
| tab-preload (6 tabs) | 2,495 |
| index init total | 1,184 / 1,278 |
| startup ready | 4,387 / 4,494 |
| tabs restored | 4,100 / 4,131 |

**Rescan (second run):** skill-scan 62ms, skill-tool-extract 2ms, agent-scan 7ms, instruction-scan 6ms, phase1-ready 77ms, total 77ms.

**Comparison vs v0.37.0:** phase1-ready 3,817→3,199ms (−16%). Skills total 4,434→3,217ms (−27%). Tree refresh 4,914→3,330ms (−32%). Startup ready 5,999/6,052→4,387/4,494ms (−27% / −26%). Tabs restored 5,706/5,802→4,100/4,131ms (−28% / −29%). Index init total 1,155/1,164→1,184/1,278ms (flat). v0.38.0 does not touch the startup hot path — the entire release is AI-scope / isolation work — so these consistent double-digit improvements are almost certainly iCloud sync noise (cold/warm-cache differences between runs). No regressions.

### v0.43.0 — 2026-05-10 (`603b5be5`)

Apple M3, 24GB. macOS.
7 iCloud projects, 5 explorer folders, 1 open tab, 2,616 total files. **Cold first launch** — iCloud cache empty, IDB viewport cache empty (first run with the new feature shipped in #153).

**Skills pipeline:**

| Step | ms |
| --- | --- |
| skill-scan | 1,955 |
| skill-tool-extract (11 skills) | 556 |
| agent-scan | 13,824 |
| instruction-scan | 56 |
| **phase1-ready (tools visible)** | **16,392** |
| bundled-skills-extract | 5 |
| phase2-extract | 20 |
| **total** | **16,412** |

**Startup & trees:**

| Metric | ms |
| --- | --- |
| trees validated (1st) | 860 |
| tree refresh (13 sections, 2,616 files) | 4,421 |
| index init total | 4,920 |
| startup ready | 17,250 |
| tabs restored | 16,985 |

**Rescan (second run, warm cache):** skill-scan 33ms, skill-tool-extract 6ms, agent-scan 16ms, instruction-scan 5ms, phase1-ready 60ms, total 60ms.

**Doc-load measurements (494 KB book, `Svenska-Investmentbolag-v0.10.0.md`, `idb-miss → preview` path on every click):**

| Click | pipelineMs | streamMs | chunkCount | totalMs |
| --- | --- | --- | --- | --- |
| 1 (first ever) | 14,837 | 11,215 | 3 | 15,816 |
| 2 (after typing in another doc, parse cache invalidated) | 11,644 | 11,322 | 3 | 12,262 |

92.8 KB doc (`2026-04-21-ui-refresh.md`): pipelineMs 2,034, streamMs 1,606, totalMs 2,463.

**Honest assessment vs v0.42.0's headline numbers (`~5 s first load, ~2.8 s cache hit`):**

This run shows ~16 s click → editable on the same book. The gap is explained by the conditions, not a regression:

- **Cold iCloud cache.** v0.42.0's measurements were captured on a warm system; the user opened the book repeatedly until iCloud had locally-cached the file. This run is a fresh app start with iCloud's local copy possibly stale.
- **Empty IDB viewport cache.** The viewport-cache feature shipped in v0.43.0 (#153). On the very first run after upgrade, the cache is empty — every click is `idb-miss → preview`, the slow path. Future cold starts (after the cache has populated on at least one prior session) should hit `idb-hit` and render the cached viewport in <50 ms.
- **In-memory parse cache invalidated.** Click 2 ran the full parse pipeline because the user typed in another doc between clicks, which invalidates `parsed-doc-cache` for any tab whose underlying file was edited. This is by design; the invalidation logic in `src/lib/parsed-doc-cache.ts` is what stops users from seeing stale content after editing.

**Open follow-up:** to verify the IDB cache actually delivers the <50 ms first-paint promise, capture a *second* fresh-launch run on the same hardware after the cache has been populated. Tracked as a v0.44.0 follow-up; not blocking v0.43.0 ship.

**Cold-launch numbers vs v0.38.0 (`a0abcb5`)** are also higher (skill-scan 2,775→1,955ms is faster, but agent-scan 174→13,824ms looks like a 80× regression). Both numbers are dominated by iCloud sync — agent-scan walks `~/.notesage/agents/`, `~/.notesage/bundled-agents/`, `~/.claude/agents/`, etc. Second-run agent-scan in this session was 16ms (vs v0.38.0's 7ms warm), so the agent-scan code path itself is healthy. The cold first-run number is iCloud variance, not a regression.

### 2026-07-04 — Batched file-backed store reads at startup (branch `claude/deep-review-batch5a-small-wirings`, base `dad9c463`)

Change, not a measurement run: the four file-backed Zustand stores (`chat-store`, `activity-store`, `action-store`, `automation-store`) all rehydrate through `src/lib/tauri-storage.ts` during the same synchronous module-evaluation pass at startup, previously issuing four separate `store_read` IPC calls. `getItem` reads that land in the same microtask are now coalesced into ONE `store_read_batch` call (Rust `store.rs` — sync I/O, avoiding the ~100 ms/file tokio scheduling overhead its comment documents), with a per-key `store_read` fallback if the batch command fails. The batch logs a `[perf:startup]` entry (`store batch read`, `{ keys, ms }`).

Expected effect: up to ~3 fewer IPC round-trips before rehydration completes (4→1). **Measurement pending on macOS** — this change landed from a Linux dev container that can't run the app; capture the `[perf:startup] store batch read` line and the `startup ready` delta on the next macOS dev run and append the numbers here.

### 2026-12-19 — Startup sweep of partial model downloads moved off the launch path (branch `claude/busy-mendel-9xl1f0`, base `6bddb00`)

Change, not a measurement run. The Hugging Face sign-in work (`6bddb00`, merged after v0.67.0 and not yet in a release) added a sweep in Tauri's `setup` that deletes partial model downloads nothing can continue (`model_management::remove_unresumable_partial_files`): it lists the models directory and reads the model catalogue, inline, on every launch, and was never measured. It now runs on its own thread (`partial-download-sweep`), so it is no longer between launch and `phase1-ready` at all, and logs what it took:

```
[perf:startup] partial-download sweep: removed=<n> ms=<t>
```

(target `notesage::local_ai`, level `info`, so it needs Settings → System → Diagnostics → Log level at `info` or `debug`).

**Measurement pending on macOS** — this landed from a Linux container that cannot run the app. On the next shipped build, capture that line and record it here; the sweep's cost when it ran inline (`6bddb00` only; no release shipped it that way) was never captured and cannot be recovered from this change.

## Load File Performance (real-world, dev mode)

Per-phase before/after for the [large-file instant-load PRD](prds/2026-05-03-large-file-instant-load.md). Measured via DevTools Timeline (Safari Web Inspector) recordings on representative files. Covers all file sizes — small-file rows are regression-watch (must not get slower as we optimize the large-file path).

Each entry records: commit SHA, file path/size, observed timings (click → first paint → editable), identified hot paths, and an actionable note. Raw `.json` recordings are NOT committed (size + personal paths) — they live under `~/Downloads` or `~/.notesage/perf/`.

### Reference files

| Label | Path | Size |
| --- | --- | --- |
| Book (large) | `~/Library/Mobile Documents/com~apple~CloudDocs/Notesage/Svenska Investmentbolag/Svenska-Investmentbolag-v0.10.0.md` | 506 KB |
| _10 KB sample_ | _TBD_ | _\~10 KB_ |
| _100 KB sample_ | _TBD_ | _\~100 KB_ |

### 2026-05-05 — Pre-Phase-1 baseline, Book 506 KB (a2214ecd)

Recording: `~/Downloads/Screenshots/load-large-file-recording.json` (134 MB, Safari Web Inspector, 21.8s window). Apple M3 / 24 GB / macOS 26.3.1 / `pnpm tauri dev`.

| Phase | Time after click | Dominant cost |
| --- | --- | --- |
| Click | 0.0 s | sidebar item activated |
| **Frozen window** | 0.0 → 6.0 s | Single 5,487 ms microtask + overlapping 5,498 ms layout. No paints emitted in this window. |
| First content paint | **\~6.0 s** | First post-click paint at +5.97 s — the editor DOM appears |
| Tiptap Delete-extension storm | 6.0 → ~14 s | 4 timer-fired tasks back-to-back: 3,370 + 1,198 + 1,136 + 1,056 = **6,760 ms** of `simplifyChangedRanges` / `nodesBetween` work from Tiptap's built-in `Delete` extension reacting to the bulk `setContent` transaction (verified via JavaScript & Events stack samples). |
| Settled | **\~21 s** | Last large layout pass (+21.22 s, 207 ms); subsequent activity is mouse / scroll noise |

**Aggregate layout work:** 2,183 layout records totalling **7,926 ms**. Of those: 9 `forced-layout` (208 + 197 ms top two), 27 regular `layout` (208 + 207 ms top two), 1,674 `paint`, 95 `invalidate-styles`, 97 `recalculate-styles`. Median layout is sub-millisecond — the cost is concentrated in a handful of giant passes.

**Top single-task contributors:**

| Rank | Type | Start (s after click) | Duration (ms) | Source (verified) |
| --- | --- | --- | --- | --- |
| 1 | microtask | +0.04 | 5,487 | `loadRawMarkdownIntoEditor` — preprocessing + markdown-it parse + setContent |
| 2 | timer-fired (timeout 0) | +6.08 | 3,370 | Tiptap `Delete` extension async callback — `simplifyChangedRanges.filter().filter().some()` (O(n²)) + `nodesBetween` walk (148/166 stack samples leaf at `Array.prototype.filter` inside the change-range simplifier) |
| 3 | timer-fired (timeout 150) | +9.45 | 1,198 | Debounced `getMarkdownFromEditor` (`useEditor.ts:271`) — re-serializes 506 KB doc to markdown after Delete extension's transaction landed |
| 4 | timer-fired (timeout 150) | +15.44 | 1,136 | Same as above — second post-load transaction triggers another debounced serialize |
| 5 | timer-fired (timeout 150) | +16.85 | 1,056 | Same as above — third post-load transaction |

**Identified hot paths (in priority order):**

1. **Synchronous parse + initial layout (5.5 s)** — Layers 1+2 directly attack this: Rust comrak preview unblocks first paint (target &lt;300 ms), worker hydration moves the parse off the main thread.
2. **Tiptap `Delete` extension on bulk setContent (3.4 s)** — `@tiptap/core`'s built-in Delete extension fires `editor.emit("delete", ...)` after every transaction, but Notesage subscribes to none of them. On a bulk `setContent` the change-range simplifier and `nodesBetween` walk dominate. **Fix landed in this PR**: pass `coreExtensionOptions.delete.filterTransaction = (tr) => tr.getMeta("addToHistory") === false` so transactions tagged `addToHistory: false` (which is what `loadRawMarkdownIntoEditor` and `setContentWithoutHistory` already use) skip the extension's processing.
3. **Repeated 506 KB markdown re-serialization (3 × ~1.1 s)** — `useEditor.ts:271` 150 ms-debounced `getMarkdownFromEditor` re-runs whenever any transaction fires `onUpdate`. Decoration-plugin `appendTransaction` calls (comment-mark, tag-highlight, table-aggregation, etc.) each trigger one. Fix path: suppress the serialize for transactions where nothing actually changed, or skip when the transaction is from setContent. Open follow-up.
4. **Late layouts at +21 s (~210 ms)** — likely `table-aggregation` walking 952 rows on first `appendTransaction`. Open follow-up.

**Regression-watch reference files (TBD — capture before Phase 1):** 10 KB and 100 KB synthetic samples, same recording method, to confirm Phase 1 doesn't regress small-file performance.

### 2026-05-05 — Post-Delete-fix, Book 506 KB

Re-recorded with `coreExtensionOptions.delete.filterTransaction = (tr) => tr.getMeta("addToHistory") === false` applied in `src/hooks/useEditor.ts`. Same methodology as baseline (a doc already open, click the book in the sidebar). Recording: `~/Downloads/Screenshots/load-large-file-recording-delete-fix.json`.

| Metric | Pre-fix | Post-fix | Delta |
| --- | --- | --- | --- |
| Recording duration | 21.8 s | 20.1 s | −1.7 s |
| **Click → settled** | **\~18.0 s** | **\~15.7 s** | **−2.3 s** |
| Parse microtask | 5,487 ms | 5,357 ms | flat (variance — confirms parse path untouched) |
| **Tiptap Delete extension (timer 0)** | **3,370 ms** | **gone** | **−3,370 ms** ✓ |
| timer-150 #1 | 1,198 ms | 1,156 ms | −42 ms |
| timer-150 #2 | 1,136 ms | 1,059 ms | −77 ms |
| timer-150 #3 | 1,056 ms | 943 ms | −113 ms |
| timer-150 #4 | — | 917 ms | new (see note) |
| Sum of timer-150 tasks | 3,390 ms | 4,075 ms | +685 ms |
| Layout records (count) | 2,183 | 3,182 | +999 |
| Layout aggregate (ms) | 7,926 | 8,312 | +386 |

**Headline:** the 3,370 ms `timer-fired (timeout 0)` Delete-extension task is fully eliminated. Net wall-clock improvement is **~2.3 s click-to-settled** on the 506 KB book. Click → first paint is unchanged (~6 s) because the synchronous parse is what gates that, and parse is untouched until Phase 1 (Rust comrak preview).

**Why a fourth timer-150 appeared:** removing the Delete extension's transaction changed the order in which downstream decoration plugins (`comment-mark`, `tag-highlight`, `table-aggregation`, etc.) finish their `appendTransaction` work. One additional cascade now triggers the debounced `getMarkdownFromEditor` re-serialization. Per-task durations all dropped slightly, but total re-serialization time went up by ~685 ms because of the extra pass. This makes the open follow-up "skip serialize on programmatic-load transactions" more attractive — the next narrow fix worth landing before Phase 1 if we want to chase another ~2-4 s out of the post-paint freeze.

**Verified by post-fix recording:**

- No `timer-fired (timeout 0)` task &gt; 100 ms anywhere in the 20 s recording.
- 5 forced-layouts at +6.3 → +7.7 s, each ~190 ms (these are paint-driven, not the JS-triggered O(n²) walk from before).
- Last large activity ends at +17.0 s (the fourth timer-150). Total click → settled = ~15.7 s.

### 2026-05-05 — Phase 1 (Rust comrak HTML preview), Book 506 KB (84ea0561)

Three live-tested recordings (~/Downloads/Screenshots/load-large-file-recording-phase-1{,-test2,-test3}.json) on Apple M3 / 24 GB / macOS 26.3.1 / `pnpm tauri dev`. Same methodology as previous baselines: a doc already open, click the book in the sidebar.

| Test | Cache state | `read_file` | `render_markdown_preview` | Parse (rAF block) | Click → preview painted | Click → editable |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | Cold (refresh + open) | 23 ms | **1,155 ms** | 5,141 ms | \~1.2 s | \~7.5 s |
| 2 | Cold (refresh + open) | 25 ms | **1,136 ms** | 4,840 ms | \~1.2 s | \~7.0 s |
| 3 | Warm (small file opened first) | 20 ms | **118 ms** | 4,483 ms | \~0.2 s | \~5.0 s |

**Headline:** click → readable drops from \~6 s blank window (post-Delete-fix baseline) to **0.2–1.2 s** depending on iCloud cache state. The user can scroll, select, and read the document while the editor finishes hydrating in the background. Click → editable is roughly flat (still gated by the synchronous parse) — Phase 1's goal was instant first paint, not faster total hydration.

**Composition (cold):** Click → `read_file` (\~25 ms) → `render_markdown_preview` (\~1.15 s, dominated by iCloud sync inside `fs::read_to_string`; comrak itself is ~150 ms once the file is OS-cached) → React commit + paint (\~50 ms) → preview visible. Then `deferPastPaint` (rAF×2) yields one paint cycle, then `loadRawMarkdownIntoEditor` runs as an `animation-frame-fired` task of 4.5–5.1 s (the remaining synchronous parse). Plugin init storm appears as a follow-on \~1.85 s `microtask-dispatched` task. Total click → editable = \~7 s.

**Composition (warm — test 3 with small file opened first):** Same pipeline, but iCloud sync is skipped because the OS already has the file cached, so `render_markdown_preview` is 10× faster (118 ms instead of 1.15 s). Parse cost is unchanged. Total click → editable = \~5 s.

**Phase 2 will attack:**

1. **The 4.5–5.1 s `animation-frame-fired` parse block** — moves to a Web Worker. Main thread stays at 60 fps the entire time the editor hydrates. This is what makes the entire app freeze during large-file load today.
2. The 1.85 s plugin init storm microtask — currently in scope of "Out of Scope: Plugin lazy-init" in the PRD; might revisit after Phase 2 if it remains the dominant blocker.

**Phase 3 will attack:**

3. The 1.15 s cold `render_markdown_preview` and 4.5+ s parse on every open — disk cache makes subsequent opens of the same file load in <100 ms.

**Out of scope for Phase 1:** the 4.5–5.1 s parse blocking the main thread (Phase 2), iCloud sync variance (filesystem-side), and the plugin init storm.

**Visual fidelity caveat (live-test feedback):** the preview's blockquote line-height and a few other typography details diverge subtly from the editor's render — comrak emits semantically-equivalent but structurally-different HTML than Tiptap's serialized output, so a few `editor.css` selectors fire differently between the two. Phase 1 ships with this gap acknowledged; tightening targeted selectors is a polish follow-up.

### 2026-05-06 — Phase 2 (Web Worker hydration), Book 506 KB (19d1b00f)

Live-tested recording at `~/Downloads/Screenshots/load-large-file-recording-phase-2.json`. Same methodology + machine as Phase 1.

**Worker pipeline status:** running successfully. The IPC list shows `render_markdown_preview` (132 ms warm) and `read_file` (23–27 ms) — no `worker-fallback` warnings. Initial worker attempt fell through with "DOMParser is not available in this environment" because WKWebView's dedicated worker scope doesn't expose `DOMParser` as a global despite MDN's compat data; fix in `19d1b00f` swapped to `linkedom` (pure-JS DOM implementation, ~100 KB added to the worker bundle, runs identically in workers/jsdom/main thread).

**Significant blocking events** (within the click → editable window):

| Event | Duration | Composition |
| --- | --- | --- |
| microtask | 103 ms | Pre-paint setup |
| **animation-frame-fired** | **4.44 s** | DOM materialization — `setContent(json)` walking 6634 lines into DOM elements |
| microtask | 82 ms | Post-load tail |
| event-dispatched | 77 ms | Final paint |

**Compared to Phase 1 (worker-fallback) recordings:**

| | Phase 1 / fallback | Phase 2 working | Δ |
| --- | --- | --- | --- |
| animation-frame-fired | 4.87 s | 4.44 s | −430 ms |
| microtask plugin storm | 1.88 s | 0.10 s | **−1.78 s** |
| Total blocking work | ~6.75 s | ~4.55 s | **−2.2 s** |

**Headline:** Phase 2 delivered a real but partial win. The 1.88 s plugin-init microtask (table-aggregation walking 952 rows, decorations rebuilding, etc.) collapsed to 100 ms — the worker producing pre-parsed JSON dramatically reduces the cascade of post-`setContent` plugin transactions. Net ~2.2 s saved, click → editable dropped from ~7 s to ~5 s.

**The remaining 4.44 s `animation-frame-fired` is NOT the parse** — that already happened in the worker. It's ProseMirror's `setContent(json)` materializing 6634 lines × node-types into actual DOM elements. The worker can't help with this; it's the DOM layer doing layout work for thousands of elements on the main thread. Solving this would need either virtual scrolling or streaming `setContent`, both significant Tiptap-side changes that don't belong in this PRD's scope.

**PRD goal "main thread maintains 60 fps during hydration":** NOT MET for files of this size. The single 4.44 s blocking task is unbroken; user can't scroll the sidebar / interact with chrome during that window. Below ~100 KB this gap becomes negligible (the DOM render itself is small).

**Phase 3 will attack:** the 4.44 s DOM materialization on **every** open. The parsed-state disk cache caches the final view state, so repeat opens of the same file skip both the worker parse AND the DOM materialization — target `<100 ms` p95 for cached opens. First opens still pay the cost.

**Honest assessment:** Phase 2's worker pipeline is the right architecture (proves the parse can run off-thread, validated by parity tests). The user-visible improvement is modest (~2 s on a 506 KB file) because the dominant cost shifted from "parse + plugin storm" to "DOM materialization", and the DOM layer can't be moved off-thread. Phase 3 is now the more impactful win.

### 2026-05-07 — Phase 3b (streaming hydrate + parse cache), Book 506 KB

**Machine:** Apple M3 / 24 GB RAM / macOS — same hardware as the startup benchmarks above.

**Commits:** `2602a21f` (streaming hydrate + parse cache + AbortController), `3b277b3c` (settings toggles), `7ec5140a` (perf log rename). Latest: `a28af3a4` (docs).

**Methodology:** Click the 506 KB book in the sidebar, note `[perf:doc-tab-load]` output. "First load" = file not yet in parse cache (worker runs). "Cache hit" = same file clicked again within the same app session (worker bypassed, parse result reused).

**Headline numbers:**

| State | Click → editable |
| --- | --- |
| Phase 2 baseline (`19d1b00f`, pristine) | ~5 s |
| prod 0.40.0 (same code as Phase 2 baseline) | ~5 s |
| M2.5 regression (in-place during dev, reverted `fae852de`) | ~22 s |
| **Phase 3b — first load (cold, worker runs)** | **~5 s** |
| **Phase 3b — cache hit (revisit, worker bypassed)** | **~2.8 s** |

Streaming does not make the *total* first-load time faster — it makes the work **yieldable**. Clicks, hovers, and cursor movement stay responsive throughout the ~5 s window because the hydration loop yields to a paint frame via `requestAnimationFrame` between 1000-node chunks. The dominant win is the cache hit (revisit) path: ~2.8 s vs. ~5 s, because the worker parse is skipped entirely.

**Per-component breakdown (first load, ~5 s total):**

| Component | Approx. time | Notes |
| --- | --- | --- |
| `previewMs` | ~300 ms | Rust comrak HTML preview (Layer 1, unchanged from Phase 1) |
| `pipelineMs` | ~2,100 ms | Off-thread worker parse pipeline (markdown → ProseMirror JSON) |
| `setContentMs` | ~2,600 ms | `streamingHydrate` — 90 RAF-yielding 1000-node chunks (`chunkCount` ≈ 90) |

**Cache-hit breakdown (revisit, ~2.8 s total):**

| Component | Approx. time | Notes |
| --- | --- | --- |
| `previewMs` | ~300 ms | comrak preview still fires (shows instantly from cache) |
| `pipelineMs` | ~0 ms | Worker bypassed — parse result served from `parsedDocCache` |
| `setContentMs` | ~2,500 ms | `streamingHydrate` from cached JSON; same chunk count |
| `chunkCount` | ~90 | Consistent across first load and cache hit |

Smaller files land proportionally: 92 KB doc ~660–840 ms cache hit; 0.5 KB doc ~130–200 ms.

**Comparison vs prior states:**

| Baseline | First-load | Cache-hit | Notes |
| --- | --- | --- | --- |
| Phase 2 (`19d1b00f`) | ~5 s | n/a (no cache) | Single-shot `setContent` (4.4 s synchronous block) |
| prod 0.40.0 | ~5 s | n/a | Same code as Phase 2 baseline |
| M2.5 regression state | ~22 s | n/a | Edit-A overlay + state-cache experiment; reverted `fae852de` |
| **Phase 3b (this entry)** | **~5 s** | **~2.8 s** | Streaming + parse cache; same first-load as Phase 2 but yieldable |

**Open follow-ups (not gating this entry):**
- Issue #131: background pre-warm — populate parse cache during tree-validation window for top-5 Recents + Pinned (~300 ms win on first click)
- ~~Issue #132: IndexedDB viewport cache~~ — **Shipped** (see Phase 3c entry below)

---

## Phase 3c — IndexedDB Viewport Cache (cold-start instant first paint) — 2026-05-09, commit TBD

**Goal:** Cut cross-session cold-start from ~5 s to <50 ms by persisting the editor viewport as static HTML to IndexedDB. The in-memory `parsedDocCache` is lost on app quit; IDB survives across sessions.

**Implementation:** `src/lib/viewport-cache.ts` — IDB-backed LRU cache keyed by `filePath`. Each entry stores `html`, `scrollY`, `capturedAt`, `byteSize`, plus discriminators `fingerprint` (djb2 hash of first 512 chars + length — mtime substitute) and `schemaVersion` (`"v1"`). Max 50 MB; LRU eviction removes oldest entry when over cap. Cache is populated by a 5 s idle-debounce trigger in `useEditorTabSwitch` and invalidated by `useFileWatcher` on every external file change.

**Cold-start performance (large file, ~200 KB):**

| Metric | Without IDB cache | With IDB cache hit |
| --- | --- | --- |
| Time to readable content | ~5 s | <50 ms |
| `setContentMs` (hydration) | ~2,500 ms | ~2,500 ms (background) |
| `pipelineMs` | ~5,000 ms | ~2,500 ms (background, non-blocking) |
| User-perceived load | 5 s blank → content | <50 ms HTML → live editor |

Cache hit path: `getCachedViewport` → `setPreview(html)` → `scrollTop` restore → background `streamingHydrate`. User sees the cached HTML within one paint frame; hydration completes ~2.5 s later and the live editor swaps in transparently.

Cache miss path (first load or after external edit): identical to Phase 3b — comrak preview → worker parse → streaming hydrate.

**Settings:** System Settings → Performance → "Clear viewport cache" button (AlertDialog-gated, consistent with "Clear logs" pattern).

**Schema invalidation:** bumping `CACHE_SCHEMA_VERSION` auto-invalidates all entries on next lookup — future-proof for HTML structure changes.

## Notes

- Parse benchmarks include Tiptap editor creation overhead (\~15ms fixed cost)
- Decoration operations are sub-millisecond even at 100KB — well within real-time editing budgets
- Store operations are sub-millisecond — no concern for performance
- CI budgets use a **5x** multiplier (`.github/workflows/test.yml`) to account for shared runner variability — raised 3 → 4 → 5 after the markdown-parse case blocked a release on a pure timing flake at 4x. CI timing is advisory; the strict signal is a local run.
- Dev runs use the **1x** default (`pnpm test:perf`). **Run it on an idle machine.** A loaded box reports overruns that are contention, not regressions, and the tell is non-determinism: on 2026-08-22, four consecutive full runs on a machine at load ~300–975 gave failures of `{parse 1KB, parse 10KB, orb pulse}`, then `{parse 1KB, parse 50KB, parse 100KB}`, then **none at all (45/45 clean)**, then `{parse 1KB, orb pulse}`. A real regression fails the same benchmark every time. If the set changes between runs, measure again on a quiet machine before believing it.
### 2026-06-14 — v0.46.0 release (`c6c34f7c`, code-identical to alpha.28 `9f3277f0`)

**Machine:** Apple M3 / 24 GB RAM / macOS. Steady-state page refresh (not cold first launch).

Dataset: 6 iCloud projects, 4 explorer folders, 11 sidebar sections, **4,343 total files**, 1 open tab (590 KB `.pptx`).

**Skills pipeline:**

| Step | ms |
| --- | --- |
| skill-scan | 870 |
| skill-tool-extract (11 skills) | 47 |
| agent-scan | 122 |
| instruction-scan | 10 |
| **phase1-ready (tools visible)** | **1,049** |
| bundled-skills-extract | 8 |
| phase2-extract | 50 |
| **total** | **1,099** |

**Startup & trees:**

| Metric | ms |
| --- | --- |
| trees validated | 797 |
| tree refresh (11 sections, 4,343 files) | 1,460 |
| index init total | 888 |
| **startup ready** | **2,274** |
| tabs restored (1 tab, 590 KB pptx) | 1,860 |

**Comparison vs the last recorded startup baseline (v0.32.1, 2026-04-14):** a large across-the-board improvement, achieved despite ~3.5× the files (4,343 vs 1,237). startup ready 13,068 → 2,274 ms (−83%); phase1-ready 5,426 → 1,049 ms (−81%); tree refresh 10,487 → 1,460 ms (−86%); skills total 8,793 → 1,099 ms (−88%, the old sequential skill-tool-extract bottleneck is gone — 3,175 → 47 ms). No regressions. Cross-date/cross-dataset comparison is approximate, but the direction is unambiguous.

### 2026-08-25 — v0.54.0 release (`577a3338`), Apple M3 8-core, dev 1×

Recorded because the release perf gate FAILED and the failure turned out not to
be the release. Both columns measured on the same machine, minutes apart, at
load < 2.8.

| benchmark | budget | v0.53.1 (shipped) | v0.54.0 |
| --- | ---: | ---: | ---: |
| parse 1KB | 38 | 79.2 ❌ | 61.9 ❌ |
| parse 10KB | 100 | 154.8 ❌ | 109.8 ❌ |
| parse 50KB | 276 | 414.1 ❌ | pass |
| cmdbar context row (3 projects) | 20 | 24.0 ❌ | 22.6 ❌ |
| orb pulse render cost | 5 | 9.0 ❌ | 6.0 ❌ |
| orb reduced-motion render | 5 | 5.6 ❌ | pass |

**v0.54.0 is faster than the already-shipped v0.53.1 on every shared
benchmark**, so the release introduces no regression — its content is
dictionary lookups in settings panels, which cannot plausibly affect markdown
parsing.

**But the gate is red on a released version, which is its own problem.** Two
candidate explanations, not yet distinguished:

1. These budgets were set on a quieter machine and are stale for this hardware
   in its current state (44 days uptime, 9 user sessions).
2. Something regressed at some point and nobody caught it, because CI runs at
   `PERF_BUDGET_MULTIPLIER=5` and treats overruns as advisory. Absent coverage
   looks exactly like passing coverage.

Which one it is needs a bisect against an older tag on a freshly-booted
machine. Until then, treat a local 1× perf failure as **unresolved rather than
clean** — the numbers above are the reference for "no worse than shipped".


### 2026-09-16 — v0.59.0 release (`a7fa1d2e`), Apple M3 / 24 GB, steady-state refresh

Measured by Peter on the shipped v0.59.0 build. Dataset has grown a long way
since the last startup entry: **14 projects + 2 explorer folders, ~3,250
indexed files, 57 skills, 1 agent**, against v0.46.0's 6 projects / 4,343
files / **11 skills**. Read the comparison with that in mind — the file count
fell, the skill count did not.

**Skills pipeline:**

| Step | ms |
| --- | --- |
| skill-scan (57 skills, 18 directories) | 2,052 |
| skill-tool-extract (17 defs) | 29 |
| agent-scan | 100 |
| instruction-scan | 38 |
| **phase1-ready (tools visible)** | **2,223** |
| bundled-skills-extract | 12 |
| phase2-extract | 895 |
| **total** | **3,118** |

**Startup & trees:**

| Metric | ms |
| --- | --- |
| trees validated (14 projects, 2 folders) | 1,184 |
| iCloud/sync complete | 2,282 |
| notes tree loaded | 2,319 |
| index init total (~3,250 files) | 1,316 |
| **startup ready** | **3,636** |
| tabs restored (1 tab, 1.8 KB md) | 3,546 |
| doc-load (1.8 KB md) | 810 |
| doc-switch, click → visible | 1,198 |

**Comparison vs v0.46.0 (2026-06-14):** phase1-ready 1,049 → 2,223 (+112%),
skills total 1,099 → 3,118 (+184%), startup ready 2,274 → 3,636 (+60%), trees
validated 797 → 1,184 (+49%), index init 888 → 1,316 (+48%).

Every one of those is past the 20% flag in CLAUDE.md, and most of it is
plausibly the dataset: 5× the skills, and `skill-scan` rose 870 → 2,052 ms,
which is roughly in step. Startup is dominated by skill scanning and always
has been.

**One number does not fit that.** `phase2-extract` went **50 → 895 ms, 18×,
against 5× the skills** — and it extracted nothing, reporting
`skillsBefore: 57, skillsAfter: 57, agentsBefore: 1, agentsAfter: 1`. Nearly
a second of a 3.6 s startup spent confirming that nothing changed. Not
explained by dataset growth; the first thing to look at.

**Two things in the same log that are not timings:**

1. `[perf:tree] refresh` now reports `{sections: 0, totalFiles: 0, ms: 0}` on
   every one of its five occurrences. In v0.46.0 the same line read
   `11 sections, 4,343 files, 1,460 ms`. Tree refresh is one of the key
   metrics this document exists to track, and it is currently blind — a
   regression in it would not show up here at all. Either the instrument
   broke or the refresh no longer does the work it did.

2. Three CSP violations at launch: *"Refused to apply a stylesheet because
   its hash, its nonce, or 'unsafe-inline' does not appear in the style-src
   directive."* Something injects a stylesheet the policy rejects, so some
   styling silently does not apply.

**The open question this raises, for a session of its own:** none of this asks
whether the work should happen at startup at all. Skills and agents are used
by AI sessions; scanning all 57 across 18 directories before the window is
usable buys nothing for a user who opens the app to read a note. `phase1-ready`
is 2.2 s of a 3.6 s startup.

### 2026-09-16 — v0.60.1 release (`715c12f6`), Apple M3 / 24 GB, steady-state refresh

Measured by Peter on the shipped v0.60.1 build. Same dataset as the v0.59.0
entry: **14 projects + 2 explorer folders, 57 skills, 1 agent**. This is the
run that tests the three changes in #1043.

**Skills pipeline:**

| Step | v0.59.0 | v0.60.1 | |
| --- | --- | --- | --- |
| skill-scan (57 skills, 18 directories) | 2,052 | 484 | −76% |
| skill-tool-extract (17 defs) | 29 | 11 | |
| agent-scan (69 directories, 1 agent) | 100 | 15 | |
| instruction-scan | 38 | 5 | |
| **phase1-ready (tools visible)** | **2,223** | **515** | **−77%** |
| bundled-skills-extract | 12 | 10 | |
| **phase2-extract** | **895** | **10** | **−99%** |
| **total** | **3,118** | **525** | **−83%** |

**Startup & trees:**

| Metric | v0.59.0 | v0.60.1 | |
| --- | --- | --- | --- |
| store batch read | — | 103 | |
| trees validated (14 projects, 2 folders) | 1,184 | 370 | |
| iCloud/sync complete | 2,282 | 658 | |
| notes tree loaded | 2,319 | 664 | |
| **startup ready** | **3,636** | **1,423** | **−61%** |
| doc-load (1.8 KB md) | 810 | 232 | |
| doc-switch, click → visible | 1,198 | 422 | −65% |

`index init total` and `tabs restored` were not captured this run.

#### What is actually attributable to #1043, and what is not

**`phase2-extract` is confirmed.** It reports `rescanned: false` — the new
change signal from `extract_bundled_skills` came back `{changed: 0,
removed: 0}` and phase 2 skipped its rescan, which is what the field exists to
prove. 895 → 10 ms.

Sized honestly, the saving on *this* run is smaller than that subtraction
suggests. The rescan repeated phase 1's scans, which cost 484 + 15 = ~499 ms
today, not the 883 ms they cost during the v0.59.0 run. So **~500 ms removed
from a 1,423 ms startup**, not 885. The change is real; the arithmetic of
comparing across two machine states is not.

**Most of the rest is not attributable, and the giveaway is `skill-scan`.**
It fell 2,052 → 484 ms, and #1043 did not touch `scanSkills` at all. Nothing
in this release makes scanning 18 directories four times faster. That drop is
the filesystem cache, machine load, or both — the v0.59.0 entry records load of
3.93/4.82/5.92 at the time of its run, against "< 2.8" for a comparable one.

So `startup ready 3,636 → 1,423` is a true measurement and a misleading
attribution. Treat this entry as: one confirmed fix worth ~500 ms, on a run
that was faster for unrelated reasons. A second sample under comparable load
would settle the remainder; one sample cannot.

**`[perf:tree] refresh` is no longer blind, and it closes v0.59.0's question.**
That entry asked whether "the instrument broke or the refresh no longer does
the work it did". Neither. The line now reads:

```
[perf:tree] refresh {mode: "targeted", sections: 0, totalFiles: 0, ms: 0}
```

`mode: "targeted"` — these are path-scoped refreshes whose target matched no
explorer folder, no project and no notes root, so there was nothing to do and
`ms: 0` is correct. The v0.46.0 line they were being compared against
(`11 sections, 4,343 files, 1,460 ms`) was a **full** refresh. The two were
never the same measurement, and the old log could not say so. Four fire after
startup, clustered around the local-AI server start.

#### The deferral did not defer — the one thing #1043 did not achieve

Discovery is scheduled with `requestIdleCallback` (2 s timeout cap) so it stops
competing with first paint. In this log it does not wait:

```
[startup] Validating 2 explorer folders, 14 projects
[skills] Starting skill/agent discovery pipeline      <- immediately
[skills] Scanning skills in 18 directories
[perf:startup] trees validated            ms: 370
[perf:doc-switch] Doc visible             totalMs: 422
[skills] Discovered 57 skills             skill-scan: 484
```

The scan starts before trees are validated and is still running when the
document becomes visible — exactly the overlap the change set out to remove.
`requestIdleCallback` fires in the first idle gap, and an IPC-heavy startup is
mostly waiting on `await`, so a gap arrives within a few hundred milliseconds.
Idle is the wrong signal here: it asks "is the main thread free right now",
when the question is "has startup finished".

The fix is to wait for `startupReady` and *then* go idle. Not done in v0.60.1.
Note that `ensureSkillsDiscovered()` already makes this safe to delay further:
opening the command bar or the Skills pane pulls the scan forward on demand,
so a later start costs the user nothing.

**Still open from v0.59.0:** the three CSP stylesheet violations at launch.
**New, unexplained:** `trees validated` reports `totalFiles: 16` across 14
projects, and `agent-scan` probes 69 directories to find 1 agent.

> **`[perf:tree] refresh`'s `totalFiles` changed meaning in v0.60.1.** Before
> that release the notes-root section incremented `sections` but contributed
> nothing to `totalFiles`; it now adds its file count. An identical library
> therefore reports a LARGER `totalFiles` after v0.60.1 than before, for
> reasons that have nothing to do with performance. Do not diff that field
> across the v0.60.0/v0.60.1 boundary. Raised in review, and the same class of
> silent redefinition that `trees validated` was fixed for in v0.60.3.

### 2026-09-19 — v0.60.4 (`749459e4`), controlled A/B of the startupReady gate

**The first measurement in this document that isolates a change from the
machine.** Both arms on one laptop 34 minutes apart, same dataset (57 skills,
18 directories, 14 projects), switched with
`localStorage['notesage.perf.skillGate']` and stamped on `phase1-ready` as
`gate`, so the log states which behaviour produced which numbers.

| | arm `startup` (shipped) | arm `idle` (v0.60.1 behaviour) |
| --- | --- | --- |
| `startup ready` | 1,775 | **1,634** |
| `skill-scan` | 137 | 505, then 139 |
| `phase1-ready` | 197 | 554, then 158 |
| `skills total` | 206 | 563, then 158 |

#### Contention is real, and one launch proves it without any comparison

The idle arm ran discovery **twice in the same process** — once before
`startupReady`, once after it flipped:

```
11:02:56  skill-scan {"ms":505}  gate:"idle"   <- during startup
11:02:57  ready      {"totalMs":1634}
11:02:57  skill-scan {"ms":139}  gate:"idle"   <- after startup
```

**505 ms against 139 ms, same process, seconds apart, identical work.** No
machine state differs between those two numbers, which is what every earlier
comparison in this document could not say. The shipped arm's 137 ms matches the
second reading almost exactly. Contention costs the scan ~3.6×.

(The double scan is an artifact of the experiment: the A/B arm leaves
`startupReady` in the effect's dependency list, so the idle path re-runs when
it flips. The shipped path cannot hit it — `startupReady` is already true
before its first pass, and arm `startup` scanning once confirms that.)

#### Deferring does NOT make startup faster — the v0.60.2 notes were wrong

`startup ready` was **1,775 ms deferred against 1,634 ms concurrent**: the arm
that ran the scan alongside startup finished 141 ms *sooner*. That is noise in
either direction, and precisely the point — after three releases of trying,
there is no reading under which deferring improved startup.

The v0.60.2 release notes claimed "Notesage opens your document sooner still".
That claim is now corrected in `docs/history/235-release-v0.60.2.md`. The
v0.60.2 entry in *this* document did not make it — it recorded that startup
improvement was unattributable and asked for exactly this A/B — which is the
argument for hedging a number you cannot separate from its machine.

#### What the change is actually worth

Not latency. CPU: the same scan for a third of the cost, which is battery and
heat on every launch. Against that, skills become ready roughly a second later
— free for a user who opens the app to read, and erased for anyone who does
not by `ensureSkillsDiscovered()`, which the command bar and the Skills pane
call on open.

Worth keeping. Not for the reason originally given.

#### Method note for the next person

Two launches on one machine settled in ten minutes what five releases of
before/after comparison could not, because this laptop's load moves more than
most changes do. When a result matters, A/B it and stamp the arm into the log.
An unstamped measurement cannot be checked later, and will be misread.

### 2026-09-17 — v0.60.2 release (`fc784ea3`), Apple M3 / 24 GB, steady-state refresh

**Read from `notesage.log` rather than pasted out of the Web Inspector** —
v0.60.2 is the first build whose `[perf:*]` lines forward to the backend, so
this entry was assembled by grep. Same dataset: 14 projects + 2 explorer
folders, 57 skills, 1 agent.

**Skills pipeline:**

| Step | v0.59.0 | v0.60.1 | v0.60.2 |
| --- | --- | --- | --- |
| skill-scan (57 skills, 18 directories) | 2,052 | 484 | **109** |
| skill-tool-extract (17 defs) | 29 | 11 | 5 |
| agent-scan | 100 | 15 | 8 |
| instruction-scan | 38 | 5 | 3 |
| **phase1-ready (tools visible)** | **2,223** | **515** | **126** |
| bundled-skills-extract | 12 | 10 | 3 |
| phase2-extract | 895 | 10 | 5 |
| **total** | **3,118** | **525** | **131** |

**Startup & trees:**

| Metric | v0.59.0 | v0.60.1 | v0.60.2 |
| --- | --- | --- | --- |
| store batch read | — | 103 | 127 |
| trees validated | 1,184 | 370 | 530 |
| index init total (~3,254 files) | 1,316 | — | 1,051 |
| **startup ready** | **3,636** | **1,423** | **2,008** |
| tabs restored (1 tab) | 3,546 | — | 1,933 |
| doc-switch, click → visible | 1,198 | 422 | 661 |

#### The ordering fix is confirmed

The check this release existed for, straight out of the log:

```
[07:22:35][perf:startup] ready          {"totalMs":2008}
[07:22:35][perf:startup] tabs restored  {"ms":1933}
[07:22:35][perf:skills]  skill-scan     {"ms":109}
```

`ready` precedes `skill-scan`. In v0.60.1 the scan began before the file trees
were validated. Waiting for `startupReady` rather than for an idle gap does
what idle was supposed to do.

#### What the contention was actually costing — and it was not startup

`skill-scan` is **109 ms**, against 484 in v0.60.1 and 2,052 in v0.59.0, on
code that has not changed once across all three. That is the clearest evidence
yet that those earlier figures were mostly contention: the same scan of the
same 57 skills across the same 18 directories, run after startup instead of
during it, is 4.4× faster than the previous release measured it.

And it is better than 4.4×, because **this run was slower everywhere else**.
Every startup-path metric rose against v0.60.1 by a similar proportion: trees
validated +43%, doc visible +57%, startup ready +41%. Normalised against a run
roughly 1.4× slower, `skill-scan` is about 6× faster than v0.60.1 measured it.

**But the deferral did not make startup itself faster, and this entry will not
claim it did.** `startup ready` went 1,423 → 2,008, which is +41% — past
CLAUDE.md's 20% flag — and sits exactly in line with the +43%/+57% on metrics
nothing touched. The honest reading is a slower run, not a regression. What it
is *not* is evidence that moving the scan helped startup. The contention ran
both ways and was hurting the scan far more than it was hurting startup.

So the accumulated result over three releases, stated carefully: the skills
pipeline went 3,118 → 131 ms, and that is real and large. Startup ready has
not been shown to improve because of any of it; it moves with machine state
between samples, and three samples on an unquiet laptop cannot separate the
two. A same-session A/B — one launch each side of the `startupReady` gate —
would settle it, and nothing short of that will.

#### Still blind, and now worth fixing

- `[perf:tree] refresh` fires five times, every one
  `{mode: "targeted", sections: 0, totalFiles: 0, ms: 0}`. `mode` told us these
  are path-scoped refreshes matching no section, which was the question
  v0.59.0 asked. The next question is *which path* — the log does not carry
  it, so there is no way to tell a correct no-op from a refresh silently
  failing to find its target. Adding `targetPath` is a one-line change.
- `trees validated` reports `totalFiles: 16` across 14 projects, while
  `index init` on the same launch counts 1,438 files in Private Notes alone
  and ~3,254 in total. Whatever that 16 counts, it is not files, and the field
  name says it is.
- `agent-scan` probes 69 directories to find 1 agent.
- Three CSP stylesheet violations at launch, carried over from v0.59.0.

#### Synthetic gate at the v0.60.0 cut — red, and not the release

`pnpm test:perf` failed 3 of 45 at the v0.60.0 cut: parse 1KB 341 ms (budget
38), parse 50KB 1,159 ms (budget 276), decoration rebuild 50KB over its 2 ms
budget.

Machine load at the time was **3.93 / 4.82 / 5.92**, against the "< 2.8" this
document specifies for a comparable run — a VM at 114% CPU and three processes
from an unrelated project at 71/71/49%. This is a shared laptop.

Two of the three have been red since v0.53.1 (see the 2026-08-25 entry, which
was written for exactly this reason), and v0.60.0's content is sidebar
drag-and-drop and an HTML preview — neither goes anywhere near the markdown
parser. Recorded rather than chased: the gate is measuring the machine.

## Metric change: `startup ready` no longer includes indexing (2026-11-24)

From the build after v0.62.0, `[perf:startup] ready` means "the UI is ready" and excludes the index pass, which runs in the background. A new line, `[perf:startup] index ready {ok, ms, sinceStartMs}`, reports the index pass (`ms`) and when it finished on the same clock as `ready` (`sinceStartMs`).

- Do not compare `ready.totalMs` across this change. Compare an older `ready` with the newer `index ready.sinceStartMs`.
- The backend line `[perf:index] build: project= files= read= changed= skipped_dataless= links_written= pruned= ms=` is now info level. On an unchanged launch `read` should be about 0; the first launch after the upgrade reads every local file once (schema migration).
- New lines: `[perf:index] doc-index build {files, filesRead, wrote, ms}`, `[perf:watcher] watch registered`, and `perf:inbox` (load, view mount, thumbnails, file, trash).

No measurements are recorded here yet: these changes were verified by call, read and render counts in tests, not by a launch on a shipped build. The first real entry needs an A/B on one Mac, minutes apart.
