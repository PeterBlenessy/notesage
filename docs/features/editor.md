# Editor

Tiptap-powered rich text editor with full markdown round-tripping.

## Supported Content

- Headings (H1-H6), paragraphs
- Bold, italic, underline, strikethrough, subscript (`~sub~`), superscript (`^sup^`), code (inline)
- Bullet lists, ordered lists, task lists (checkboxes)
- Blockquotes, callout blocks (Note, Tip, Warning, Important — Obsidian `> [!type]` syntax), horizontal rules. A callout's body is ordinary Markdown: formatting, links, lists, code blocks, nested quotes, diagrams and nested callouts are saved as Markdown behind `> ` and load back as the same blocks (`convertCalloutsToHtml` removes the prefixes and hands the body to the Markdown parser; it does not escape it). Raw HTML in a body is kept when it adds up — every element closed again, inside the same block: `<u>x</u>`, `<mark>`, `<br>`, a `<div align="center">` … `</div>` around paragraphs. HTML that could reach outside the callout (an unclosed `<div>` or `<b>`, a stray `</div>`, an element opened in one list item and closed in the next, `<script>`, `<style>`, `<iframe>`, `<svg>`, an unclosed `<!--`) is shown as the text it was written as, and a code fence left open in a body is closed at the end of the body. A table in a callout or a quote keeps its column types (`<!-- type:… -->` in the header row) like any other table
- Code blocks with muted chromatic syntax highlighting (lowlight) — keywords purple, strings green, comments olive italic, numbers orange, functions blue, types teal — via `--ns-code-*` CSS variables
- Links (rendered inline, clickable — internal document links and external URLs), images (via URL prompt)
- Tables (insert, add/remove rows/columns, merge/split cells, toggle headers) with dynamic enhancements:
  - Column types (text, number, currency, percentage, date) with locale-aware formatting via `Intl`
  - Column aggregation footer (sum, avg, count, min, max) rendered as ProseMirror decoration
  - Click-to-sort headers (asc/desc/clear) with visual sort indicators
  - Row filtering via toolbar toggle (case-insensitive substring match, transient)
  - Inline sparkline charts (`{{spark:12,15,9,22}}` → tiny SVG line chart)
  - Right-click column configuration context menu (type, currency, aggregation)
  - Column metadata persisted as HTML comments in markdown (`<!-- type:currency,currency:USD,summary:sum -->`)
- Chart blocks (10 chart types: bar, line, area, pie, donut, horizontal bar, radar, scatter, radial bar, composed) — data embedded as `` ```chart `` fenced code blocks in markdown, rendered via Recharts. Legacy sidecar format auto-migrated on open.
- Drawing blocks (inline Excalidraw canvas — shapes, arrows, text, freehand, connectors) — scene data embedded as `` ```excalidraw `` fenced code blocks in markdown. Legacy sidecar format auto-migrated on open.
- Link preview cards (rich cards with title, description, favicon, preview image — fetched from OpenGraph metadata, `> [!link](url)` markdown syntax)
- Text color (8-color palette) and background highlights (6-color palette)
- Text alignment (left, center, right)

## Editing Features

- Top toolbar with formatting controls: heading level picker, undo/redo, bold, italic, underline, strikethrough, code, subscript, superscript, text color, highlight, bullet list, ordered list, task list, indent/outdent, blockquote, callout picker (4 types), code block, horizontal rule, alignment (left/center/right), table, image, drawing, typography settings (searchable font picker with 14 presets + all installed system fonts, font size, line height, paragraph spacing)
- Bubble menu on text selection with AI actions (Improve, Summarize, Expand) — toggleable in settings
- Right-click "Add to chat" on images and drawing blocks sends the image to the FloatingCommandBar as an attachment (via `SendToAI` ProseMirror plugin and vision event bus)
- Floating table toolbar appears when cursor is inside a table — add/remove rows and columns, merge/split cells, toggle header row, delete table
- ~~Block drag handles~~ — deferred, needs unified left-gutter design
- ~~Item annotations~~ — deferred, needs unified left-gutter design
- Slash commands (`/` at start of line) for inserting headings, lists, code blocks, blockquotes, tables, horizontal rules, images
- Multi-document editing with dirty indicator, auto-save on blur/document switch (debounced 1s)
- **Unsaved text is never dropped on the way out.** Auto-save waits one second after the last keystroke, so every way of leaving a document closes that gap itself:
  - *Opening another file* goes through `openDocument` (`src/lib/open-document.ts`), which flushes the pending markdown serialize and saves the open document before `openTab` evicts it. The sidebar, the folder peek, links (`tryOpenFile`), the chat's file cards and `useFileOperations().openFile` all use it; nothing outside it and `tryOpenFile` should call `openTab` with content read from disk. If the save fails the document stays open and a toast says why; an attempt made *after* that failure lets it go (a file that can no longer be written must not trap the user). Two attempts in flight together, which is what a double-click is, count as one.
  - *⌘S* flushes the pending serialize first, so it writes the last words typed and not the text from 150 ms ago.
  - *Restart for an update* and the *WebView reload after a slow wake-up* save first (`src/lib/save-before-exit.ts`). A restart is cancelled if the save fails; the reload goes ahead after two seconds either way, because it is the recovery from a backend that stopped answering. That save often cannot finish for the same reason, so the reloaded WebView first asks the backend to **write** whatever it still holds (`recover_unsaved_document`, awaited before any document is read from disk) rather than discarding it.
  - *Quitting* (⌘Q, the Dock, the tray, closing the window, logging out) gives the WebView no turn to save. While a document has unsaved changes the frontend mirrors its text to the backend (`src/lib/unsaved-stash.ts` → `stash_unsaved_document`, 200 ms after a change), and `RunEvent::Exit` writes whatever is still held (`src-tauri/src/commands/unsaved.rs`). The held text must never be older than the file: a completed `write_file` of the same path drops what was held before it started, the exit write waits briefly for a save still in flight, and the frontend sends the text again after a save that did not cover it. The exit write goes into the file itself, as a save does (Finder tags, creation date and a read-only note are respected). Still exposed: the last ~350 ms of typing before a quit (the 150 ms serialize debounce plus that 200 ms), and a crash or force-quit, which never reaches `Exit`.
- **The unsaved flag is sticky.** An edit that leaves the markdown unchanged (Enter after a sentence, a character typed and deleted, undo then redo) does not clear it; only a save does (`applyEditorUpdate`, `src/lib/editor-update.ts`). And a save only clears it for what it wrote: `markTabClean` is given the content and properties that went to disk, and the document stays unsaved if it holds something else by then (text typed while the write was in flight). Switching to source mode decides the flag against the store as it is at that moment, not as it was at the last render.
- **Loading text into a CodeMirror view is not an undo step.** Source mode and the code editor load a document by replacing everything in the view; that goes through `resettableHistory().load` (`src/components/editor/codemirror-load.ts`), which keeps it out of the undo history and starts the history afresh. ⌘Z therefore stops at the text that was loaded — it cannot empty a note in source mode or bring another file's text into the code editor. The source editor's own text coming back as its `content` prop is not a load, even when the view is already a keystroke ahead of it.
- Per-document undo/redo history preserved across document switches (in-memory EditorState cache)
- Open documents restored on app restart (persisted file paths, re-opened from disk; undo history starts fresh)
- Paste-rule registry (`src/lib/editor/paste-rules.ts`) intercepts file paths, terminal-rendered tables, etc. before tiptap-markdown parses them. Default `Cmd+V` runs through the rules; `Cmd+Shift+V` is a paste-as-plain-text escape hatch that reads the system clipboard and inserts the literal text, bypassing both rules AND the markdown parser.

## Document Switching Surface

QuietLayout (`src/components/QuietLayout.tsx`) renders no tab bar and no breadcrumb row. The active document's filename surfaces in the macOS window title, the sidebar (the open file is highlighted in Recent/Pinned and in the tree with an accent icon), and — when enabled — the optional `TitleBar` (`src/components/TitleBar.tsx`, gated on `settings.showTitleBar`, **off by default**), which also shows a dirty dot + hover-revealed close-document × button. With the title bar hidden the document column reclaims the top space (flush when the sidebar is shown; editor flows under a transparent top zone when the sidebar is also hidden). The status strip (word count · `⌘.` focus hint) lives in the **sidebar footer** (the editor portals it there via `SidebarStatusBar`), so the editor runs edge-to-edge; the "saved Xs ago" readout was removed (redundant with auto-save; the `SavedLabel` component is gone). Document switching happens via the `QuietSidebar` (including the inline `→`-expand peek on a focused project/folder row), the recent-document cycle (⌃Tab / ⌃⇧Tab), or the command bar.

Quiet Composer is a single-document shell — opening a new document evicts the prior one. State lives in `editor-store.openDocuments` (the array name retains "Documents" plural for migration compatibility, but in practice it holds at most one entry).

An earlier `DocHead` breadcrumb component originally carried the document chrome; it was removed in task #131 of the 2026-04-21 UI refresh because the breadcrumb felt redundant against the window title.

## File Management

- Sidebar file tree with expand/collapse, file icons by extension, right-click context menu (new file, new folder, rename, delete, "Add to chat" for image files)
- File operations via Tauri commands: open folder (native dialog), open/save/create/rename/delete files
- Hidden files/folders ignored by default; optional "Show Hidden Files" toggle in Settings &gt; System reveals dotfiles with dimmed styling and bottom-sort order. `.DS_Store` and `.git/objects|pack|logs` always excluded.

## Markdown Round-Tripping

- Open .md file → parse to ProseMirror → edit in rich text → serialize back to clean markdown
- Lossless: markdown in must equal markdown out (modulo whitespace normalization)
- Test fixtures in `tests/fixtures/*.md` covering all syntax

## Desktop Packaging

- macOS primary (arm64 + x86_64), window 1200x800 default, min 800x600
- Native title bar, resizable
- Light/dark mode following system preference (Cmd+T to toggle), with optional soft contrast mode for reduced eye strain
- Focus mode (Cmd+.) dims all blocks except the one containing the cursor (opacity 0.3, 200ms transition) via `@tiptap/extension-focus` with `mode: 'all'`

## Find in Document

In-document search across all supported file types, with replace for editable documents.

**Find (Cmd+F):**

- Floating find bar anchored to the top of the content area
- Case-insensitive text matching across the entire document
- Match count display (e.g., "3 of 12") with prev/next navigation (Enter / Shift+Enter or arrow buttons)
- Current match highlighted distinctly; all other matches highlighted with neutral grey decorations
- Document scrolls to bring the current match into view
- Selected text pre-fills the search input when the find bar opens
- Find state clears on tab switch
- Escape closes find bar from anywhere (global keyboard listener)

**Replace (Cmd+Shift+H):**

- Opens find bar with replace row expanded
- Replace current match or Replace All in one click
- Replace row can be toggled open/closed independently
- Only available for editable documents (markdown)

**Per-viewer implementations:**

- **Markdown WYSIWYG:** Custom `SearchHighlight` ProseMirror decoration plugin with find + replace
- **Markdown source mode:** Delegates to CodeMirror's native search panel
- **PDF:** Uses pdfjs-dist text layer search with `highlightTextLayerMatches` utility
- **EPUB:** Uses foliate-js `view.search()` async generator for CFI collection, `view.select()` for native text selection highlighting
- **DOCX:** DOM-based search via shared `dom-search.ts` utility (walk text nodes, wrap matches in `<mark>` elements)
- **Plain text:** Same DOM-based search via `dom-search.ts` operating on `<pre>` element

## Internal Document Linking

Link to other documents in your workspace using standard markdown link syntax.

**Creating internal links:**

- Use the link button in the toolbar (or type markdown link syntax directly)
- The link popover supports both document search and external URL entry
- Type a filename to search across all open projects and explorer folders
- Selecting a search result inserts a relative path link with the file name as display text
- External URLs (starting with `http`, `mailto`, etc.) behave as before

**Clicking internal links:**

- Clicking a link in the editor navigates to the target: internal file links open as tabs, external URLs open in the system browser
- Relative paths (e.g., `./readme.md`, `../docs/file.md`) are resolved from the active file's directory
- Absolute paths (starting with `/`) are opened directly
- If resolution fails, workspace roots are searched as a fallback
- Toast error shown if the file cannot be found

**Visual distinction:**

- Internal document links display with a dashed underline to distinguish them from external URLs
- External links use a solid underline on hover

**Key files:**

| File | Purpose |
| --- | --- |
| `src/lib/link-utils.ts` | Shared link detection, search, and navigation utilities |
| `src/components/editor/extensions/link-click.ts` | ProseMirror click handler for link navigation |
| `src/components/editor/toolbar/LinkButton.tsx` | Link popover with document search |

## Inline Tag Badges & Search

Hashtag-based tagging system with visual badges, autocomplete, and cross-file search.

**Tag badges:**

- `#tagName` patterns render as styled inline badges (pill shape) in the editor
- Tags inside code blocks and inline code are excluded
- Clicking a tag badge opens the command palette with all occurrences of that tag across the workspace
- Each occurrence shows file name, line number, and a content snippet
- Selecting an occurrence opens the file and scrolls to the exact tag position

**Tag autocomplete:**

- Typing `#` triggers a suggestion popup listing known tags from the workspace
- Case-insensitive substring filtering as user types
- Keyboard navigation (arrow keys, Enter to select, Escape to dismiss)
- Suppressed inside code blocks and existing tag decorations

**Tag search (Cmd+3 or type** `#` **in palette):**

- Opens the command palette in tag search mode (prefix `#` pre-filled)
- Type a tag name → shows matching tags across all files
- Select a tag to drill into occurrences; select an occurrence to jump directly to it

**Mention search (Cmd+2 or type** `@` **in palette):**

- Opens the command palette in mention search mode (prefix `@` pre-filled)
- Same two-level list→drilldown pattern as tag search

## Key Files

| File | Purpose |
| --- | --- |
| `src/components/editor/Editor.tsx` | Main editor wrapper (includes the Tiptap content area) |
| `src/stores/sidebar-status-slot-store.ts` | Slot node the editor's `SidebarStatusBar` portals into (sidebar footer) |
| `src/components/editor/Toolbar.tsx` | Floating format toolbar |
| `src/components/editor/extensions/slash-command.tsx` | Slash command menu |
| `src/components/editor/BubbleMenu.tsx` | Selection bubble menu |
| `src/components/editor/TableToolbar.tsx` | Floating table editing toolbar |
| `src/components/editor/FindBar.tsx` | Find and replace bar |
| `src/components/editor/StatusBar.tsx` | Editor status bar |
| `src/components/editor/extensions/` | Custom Tiptap extensions |
| `src/components/editor/TableHeaderMenu.tsx` | Column type/aggregation context menu (React) |
| `src/components/editor/extensions/table-header-attrs.ts` | TableHeader with column metadata attributes |
| `src/components/editor/extensions/table-aggregation.ts` | Aggregation engine + footer decoration |
| `src/components/editor/extensions/table-sort.ts` | Sort command + sort indicator decorations |
| `src/components/editor/extensions/table-filter.ts` | Row filter plugin with input widget |
| `src/components/editor/extensions/table-sparkline.ts` | Sparkline inline SVG decorations |
| `src/components/editor/extensions/table-header-menu.ts` | Context menu event handler + type badge decorations |
| `src/lib/number-format.ts` | Number parsing and locale-aware formatting |
| `src/lib/sparkline.ts` | Inline SVG sparkline renderer |
| `src/hooks/useEditor.ts` | Tiptap editor instance hook |
| `src/lib/markdown.ts` | Markdown ↔ ProseMirror conversion |
| `src/stores/editor-store.ts` | Open documents (the store still calls them tabs — vestigial naming; the UI shows one document at a time), active file |

## Future Enhancements

- Context-aware suggestions (understand document structure)