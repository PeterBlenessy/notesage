# Workspace

Projects, file tree, iCloud sync, git integration, and external change detection.

## Project Workspace

**Project metadata:**

- `.notesage/` metadata directory auto-bootstrapped per project (name, description, AI overrides, optional AI provider lock)
- New project (`⌘⇧N`) and new note (`⌘N`) are created through inline sidebar rows — no dialogs and no project templates (see "Notesage Library & iCloud Sync" below for where a new project lands)
- Project Settings tab in settings dialog

**AI provider lock (`aiLock`):**

- Hard per-project lock on which AI provider can access the project. Soft `ai.provider` override is still supported as an advisory default; `aiLock` is hard enforcement.
- Set from Settings > Project > "AI Provider Lock" section — pick a connection, optionally add a reason, confirm. Unlock from the same panel.
- Enforced at every send path: new chat message, resend, edit, comment delegation, inline actions (ACP and direct-API bubble menu). A mismatch raises a `ProjectLockViolation` toast; the wrong-provider API is never called.
- Knowledge (Labs) enforces it in the backend instead, because it reads documents in the background for projects that were never opened in the session: a locked project is read only by the connection it is locked to, and what was learned from it is never given to a chat (a conversation can move to another connection). Because the backend reads the lock from `.notesage/project.json`, a changed lock is written to that file at once instead of after the usual one-second wait, and a failed write is reported with a toast. See `knowledge.md` § "Projects locked to a connection".
- Command bar multi-select refuses to mix projects with conflicting locks. A locked project drives the effective connection automatically — the provider picker becomes read-only with a Lock icon.
- Visual affordances: padlock overlay on the project folder in the sidebar (tooltip lists the locked provider); clickable Lock icon in the command bar opens an "explain lock" modal when any selected project is locked.

**Project goals:**

- YAML frontmatter support (parse, preserve, edit)
- Goals discovery by scanning for `type: goal` frontmatter
- AI context injection — goals included in chat system prompt
- Multi-select project selector in command bar

**Chat project isolation:**

Every AI feature scopes to the command bar's selected projects (plus the `~/Notesage` library root). The selection is the source of truth for:

- ACP Seatbelt sandbox writable paths and kernel read deny-by-default allow-list
- Direct-API tool executor — `read_file`, `list_directory`, `write_file`, and implicit-FS tools refuse out-of-scope paths
- Copilot LSP `workingDir`, `textDocument/didOpen`/`didChange`/`didFocus`, and `copilot/context-request`
- Inline completions (Copilot LSP, Ollama FIM, local bundled, OpenAI-compatible) — skipped for out-of-scope tabs unless `completionsOnOutOfScope` is on
- Active-tab auto-attach, "Currently editing" system-prompt injection, and the injected workspace file tree
- Per-project skill / agent / agent-instructions / MCP server registries — only `global ∪ selectedProjects` reach the system prompt
- Command palette scopes (`@` mentions, `#` tags, `?` research) with an "all projects" opt-in toggle
- History tab filters by project overlap with the selection
- Tray "Recent" submenu filters to the selection (opt-in "All Recent" submenu shows everything)
- Scoped persisted approvals — `alwaysAllowed`, `toolCallAlways`, `skillScriptAlways`, and `domainAlwaysAllowed` are stored as `(toolName, connectionId, projectRoot)` triples; legacy flat approvals migrate into a "legacy broad" bucket with a review toast

**Cross-project mode:** opt-in setting (Settings > AI Providers) that exposes all workspace folders to the agent — a compact warning pill in the composer context row flags it when enabled. Default off. This is the escape hatch for multi-project refactors; it disables the isolation guarantee.

## Sidebar Surface

The workspace tree is exposed through the flat `QuietSidebar` (`src/components/sidebar/quiet/QuietSidebar.tsx`) inside QuietLayout, backed by `workspace-store` (explorer folders, projects, notes tree). Stacked sections in fixed order — Inbox → Recordings → Pinned → Folders (projects, then external folders) → Recent → Tags → Mentions — instead of a recursive tree. There is no "Projects" header: `ProjectsSection` renders under the visible header **Folders**, and `FoldersSection` (explorer folders) has no header of its own — it continues the same visual section as "External folders". Sections are read-only entry points with type-to-filter (printable keys narrow the list, Esc clears, Backspace deletes). Deeper subtrees are reached on demand via the in-sidebar inline `→`-expand on a focused project/folder row (expands multiple levels, with a nested continuous indent guide per open folder) — the `TreeOverlay` slide-in panel was removed in sidebar-simplification task #20, and `⌘⇧E` now opens the Export dialog. The open document is highlighted in the tree (accent icon + medium name). The **Pinned** section hides entirely when nothing is pinned, and the workspace header stays pinned while only the section list scrolls. The sidebar is **resizable** via a right-edge drag handle (persisted as `settings.sidebarWidth`, clamp `[200, 500]`, default 252, drives `--quiet-sidebar-width`). The Tags and Mentions sections each self-hide when their cap slider is dragged to `0` — the slider is the visibility control (`settings.sidebarTagsCap` / `settings.sidebarMentionsCap`, clamped to `[0, 15]`).

## Notesage Library & iCloud Sync

**Library:**

- `~/Notesage` as the local library: Quick Notes, and new projects on a Mac without iCloud
- New projects (`⌘⇧N`, or `+` → New project) are created inline, no dialog. They go to the
  **synced library** (`icloudNotesagePath`) when iCloud is available and readable, so they
  appear on the other devices; otherwise to `~/Notesage`. The confirmation toast says which.
- A name that already exists on disk is refused, not adopted: `create_directory` succeeds
  on an existing folder, and the name validator only knows the projects in the sidebar.
- The Folders `+` opens a menu: **New project** and **Add existing folder…** (the native
  picker, same as `⌘O`). A picked folder with `.notesage/` joins as a project; any other
  folder appears under External folders.
- Cross-platform home directory resolution (macOS, Windows, Linux)

**iCloud sync:**

- Selective iCloud sync per project (not all-or-nothing) via Settings &gt; Projects (each project card)
- iCloud sync toggle in per-project settings (sidebar cog icon)
- When enabled, project folders move to `~/Library/Mobile Documents/com~apple~CloudDocs/Notesage/`
- Quick Notes sync to iCloud with file merge across local and cloud
- Disable sync: project copied back to local `~/Notesage` and removed from iCloud
- Cloud badge icon on synced files and folders in sidebar
- "Configure then apply" pattern: toggles update pending state, Apply button triggers migration

**Two possible synced roots, and the marker that decides (2026-09-06).**

A synced library can now live in either of two places: today's
`iCloud Drive/Notesage` — a plain folder in Apple's generic
`com~apple~CloudDocs` container, which the Mac created with ordinary file
I/O — or **Notesage's own iCloud container**,
`iCloud~com~notesage~app/Documents`, which only Notesage can write and which
the phone can therefore create without asking anyone to pick a folder.

Both can exist at once — during a migration they must — so which is live
cannot be read off the directories. A marker file answers it:
`<root>/.notesage/library.json`, written by whichever device created the
library and extended by a migration with `migratedFrom` / `migratedAt` /
`migratedBy`. `resolveSyncedLibraryRoot` (`src/lib/library-root.ts`) applies
four branches in order, at every startup:

1. a container whose marker records `migratedFrom` → the container, wherever
   the migration was performed;
2. a marked container with the old folder empty → the container (a
   phone-first library this Mac is joining);
3. an old folder with content → the old folder, which is the branch every
   current user takes and is deliberately untouched;
4. a container and no old library → the container.

`.DS_Store` does not count as content: Finder leaves one in any folder
someone opened, and counting it would pin a phone-first user to an empty
root. The result lands in `icloudNotesagePath` — which every consumer already
reads — plus `libraryRootKind` for the Settings copy. **Neither is
persisted**: both are re-derived each launch, because a remembered root is a
lie the moment another device moves the library.

**Following is not flagged; MIGRATING is.** A Mac that finds a migrated
container uses it, since the alternative is showing a library people have
moved away from. Performing a migration — moving everyone's files, which
re-uploads the library through iCloud and has no undo — is behind the
`icloud-container-library` Labs flag. Settings → Projects → Library shows the
resolved root and, when the flag is on and there is something to move, offers
it. The dialog shows the plan first: counts, and every collision with the
rule that will be applied.

**A Mac that did not run the move follows its own paths, too.** Only the
migrating Mac rewrites its stored paths. Every other Mac still records
projects, explorer folders, pins, tabs, recents and comment sidecars under its
own `iCloud Drive/Notesage`, and startup used to remove each such project as
"directory no longer exists". The cross-device scan then added back whatever
the container held, so the second Mac ended up with the first Mac's project
list and none of its own setup. Now startup resolves the library alongside
tree validation and, before pruning anything, re-points each stored path
whose top-level entry is gone from the old root and present in the container
(`src/lib/library-follow.ts`, applied by `library-follow-apply.ts`). An
`X (from iCloud Drive)` in the container is checked first, since that is this
Mac's `X` renamed on a collision. An entry still in the old root is left
alone. The document that was open is restored from its old path at the very
start of startup, so if the follow moves it, it is read again from the new
one. A full tree refresh that races startup (`useFileOperations.refreshFileTree`,
fired e.g. by the hidden-files setting loading) does not prune unreadable
projects until `startupReady`: startup owns that decision.

**A container this Mac may not read is never chosen.** Startup asks
`libraryContainerAccess()` before reading the marker. On `denied` the
container is treated as absent, unreadable entries in the old library are
kept rather than removed (here and in the mid-session refresh), and a
persistent toast says how to grant access. Before this, a denied container
could still win the resolution rule, and every listing inside it failed in
silence: an empty sidebar.

**Removing a library project sticks on this Mac.** "Remove from sidebar" on a
project inside the synced library records it in
`workspace.dismissedLibraryProjects` (persisted per Mac). The startup scan
and the watcher's runtime discovery both skip those paths. `addProject`
clears the entry, so re-adding a project by hand restores it.

| Entry | Rule on collision |
| --- | --- |
| `Inbox/` | Merged item by item; a taken name gets the phone's `name-1.ext` dedupe. |
| `Inbox/.notesage/reading-progress.json` | Merged by the existing sidecar rules (progress moves forward, tombstones win by time), never overwritten — both devices have been writing it. |
| `.notesage/pins.json` | Union of the pinned paths. |
| `.notesage/sync-settings.json` | Dropped: it is per-device. |
| Folder of the same name, only one a project | Merged into the destination; the project's `.notesage/` travels with it. |
| Folder of the same name, both projects | Both kept — the source becomes `<name> (from iCloud Drive)` and is listed in the report. Two projects' metadata are never merged. |
| Loose file of the same name | Deduped. |

The move is **resumable**: a step whose source is already gone counts as
done, so re-planning over what remains reaches the same end state. A failing
step does not abort the run — a library half in each place with no record of
which half is worse than finishing and reporting the gap.

**Nothing is moved that is not on this Mac.** Before the plan is even built,
both roots are walked for `.icloud` placeholders
(`list_evicted_placeholders`), each one is asked for
(`icloud_ensure_downloaded`), and the move **refuses to start** until they
have all arrived, naming what is missing. This is the only path to true data
loss the review found: iCloud can take a file's bytes back between the
per-entry guard and the rename, and moving the resulting stub into a container
that does not own its content leaves a reference its owner may purge. Waiting
until nothing is evicted removes the race rather than narrowing it; the
per-entry guard in `sync.rs` stays as the backstop for anything evicted
mid-run. The wait shows progress and can be cancelled — on a large library
over iCloud it can take a long time, and cancelling stops the waiting, not the
downloads. `src/lib/library-materialise.ts`.

**A move can be undone.** Not a backup — a reversal. The runner records every
relocation and stashes the few things a merge destroys, and
`src/lib/library-migration-undo.ts` replays that record backwards: moves in
reverse order (so a directory is never taken back while its children are still
in it), then the stashed files to the root each came from. The record is
written to `~/.notesage/migrations/<id>.json` — outside both roots, because
both are moving — before the bookkeeping and the marker, since every step after
the run can fail and a record written last is missing in exactly the cases
somebody wants it. It survives a restart: the moment someone realises the
result is wrong is more likely to be the next morning than the next minute.

The offer appears twice: in the report a move produces, and afterwards in
Settings → Projects → Library, which reads the record back off disk — a move
made yesterday is still reversible today. A run in which **nothing** moved is
not recorded at all: writing the marker would point every device at a container
holding nothing, and since the offer to migrate also tests the marker, there
would be no way back inside the app.

Undo is itself a migration: same lock, same `migration*` write entry points,
same partial-failure reporting. It repoints the stored paths through the same
routine the forward run uses (roots swapped, renames inverted — derived from
the record's own moves so the two cannot disagree), and clears `migratedFrom`
from the marker, or every device keeps resolving the library to a container the
files have just left. A partially applied record is kept so it can be re-run;
only a clean undo spends it. It cannot help if bytes were destroyed in the
cloud or something outside the app changed a file — materialise-first is what
closes that; the undo closes regret. Design:
`docs/design/migration-safety.md`.

**The library is held while it moves** (`src/lib/library-lock.ts`). There is
no natural quiescence: the editor autosaves on a debounce, the Inbox store
flushes `reading-progress.json`, the recordings scanner writes manifests, an
agent may be mid-task — and the stored paths are only rewritten AFTER every
move, so for the whole run every writer is still aimed at the old root. Since
`write_file` CREATES a missing file rather than failing, an autosave arriving
after its note has moved would recreate that note at the abandoned root with
the newest edit in it. Both roots are therefore locked and every mutating
file operation refuses paths inside them for the duration. The migration's
own writes use the separate `migration*` entry points in `tauri.ts` rather
than an exemption flag — a flag would have to be set around each awaited
call, and anything else running during that await would be exempt too.

**Nothing is trusted that can be checked.** Every environment answer this
feature depends on fails CLOSED, because iCloud is transiently unavailable by
nature and each of these once failed open:

| Check | What a swallowed failure did |
| --- | --- |
| Listing the source root | An unreachable library read as an empty one: zero steps, a "successful" run, the marker written, and the app pointed at an empty container for ever. |
| Listing an `Inbox/` that exists | No Inbox steps planned, so every captured article stays behind while the report says it completed. |
| `.notesage` project detection | A project demoted to a plain folder — and same-named plain folders are MERGED, combining metadata that must never meet. |
| Listing a merge destination | Deduping against nothing, planning every child straight onto what is already there. |
| The evicted-file walk (`sync.rs`) | An unreadable subtree read as "no stubs, safe to move", and `count_files` cannot cover for it: a placeholder copies as a placeholder, so the count matches. |
| The comments directory | Every sidecar orphaned, silently. |

A destination placeholder counts as a name already taken: an undownloaded
file is on disk only as `.name.icloud`, so reading the listing literally
missed the collision entirely — in exactly the case this feature is for, a
Mac joining a library whose contents have not all come down yet.

**The result is verified against the disk.** The report is what the runner
believes; afterwards the old root and its `Inbox/` are re-read and anything
unexplained — not debris, not deliberately left, not a step that already
failed loudly — is named. This also catches what arrives in the window
between planning and confirming, which belongs to no step at all. A re-read
that fails is itself reported rather than passing for a clean bill of health.

**Paths are rewritten in the same pass.** Projects, pins, recents, the open
document and the path-keyed comment sidecars all store absolute paths; a
library that moved without them comes back with an empty sidebar, no pins and
orphaned comments, with all the data still on disk — which is exactly what
makes it look like loss. Sidecars are re-keyed rather than moved, because
their filename is a hash of the document's path.

**The one path the migration CANNOT rewrite is the macOS Share Extension's.**
The extension is sandboxed and holds its own security-scoped bookmark in its
own container (see `src-tauri/macos/ShareLibraryAccess.swift` for why there is
no App Group); a bookmark minted by the app is not resolvable by the
extension, so the app has no way to hand it a new grant. Worse, a bookmark
tracks the FILE rather than the path: when the migration moved the old root to
`~/Library/Mobile Documents/.Trash/Notesage`, the extension's grant followed it
there, resolved cleanly, and reported every capture as saved — two articles
shared on 2026-09-09 landed in the Trash, invisible to the app and on iCloud's
~30-day delete timer.

The extension therefore validates the root it resolves before writing to it
(`validateLiveLibrary`): a root inside a `.Trash`, a root that no longer
exists, and a root the container's `library.json` says was migrated away from
are all treated as a stale grant. That surfaces the existing "your library
moved" message and re-opens the folder picker, which already defaults to the
container. The rule is executed against real paths in CI by
`scripts/check-macos-share-library.sh`.

**And the grant is skipped entirely when the library is in the container.** The
extension now carries the iCloud container entitlement itself, backed by its
own `Notesage_macOS_ShareExtension_DeveloperID.provisionprofile` — a separate
App ID from the app's, because the app's profile names `com.notesage.app`
exactly rather than a wildcard. An entitled process opens its own ubiquity
container with no user grant at all, so when the marker says the library
migrated there, `resolveRoot` returns the container ahead of any bookmark:
no picker, no bookmark, nothing that can go stale. The bookmark path survives
for a library that is NOT in the container (a plain `~/Notesage`, or iCloud
Drive before migrating), and for unsigned local builds, which have no
entitlement — detected by a real write probe rather than assumed, because
`fileExists` cannot tell "no container" from "no permission".

One consequence worth knowing: a root reached through the entitlement has no
security scope, and `startAccessingSecurityScopedResource()` answers false for
it. `openScope` tells the two roots apart by which one came back rather than by
that return value — reading false as a stale grant would have failed every
capture. Both profiles are regenerated together by
`scripts/macos-provisioning-profile.sh` and verified as a pair, by the same
function, in `scripts/macos-release-embed.sh`.

**iCloud project auto-discovery:**

- On startup, scans iCloud Notesage folder for projects synced from other machines
- Newly discovered projects added to workspace and registered as synced projects
- At runtime, filesystem watcher detects new iCloud projects (1s debounce for gradual sync)
- Filesystem watchers gated behind `startupReady` flag

## Git Integration

- File status indicators in sidebar (modified, staged, untracked, deleted, renamed, conflicted)
- Commit dialog with file selection, staging/unstaging, and message input
- Branch display and switching via dropdown
- Auto-detection of git repos, git availability check
- Git identity configuration UI when `user.name`/`user.email` missing
- Status refresh on save, commit, branch switch, and window focus

**Git repo indicator (Quiet sidebar):**

- Repo-backed project / explorer-folder rows show a small `GitBranch` badge in `SidebarRowIndicators` (neutral grey, tooltip = current branch when known, else "Git repository")
- Shown only while git integration is enabled (Settings > Projects > "Enable git")
- Repo detection for sidebar roots is populated once per root per session by `useGitRepoDetection` (mounted from `QuietSidebar`): one `git_is_repo` probe per root, plus a status + branch seed for repos. After that, the existing debounced refresh paths (`refreshGitForPath` from file ops and the watcher) keep git-store fresh — rows derive purely from store state, no IPC per row render

**Git branch diff review:**

- Started from the sidebar: right-click a repo-backed project / folder row → "Compare branch…" opens a branch picker (Popover + `command` list anchored to the row) listing local branches minus the checked-out one
- Selecting a branch calls `diff-review-store.startReview(repoPath, currentBranch, selectedBranch)` — the checked-out branch is the base (its line ranges map onto the open document), the picked branch is the incoming compare side
- ProseMirror decorations showing additions (green) and deletions (red) via the shared `InlineDiff` layer; per-hunk accept/reject through inline controls on each decoration (accepts save the file)
- While a review is active, a persistent `DiffReviewPill` floats over the editor's top-right ("Reviewing \<branch\>" · Accept all · End); the row's context menu shows "End branch review" in place of "Compare branch…"
- External modify events during an active review route to the silent auto-reload path (`useFileWatcher`) so external-change hunks never fight the branch review for the `InlineDiff` decoration layer

## Indexing Progress

The SQLite document index (search, Tags, Mentions, tasks/Actions, backlinks) is brought up to date in the background at every launch, one pass for the `~/Notesage` library and one per project, and again for any project that joins the workspace later. Startup does not wait for it, so for a moment the index-backed views can hold only part of the library. Most launches finish in well under a second because unchanged files are not re-read; the first launch after an update that changes the index format re-reads everything once, which on a large iCloud library takes a while.

What the user sees while a pass is running (nothing at all if it is over within 400 ms):

- **Sidebar footer:** a 2px progress line along the footer's top border, with the tooltip "Indexing your library, 1,200 of 3,000 files" on the status strip beside the Settings button. The count is ONE total across every scope that has reported. The line is indeterminate (a sweeping segment, or a still half-strength line under `prefers-reduced-motion`) until every scope has reported its size, so it never runs backwards when the next project joins. It takes no pointer events and does not change the footer's height. A transcription-model download uses the same line when nothing is being indexed.
- **Status tray** (click the status strip): the same sentence in the Local AI group, with a second line naming what is being indexed now and how many projects have yet to start ("Now: Library, Work · 2 projects still to start").
- **Index-backed views:** one muted line, "Still indexing: results may be incomplete", in the sidebar's Tags and Mentions sections, under file (`⌘P` search, not the recent-files list), tag and research results in the command bar, in their "no results" states, and in the Actions dashboard's empty state. Where a view reports "Search index unavailable", only that is shown.

The indicator stays up for 700 ms after the last pass ends, at 100%, so the burst of passes at startup reads as one. Indexing counts as finished when every started scope has ended **and** `settings.indexReady` is true.

**How it is wired:** the backend emits `index-progress` (`{ project_path, current, total }`) and `index-ready` per scope (see `docs/tauri-commands.md` § `index_init`). `useIndexProgressListener` (mounted once in `App.tsx`) feeds them into `src/stores/index-progress-store.ts`, together with `settings.indexReady` and the workspace's project list; `initIndexWithRecovery` additionally tells the store when each `index_init` call begins and returns, because a pass that fails emits no `index-ready`. The per-scope arithmetic is the pure module `src/lib/index-progress.ts`. A project removed mid-pass is dropped from the total and whatever its pass goes on to report is ignored. Consumers read `useIndexProgressStore((s) => s.status)`, or `useBackgroundActivity()` for indexing and model downloads as one activity; none of them registers a Tauri listener of its own. `<IndexingNote />` (`src/components/index/`) is the line for a view that reads the index.

## External Change Detection & Review

Detects external file changes (from other editors, AI agents, terminal commands) and updates the sidebar tree and editor content.

**Rust backend (**`watcher.rs`**):**

1. `watch_directory(path)` starts recursive watching via `notify` crate with `notify_debouncer_full` (500ms debounce)
2. All events (including self-writes) queue a reindex entry for the SQLite document index
3. Self-write filter: `mark_self_write(path)` records a timestamp; self-write events are excluded from the frontend batch (prevents false "external change" detection) but still trigger reindexing
4. Events filtered: `.git/` internals and `.DS_Store` silently dropped
5. macOS FSEvents quirk: file deletions often arrive as `Modify` events — reclassified as `delete`
6. Reindex queue always drained after event processing (unconditionally, not gated on frontend batch)
7. Non-self-write events emitted as `file-changed-batch` Tauri events with `[{ path, kind }]` payload
8. Same-volume renames where `notify` delivers a `Modify(Name(Both))` event with both paths are emitted as a `file-renamed` event (`{ old_path, new_path, is_directory }`) and are NOT included in the `file-changed-batch` — event classification lives in `process_watcher_events()` (pure function, unit-testable without `AppHandle`)

**Rename sync (**`useFileRenameSync.ts`**):**

1. Listens for `file-renamed` events from the Rust watcher
2. Self-rename suppression: if the app initiated the rename via `useFileOperations.renamePath`, `trackSelfRename` marks both paths; `isSelfRename` checks both and the event is dropped silently
3. `editorStore.renameOpenDocument(old_path, new_path)` updates all open tab file paths and recent-file entries atomically
4. Toast notification:
   - Clean tab: 3-second info toast ("foo.md renamed to bar.md")
   - Dirty tab: sticky toast ("foo.md renamed to bar.md — unsaved edits") with a **Save now** action that calls `saveFile(newPath, content, tabId)` — writes content to the new path and marks the tab clean
5. Path-keyed sidecar migration (non-project files only): non-project files store comments in `~/.notesage/comments/path-<hex>.json` keyed by `hashPath(filePath)`. On rename the old sidecar is read, written to the new hash path, and the old file deleted. Project files use UUID-keyed sidecars from frontmatter that survive renames without migration.
6. Folder rename: iterates all open tabs under the new path (already updated by step 3) and runs sidecar migration per descendant non-project file
7. Workspace store: project-root renames call `updateProjectPath`; non-root folder renames call `refreshFileTree`; pinned-file paths updated via `updateFilePaths`

**Frontend event handler (**`useFileWatcher.ts`**):**

1. Create/delete: debounced `refreshFileTree()` + git status refresh
2. Modify: content guard reads file from disk, compares against tab content — skips if identical
3. Behavior is governed by a single user setting, `settings-store.externalChangeDiffReview` (Settings &gt; Editor &gt; "Review external diff"). Clean and dirty tabs are treated identically:
   - **OFF (default):** `editor-store.setExternalChange()` → `useFileWatcherIntegration` silently auto-reloads the tab and emits a 3-second info toast (`<name> reloaded from disk`, no actions) via `toastExternalReload`. In-memory edits on dirty tabs are lost — users who want protection turn the setting ON.
   - **ON:** `external-change-store.addChange()` → inline diff decorations (red strikethrough deletions, green insertions) appear in the editor, plus a sticky action toast (`<name> changed externally`) via `toastExternalChange` with **Accept** / **Reject** / **Dismiss**. Accept reloads from disk and saves; Reject persists the in-memory version to disk to avoid a watcher re-detection loop; Dismiss leaves the decorations visible for per-hunk review via the inline controls.

**Critical implementation notes:**

- **Tiptap is source of truth**: Must use `editor.commands.setContent()` to visually reflect changes
- **Self-write TTL (5s)**: Covers debounce + macOS FSEvents re-reporting + iCloud sync latency. Self-write suppression is implemented at the Rust/backend level — `saveFile` calls `mark_self_write` before writing, and the backend excludes self-written paths from the `file-changed-batch` payload
- **Path normalization**: macOS FSEvents canonicalizes `/var` → `/private/var`; frontend strips `/private/` prefix
- **Toast dedup**: Stable `id: "external-change:<filePath>"` prevents duplicate notifications; repeated changes to the same file collapse into one toast
- **Toast helpers**: `toastExternalChange` / `toastExternalReload` live in `src/lib/notifications.ts` — single source of truth for external-change UX
- **Startup gating (**`startupReady`**)**: Watchers wait for startup validation to complete. Startup has a 30s global timeout and 10s per-step timeouts for cloud storage operations, ensuring `startupReady` is always set even if cloud paths hang.

## Key Files

| File | Purpose |
| --- | --- |
| `src/components/sidebar/quiet/QuietSidebar.tsx` | Flat-section sidebar (Inbox / Recordings / Pinned / Folders / Recent / Tags / Mentions) |
| `src/components/sidebar/quiet/FolderPeek.tsx` | Inline `→`-expand one-level peek on a focused project/folder row |
| `src/hooks/useFileOperations.ts` | File create/open/save/delete |
| `src/hooks/useFileWatcher.ts` | Filesystem watcher event handler (routes by `externalChangeDiffReview`) |
| `src/lib/library-lock.ts` | Holds both roots while the library moves; every mutating file op checks it |
| `src/lib/library-materialise.ts` | Materialise-first pre-flight — walks both roots for `.icloud` stubs, asks iCloud for them, refuses to start until they arrive |
| `src/lib/library-migration-undo.ts` | The undo record, its store under `~/.notesage/migrations/`, and the reversal |
| `src/lib/__tests__/library-migration.rehearsal.test.ts` | The migration run against a real filesystem, end to end |
| `src/hooks/useFileRenameSync.ts` | Rename sync: open-tab path rewrites, Save-Now toast, path-keyed sidecar migration |
| `src/hooks/useFileWatcherIntegration.ts` | Auto-reload + toast display (OFF) / inline decorations + sticky action toast (ON) |
| `src/lib/notifications.ts` | `toastExternalChange`, `toastExternalReload` — external-change toast helpers |
| `src/hooks/useProjectMetadata.ts` | Auto-bootstrap `.notesage/project.json` |
| `src/lib/scan-icloud-projects.ts` | iCloud project auto-discovery |
| `src/stores/workspace-store.ts` | Explorer folders, projects, notes tree |
| `src/stores/project-metadata-store.ts` | Project metadata (incl. `aiLock`) |
| `src/stores/external-change-store.ts` | Pending external changes |
| `src/lib/ai/project-lock.ts` | `ProjectLockViolation` + lock lookup utilities |
| `src/lib/ai/uri-scope.ts` | `isUriInScope` for LSP doc sync / completion gate / active-tab attach |
| `src/components/chat/ExplainLockDialog.tsx` | Command bar "provider locked by project" modal |
| `src/components/settings/LockProjectDialog.tsx` | Settings > Project lock-creation dialog |
| `src-tauri/src/commands/file.rs` | File operations |
| `src-tauri/src/commands/git.rs` | Git operations |
| `src/hooks/useGitRepoDetection.ts` | Once-per-root git repo detection for sidebar roots (populates git-store) |
| `src/components/git/BranchComparePopover.tsx` | Branch picker for the sidebar "Compare branch…" action |
| `src/stores/diff-review-store.ts` | Branch diff review session state (changed files, per-hunk resolution) |
| `src/hooks/useDiffReview.ts` | Maps git hunks to inline diff decorations; accept-all / per-hunk handlers |
| `src/components/editor/DiffReviewPill.tsx` | Persistent "Reviewing \<branch\>" affordance while a review is active |
| `src-tauri/src/commands/watcher.rs` | Filesystem watcher |
| `src-tauri/src/commands/dialog.rs` | Native dialogs |

## Future Enhancements

- Sync progress/status monitoring from iCloud
- Non-Apple cloud providers (Dropbox, Google Drive, OneDrive)
- Per-hunk accept/reject from popover for non-focused files
- Cross-file Accept All / Reject All