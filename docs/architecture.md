# Architecture

Core technical architecture for Notesage. For feature-specific details, see [docs/features/](features/).

## Tech Stack

| Layer | Technology | Version |
| --- | --- | --- |
| Desktop shell | Tauri | v2 (latest stable) |
| Frontend framework | React | 19+ |
| Language | TypeScript | 5+ |
| Editor engine | Tiptap | v3 (wraps ProseMirror) |
| Component library | shadcn/ui | latest (Radix UI + Tailwind) |
| Styling | Tailwind CSS | v4 |
| State management | Zustand | latest |
| Package manager | pnpm | latest |

## Project Structure

```
note-sage/
├── src-tauri/              # Rust backend (Tauri; workspace crates: notesage-capture — the pure `type: capture` note builder shared with the Share Extension over C ABI — and tauri-plugin-notesage-ios, the iOS library bridge)
│   ├── src/
│   │   ├── main.rs
│   │   ├── lib.rs          # Tauri builder + RunEvent::Exit cleanup hook
│   │   ├── commands/       # Tauri IPC commands
│   │   │   ├── mod.rs
│   │   │   ├── file.rs     # File read/write/list/copy operations, `file_size`, `get_device_name`
│   │   │   ├── ios_library.rs # iOS-only: security-scoped library reads, allowlisted note-editing writes (#586) + share capture (cfg-gated)
│   │   │   ├── dialog.rs   # Native file/folder dialogs
│   │   │   ├── ai.rs       # AI provider commands (direct API)
│   │   │   ├── acp/        # ACP agent management (spawn, auth, sessions, permissions, cleanup) — split from the former acp.rs
│   │   │   │   ├── mod.rs          # Thin `#[tauri::command]` layer
│   │   │   │   ├── agent_thread.rs # The agent OS thread: spawns the subprocess, runs `initialize`, drives the `AgentCmd` loop
│   │   │   │   ├── helpers.rs      # Pure conversions: MCP-server construction (`build_acp_mcp_servers`), model info, session results
│   │   │   │   ├── state.rs        # Managed state, per-agent handle, agent-thread command protocol, orphan-PID-file discipline
│   │   │   │   ├── types.rs        # Serializable IPC types
│   │   │   │   └── tests.rs
│   │   │   ├── copilot_lsp.rs # Copilot Language Server orchestrator (commands, state)
│   │   │   ├── copilot_protocol.rs # JSON-RPC transport, reader loop, server→client handlers
│   │   │   ├── copilot_signin.rs   # Device code auth helpers (field extraction)
│   │   │   ├── copilot_models.rs   # CopilotModel type, parser, fallback list
│   │   │   ├── mcp/        # MCP client — split from the former mcp.rs
│   │   │   │   ├── mod.rs          # Thin `#[tauri::command]` layer (server lifecycle, tool discovery/call)
│   │   │   │   ├── transport.rs    # stdio + Streamable-HTTP transports behind `McpConn`
│   │   │   │   ├── stderr_drain.rs # Drains a long-lived stdio server's stderr so a chatty server cannot block on a full pipe
│   │   │   │   ├── state.rs        # Registry of live server handles, exit cleanup, liveness
│   │   │   │   ├── types.rs        # Wire/config types, env-secret resolution
│   │   │   │   ├── config.rs       # `mcp.json` / Claude Desktop / VS Code config parsing for import
│   │   │   │   ├── validation.rs   # `validate_mcp_command` launch guard + validate-on-add dry run
│   │   │   │   └── catalog.rs      # Curated server catalog (`src-tauri/mcp-catalog.json`, embedded)
│   │   │   ├── mcp_oauth.rs # MCP OAuth 2.1 (PKCE, RFC 9728/8414 discovery, RFC 7591 DCR, loopback callback, token refresh, keychain storage)
│   │   │   ├── skills.rs   # Skill discovery, bundled skill extraction, commands
│   │   │   ├── skills_frontmatter.rs # YAML frontmatter parsing, SkillFrontmatter struct
│   │   │   ├── skills_tool_parser.rs # Tool definition extraction, usage comment parsing, ArgMapping
│   │   │   ├── agents.rs   # Agent discovery, cleanup legacy bundled agents, agent instructions
│   │   │   ├── script_exec.rs # Skill script execution, interpreter resolution, sandboxing
│   │   │   ├── json_rpc.rs # Shared JSON-RPC 2.0 types, Content-Length framing, pending requests
│   │   │   ├── export.rs   # PDF export commands
│   │   │   ├── git.rs      # Git operations
│   │   │   ├── watcher.rs  # Filesystem watcher (notify crate)
│   │   │   ├── ai_streaming.rs # AI streaming orchestrators (Anthropic, OpenAI, Ollama, compatible)
│   │   │   ├── utf8_chunk_decoder.rs # UTF-8 decoding for text arriving in arbitrary byte chunks (multibyte characters split across network chunks)
│   │   │   ├── tool_execution.rs # Tool call parsing, accumulators (extracted from ai_streaming)
│   │   │   ├── segment_builder.rs # Thinking tag detection, template extraction (extracted from ai_streaming)
│   │   │   ├── actions.rs  # Actions dashboard (task/goal scanning)
│   │   │   ├── automations.rs # Automation YAML discovery/parse/validation/CRUD + trigger scheduler (`list/save/delete/validate_automation`, `reload_automation_schedule`); step execution stays in the frontend runner
│   │   │   ├── health.rs   # Backend health check
│   │   │   ├── logging.rs  # Debug logging control
│   │   │   ├── store.rs    # Key-value store operations
│   │   │   ├── sync.rs     # iCloud sync settings + `icloud_ensure_downloaded` (evicted-placeholder download trigger)
│   │   │   ├── shell_path.rs # Shell PATH resolution
│   │   │   ├── transcription_stub.rs # Mobile stand-in for transcription.rs (recording/Whisper are desktop-only)
│   │   │   ├── audio_decode.rs # Decode an audio file to interleaved f32 samples for transcription (#803)
│   │   │   ├── transcription.rs # Mic capture-to-WAV (single stream owner, awaited teardown), whole-file Whisper transcription (transcribe_file → segments), Whisper model management (no live dictation)
│   │   │   ├── local_inference.rs # Bundled llama-server lifecycle, model catalog, download, FIM completions
│   │   │   ├── local_agent.rs # Local Agent preset: OpenCode config generation against the live llama-server (`local_agent_write_config`)
│   │   │   ├── model_metadata.rs  # Model metadata merge, HF API fetcher, runtime metadata
│   │   │   ├── gguf_parser.rs     # GGUF binary header parser
│   │   │   ├── model_fit/         # Hardware-aware local model recommendation
│   │   │   │   ├── mod.rs         # Commands: `detect_hardware_profile`, `estimate_model_fit`
│   │   │   │   ├── hardware.rs    # RAM + memory-bandwidth + chip detection
│   │   │   │   ├── engine.rs      # Pure fit + speed estimation
│   │   │   │   ├── gguf_header.rs # GGUF capability reader (FIM tokens, tool-call template, thinking)
│   │   │   │   ├── calibration.rs # Dev/operator calibration measurement (deliberately not a Tauri command)
│   │   │   │   └── types.rs       # IPC types
│   │   │   ├── network_proxy.rs   # HTTP proxy for agent network sandboxing, domain allowlists
│   │   │   ├── net_guard.rs       # Shared SSRF IP blocklist (link previews, web fetch)
│   │   │   ├── process_guard.rs   # Process identity verification + termination helpers for PIDs we did not just spawn
│   │   │   ├── credentials.rs  # OS keychain credential storage (keyring crate)
│   │   │   ├── sandbox.rs       # Seatbelt profile generation (kernel network deny)
│   │   │   ├── sandbox_monitor.rs # Seatbelt violation monitoring (macOS log stream)
│   │   │   ├── web_search.rs   # DuckDuckGo web search (no API key required)
│   │   │   ├── link_preview.rs # OpenGraph metadata fetch for link preview cards
│   │   │   ├── preview.rs       # Markdown → HTML body fragment for large-file instant-load preview (`render_markdown_preview`)
│   │   │   ├── html_preview.rs  # In-memory HTML doc store + `htmlpreview://` URI scheme for the HTML viewer's sandboxed iframe paths (`html_preview_register`/`html_preview_unregister`)
│   │   │   ├── constants.rs    # Shared constants (app paths, defaults)
│   │   │   ├── acp_binary.rs   # ACP agent binary path resolution (PATH, Homebrew, npm, bundled)
│   │   │   ├── acp_client.rs   # ACP inbound handlers (on_receive_request/notification → Tauri event forwarding, permission channels)
│   │   │   ├── agent_manager.rs # Agent binary installation, versioning, progress tracking
│   │   │   ├── model_management.rs # Local LLM model lifecycle (catalog, download, custom models)
│   │   │   ├── model_providers/   # Extracted from model_management
│   │   │   │   ├── hf_search.rs   # HuggingFace model search & details API
│   │   │   │   └── binary_resolution.rs # llama-server binary resolution & diagnostics
│   │   │   ├── thinking_tags.rs # Thinking tag detection from llama-server Jinja2 chat templates
│   │   │   ├── fonts.rs    # System font enumeration (font-kit crate)
│   │   │   ├── ocr.rs      # Text recognition for scanned PDF pages (`ocr_available`, `ocr_recognize_image`; Apple Vision via objc2-vision, macOS only)
│   │   │   └── theme.rs    # `get_system_accent_color` (macOS NSColor → oklch for accent picker)
│   │   ├── library_marker.rs # `<library root>/.notesage/library.json` — the marker that makes a synced library self-describing
│   │   ├── tray.rs         # System tray icon, menu (no global Quick Capture shortcut yet), close-to-tray
│   │   ├── index/          # SQLite document index (tags, mentions, tasks, goals, FTS5)
│   │   │   ├── mod.rs      # IndexState, Tauri commands, indexing pipeline
│   │   │   ├── db.rs       # Schema creation, migrations, connection management
│   │   │   ├── parser.rs   # comrak AST walking — tags, mentions, headings, tasks, goals, link edges + type/title/description frontmatter
│   │   │   ├── queries.rs  # SQL query builders for all search operations
│   │   │   ├── links.rs    # Standalone link-graph store (links.db): edges, backlinks/outlinks/broken-links, wikilink resolution (OKF wiki-navigation)
│   │   │   ├── tasks.rs    # Task toggle via context-based matching
│   │   │   ├── file_scanner.rs  # Which files get indexed (text extensions, skipped metadata/hidden directories)
│   │   │   ├── reindex_queue.rs # Watcher-driven reindex queue with a per-file circuit breaker
│   │   │   └── icloud.rs   # iCloud exclusion (xattr on macOS)
│   │   └── export/         # Document export engines (PDF, DOCX, PPTX, HTML)
│   │       ├── mod.rs
│   │       ├── typst_world.rs      # Typst World trait implementation
│   │       ├── markdown_to_typst.rs # Markdown → Typst markup converter (PDF)
│   │       ├── markdown_to_docx.rs  # Markdown → DOCX converter (docx-rs)
│   │       ├── markdown_to_pptx.rs  # Markdown → PPTX converter (ppt-rs)
│   │       ├── markdown_to_html.rs  # Markdown → standalone HTML / clipboard fragment (comrak + syntect)
│   │       ├── html_styles.rs       # Embedded CSS templates for HTML export (light + dark)
│   │       ├── page_settings.rs     # Page-size + margin parsing (A4, Letter, A5)
│   │       ├── typography.rs        # Shared typography helpers (font lookup, fallbacks)
│   │       ├── table_utils.rs       # Shared table utilities (metadata, aggregation, formatting)
│   │       └── templates.rs        # PDF + PPTX template loading and parameterization
│   ├── crates/             # Workspace crates: notesage-capture, tauri-plugin-notesage-ios
│   ├── macos/              # macOS Share Extension sources, entitlements and provisioning profiles
│   ├── tests/              # Integration tests: sandbox_isolation.rs (Seatbelt, macOS-only, `#[ignore]`), watcher_integration.rs, mock_acp_agent.rs, fixtures/
│   ├── ios/                # iOS native wiring (staged): LibraryAccess.swift, NotesagePlugin.swift (Tauri bridge), ShareViewController.swift, *.entitlements, ShareExtension-Info.plist, README (integrated by `tauri ios init` on a Mac)
│   ├── binaries/           # llama-server sidecar (dev: downloaded + dylibs; prod: static) — see docs/llama-server-sidecar.md
│   ├── model-catalog.json  # Curated LLM model catalog (embedded at compile time)
│   ├── fonts/              # Bundled fonts (Inter, Source Serif 4, JetBrains Mono)
│   ├── templates/          # Typst template presets (clean.typ, academic.typ, report.typ)
│   ├── Cargo.toml
│   ├── tauri.conf.json
│   └── capabilities/
├── src/                    # React frontend
│   ├── main.tsx            # Entry point — picks the root shell via isIos(): MobileApp (iOS) or App (desktop)
│   ├── App.tsx             # Desktop root — mounts lifecycle hooks, renders QuietLayout (unconditional) + dialogs
│   ├── MobileApp.tsx       # iOS root — library reader + note editor (#586) + share capture (Onboarding / LibraryBrowser / Reader); no desktop hooks
│   ├── components/
│   │   ├── mobile/         # iOS shell — Onboarding.tsx, LibraryBrowser.tsx, FileRow.tsx, Reader.tsx, markdown-components.tsx
│   │   ├── inbox/          # Desktop Inbox — InboxView.tsx, InboxRow.tsx, InboxCard.tsx, InboxItemMenu.tsx, InboxReaderControls.tsx, useInboxActions.ts (docs/features/inbox.md)
│   │   ├── QuietLayout.tsx # Quiet Composer layout — the only desktop shell (Classic Layout removed in #325; PRD 2026-04-21-ui-refresh / 2026-05-22-classic-layout-removal)
│   │   ├── ErrorBoundary.tsx # Reusable error boundary (wraps editor, chat, sidebar)
│   │   ├── editor/         # Tiptap editor components
│   │   │   ├── Editor.tsx, Toolbar.tsx
│   │   │   ├── BubbleMenu.tsx, CommentPopover.tsx, CommentListPopover.tsx
│   │   │   ├── CommentThread.tsx, DelegationPanel.tsx
│   │   │   ├── TranscriptionOverlay.tsx, SourceModeEditor.tsx
│   │   │   ├── DrawingPreview.tsx, DrawingEditor.tsx
│   │   │   ├── ChangeListPopover.tsx, FindBar.tsx, StatusBar.tsx
│   │   │   ├── FocusPill.tsx     # Floating exit affordance for focus mode
│   │   │   ├── StatusTray.tsx    # Quiet Composer status tray popover
│   │   │   ├── TableHeaderMenu.tsx  # Column type/aggregation context menu
│   │   │   └── extensions/ # Custom Tiptap extensions incl. slash-command.tsx (see editor-architecture.md)
│   │   ├── cmd/            # Floating command bar (Quiet Composer)
│   │   │   ├── FloatingCommandBar.tsx, CommandBarContext.tsx (CommandBarHistory.tsx still exists but is used only by its test — superseded by chat/ChatHistoryView)
│   │   │   ├── CommandBarStream.tsx, AttachmentChips.tsx, prefix-modes.ts, verb-modes.ts
│   │   │   └── modes/      # Prefix-mode pickers — single-char nouns (SkillMode, ReferenceMode, TagMode, TaskMode, ResearchMode, PaletteMode) + `:` verbs (FileMode)
│   │   ├── sidebar/        # FileIcon.tsx (shared file-type icon)
│   │   │   └── quiet/      # Quiet Composer sidebar — QuietSidebar.tsx, InboxSection.tsx, RecordingsSection.tsx, KnowledgeSection.tsx, PinnedSection.tsx, ProjectsSection.tsx (+ ProjectRow.tsx, ChildRow.tsx, useProjectInlineEdit.ts, useProjectRowDrag.ts, project-section-utils.ts), FoldersSection.tsx (+ useFolderDrop.ts), RecentSection.tsx, TagsSection.tsx, MentionsSection.tsx, SidebarContextMenu.tsx, SidebarInlineEdit.tsx, SidebarRowIndicators.tsx, FilePreview.tsx, FolderPeek.tsx, aria-announcer.ts, useRovingTabindex.ts, useSidebarItemShortcuts.ts, rename-utils.ts, sidebar-clipboard.ts, file-drag.ts
│   │   ├── settings/       # ConnectionsSettings, LocalAISettings, TranscriptionSettings, etc.
│   │   │   └── v2/         # Settings shell — SettingsDialogV2, SettingsShell, SettingsRow, SettingsGroup, SettingsSearch + per-area panels, shown in the nav as Appearance, Writing (`EditorSettings`), AI Providers (`AISettings`), Skills & Agents, Voice, Projects, Automations, System, Labs
│   │   ├── chat/           # ChatMessage, ChatMessageList, BranchSwitcher, PermissionCard, DomainApprovalCard, AgentSwitchCard, ResendProviderDialog, ChatHistoryView, segments/, etc. — all consumed by FloatingCommandBar / CommandBarStream / CommandBarContext (Quiet Composer is the only shell; the input + attachment chips live in cmd/)
│   │   ├── activity/       # ActivityTaskCard.tsx, AgentOrb.tsx, AgentPanel.tsx
│   │   ├── actions/        # Actions dashboard — ActionsDialog.tsx, ActionsDashboard.tsx, ActionFilterBar.tsx, ActionItemRow.tsx
│   │   ├── automations/    # MissedRunsDialog.tsx (the builder lives in settings/v2/automations/)
│   │   ├── git/            # CommitDialog.tsx, BranchComparePopover.tsx
│   │   ├── recordings/     # RecordingsView.tsx (the Recordings place)
│   │   ├── knowledge/      # KnowledgeView.tsx, TopicPageView.tsx, TopicMapView.tsx, DigestStatus.tsx, ExcludedFolders.tsx, MeaningSearch.tsx, FoundStatements.tsx (Labs — docs/features/knowledge.md)
│   │   ├── editor/viewers/ # EpubViewer, PdfViewer, DocxViewer, PlainTextViewer, CodeEditor, PptxViewer (+ PptxSlideRenderer, PptxChartRenderer, PptxSearchBar, PptxZoomControls)
│   │   └── ui/             # shadcn/ui components (auto-generated)
│   ├── hooks/              # React hooks (useEditor, useEditorAutoSave (the 1 s debounced auto-save, extracted from Editor.tsx) — the other save paths (open another file, ⌘S, restart, quit) are listed in docs/features/editor.md, useEditorTabContentLoader, useAIOperations, useAcpLifecycle, useAppLifecycle, useScrollPersistence, useEditorResize, useTrayEvents, useTraySync, useFadeOnType, useFocusMode, useWindowFocus, useReducedMotion, useGlobalShortcuts (absorbed useCommandBarShortcuts + useDoubleTapCmd), useRecentDocumentCycle, useTranscriptionJob + useRecordingsInbox (the recording → transcript pipeline and the `<library root>/Recordings` scanner for phone bundles — docs/features/ai-workflows.md § Meeting Recording), etc.)
│   ├── stores/             # Zustand stores (editor, workspace, ai, chat, skill, folder-appearance, quiet-sidebar, etc.)
│   ├── lib/                # Utilities (markdown + markdown-html-converters, tauri, ai/{context,errors,vision}, dom-search, chat-tree, conversationOps, segmentOps, image-compress, cmd-bar-events, contrast-math, quiet-chrome, quiet-chrome-presets, accent, saved-ago, tray-recents, pending-serialize (the debounced serialize behind `useEditor`'s `onUpdate`, bound to the document it was scheduled for), library-follow + library-follow-apply + library-marker-state (following a library move another Mac performed; why a marker could not be read), etc.)
│   ├── shared/             # appCommandManifest.json — the single source of app-level shortcuts
│   ├── workers/            # Markdown parse worker (markdown-parse.worker.ts, markdown-parse.core.ts, worker-extensions.ts)
│   ├── generated/          # third-party-licenses.json (`pnpm licenses:generate`)
│   ├── eval/               # Local-agent eval harness
│   ├── types/              # Ambient module declarations
│   └── styles/             # globals.css, editor.css (+ __tests__/reduced-motion-sweep.test.ts, __tests__/accent.test.ts)
├── public/
│   ├── foliate-js/         # Vendored EPUB renderer (MIT)
│   └── logos/              # AI provider logos
├── bundled-skills/         # Built-in skills (extracted to ~/.notesage/skills/)
├── src/perf/               # Performance benchmarks
│   ├── harness.ts          # Benchmark runner (median timing, budget multiplier, test editor factory)
│   ├── harness.test.ts     # Harness self-tests
│   ├── setup.ts            # jsdom setup for ProseMirror benchmarks
│   ├── markdown.perf.test.ts    # Parse/serialize benchmarks (1KB–100KB)
│   ├── decorations.perf.test.ts # Search + tag decoration rebuild benchmarks
│   ├── stores.perf.test.ts      # Store ops + command palette filter benchmarks
│   ├── cmdbar.perf.test.ts, orb.perf.test.ts, status-tray.perf.test.ts, sidebar-filter.perf.test.tsx
│   └── markdown-worker.perf.test.ts # Worker parse benchmarks
├── src/test/               # Test infrastructure
│   ├── tauri-mock.ts       # Vitest Tauri IPC mock (invoke handlers, event listeners, toast)
│   ├── component-harness.tsx # React testing utilities
│   ├── mock-data.ts        # Test data generators (currently imported by nothing)
│   ├── local-storage.ts    # localStorage test helper
│   └── mock-editor.ts      # Mock editor instance
├── tests/fixtures/         # Test fixtures
│   ├── *.md                # Markdown round-trip test files
│   └── perf/               # Pre-generated perf fixtures (1KB, 10KB, 50KB, 100KB)
├── e2e/                    # Playwright E2E tests (mocked Tauri IPC)
│   ├── tests/              # Test specs (app-loads, chat, editor, file-operations, navigation)
│   └── fixtures/           # Sample data + Tauri mock injection
├── e2e-real/               # Real E2E tests (WebDriverIO + Tauri WebDriver)
│   ├── tests/              # Test specs (editor, document-switching, external-changes, command-bar, inbox, library-migration, navigation, performance, sidebar-*, startup, html-viewer-csp, …)
│   ├── fixtures/           # Real filesystem test project
│   └── helpers/            # Setup, actions, timing utilities
├── bridges/
│   └── pi-acp/extensions/  # pi extensions embedded via include_str! — VENDORED from PeterBlenessy/notesage-acp-pi (the bridge's own repo); see its README
├── scripts/                # Build and test scripts
│   ├── coverage-check.sh   # Coverage regression detection vs baseline
│   ├── update-coverage-baseline.js # Generate coverage-baseline.json from Istanbul output
│   ├── contrast-audit.ts   # WCAG contrast audit for design-system palette (`pnpm audit:contrast`)
│   ├── perf-ci-guard.mjs   # Classifies perf-suite failures — fails CI on a benchmark that crashed, tolerates one that merely overran
│   ├── generate-licenses.mjs # Third-party notice list from the npm + cargo manifests → `src/generated/third-party-licenses.json` (`pnpm licenses:generate`; run on macOS)
│   ├── license-npm-closure.mjs # The walk over `pnpm list --json` the generator uses (its own module so it can be tested)
│   ├── build-macos-share-extension.sh # Compiles the macOS Share Extension + embeds it in a .app (signs inside-out)
│   ├── macos-release-embed.sh # Release-time embed + rebuild of every derived artifact (dmg, updater tarball, .sig) with verification
│   ├── spikes/             # De-risking spike harnesses (e.g. pi-seatbelt-spike.sh)
│   └── run-real-e2e.sh     # Full real E2E orchestrator (app + driver lifecycle)
├── docs/                   # Documentation
│   ├── features/           # Feature-specific docs (editor, ai-providers, ai-workflows, etc.)
│   ├── prds/               # Product requirements documents
│   ├── tasks/              # Implementation task breakdowns
│   ├── history/            # Implementation history
│   └── performance-baseline.md # Benchmark baseline with budget thresholds
├── coverage-baseline.json  # Per-file coverage snapshot for regression detection
├── CLAUDE.md               # Project spec (references docs/)
├── package.json
├── tsconfig.json
├── vitest.config.ts        # Main test config (excludes perf tests)
├── vitest.perf.config.ts   # Performance benchmark config
├── playwright.config.ts    # Playwright E2E config
├── wdio.conf.ts            # WebDriverIO real E2E config
├── vite.config.ts
└── index.html
```

## Core Principles

### Editor State

- **ProseMirror is the single source of truth** for the currently open document
- All modifications flow through ProseMirror transactions
- Do NOT maintain a separate "document content" state in Zustand — the editor IS the state
- See [features/editor-architecture.md](features/editor-architecture.md) for extension and decoration details

### File Operations

- **All filesystem access goes through Tauri commands** (IPC)
- Frontend NEVER reads/writes files directly
- Tauri commands defined in `src-tauri/src/commands/`
- Frontend calls them via `@tauri-apps/api/core` invoke

### Markdown Conversion

- Uses `prosemirror-markdown` for parse/serialize
- Must handle all supported node types
- **Test strategy**: Reference `.md` files covering all syntax. Round-trip test: parse → serialize → compare. Must pass before any PR.

### Document Index (SQLite)

A persistent SQLite index provides instant search for tags, mentions, tasks, goals, research, and full-text content. Replaces the previous regex-based filesystem scanning approach.

- **Backend**: `src-tauri/src/index/` module with `rusqlite` (bundled SQLite) and `comrak` AST parsing
- **Per-scope databases**: `~/.notesage/index.db` (global) and `<project>/.notesage/index.db` (per-project)
- **AST-parsed extraction**: Tags, mentions, tasks, goals extracted from comrak's document tree — no false positives from code blocks, frontmatter, or inline code
- **FTS5**: Full-text search with porter stemming for content search across all text files
- **Incremental updates**: Filesystem watcher triggers reindex of changed files via SHA-256 content hashing
- **Scope**: Only projects and `~/Notesage` are indexed. Explorer folders are intentionally excluded — this is a data security decision (users may open arbitrary system directories via Explorer; indexing them would persist their content in our SQLite databases)
- **iCloud safe**: `index.db` excluded from iCloud sync via xattr; each device rebuilds its own index from synced files
- **Link graph (OKF wiki-navigation)**: a *separate* standalone store `~/.notesage/links.db` (`index/links.rs`) holds every internal document-to-document edge plus a generalized `type`/`title`/`description` frontmatter capture. It is deliberately distinct from `index.db` because the link graph is workspace-global (a *human* navigation primitive — backlinks/relations across projects) whereas `index.db` content can feed AI context; keeping them separate makes it trivial to audit that a link edge never auto-widens AI context (ADR 0002/0003, regression-locked in `src/lib/__tests__/link-graph-ai-isolation.test.ts`). Same scope as the content index (projects + `~/Notesage`; explorer folders excluded), same iCloud exclusion. Surfaced by the Relations panel + link hover preview; the `[[wikilink]]` editor affordance resolves against it but always serializes to a standard relative link (ADR 0001). Commands: `get_backlinks`, `get_outlinks`, `get_broken_links`, `resolve_wikilink`. PRD: `docs/prds/2026-06-19-okf-wiki-navigation.md`

### State Management (Zustand)

All state stores use Zustand with the persist middleware for localStorage:

| Store | Purpose | Persistence |
| --- | --- | --- |
| `editor-store` | Open documents (`openDocuments[]` — renamed from legacy `openTabs`), `activeTabId`, `closeTab`, per-document flags. The store property names retain "tab" for the active-id and close action; only the array was renamed. UI surfaces (Quiet Composer) show the document via `TitleBar` + sidebar, not as tabs — every remaining "tab" name in this store (`activeTabId`, `closeTab`, `EditorTab`, …) is vestigial naming for "document" | Full |
| `workspace-store` | Explorer folders, projects, notes tree | Full |
| `project-metadata-store` | Project metadata from `.notesage/project.json` (incl. optional `aiLock: { connectionId, lockedAt, reason? }`) | Full |
| `settings-store` | Theme, accent (`accent`, `tintHue`, `tintChroma`), contrast slider, UI preferences, `startupReady` flag, `toolCallingEnabled`, `showHiddenFiles`, tray settings (`showInTray`, `closeToTray`, `startAtLogin`), notification settings (`notifyAgentCompletion`, `notifyExternalChanges`, `notifyAutomationFailure`, `notifyPermissionRequest`, `notifyInboxCaptures` — the last gates the desktop "New in Inbox" notification from `useInboxArrivals`; default on, rehydrated to on for older blobs), isolation flags (`crossProjectMode`, `completionsOnOutOfScope`, `requireAllToolConfirmations`), Quiet Composer flags (`cmdBarPinned`, `cmdBarPinnedWidth`, `quietChromePreset`, `quietChromeOverrides`, `quietChromeTransparent`, `showTitleBar` (default off — gates the optional document TitleBar), `sidebarPinned`, `sidebarWidth` (resizable sidebar, clamp `[200, 500]`, default 252, drives `--quiet-sidebar-width`), `sidebarRecentCap`, `sidebarTagsCap` (clamp `[0, 15]`; `0` hides the section), `sidebarMentionsCap` (clamp `[0, 15]`; `0` hides the section)), UI language (`locale`: `Locale | null` — `null` follows the OS; written through to `src/lib/i18n.ts` on set and on rehydrate, and read for date/number formatting via `getFormatLocale()` / `useFormatLocale()`), home directory | Full (except `startupReady`) |
| `ai-store` | AI provider config — predates `routing-store` / `connections-store`; kept for one-time migration of v1 settings and as a fallback when no routing entry exists. Not deprecated for usage, deprecated for new features | Full |
| `skill-store` | Skills registry (`{ global, byProject }`), agents, instructions, active agent (default: none) | Partial (overrides + active agent) |
| `connections-store` | Multi-provider connections, sandbox/network config, kernel enforcement, writable paths | Full |
| `routing-store` | Per-use-case provider routing | Full |
| `permission-store` | ACP tool call permissions, domain allowlists, session domains, tool call permissions. Scoped `ScopedApproval[]` triples: `{ toolName, connectionId, projectRoot, grantedAt }` | Partial (`alwaysAllowed`, `alwaysAllowedDomains`, `toolCallAlways`, `skillScriptAlways` only — all as `ScopedApproval[]`) |
| `chat-store` | Chat conversations with tree-based branching (id/parentId/activeLeafId), memoized thread selectors, chronological message segments. `ConversationSegment.startMessageId` (stable id, v5+) replaces `startMessageIndex` (deprecated); `sliceThreadBySegment` uses LCA walk for branching-aware slicing | Full |
| `comment-store` | Comments, replies, delegation | JSON sidecar files |
| `mcp-store` | MCP server registry (`{ global, byProject }` with `projectRoot` per entry); scope-gated `getActiveServers` / `getActiveTools` | Partial (enabled overrides) |
| `epub-store` | EPUB view mode + bookmarks | Full |
| ~~`tag-store`~~ | ~~Workspace tag index~~ | Removed — replaced by SQLite document index |
| `activity-store` | Agent / transcription / recording task registry, discriminated by `kind` (`agent \| transcription \| recording`). Transcription tasks carry `audioPath` (the scanner's "already tracked" key), `sourceDevice` (the phone's label from `recording.json`, captioned on the card) and `errorMessage` (written back into the manifest on failure) | Full |
| `recording-store` | Meeting-recording state, Whisper models + downloads, transcription model + recording language | Partial (`speechLanguage`, `defaultModel`) |
| `external-change-store` | Pending external changes with hunks | None |
| `local-ai-store` | Local AI server state, models; Local Agent preset setup state machine (`localAgentSetup` — `idle→detecting→downloading→configuring→verifying→ready\|failed`), dialog-open flag | Partial (`activeModelId`, `localAgentSetup.{stage,modelId}` — never the transient setup error, etc.) |
| `action-store` | Actions dashboard (task/goal scanning, comments, agent tasks) | Partial (`actionCache`, `filter` only) |
| `diff-review-store` | Git branch diff review with per-hunk accept/reject | None |
| `editor-styles-store` | Editor font family, size, line height, paragraph spacing | Disk file (`editor-styles.json`) |
| `git-store` | Git repo state per path (branch, file statuses, loading) | None |
| `pdf-store` | PDF viewer preferences (zoom, fit mode, bookmarks) | Full |
| _(no store)_ | iCloud sync settings (enabled flag, synced projects) live in the Rust backend (`commands/sync.rs`) + a settings JSON disk file — there is no dedicated Zustand store | Disk file (settings JSON) |
| `tool-permission-store` | Pending tool call permission requests for direct API tool calling | None |
| `agent-status-store` | ACP agent unresponsive/exited banner state | None |
| `folder-appearance-store` | Per-folder appearance overrides (custom icon + color) for explorer/external folders in the Folders section; keyed by absolute path. Project folders store appearance in `.notesage/project.json` instead | None (not persisted — external paths are ephemeral) |
| `quiet-sidebar-store` | Quiet Composer sidebar inline-edit signals: `pendingCreate` (new file under a project) and `pendingCreateProject` (new project — created in the synced library `icloudNotesagePath` when iCloud is available and readable, otherwise under the local notes root `~/Notesage`; see `useProjectInlineEdit.ts`) | None |
| `flag-store` | Which Labs flags are switched on (`enabled: FlagId[]`, only enabled ids stored). Deliberately separate from `settings-store` so a corrupted settings blob cannot enable unfinished behaviour; filtered through the flag registry (`src/lib/flags.ts`) on rehydrate | Full |
| `recordings-store` | The Recordings place: the `<library root>/Recordings` bundle listing with each bundle's manifest/transcript state, for `RecordingsSection` / `RecordingsView` | None (the folder and its manifests are the truth) |
| `knowledge-store` | The Knowledge screen (docs/features/knowledge.md): the document-column mode flag, the topic list and filter, the open topic's page, and the digest summaries Inbox rows show | None (the records in the library and the database derived from them are the truth) |
| `hf-account-store` | Who is signed in to Hugging Face for model downloads (docs/features/ai-providers.md §Hugging Face account), whether a sign-in is waiting in the browser, and the toast that turns an account-related download failure into its fix | None (the backend holds the account; the token stays in the Keychain and never reaches the frontend) |
| `knowledge-digest-store` | The background reading of Inbox items: whether it runs by itself, the documents-per-day limit and today's count; volatile status (reading / limit / no connection / failing), what is waiting, and the retry time after an outage | `autoProcess`, `dailyLimit`, `usage`, `includeTranscripts`, `includeLibrary`, `includePdfs`, `includeScans`, `scansRetried`, `excludedFolders` |
| `knowledge-meaning-store` | Search by meaning on the Knowledge screen: whether its model is downloaded, the download's and the preparation's progress, the last error | None (the backend knows what is on disk) |
| `phone-knowledge-store` | Knowledge on the iPhone: the topics built from the record files in the library, and the open topic | None (read from the library each time) |
| `automation-store` | Automation registry — cache of the on-disk YAML automations (the files are authoritative; `useAutomationDiscovery` repopulates on startup) + durable per-automation run history (`runsByAutomation`, capped + TTL-pruned) | Partial (`runsByAutomation` only — definitions re-scanned from disk) |
| `cmd-bar-summon-store` | Durable "open the command bar" summon intent (prefix / drilldown + nonce), written by the always-mounted `useGlobalShortcuts` dispatcher so a summon survives a command-bar crash/remount | None |
| `domain-request-store` | Pending network-domain approval requests from the agent network proxy — hoisted out of `ChatMessageList` so approvals work while the command bar is collapsed | None |
| `model-fit-measurement-store` | Measured runtime samples per local model on the current machine (rolling-median tok/s, peak RAM, sample history); keyed to `chipName` — measurements discarded when the chip changes | Full |
| `session-run-store` | Per-conversation AI session run state (`idle \| queued \| running \| awaiting_permission \| error`) + foreground (watched) conversation — the data spine for command-bar session multitasking; in-flight runs flip to `error` on rehydrate | Partial (durable `status` per run only — transient handles (`streamId`, `instanceId`, `pendingPermissionId`, `startedAt`) and `foregroundConversationId` stripped) |
| `message-queue-store` | Per-conversation FIFO of user messages sent while that conversation's run was in flight — sends no longer interrupt ongoing agent work; enqueued by `useAIOperations.sendChatMessage`, rendered as the command bar's queued strip, dispatched by `useMessageQueueDrain` (fresh thread) when the run finishes | None (deliberate — a queued follow-up to a run that died with the app must not auto-fire against stale context on next launch) |
| `sidebar-status-slot-store` | DOM node of the QuietSidebar footer's status slot so the editor's `StatusBar` can portal itself there (`null` when the sidebar is hidden) | None |
| `usage-store` | Per-connection `ProviderUsageSnapshot` (context used/size, cost, rate-limit state, per-turn tokens) with `source`/`confidence` provenance. Written through from the ACP `usage_update` / `acp-turn-usage` listeners (`source: 'acp'`) and the local estimation hook (`source: 'estimate'`). Read by the command-bar usage popover and the Settings connection-card detail | None (deliberate — usage is live state; stale persisted quota is worse than none) |
| `inbox-store` | Desktop Inbox (docs/features/inbox.md): the document-column mode flag, the `Inbox/` listing, the shared `reading-progress.json` state, article headers, selection, and the file / trash actions | None (the folder and its sidecar are the truth; view preferences live in `settings-store`) |
| `mobile-store` | iOS shell only: library `grantState` (`unknown`/`ungranted`/`granted`/`stale`), `libraryName`, folder breadcrumb (`folderStack`), `openDoc`, `recentlyRead`, per-folder views (`folderViews`, resolved by `resolveFolderView` over the app-wide fallback), the chosen Home (`homeFolders`), notification status and the unread Inbox count, reading progress and the speech session. The grant is authoritative on the backend (resolved via `refreshGrant` at mount) | Partial (recents, views, progress, speech prefs) |

### Styling

- Tailwind for layout and general styling
- shadcn/ui for interactive components
- Editor content area uses ProseMirror's default styles with custom CSS overrides in `editor.css`
- Do NOT use styled-components, CSS modules, or emotion
- All colors defined as CSS variables in `globals.css` (supports light/dark mode)

### Testing

| Command | What it runs | Notes |
| --- | --- | --- |
| `pnpm test` | Vitest unit tests | Fast, one-shot run |
| `pnpm test:coverage` | Unit tests + Istanbul coverage | Reports: text (console), JSON summary, HTML in `./coverage/` |
| `cd src-tauri && cargo test` | Rust backend tests | Runs all `#[test]` functions in the Tauri crate |
| `pnpm test:e2e` | Playwright end-to-end tests | Chromium, Tauri IPC mocked, starts Vite dev server |
| `pnpm test:e2e-real` | Real E2E tests (WebDriverIO) | Requires running app (`pnpm tauri:test`) + `tauri-webdriver` |
| `pnpm test:e2e-real-full` | Real E2E full lifecycle | Starts app + driver, runs tests, cleans up |
| `pnpm test:perf` | Performance benchmarks | Markdown parse/serialize, decorations, stores — uses `vitest.perf.config.ts` |
| `pnpm test:all` | All of the above (excludes real E2E and perf) | Full suite |
| `pnpm typecheck` | TypeScript type checking | `tsc --noEmit` |
| `pnpm coverage:check` | Coverage regression detection | Compares changed files against `coverage-baseline.json` |
| `pnpm coverage:update-baseline` | Update coverage baseline | Runs tests + writes `coverage-baseline.json` |

**Test inventory:** counts are deliberately not recorded here (they drifted every time they were). Measure: `find src -name '*.test.ts' -o -name '*.test.tsx' | wc -l` (unit), `find e2e/tests -name '*.spec.ts' | wc -l` (Playwright), `find e2e-real/tests -name '*.test.ts' | wc -l` (real E2E). Run `pnpm test` for the current case count.

**Frontend coverage** uses `@vitest/coverage-istanbul` and requires Node 22 (pinned in `.nvmrc`). Coverage output lands in `./coverage/` (gitignored). Coverage baseline tracked in `coverage-baseline.json` with per-file metrics. Regression detection via `scripts/coverage-check.sh`: identifies changed `.ts`/`.tsx` files via git diff, compares per-file coverage against baseline, reports regressions. Warning-only (exit 0) on purpose: the comparison has no tolerance (any drop at all is flagged) and the baseline is generated on whatever machine last ran `pnpm coverage:update-baseline` while the check runs on the macOS CI runner, so making it blocking today would turn run-to-run and cross-platform noise into red PRs. The script header lists what has to change first.

**Rust coverage** uses `cargo-tarpaulin` or `cargo-llvm-cov` in CI. Neither is required locally — contributors run `cargo test` directly.

**CI pipeline** (`.github/workflows/test.yml`) runs on **pull requests**, nightly at 03:00 UTC, on manual dispatch, and via `workflow_call` from the release. It does **not** run on push to `main`: `main` is protected with `strict: true` (a PR must be up to date before merging) and `enforce_admins: true`, so every commit that lands arrived through a PR whose last run tested the same tree — a post-merge repeat re-tested what had just been tested, at 48 job-minutes a merge. The nightly run is the replacement safety net; it catches drift that arrives without a commit (runner image rotation, a transitive dependency, an expiring credential) and carries the advisory checks that are too slow for every PR push.

The jobs:

1. **Frontend tests:** typecheck → unit tests with coverage → performance benchmarks (`PERF_BUDGET_MULTIPLIER=5`, timing-advisory) → perf guard (fails if a benchmark crashed rather than overran) → coverage regression check (PR only) → post coverage summary to PR via `vitest-coverage-report-action`. **`typecheck` runs `tsc --noEmit` over the test files too and is the first gate — a type error in a `*.test.ts` (or an untyped mock) fails the whole job before any test executes. `vitest` does not typecheck, so always run `pnpm typecheck` after touching test files, not just `pnpm test`.**
2. **Playwright E2E:** install Chromium → run E2E specs → upload report on failure
3. **Rust backend:** install stable toolchain → `cargo test` in `src-tauri/`
4. **iOS Simulator Build** (macOS, only when `src-tauri/**`, `package.json` or the lockfile changed): `tauri ios init --ci` → the Share Extension integration script → `tauri ios build --target aarch64-sim --debug`. The one check that compiles the app's Rust for an iOS target; a required check since #883 (a desktop-only crate broke TestFlight build 42 while every other job stayed green).

All jobs must pass for merge. Perf benchmark results uploaded as CI artifacts (14-day retention).

**macOS backup runners.** The four jobs that need a Mac (iOS Native Checks, iOS Simulator Build, Rust Backend Tests, Real Tauri E2E Tests) run on the macOS 26 image. When GitHub has no such runner free, a job is cancelled after fifteen minutes in the queue without running a step, and a cancelled required check blocks a merge like a failed one — this happened on six of the ten days from 8 to 17 December 2026. Each of those jobs is therefore three:

| Job | Name in the checks list | Runs on | When |
| --- | --- | --- | --- |
| `<job>` | `<Check> (primary)` | macOS 26 | as before |
| `<job>-backup` | `<Check> (backup, macOS 15)` | `macos-15` | only when the primary **never finished** — never when it failed |
| `<job>-verdict` | `<Check>` | Linux, a few seconds | always |

The verdict carries the name branch protection requires and the release looks for. It passes when the primary passed or was not needed for the change, or when the primary never finished and the backup passed. "Never finished" is `needs.<job>.result` being `abandoned` — the undocumented value a job reports when no runner picked it up, even though the API and the checks list call that job "cancelled" — or `cancelled`. The backup runs the primary's steps through a YAML alias, so the two cannot drift, and builds with the same Xcode major (`scripts/ci-select-xcode.sh` selects Xcode 26 on the macOS 15 image, where the default is 16). To check that the backups still work, run the workflow by hand with **force_backup** ticked: both run, and each verdict then also requires its backup to pass. `src/lib/__tests__/macos-backup-ci.test.ts` pins the structure and runs the verdict and the Xcode selection for real.

A cancelled run does not start backups (`!cancelled()`), with one exception written into the condition: an `abandoned` primary starts its backup whatever `cancelled()` says, because nothing documents how the two interact and a backup that stays skipped on the day it is needed is the failure all of this exists to prevent.

All four backups passed on macOS 15 in a forced run on 2026-12-19 (run 50543105212). That run is what found the two things macOS 15 does differently: the share-library check did not compile on Xcode 26.3, and the WKWebView there refuses a promise as the result of a synchronous in-page script, which the Inbox real-E2E spec returned.

**The release** (`release.yml`) runs this whole workflow against the tagged commit and builds on a Mac of its own, so it had the same problem twice. It no longer waits for every job of the test run: `tests-gate` lists the run's jobs and judges them by the verdicts (`scripts/ci-release-tests-gate.mjs` — every required check must have run and succeeded; a `(primary)` or `(backup, …)` job is not judged, its verdict speaks for it). The build has a backup, `build-tauri-backup`: the same steps by YAML alias on `macos-15`, started only when the primary was `abandoned` — never when it failed, and unlike the test backups never when it was `cancelled`, because a build stopped part-way may already have replaced release assets. `publish-release` needs exactly one successful build. Every job after `tests` states its own condition, because the default (`success()`) looks at the whole chain of `needs` and would skip the release on the day the gate passes a run with a dropped primary. `src/lib/__tests__/release-tests-gate.test.ts` runs the gate script against the job lists it will meet and pins this shape.

Known limits: a primary that hits its own time limit is also "cancelled" and gets a backup run it did not need. The corrected `abandoned` trigger, the release gate and the backup build have not yet met a real shortage: what is proven is the logic (run in tests) and the macOS 15 jobs themselves (forced), not GitHub's behaviour on the day. A backup release build has never produced a shipped app; it uses the same Xcode major and the same steps, and if it fails the release stays a draft, as it did before there was a backup.

**What runs where, and what is deliberately not on the PR path:**

| Check | On a PR | Nightly / dispatch |
| --- | --- | --- |
| Unit tests with coverage, typecheck, contrast audit | yes | yes |
| Playwright E2E, real Tauri E2E, Rust tests, iOS checks | yes (path-gated) | yes |
| Perf benchmarks + the crash guard | yes (~53 s) | yes |
| **Test isolation (shuffled file order)** | **no** | yes |
| **`cargo audit`** | only when a lockfile moved | yes |

The shuffled-order run is a second full pass of the suite (8m23s against the coverage run's 9m38s) that `continue-on-error` prevents from ever failing a build — it nearly doubled the longest job on every push while unable to block anything. It detects cross-file state coupling, which does not stop existing overnight, so it runs nightly. `cargo audit` tracks the lockfiles rather than the commit, and the nightly re-audit of an unchanged lockfile against a moving advisory database is how a new CVE actually reaches us.

`test-perf-e2e.yml` ("Real-App Performance Tracking") stays post-merge on `main` — it measures real WKWebView startup and IPC timing that no PR job does — but is path-gated, so a docs-only merge no longer boots the app on a macOS runner to record a number that could not have changed.

### Performance Benchmarks

Performance benchmark infrastructure in `src/perf/` measures critical editor operations against budget thresholds. Baseline recorded on Apple M3 (24GB) in `docs/performance-baseline.md`.

**Benchmark harness** (`src/perf/harness.ts`):

- `benchmark(name, fn, budgetMs, iterations)` — runs N times (default 3), uses median elapsed, multiplies budget by `PERF_BUDGET_MULTIPLIER` env var (default 1.0)
- `generateMarkdown(sizeKB)` — synthetic markdown with realistic mixed content (headings, lists, code blocks, tables, tags, mentions)
- `createTestEditor(content)` — Tiptap editor factory matching production extension set
- Pre-generated fixtures in `tests/fixtures/perf/` (1KB, 10KB, 50KB, 100KB)

**Benchmark suites:**

| Suite | What it measures | Budget range |
| --- | --- | --- |
| `markdown.perf.test.ts` | Parse (markdown → ProseMirror) and serialize (ProseMirror → markdown) at 4 sizes | Parse: 34–364ms, Serialize: 1–15ms |
| `decorations.perf.test.ts` | Search highlight and tag decoration rebuilds at 4 sizes | All under 2ms |
| `stores.perf.test.ts` | `updateTabContent` (10–100 tabs), `listDirectory` (100–1000 entries), command palette filter (500 entries) | 1–20ms |

**Budget multipliers:** Dev 1x (strict — this is the real regression signal). CI 5x, set in `.github/workflows/test.yml`; it was raised 3 → 4 → 5 because shared `macos-latest` runners still spiked the markdown-parse case into a release-blocking flake at 4x.

**How to read a green perf step in CI.** The step is `continue-on-error: true` **on timing only**. Wall-clock on a shared runner is too noisy to gate merges, so a budget overrun there is advisory and you should confirm regressions locally at 1x. It is *not* advisory on whether the benchmarks ran: `scripts/perf-ci-guard.mjs` classifies each failure from the vitest JSON report and fails the job when a benchmark threw instead of measuring. That guard exists because three `cmdbar.perf.test.ts` benchmarks were crashing on mount (a perf mock that had not followed `FloatingCommandBar` into `useMessageQueueDrain`) while CI stayed green — absent coverage looks exactly like passing coverage without it.

### Performance Instrumentation

Structured performance logging embedded in production code via `src/lib/logger.ts`. All entries use `[perf:category]` prefixes for filtering. Logger batches entries (flush every 500ms or 20 entries) and forwards to Rust backend via Tauri IPC.

| Category | Location | What it measures |
| --- | --- | --- |
| `[perf:startup]` | `useAppLifecycle.ts` | Tree validation, index init (per-project + total), tab restoration, total startup time. Also `log.info("startup", ...)` at each major step (forwarded to backend log) for production debugging. 30s global timeout + 10s per-step timeouts for cloud storage paths. |
| `[perf:save]` | `useFileOperations.ts` | Serialization time, Tauri write time, total save time per file |
| `[perf:tree]` | `useFileOperations.ts`, `workspace-store.ts` | Per-directory load time, entry count, total tree refresh |
| `[perf:find]` | `search-highlight.ts` | Query, match count, doc node size, elapsed time |
| `[perf:typing]` | `tag-highlight.ts`, `search-highlight.ts`, `comment-mark.ts` | Decoration rebuild per keystroke (sampled every 10th keystroke) |
| `[perf:palette]` | — | Intended for the `FloatingCommandBar` mode pickers. **Constant only — not instrumented:** `PERF.palette` exists in `src/lib/logger.ts` but nothing emits it, so a log grep returns nothing. |
| `[perf:doc-load]` | `useEditorTabContentLoader.ts`, `useEditorTabSwitch.ts` | File type, size, load elapsed time on first read from disk |
| `[perf:doc-switch]` | `useEditorTabSwitch.ts` | Per-stage timing of a doc activation: preview-ready, parse-cache hit/miss, hydration aborted, editor restored, doc visible. Includes `pipelineMs` (parse-promise dispatch → editor hydrated, the full async pipeline), `workerParse` / `workerPreprocess` (worker-thread JS time, both 0 on cache hit), streaming-hydrate timings (`chunkCount`, `streamMs`), and total click-to-visible (`totalMs`). |
| `[perf:setContent]` | `markdown.ts` (`loadParsedJsonIntoEditor`, `loadRawMarkdownIntoEditor`) | DOM materialize cost — `setContentMs`, `freshStateMs`, `sideMapsMs`, plus `oldDocSize` and `newDocSize` in ProseMirror coords. Sibling to streaming hydrate's `streamMs`. |
| `[perf:skills]` | `useSkillOperations.ts` | Skill/agent/instruction discovery timing |
| `[perf:ai-chat]` | `useDirectApiChat.ts` | First token latency, stream complete (provider, total tokens, elapsed) |
| `[perf:index]` | `src-tauri/src/index/mod.rs` | Index build (project, files, changed, ms), query timing per type |
| `[perf:cmdbar]` | `cmd/picker-actions.ts` | `palette-execute` (which palette command ran). The only emitter — focus, dismiss and prefix morph are not instrumented |
| `[perf:orb]` | `AgentOrb` | Panel open, pulse cost |
| `[perf:status]` | — | Intended for `StatusBar` / `StatusTray`. **Constant only — not instrumented:** `PERF.status` exists in `src/lib/logger.ts` but nothing emits it, so a log grep returns nothing. |
| `[perf:peek]` | `FolderPeek` | Hover popover unfurl |
| `[perf:sidebar]` | — | Intended for the sidebar (render, type-to-filter). **Constant only — not instrumented:** `PERF.sidebar` exists in `src/lib/logger.ts` but nothing emits it, so a log grep returns nothing. |
| `[perf:focus]` | — | Intended for focus-mode enter/exit. **Constant only — not instrumented:** `PERF.focus` exists in `src/lib/logger.ts` but nothing emits it, so a log grep returns nothing. (`PERF.treeOverlay` / `perf:tree-overlay` is likewise a leftover constant for the deleted TreeOverlay.) |
| `[perf:context]` | `useDirectApiChat.ts` | Sliding-window message trim for `local_bundled` (dropped count, surviving message count, budget, estimated tokens) |

Category names are exported as `PERF` constants from `src/lib/logger.ts` (`PERF.cmdbar`, `PERF.orb`, etc.) — call sites should reference the constant rather than the raw `'perf:foo'` string literal so typos surface at typecheck time.

### Security Model

**API Key Storage (OS Keychain):**

- API keys stored in the OS credential manager (macOS Keychain via `keyring` crate)
- Keys never written to localStorage — only non-sensitive connection metadata persisted via Zustand
- Backend resolves keys directly from keychain using `connection_id` — keys never transit through Tauri IPC
- Transparent migration: existing plaintext keys in localStorage are automatically moved to keychain on first launch
- Tauri commands: `store_credential`, `get_credential`, `delete_credential`, `migrate_credentials` in `credentials.rs`

**File System Access:**

- All file operations route through Tauri IPC commands (`commands/file.rs`) — the renderer never imports `@tauri-apps/plugin-fs` (no `fs:allow-*` capability is granted), so a compromised frontend dependency cannot bypass the vetted Rust commands.
- **Renderer-trust model (be precise):** the core file commands (`read_file`, `write_file`, `delete_path`, …) run in the main process and do NOT themselves validate that a path sits inside a workspace root — they are trusted to act on whatever absolute path the renderer passes. The real boundary against a *renderer compromise* is therefore the CSP + the XSS-hardening of every HTML sink, not per-command path allow-listing. The per-scope gating that DOES exist is applied at the call sites that hand paths to AI/agents (tool executor, Copilot LSP, sandbox writable paths — see below), not in `file.rs`. Do not describe `file.rs` as "enforcing filesystem boundaries"; it enforces none.
- **`allow_asset_dir` guard:** the runtime asset-scope widener (`allow_asset_dir`) is validated by `validate_asset_dir` — it refuses `/`, `$HOME` and any ancestor of it, `..` traversal, and sensitive subtrees (`.ssh`, `.aws`, `.gnupg`, `.config/gcloud`, `Library/Keychains`) so a compromised renderer can't re-open the whole home dir to `convertFileSrc`.
- OS-level filesystem sandboxing (Seatbelt on macOS) with configurable writable paths per connection
- A protection that is on but unavailable stops the start: when the sandbox cannot be created, or the network rule is on and its proxy cannot be started, the agent is not started and the chat shows why (`agent_command` and `require_proxy` in `commands/acp/`; the frontend passes messages that open with "Agent not started: " through as they are). A connection with the protection turned off is not affected.
- **MCP servers & skill scripts (audit 2026-06-09):** skill scripts (`execute_skill_script`) now spawn inside the same Seatbelt filesystem sandbox as ACP agents (scoped to the skill dir + working dir; the chat tool executor names the conversation's first project root as the working dir, a script given none runs in its skill dir, and a working dir that is `$HOME` or contains it is refused, as is a skill dir or working dir whose path contains `"`, `\` or a control character, because the path is written into the profile between quotes), and "allow always" skill-script approvals are content-pinned to a SHA-256 of the approved body (`expected_hash`) so a rewritten script re-prompts. MCP stdio servers reject inline-code launch commands (`bash -c`, `python -c`, `node -e`, …) via `validate_mcp_command`. **Known follow-ups (deferred):** routing MCP/skill subprocess network through the per-agent proxy, and a per-MCP-server writable-scope model so MCP stdio servers can also run under the Seatbelt FS sandbox — tracked for a follow-up PR.
- **Chat agents:** writable paths = `getChatSandboxScope(conv, connection, crossProjectMode)` — the command bar's selected projects (plus `extraWritablePaths`), or all workspace paths if cross-project mode is on. Scope change triggers agent respawn.
- **Read policy (task #6d):** `(deny file-read* (subpath "$HOME"))` + curated allow-list for Bucket B (language tooling runtime: `TOOLING_READ_SUBPATHS` in `sandbox.rs`, read-only, including Python and Ruby installed under home — `~/.pyenv`, `~/miniconda3`, `~/anaconda3`, `~/miniforge3`, `~/Library/Python`, `~/.rbenv`, `~/.gem/ruby`) and Bucket C (per-agent config, narrowed by agent binary — `claude-agent-acp` gets `~/.claude`, `codex-acp` gets `~/.codex`, etc.). Sibling projects at neutral `$HOME` paths are no longer mutually readable when only one is selected.
- **Write-protected in every profile (agents and skill scripts):** `EXEC_PROTECTED_SUBPATHS` in `sandbox.rs`, the paths the app itself, outside the sandbox, later runs or takes its settings from: the managed agent binaries with their recorded versions and PID files, the Node runtime, git's global config, `~/.notesage/state` (the app's own settings, among them each connection's sandbox switches), `~/.notesage/mcp.json`, and `~/.notesage/automations` — a global automation runs its agent steps without the arming review, so only the builder (`save_automation`, main process) writes there. A sandboxed agent asked to create a global automation or add a global MCP server cannot write the file; a project automation (`<project>/.notesage/automations/`) is still writable and needs arming, a project MCP server needs enabling. `PROTECTED_ANCESTORS` pins `~/.notesage`, `~/.notesage/agents` and `~/.config` in place, so none of them can be swapped for a prepared folder. `~/.config` as a whole is not writable (Goose has its own folder there); a tool that must save settings there needs the folder in the connection's extra writable paths.
- **Git calls by the app** (`GIT_SAFE_CONFIG` in `git.rs`): fsmonitor off, and `safe.bareRepository=explicit`, so a folder that only looks like a bare repository is not used as one.
- **Agent version check:** `acp_agent_check_availability` does not start an agent the app installed; it reports the version recorded at install.
- **Direct-API tool executor:** `src/lib/tool-executor.ts` gates `read_file`, `list_directory`, `write_file`, and the implicit-FS tools (`add_comments`, `list_comments`, `resolve_comments`, `generate_pptx`) on `isToolCallAllowed(name, JSON.stringify(args), scope.projectRoots, scope.homeDir)`. Missing scope defaults to deny. The direct-API chat passes the scope of the conversation that owns the turn (`sandboxPaths`, else that conversation's `projectPaths`), fixed when the turn starts — not the conversation in the foreground when a tool call runs.
- **Copilot LSP:** document sync (`didOpen`, `didChange`, `didFocus`), context requests (`copilot/context-request`), and inline completion requests (`textDocument/inlineCompletion`) all gate on `isUriInScope(uri, scope)` from `src/lib/ai/uri-scope.ts`. Out-of-scope tabs suppressed; per-tab toast explains. Opt out via `completionsOnOutOfScope: true`.

**Project isolation enforcement points (summary):**

| Surface | Gate | File |
| --- | --- | --- |
| ACP agent writable paths | Seatbelt writable block from `getChatSandboxScope` | `src/lib/ai/acp-utils.ts` → `src-tauri/src/commands/sandbox.rs` |
| ACP kernel read policy | Deny `$HOME` + Bucket B/C re-allow + writable paths | `src-tauri/src/commands/sandbox.rs` |
| ACP path filter | `isToolCallAllowed` on every tool call (auto-allow AND user-approve paths) | `src/lib/ai/path-filter.ts`, `useAcpSessionListeners.ts` |
| Direct-API tool executor | `FILESYSTEM_TOOLS` + implicit-FS tools scope gate | `src/lib/tool-executor.ts` |
| Copilot LSP document sync | `isUriInScope` on every doc event | `src/hooks/useCopilotChat.ts`, `useCopilotCompletion.ts` |
| Inline completions (all providers) | `isUriInScope` before request | `src/hooks/useCopilotCompletion.ts`, `useLocalCompletion.ts` |
| Active-tab auto-attach | `isUriInScope` or explicit opt-in | `src/hooks/useChatContext.ts` |
| System-prompt "Currently editing" | `isUriInScope` on active tab path | `src/hooks/useAIContext.ts` |
| System-prompt file tree | `isUriInScope` per entry + 200-file / 4-level cap | `src/lib/ai/context.ts`, `useAIContext.ts` |
| Skills / agents / MCP injection | `{ global, byProject }` registries merged by `selectedProjectPaths` | `src/stores/skill-store.ts`, `mcp-store.ts`, `useSkillOperations.ts` |
| MCP-via-agent (ACP `session/new`) | `getActiveServers(selectedProjectPaths)` + agent `McpCapabilities` gate; stdio env secrets + http OAuth resolved keychain-side at session build | `src/lib/ai/acp-mcp.ts`, `src-tauri/src/commands/acp/helpers.rs` (`build_acp_mcp_servers`) |
| Approvals persistence | `ScopedApproval` triples with migration from legacy flat strings | `src/stores/permission-store.ts` |
| `aiLock` enforcement | `ProjectLockViolation` at every send path | `src/lib/ai/project-lock.ts`, `useAIOperations.ts`, `useAgentTaskOperations.ts`, `CommandBarContext.tsx` |
| Resend/edit provider mismatch | `ResendProviderDialog` on `ChatMessage.connectionId` mismatch | `src/components/cmd/FloatingCommandBar.tsx`, `ResendProviderDialog.tsx` |
| Command palette / history / tray | Scope by `selectedProjectPaths` with "all" opt-in | `FloatingCommandBar` mode pickers, `ChatHistoryView.tsx`, `useTraySync.ts` |
| Segment boundary slicing | `startMessageId` anchor + branching-aware LCA walk | `src/stores/chat-store.ts` (`sliceThreadBySegment`) |

Most isolation work is covered by PRD `2026-04-18-project-data-isolation.md` and its task breakdown. The 2026-04-20 red-team pass (`docs/audits/2026-04-20-red-team.md`) confirms every Critical and High leak from the audit is no longer reproducible, with permanent regression-lock tests for each.

**Tauri capability surface (hardened 2026-04-19, task #21 in project-data-isolation):**

- `src-tauri/capabilities/default.json` grants exactly: `core:default`, `core:window:allow-start-dragging` (the custom title-bar drag region), `opener:default`, `dialog:default`, `updater:default`, `process:allow-restart` (only the relaunch after an update — not the whole `process:default` set), a narrow `http:default` allowlist scoped to the Notesage GitHub release endpoints (`github.com/PeterBlenessy/notesage/**`, `release-assets.githubusercontent.com/**`), `notification:default` + `allow-is-permission-granted` / `allow-request-permission` / `allow-notify`, `autostart:default`, `deep-link:default` (the `notesage://` scheme for one-click MCP install), and `clipboard-manager:allow-read-text` (so `⌘⇧V` paste-as-plain-text in `paste-handler.ts` can read the clipboard natively instead of through `navigator.clipboard.readText()`; read-only — no clipboard write permission is granted). No `fs:allow-*` permissions are granted — the renderer never imports `@tauri-apps/plugin-fs`, so a compromised frontend dependency cannot bypass the vetted Rust commands in `commands/file.rs`.
- `tauri.conf.json`'s `assetProtocol.scope.allow` is a finite list of the app's OWN Tauri path variables (`$APPDATA`, `$APPLOCALDATA`, `$APPCACHE`, `$RESOURCE`, `$TEMP`) instead of `**` — note it does NOT include `$HOME`. User-content roots (the Notesage library, opened projects, explorer folders) are granted at runtime as they open via the `allow_asset_dir` command (guarded by `validate_asset_dir`). The asset protocol (used by `convertFileSrc` for images, drawing SVGs, and the PDF/EPUB/DOCX/PPTX viewers) thus can't serve arbitrary home-dir files (`.ssh`, `.aws`, `.env`, sibling projects), closing the silent-exfil path where agent-authored markdown could point an `<img>` at `~/.ssh/id_rsa`, `/etc/hosts`, etc.
- **Content-Security-Policy (audit 2026-06-09):** the live window ships a CSP (`app.security.csp` in `tauri.conf.json`) — `default-src 'self'`; `script-src 'self' 'wasm-unsafe-eval'` (no `unsafe-inline`/`unsafe-eval` — `'wasm-unsafe-eval'` permits compiling WebAssembly only, which bundled libraries that ship WASM need, and does not enable JS `eval`; Vite's inline modulepreload polyfill is disabled in `vite.config.ts` so the no-inline-script rule holds); `style-src 'self' 'unsafe-inline'` (inline styles ARE allowed — the editor and UI libraries set them); `worker-src 'self' blob:`; `frame-src 'self' blob: data: htmlpreview: http://htmlpreview.localhost` (the HTML viewer's sandboxed iframe); `font-src 'self' data:`; `media-src 'self' blob: data: asset: http://asset.localhost`; `object-src 'none'`, `base-uri 'self'`, `form-action 'self'`, `frame-ancestors 'none'`. `tauri.conf.json` is the authoritative list. This is defense-in-depth behind the already-hardened HTML sinks. `img-src`/`connect-src` stay permissive (`https: http:`, plus `asset:` / `htmlpreview:` / `ipc:` and, for `connect-src`, `ws: wss:` — the app renders remote document images and several viewers fetch resources); the link-preview beacon is closed separately at the component (see below), not via CSP.
- **Link-preview image gating (audit 2026-06-09):** link-preview cards no longer auto-load the remote preview image / favicon (which come from the attacker-controllable target page) as live `<img>` beacons. Gated behind `settings.linkPreviewRemoteImages` (default OFF — privacy by default); card title/description/site text still render. Metadata fetching itself remains SSRF-hardened in `link_preview.rs`.
- **Model-output image gating:** text the user did not write (chat replies, agent task cards, comment threads — everything rendered by `src/components/MarkdownContent.tsx`) never fetches a remote image by being displayed. `MarkdownContent` overrides react-markdown's `img` with `GuardedImage`, which shows the alt text and the URL's host with a "Load image" control and renders the `<img>` only after the click, for that exact URL (a streaming reply that changes the URL asks again). Images already on the machine (`data:` / `blob:` / `asset:` URLs, paths served by the app) render as before. The AI suggestion preview in the editor, which shows model output before it is accepted, goes through `sanitizeModelPreviewHtml` (`src/lib/remote-image-guard.ts`): a remote image becomes the text `[alt · host]` and `style` / `srcset` / media elements are dropped. Like the link-preview beacon, this is closed at the component, not via CSP: without it `![x](https://host/?d=…)` in a reply sent `…` to `host` with no tool call and no approval. A new surface that renders model or agent output must use `MarkdownContent` or the same guard. The one caller that opts out (`remoteImages="load"`) is the sidebar's file hover preview, which renders a document of the user's own and shows its images as the editor does.
- Regression lock: `src/lib/__tests__/tauri-capability-surface.test.ts` asserts the narrowed asset scope, the absence of `fs:allow-*` permissions, the unchanged `http:default` allowlist, AND the presence of the hardened CSP; future config tweaks that re-open a hole fail this test.

**Network Sandboxing:**

- **Two layers of enforcement:**
  - **Kernel-level (Seatbelt):** `(deny default)` blocks all network; only the proxy port on localhost is allowed, and the system resolver is out of reach. System services are allowed by name (`mach_lookup_rules` in `sandbox.rs`); the certificate service has network access of its own, so only agents that need it get it (see `docs/features/ai-providers.md`). Enabled via `kernelNetworkDeny` toggle per connection (default: on for new connections).
  - **Proxy-level:** HTTP proxy on localhost (`network_proxy.rs`) filters by domain, prompts for unknown domains. This is the domain-aware filtering layer.
- Per-agent domain allowlists: built-in defaults per provider + user-configurable additions
- Domain approval cards in chat UI: allow once / allow for session / allow always / deny
- 30-second auto-deny timeout for unanswered domain requests
- Telemetry toggle per connection — blocks OTHER vendors' reporting endpoints
  (`sentry.io`, `*.datadoghq.com`); unrelated to Notesage's own, which is gone
- Network restriction toggle + kernel enforcement toggle in connection config dialog
- Sandbox profiles are passed to `/usr/bin/sandbox-exec` as an argument (`-p`), never as a file: the temp dir is writable for sandboxed processes

**Violation Monitoring:**

- `sandbox_monitor.rs` streams macOS unified log for Seatbelt deny entries
- Filters by registered agent PIDs, deduplicates within 5s windows
- Violations surface as error entries in the Activity panel alongside tool calls

### Telemetry — removed (2026-09-21)

**The app collects nothing and reports nowhere on its own behalf.** Two opt-out
streams shipped between 2026-06 and 2026-09 (usage analytics via Aptabase, crash
reporting via Sentry) and were removed wholesale: 907 lines across 78 files that
produced, over their whole life, zero commits and zero issues. Nobody read the
dashboards, so the data was cost without benefit — and it was the only thing the
privacy policy had to explain. The accounts at both processors are closed.

- **Regression locks.** `no_telemetry_sdk_is_linked_on_any_target` (Rust — fails
  if `sentry` or `aptabase` reappears in `Cargo.toml`) and the capability check
  in `tauri-capability-surface.test.ts` (fails if any capability file grants a
  telemetry permission). Both name the published policy at notesage.io/privacy
  deliberately: reinstating either SDK is a policy change, not just a dependency
  change, and these tests are where that decision has to surface.
- **What remains is not ours.** The per-connection "Allow telemetry" toggle in
  connection Advanced settings governs *third-party agents'* endpoints
  (`sentry.io` et al.) inside the sandbox — it exists to block someone else's
  reporting, not to enable ours. Likewise the Copilot LSP and the local-agent
  preset both pin their vendors' telemetry to off.
- **Diagnostics are local.** `notesage.log` (debug logging, Settings → System)
  stays on the user's machine. A future opt-in GitHub-issue reporter may offer
  to attach part of it — it would have to show the user exactly what it sends,
  since logs carry absolute file paths.

The history — what was collected, why, and the decision to stop — is in PRD
`docs/prds/2026-06-07-telemetry.md` and the removal commit.
