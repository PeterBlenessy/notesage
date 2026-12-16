# CLAUDE.md — Notesage Project Spec

## What is Notesage?

Notesage is a rich text markdown editor with AI collaboration capabilities, packaged as a lightweight desktop application using Tauri v2.

**Current version:** see the `version` field in `package.json`. Not duplicated here — a hardcoded version line drifts; `package.json` is the single source of truth. There is **one** binary and one release stream; experimental work is opt-in under Settings → Labs, and the app collects no telemetry.

## Autonomy

Default: act on anything reversible and cheap. Read, edit, run tests, research, draft, experiment locally. Do it, then report.

Ask first only for:
1. **Ships outward:** deploy, publish, send, post, **push a branch, open a PR, merge to main** — or anything users/collaborators will see.
2. **Real spend:** estimated cost over $10. Big batch jobs, new infra, paid runs at scale.
3. **Irreversible:** deleting or overwriting work you didn't create, force-push, dropping data.
4. **Commit / "done":** I tend to call work done before it is. Always show the diff + what's still open and wait for an explicit go before committing. This overrides "reversible → act" — the gate is about completeness, not safety.

Reversible + cheap → act, then report. Otherwise → ask first.

**"Done" means:** acceptance criteria met, tests + typecheck green, self-reviewed for obvious bugs, and no known gaps quietly deferred. If any of those is unmet, say what's left — don't say "done."

**Review/audit mode:** when asked to review, investigate, or audit, report findings only — don't act on them (even reversible edits) until told to proceed.

## Code Conventions

- **Language:** All code, comments, variables in English
- **Components:** Functional React with hooks. No classes.
- **Naming:** PascalCase (components), camelCase (functions/vars), UPPER_SNAKE (constants)
- **Files:** One component per file. Filename = component name.
- **Types:** Prefer interfaces. No `any` (use `unknown`).
- **Typecheck gate:** `vitest` / `pnpm test` do NOT run `tsc` — a green test run says nothing about types. After editing ANY `.ts`/`.tsx` (including `*.test.ts` and mocks), run `pnpm typecheck` before calling the work done. CI's frontend job runs `tsc --noEmit` over test files too, so a type error in a test (e.g. an untyped `vi.fn()` mock whose `.mock.calls` is an empty tuple) fails the whole job even when every test passes.
- **A green "Tests" line is not a green run.** Vitest exits NON-ZERO on unhandled errors even when every test passes, and says so only in a summary line that is easy to grep past:

  ```
   Test Files  513 passed (513)
        Tests  7948 passed | 6 skipped (7954)
       Errors  2 errors          <- the run FAILED
  ```

  Check the **exit code**, or read the tail. Grepping for `Tests |FAIL` reports such a run as green — that happened on 2026-09-15 and three "all passing" reports were given on a run CI then rejected. The usual cause is a fire-and-forget promise (`void doThing()`) rejecting after its test finished: mock the commands it reaches, and give the call a `.catch` so it cannot reject unhandled in the app either.
- **Errors:** Tauri returns `Result<T, String>`. Show toast for user errors.
- **Radix Tooltip:** Every `<Tooltip>` MUST be wrapped in `<TooltipProvider>`. Radix throws at render time without it (see `docs/design-system.md` §"Radix Tooltip — `<TooltipProvider>` is mandatory").

## Documentation

**Before building anything, read the relevant docs:**

| Need | Read |
| --- | --- |
| Core architecture, tech stack, project structure | docs/architecture.md |
| UI/UX requirements, typography, colors, component specs | docs/design-system.md |
| Overview, roadmap, quality gates | docs/product-description.md |
| Tauri command signatures, IPC patterns | docs/tauri-commands.md |
| All keyboard shortcuts | docs/keyboard-shortcuts.md |
| Implementation history | docs/history/ |
| Product requirements | docs/prds/ |
| AI dev-process pipeline (issue → triage → refine → slice → tdd → PR → retrospect), label state machine, skills + workflows | docs/agentic-workflow.md |

**Feature-specific docs (read when working on that area):**

| Feature area | Read |
| --- | --- |
| Editor, find, tags, formatting | docs/features/editor.md |
| Editor internals (ProseMirror, decorations, extensions) | docs/features/editor-architecture.md |
| AI providers, connections, routing, local AI, completions | docs/features/ai-providers.md |
| Chat, agents, skills, MCP, delegation, research, voice | docs/features/ai-workflows.md |
| EPUB, PDF export, DOCX, viewers | docs/features/document-formats.md |
| Projects, file tree, iCloud, git, external changes | docs/features/workspace.md |
| Automations (triggers, steps, agent-step provider & permissions, builder) | docs/features/automations.md |
| iOS mobile app (read-only reader + share capture) | docs/features/mobile.md |
| Inbox on the desktop (read-later list, filing, the shared reading-progress sidecar) | docs/features/inbox.md |
| Speaker identification (voices in a recording, remembered voices, privacy model, deleting them) | docs/features/speakers.md |
| Knowledge (Inbox items read in the background, topics, claims with verified quotes, the daily limit) — Labs | docs/features/knowledge.md |

## Performance Tracking

After any work that touches startup, skills, tree loading, editor rendering, or Tauri IPC hot paths:

1. **Run `pnpm test:perf`** — synthetic benchmarks must pass within budget
2. **Read a real launch from the log**, not from the console:

   ```bash
   grep "frontend::perf" ~/Library/Logs/com.notesage.app/notesage.log | tail -40
   ```

   Every `[perf:*]` call site goes through `log.perf()`, which forwards to the
   backend, so a startup profile is greppable with its objects already expanded.
   Perf lines are `info`, so forwarding needs Settings → System → Diagnostics →
   Log level set to `info` or `debug` (it defaults to `warn`, which drops them).

3. **Record new measurements** — append a dated entry to the "Startup Performance" section in `docs/performance-baseline.md` with the commit hash. Never overwrite previous entries — the history is the point.

Key metrics to capture: `phase1-ready` (tools visible), `startup ready`, `tree refresh`, `skills total`, and any metric that changed significantly.

**Measure a shipped build, not `tauri dev`.** This used to read "open the app
(dev mode), capture `[perf:*]` console logs", and both halves were wrong. Dev
mode is served over Vite with **no CSP header at all**, which hides an entire
class of production-only bug — #444 and the v0.60.4 stylesheet failures both
lived there, the latter for three releases with toasts rendering off-screen
because the rule that positions them was being refused. And reading the console
means expanding collapsed objects by hand and pasting them somewhere; the log
file is already structured.

**Do not attribute a change from one before/after pair.** This laptop's load
moves more between runs than most changes do: across v0.60.1 → v0.60.2,
`trees validated` rose 43% and `doc visible` 57% on code nothing had touched,
while `startup ready` "regressed" 41% purely from machine state. Either
normalise against metrics the change cannot have affected, or A/B on one
machine minutes apart — `localStorage['notesage.perf.skillGate']` exists for
exactly that, and stamps its arm on `phase1-ready` so a log says which
behaviour produced it.

**A plausible number is not a measurement.** Four instrumentation bugs were
found in this area in three releases, every one of them reporting something
sane-looking: `[perf:tree] refresh` logged all zeros for a release and a half;
`extract_bundled_skills` returned a directory path, so 895ms of defensive
rescanning looked like extraction; `trees validated` reported `totalFiles: 16`
on a launch with ~3,254 files, because three copies of `countFiles` existed and
that metric called none of them. Check a headline number against a second
source before trusting it.

## Backend (Rust/Tauri)

When modifying Rust files in `src-tauri/`, the running `pnpm tauri dev` process hot-reloads Rust changes automatically. However, if hot-reload fails or you see stale behavior after changing Tauri commands (adding/removing/renaming commands, changing signatures), run a clean rebuild:

```bash
cd src-tauri && cargo clean && cd .. && pnpm tauri dev
```

**When to clean rebuild:**
- Added or removed a `#[tauri::command]` function
- Changed command signatures or the `generate_handler![]` list in `lib.rs`
- Changed Cargo dependencies
- Unexplained "command not found" errors from the frontend

### Compiling Rust in a headless / Linux / CI environment (no GUI stack)

The app targets macOS, and a full `cargo build` / `cargo test` needs the system GTK/WebKit dev libraries (`libgtk-3-dev`, `libwebkit2gtk-4.1-dev`, `libsoup-3.0-dev`, `libjavascriptcoregtk-4.1-dev`, `libasound2-dev`, …) that are usually absent in a Linux dev container or cloud session. **Do not burn time trying to `apt install` the whole GUI stack** — for verifying that Rust changes compile, use the committed pkg-config stubs instead:

```bash
src-tauri/scripts/generate-pkg-config-stubs.sh          # one-time per session; writes src-tauri/.pkg-config-stubs/ (gitignored)
cd src-tauri && PKG_CONFIG_PATH="$(pwd)/.pkg-config-stubs" cargo check
```

This makes `cargo check` (compile-only, no linking) succeed without the real libraries, which is enough to catch type/borrow/API errors — the actual risk when editing backend Rust. The dep tree (incl. heavy crates like `sentry`, `typst`, `whisper-rs`) compiles fine this way; the first run is slow (cold target dir), later runs are incremental.

**Limits:** stubs provide pkg-config metadata, not headers or libs — so a full `cargo build`/`cargo test` (which links) still needs the real `-dev` packages and is left to CI (`.github/workflows/test.yml` "Rust Backend Tests" runs `cargo test` on macOS). Locally, treat a green `cargo check` as the backend gate and let CI run `cargo test`.

## Shared machine

This laptop runs several agents on different projects at once, and it is
short of disk. Three rules, all learned the hard way:

1. **Never `pkill -f <pattern>`.** The pattern matches other projects'
   processes — `pkill -f "xcodebuild.*iphonesimulator"` kills someone else's
   test run, and `pkill -f "tauri ios build"` also matches your own shell
   wrapper, so it lies to you as well. Record the PID you started and
   `kill <pid>`.
2. **Never `xcrun simctl shutdown all`**, and never delete simulator runtimes
   or iOS DeviceSupport — they are shared and expensive to rebuild. Use ONE
   simulator, by UDID, never `booted` and never by name. Shut down only the
   device you booted, and kill only the `idb_companion` you started.
3. **Colima is shared.** One daemon and a ~13 GB image store serve every
   project. Start it if it is down; never stop it, never `colima delete`.
   Stop only your own containers.

**Clean up what you started.** Simulators, `idb_companion`, dev servers,
Playwright, the Supabase stack. Say so plainly if you cannot.

**Your own disk debts, worth checking before you finish:**

```bash
du -sh src-tauri/target/*/incremental        # safe to delete; grows to GBs
du -sh "$SCRATCHPAD"                         # screen recordings are enormous
```

A `simctl io … recordVideo` that is not stopped cleanly leaves a
`*.mp4.sb-*` temp file that keeps growing — one reached 19 GB in a single
session. Check for it.

## iOS: driving the Simulator from the command line

Screenshots alone do not verify a gesture. `xcrun simctl` has no touch input,
so use **`idb`** — it talks to the Simulator's HID layer, which means it also
works when the Mac's screen is **locked** (`cliclick` cannot: a locked screen
leaves the Simulator app with zero windows).

```bash
# once per machine — idb_companion comes from brew, the CLI does not
brew install idb-companion
python3 -m venv /tmp/idbenv && /tmp/idbenv/bin/pip install fb-idb

export PATH="/opt/homebrew/bin:$PATH"          # idb must find idb_companion
/tmp/idbenv/bin/idb connect <SIM-UDID>

/tmp/idbenv/bin/idb ui tap   --udid $U X Y
/tmp/idbenv/bin/idb ui swipe --udid $U --delta 4 --duration 0.5 X1 Y1 X2 Y2
/tmp/idbenv/bin/idb ui text  --udid $U "typed text"
```

- **Coordinates are device POINTS, not screenshot pixels.** A screenshot from
  `simctl io booted screenshot` is 3× on a 3x device (1206×2622 px = 402×874
  pt) — divide by three. No window-rect calibration is needed.
- **`--duration` is effectively required for swipes.** Without it the gesture
  is delivered instantaneously, UIKit reads it as a TAP, and a swipe across a
  list row opens the document instead of swiping it. ~0.4–0.5s with
  `--delta 4` behaves like a finger.
- **Aim with the accessibility tree, not with a screenshot.**
  `idb ui describe-all --udid $U` prints every element as JSON with an
  `AXLabel`, a `type` and a `frame` in points. Resolve targets from it and tap
  the frame's centre; do not measure a screenshot. A tap 40pt above the Listen
  button opens the article instead of playing it, which is indistinguishable
  from the Listen bug of build 43 — twenty minutes went into telling those
  apart.

  ```bash
  /tmp/idbenv/bin/idb ui describe-all --udid $U | python3 -c '
  import sys, json
  for o in json.load(sys.stdin):
      f = o["frame"]
      print(o["type"], o.get("AXLabel"), f["x"], f["y"], f["width"], f["height"])'
  ```

- **The tree does NOT contain everything.** Two gaps have bitten, both silent:
  - A **pushed** screen exposes neither its nav-bar Back button nor its
    trailing `…`. Only the ROOT (Home) does. Automation that looks them up by
    label finds nothing, does nothing, and reports success — which surfaced
    two layers away as a "gallery" screenshot byte-identical to the list one.
    Tap those two positions blind instead — but **derive them from the screen
    width**: leading is `(40, 88)` on every phone, trailing is
    `(width - 38, 84)`. A fixed `398` is the Pro **Max**'s button and four
    points outside the frame on a 402pt Pro, where it taps nothing and
    reports "the menu did not open".
  - The document picker is a separate process, and NONE of it reaches the
    tree — granting a library folder is the one step that has to be tapped by
    coordinate or by hand.

  After any step that is supposed to change the screen, compare a screenshot
  hash before and after. "The tap returned successfully" is not evidence.
  The accessibility tree is a poor before/after signature — transient nodes
  and sub-point coordinates differ between two reads of an identical screen.

- **Clear app state the run itself set.** The folder search filter survives a
  relaunch and applies to Home as well, so a run that ends on a search pose
  leaves the next one facing "Nothing matches …" with no row to tap.

- **Works:** taps, in-view pans (scrolling), text entry, hardware buttons.
- **Does NOT work:** the system screen-edge pan. A swipe from `x=2` does not
  drive `interactivePopGestureRecognizer` — verified against the reader, whose
  swipe-back is known-good on device. The interactive back gesture cannot be
  verified here; say so rather than claiming it.
- Screenshot BEFORE each step to establish state: the app restores its last
  open document on launch, so "tap the first row" can land somewhere else.
- **Always pass the explicit UDID, never `booted`.** More than one simulator
  can be booted at once (a build or `idb connect` can boot a second), and then
  `xcrun simctl io booted screenshot` silently picks the wrong device — the
  giveaway is a screenshot at an unexpected resolution. Use
  `xcrun simctl io $UDID screenshot`, and `xcrun simctl list devices booted`
  to check.

**Before trusting any simulator screenshot, check the build actually landed.**
`tauri ios build --target aarch64-sim` can print `** BUILD SUCCEEDED **` and
still leave the PREVIOUS `.app` in place, because the export cannot overwrite a
non-empty archive directory:

```bash
rm -rf src-tauri/gen/apple/build/notesage_iOS.xcarchive \
       src-tauri/gen/apple/build/arm64-sim          # before every sim build
stat -f "%Sm" -t "%H:%M:%S" \
  src-tauri/gen/apple/build/arm64-sim/Notesage.app/Notesage   # after
```

If that timestamp is not from the last few minutes, the build did not land —
whatever the log said. A stale binary imitates every bug you might go looking
for.

## Versioning

The app version is defined in `package.json`. The Tauri config (`src-tauri/tauri.conf.json`) references it via `"version": "../package.json"` — only bump `package.json` when releasing.

`src-tauri/Cargo.toml` maintains its own independent crate version.

## AW pipeline & accumulated feedback

The Agentic Workflow (AW) pipeline orchestrates triage → refine → slice → tdd → review → iterate on GitHub issues. Skills live in `.claude/skills/aw-*/`; workflows in `.github/workflows/aw-*.yml`. The pipeline is documented in `docs/agentic-workflow.md`.

Every AW skill begins with **Step 0: Load accumulated rules** — it reads `.claude/feedback/INDEX.md` then loads the `feedback_*.md` rules whose `aw_applies_to` frontmatter targets this skill. These rules are behavioural corrections accumulated from interactive sessions, kept in the repo so the corpus travels with the project. New corrections land in `.claude/feedback/` via the `save-feedback` skill (write rule + run `scripts/gen-feedback-index.py` + stage for review). Each skill also carries an auto-generated "Most-relevant feedback rules for this skill" section at the bottom of its `SKILL.md` for quick lookup under context pressure.

The full integration plan and rationale: issue #336.

## Key Decisions

1. **ProseMirror:** Enables AI decorations, collaborative editing
2. **Tauri commands:** Security boundary for all I/O
3. **Zustand stores:** Persist middleware, clear boundaries
4. **shadcn/ui:** Compose, don't rebuild
5. **CSS variables:** Light/dark themes, future customization

## Resources

- Tauri v2 docs: https://v2.tauri.app
- Tiptap docs: https://tiptap.dev
- shadcn/ui: https://ui.shadcn.com
- Tailwind v4: https://tailwindcss.com
- ProseMirror: https://prosemirror.net
