# Document Formats

Support for non-markdown file types: viewing, exporting, and format conversion.

## PDF Export

Export notes to professionally typeset PDFs using the embedded Typst engine.

**Export triggers:**

- Cmd+Shift+E keyboard shortcut
- Export button in app toolbar (top right)
- Right-click sidebar context menu on .md files → "Export as PDF"

**Templates:**

- **Clean** — Sans-serif (Inter), generous whitespace, minimal headers/footers
- **Academic** — Serif (Source Serif 4), numbered headings, justified text, header with title and page number
- **Report** — Title page with document title and date, header/footer throughout, table of contents

**Export options:**

- Template selection (Clean, Academic, Report)
- Include table of contents (on/off)
- Include page numbers (on/off)
- Page size (A4, Letter, A5)
- Settings remembered between exports

**Architecture:**

- Typst 0.14 embedded compiler with custom `World` trait implementation (`NotesageWorld`)
- Markdown → Typst markup conversion via comrak GFM parser (`markdown_to_typst`)
- Bundled fonts: Inter (sans-serif), Source Serif 4 (serif), JetBrains Mono (code) — all OFL-licensed, \~2.7MB total
- Template `.typ` files loaded via `include_str!` with parameterized `#show` rules
- Tauri commands: `export_pdf` (compile), `save_binary_file` (write to disk)
- Images: a local image is loaded into the Typst world when it lies inside the document's folder or the project root (looked up relative to the document first, as in the editor, then relative to the project root). A remote image, a missing file, a file outside those two folders or a format Typst cannot decode becomes a grey `[Image: …]` placeholder instead of failing the export. The filesystem root, the home folder and any folder containing it are never used as one of the two folders, so a document saved directly in the home folder exports its images as placeholders unless a project root covers them. A local path with spaces is read as the editor writes it, parentheses included (`![a](photo (1) copy.png)`); image syntax inside code, HTML blocks or front matter stays text (the exact rule is under `export_pdf` in `docs/tauri-commands.md`)
- Drawing blocks: `.excalidraw` image references rewritten to `.svg` paths; SVG files resolved from project root via `project_root` parameter (a missing sidecar gets the same placeholder)
- Dynamic table support: parses `<!-- type:currency,summary:sum -->` HTML comments from header cells, computes aggregation footer rows, applies number/currency/percentage formatting, degrades `{{spark:...}}` to comma-separated text

## EPUB Viewer

Read EPUB ebooks directly in Notesage with paginated or scrollable rendering.

**Rendering:**

- Powered by vendored foliate-js (MIT) — modern Web Component-based EPUB renderer
- Paginated mode: single-column layout with CSS multi-column, prev/next navigation
- Scroll mode: continuous vertical scrolling
- Dark/light mode: content theme follows app theme
- Arrow key navigation in paginated mode

**Reading features:**

- Running header (chapter title) and footer (page number) in paginated mode
- Book-wide page numbering accumulated from physical pages across sections
- TOC dropdown for chapter navigation
- Bookmark persistence and restoration on app restart (CFI-based, per file path)
- View mode preference (scroll/paginated) persisted globally
- In-document search (Cmd+F) with match count, prev/next navigation

**Architecture:**

- foliate-js vendored in `public/foliate-js/` (cannot be bundled by Vite — uses dynamic ES module imports)
- `<foliate-view>` Web Component loaded via dynamic `import('/foliate-js/view.js')`
- Vendored `view.js` patched to suppress red SVG overlay annotations from search
- Vendored `paginator.js` patched: `expand()` now early-returns when `this.document` is null. Without the guard, foliate's `ResizeObserver` can fire one final time after EpubViewer unmounts (e.g., when opening a PDF in the single-doc shell evicts the EPUB tab) and crash on `const { documentElement } = this.document`. `render()` already had the same guard upstream; `expand()` is missing it.
- Content theming via `renderer.setStyles()` CSS injection into EPUB iframe
- Keyboard event forwarding from EPUB iframes to parent window
- `epub-store` (Zustand, persisted): view mode preference + per-file bookmarks

## DOCX Export

Export notes to editable Word documents using the `docx-rs` crate.

**Export triggers:**

- Cmd+Shift+E keyboard shortcut (opens export dialog, select Word format)
- Right-click sidebar context menu on .md files → Export as... → Word (.docx)

**Templates:**

- **Clean** — Inter, 11pt body, 1.15 line spacing, no header/footer
- **Academic** — Source Serif 4, 12pt body, 1.5 line spacing, header with title + page number
- **Report** — Inter, 11pt body, title page (title + date), header/footer throughout

**Content mapping:**

| Markdown Element | Word Representation |
| --- | --- |
| Headings (H1-H6) | Bold paragraphs with template-appropriate font sizes |
| Paragraphs | Normal style with template body font |
| Bold, italic, strikethrough | Run formatting properties |
| Inline code | Monospace font (JetBrains Mono) with grey shading |
| Links | Hyperlinks with underline and grey color |
| Bullet/ordered/task lists | Word numbering with nesting (bullet/decimal) |
| Blockquotes | Indented paragraphs with grey text |
| Callout blocks | Single-cell table with colored background and bold label |
| Code blocks | Monospace text with grey background shading |
| Tables | Word tables with header row shading and optional aggregation footer |
| Images | Embedded from local files (resolved from project root) |
| Drawings (.excalidraw) | Embedded .svg sidecar files |
| Link preview cards | Styled paragraphs (bold title, description, grey URL) |
| Sparklines | Degraded to comma-separated text |
| YAML frontmatter | Stripped (not visible in output) |

**Dynamic table support:** Parses `<!-- type:currency,summary:sum -->` metadata, formats values by type, computes aggregation footers (sum/avg/count/min/max), strips sparkline syntax.

**Architecture:**

- `docx-rs` 0.4 crate for OOXML document generation
- Markdown parsed with `comrak` (GFM extensions)
- Shared table utilities in `table_utils.rs` (also used by Typst and HTML exporters)
- Tauri command: `export_docx`

## DOCX Viewer

- Powered by `docx-preview` for high-fidelity OOXML rendering (fonts, colors, table shading, headers/footers)
- mammoth.js retained solely for "Convert to Markdown" (`docxToMarkdown()` in `import-utils.ts`)
- White-background island in dark mode (document content stays light, surrounding chrome is dark)
- In-document search via shared `dom-search.ts` utility
- Read-only rendering

## Code File Editor

Editable CodeMirror 6 editor for code files with syntax highlighting, line numbers, and code navigation.

- **22+ languages supported:** JavaScript, TypeScript, Python, Rust, Go, Java, C, C++, HTML, CSS, JSON, YAML, TOML, Markdown, Shell, SQL, XML, Swift, Kotlin, Ruby, PHP, JSX/TSX
- **Lazy loading:** Language packages loaded on demand via dynamic `import()` — zero initial bundle cost
- **Full editing:** Type, paste, delete, undo/redo, save (Cmd+S), dirty indicator, auto-save on tab switch
- **Code navigation:** Line numbers, fold gutter, bracket matching, active line highlight, selection match highlighting
- **Find in document:** CodeMirror's built-in search panel (Cmd+F) with match highlighting, regex support
- **Muted chromatic syntax highlighting:** Keywords purple, strings green, comments olive italic, numbers orange, functions blue, types teal — via `--ns-code-*` CSS variables
- **Toolbar:** File name (left), dirty indicator, language name (right, e.g., "TypeScript")
- **Full width layout:** No 720px max-width constraint — code files use full available width
- **Graceful fallback:** Unknown extensions (`.txt`, `.log`, etc.) render as plain `<pre>` text
- **Theme integration:** Light/dark mode and contrast slider via CSS variables (`--ns-code-*`)

## Plain Text Viewer

- Simple `<pre>` rendering for non-code text files (`.txt`, `.log`, `.csv`, extensionless)
- In-document search via `dom-search.ts`

## HTML Viewer

Renders `.html` and `.htm` files inline with a DOMPurify-sanitised div (default) or in a sandboxed iframe when scripts are enabled.

**Two security settings (Settings > System > HTML viewer):**

| Setting | Default | Effect |
| --- | --- | --- |
| **Block external resources** | Off | When on, strips remote URLs from everything the page would load, submit to or ping by itself: see [What "Block external resources" strips](#what-block-external-resources-strips). Applied consistently on all render paths (sanitised-div, allowScripts iframe, unsafe-preview iframe) via a shared `stripExternalResources()` utility. The one `href` it leaves is a link's (`<a>`, `<area>`): see [Links](#links-in-an-html-document). |
| **Allow scripts (unsafe)** | Off | When on, renders in a `sandbox="allow-scripts"` iframe (no `allow-same-origin`). Inline and same-directory scripts execute. Forms and event handlers are included. |

**Render paths (in priority order):**

1. **Unsafe preview** (toolbar toggle, session-only) — raw HTML in `sandbox="allow-scripts"` iframe. Accepts a confirmation dialog. `blockExternal` still applies.
2. **Allow scripts** (persistent setting) — pre-processes same-directory `<script src="./...">` into inline scripts via `read_file`, then renders in a sandboxed iframe. `blockExternal` still applies.
3. **Default** — DOMPurify-sanitised inline div. Scripts, iframes, objects, and embeds removed.

- Source/Rendered toggle in toolbar
- Find-in-document (Cmd+F) available in rendered mode
- Zoom controls (Cmd+= / Cmd+- / Cmd+0) in rendered mode

### What "Block external resources" strips

`stripExternalResources()` (`src/lib/html-viewer-sanitise.ts`) removes an
attribute when its URL is external, and leaves the element in place.

| Where | What is removed |
| --- | --- |
| `src` on any element | The attribute. |
| `href` on any element except `<a>` / `<area>` | The attribute (`<link>`, `<base>`, SVG `<image>` / `<use>`, …). |
| `xlink:href` on any SVG element except `<a>` | The attribute. It is the older spelling of SVG's `href`, and `<image>`, `<use>` and `<feImage>` load from it all the same. |
| `srcset`, `imagesrcset` | The external entries; the attribute too if none are left. |
| `poster`, `formaction`, `ping`, `action`, `data`, `background` | The attribute. |
| `<meta http-equiv="refresh">` | Its `content`, when the address it refreshes to is external. Matters only in the two iframe paths, where a framed document could otherwise take itself to a remote page. |
| `style` attributes and `<style>` blocks | An external `url(…)` becomes `url()`. |

**External** means `http:` or `https:`, or a scheme-relative URL (`//host/…`,
also written with backslashes). The test is made on the address as the URL
parser reads it, not as it is written: the parser drops leading spaces and
control characters and every tab and line break, so `" https://…"` is as live
as `"https://…"`. Scheme-relative URLs go nowhere in the shipped macOS app
(they resolve against `tauri://`), but they are `http:` under `tauri dev` and
on any platform whose app origin is `http://tauri.localhost`. Relative paths,
`data:` and `blob:` are left alone.

**Not covered:**

- CSS that names a remote file without `url(…)`: `@import "https://…"` and
  `image-set("https://…" 1x)`. On the sanitised-div path the app CSP stops the
  `@import` (`style-src` has no remote source) but not the image. The two
  iframe paths are served from `htmlpreview://` with no CSP at all, so both
  load there.
- CSS escapes: `url(\68ttps://…)`, an escaped function name (`\75rl(…)`).
- `url(https://…)` in SVG presentation attributes (`mask`, `fill`, `filter`).
- Iframe paths only: a nested `<iframe srcdoc>`, SVG animation that sets an
  `href` (`<set attributeName="href" to="https://…">`), the second and later
  URLs of a `ping` list, markup that reads as text on the first parse and as
  an element on the second, and anything a script does once "Allow scripts"
  is on.

### Links in an HTML document

A saved web page is untrusted and is drawn inside the app's own webview, so a
click on one of its links is never left to the webview — that would replace
the app with the link's target. Every click on a link is taken over
(`src/lib/html-viewer-links.ts`) and becomes one of three things:

| Link | What a click does |
| --- | --- |
| `http:`, `https:`, `mailto:` (and `//host/…`, read as `https:`) | Opens in the system browser / mail app (`openUrl`). |
| `#fragment` | Scrolls the viewer to the element with that `id`, or the `<a name>`. No such element: nothing. `#top` with no element of that name is the top; a bare `#` does nothing. |
| A relative path (`other-note.md`, `./img/x.png`, `../Notes/x.html`) | Resolved against the folder the HTML file is in. If a file is there and the app has a viewer for its type, it opens as the open document, the same way a click in the sidebar opens it (`notesage:open-file`). Otherwise nothing: no toast, a debug log line. |
| Anything else: `javascript:`, `data:`, `vbscript:`, `file:`, `blob:`, `tel:`, app schemes, a path from the root (`/about`, `~/x`) | Nothing. |

- **A link is not a resource.** With *Block external resources* on, a link
  keeps its `href`: nothing is fetched until the reader follows it, and then
  it is the browser that fetches. Everything a page loads by itself (`img`,
  `link`, `script`, `iframe`, `source`, `srcset`, CSS `url()`, a link's own
  `ping`, …) is blocked exactly as before.
- **Which clicks follow.** A plain click, Enter on a focused link, a middle
  click and a ⌘/Ctrl-click follow the link. A ⇧-click (extending a selection)
  and an ⌥-click (a download, to WebKit) are cancelled without following.
  Selecting text is untouched. The webview's own context menu is withheld on
  a link, because its "Open Link" is the same navigation by another route —
  so there is no "Copy Link" there yet.
- **Forms** in the sanitised view do not submit; a submit is a navigation too.
- **Sandboxed-frame paths** (scripts enabled, unsafe preview). A click there
  would navigate the *frame*: to a web page, or — for a relative link — to an
  `htmlpreview://` address that does not exist, leaving it blank. The script
  already injected for find (`html-find-frame.ts`) cancels the click and posts
  the `href` to the host, which treats it exactly as above. The sandbox is
  unchanged (`allow-scripts` only). Left to the framed document: its own
  `#fragment` links, `javascript:` links, and any click its own script already
  handled. The message is untrusted — the document's scripts can send it
  without a click — so the host follows at most one link per half second from
  a frame, and nothing a click in the sanitised view could not reach.
- **Known limits.** A relative link is resolved against the file's folder,
  not against a `<base href>` or the address the page was saved from, so a
  site-relative link in a capture does nothing. DOMPurify drops an `id` that
  shadows a DOM property (`title`, `links`, `body`, …), so `#title` finds
  nothing in the sanitised view. A linked file's own `#fragment` is not
  carried over when it opens.

## PDF Viewer

- Powered by pdfjs-dist
- Text layer search with `highlightTextLayerMatches` utility
- In-document search (Cmd+F)

### Opening at a quote

A document opened "at a text" (`openFile(..., scrollToText)` — a claim on a
Knowledge page does this) opens the PDF at that passage: the viewer scrolls to
its page and marks it. `EditorViewerContainer` reads the pending text from the
editor store and passes it down as `jumpToText` / `onJumpToTextConsumed` (the
viewer is also the mobile Reader's, where there is no editor store); the
viewer takes it once the document is loaded and its pages have their sizes, so
it works for a PDF that is still loading and for another quote in a document
that is already open.

The pending text is the viewer's to take. The editor hook `useEditorTabSwitch`
(`useEditorTabSwitch.ts`) also acts on `scrollToText`, and used to consume it
for every open document — before a PDF had loaded, which left the viewer
nothing to go to. It now takes it only when the open document is markdown;
for a PDF or an HTML document it leaves it for the viewer.

- **Same text as Knowledge read.** The page texts come from `extractPageText`
  (`src/lib/pdf-page-text.ts`), the join find has always used and the one
  `readPdfText` hands the backend — a quote is looked up in the text it was
  verified against.
- **Whitespace does not count.** A quote, the page text and the text layer
  each space a passage differently (a line break, two spaces, none at a line
  end, `exam- ple`), so both sides are compared with whitespace removed and
  case and typographic quotes/dashes folded (`findLooseRanges`), and the match
  is mapped back to the spans. Find itself is unchanged: literal apart from
  case.
- **Fallbacks, then the page, then silence.** `quoteCandidates`: the whole
  quote, its first line (a quote running over a page break — each page is
  searched on its own), `quoteProbe(quote)`, the first six words. The first
  occurrence wins, as in the backend's verifier. If none is there and the
  request names a page, the viewer scrolls to the top of that page and marks
  nothing; without a page the document is simply open at the top.
- **The page rides behind the quote.** `scrollToText` is a string, so the
  page travels in it as `quote\0pN` (`quoteHint` / `parseQuoteHint` in
  `src/lib/knowledge/locate-quote.ts`; the `p` keeps it apart from the
  occurrence index a tag jump puts there, `text\0N`). Knowledge supplies it
  for claims from a PDF. A page past the end of the document is ignored.
- **A scanned PDF opens at the page.** It has no text layer, so no quote can
  be found in it: a claim read from a scan (see below) always takes the page
  fallback. Nothing is marked on the page.
- **No find bar.** The passage uses find's `<mark>` pipeline
  (`mark.pdf-find-highlight.pdf-quote-highlight`, yellow) but not its state:
  no query, no match count. It is cleared by Escape, by the user's own search,
  by the next quote and with the document; a find in progress is closed when a
  quote arrives. It survives the pages being redrawn at another zoom.
- A jump replaces restoring the reading position for that open.
- Not covered: the part of a quote that continues on the next page is not
  marked (the first page's part is).

The pdf.js worker setup (blob: URL workaround for WKWebView) lives in
`src/lib/pdfjs-worker.ts`, shared by the viewer and `readPdfText`. It fetches
the bundled worker script and hands pdf.js a `blob:` URL. Under the Vite dev
server the fetched script is rewritten to begin with an import by absolute
path (`/@vite/client`), which cannot resolve from a blob, so no PDF opened at
all there; the module now looks at the first 512 bytes and keeps the direct
URL when the script starts with such an import. The bundled script imports
nothing, so a shipped build still gets the blob.

### Text of a PDF, and of a scan

Knowledge reads a PDF's text in the app window, not in the backend
(`docs/features/knowledge.md` § "Reading a document").

- `readPdfText` (`src/lib/knowledge/pdf-text.ts`): each page's text layer in
  the viewer's own join, pages that have text separated by a blank line, and
  a form feed (`PDF_PAGE_BREAK`) after every page but the last — whether or
  not the page had text, so the Nth mark is the end of page N. At most
  200,000 characters of text (the marks are not counted) and 60 seconds.
- `readScannedPdfText` (`src/lib/knowledge/pdf-ocr.ts`): for a PDF with no
  text layer. Each page is drawn to a canvas — longer side 2,200 pixels,
  never more than four times the page's own size, on white — encoded as a
  JPEG and handed to `ocr_recognize_image`, which reads it with Apple's
  Vision framework on the Mac (`src-tauri/src/commands/ocr.rs`). The pages
  are joined exactly as `readPdfText` joins them. At most the first 40 pages
  and 240 seconds per document. macOS only: elsewhere `ocr_available` is
  `false` and nothing calls it.
- Both go through `readPdfPages`, which owns loading, the limits, the timeout
  and destroying the pdf.js document; both reject with a `PdfTextError` only.

Text recognition is used by Knowledge alone. It does not add a text layer to
the viewer: find (Cmd+F) and selection still find nothing in a scan.

## PPTX Export

Export notes to presentation slides using the ppt-rs crate.

**Export triggers:**

- Cmd+Shift+E keyboard shortcut (opens export dialog, select PowerPoint format)
- Right-click sidebar context menu on .md files → "Export as PowerPoint"

**Slide splitting:**

- H1 headings create new slides with the heading as title
- H2 appears as subtitle on the same slide
- H3-H6 rendered as bold body text
- `---` horizontal rules force explicit slide breaks
- First slide is always a title slide with document title and date
- Content before first heading becomes title slide subtitle
- Slides with >8 bullets or >300 words split into continuation slides with "(cont.)" suffix

**Content type mapping:**

- Bullet lists → PowerPoint bullet points with nesting levels
- Numbered lists → numbered points
- Task lists → checkbox symbols (☐/☑)
- GFM tables → native PowerPoint tables via QuickTable
- Code blocks → monospace-styled text (14pt, no bullet marker)
- Images → embedded in PPTX (resolved from project root)
- Excalidraw drawings → resolved to .svg counterparts
- Inline charts → native PowerPoint charts (bar, line, area, pie, donut)
- `> [!notes]` callouts → speaker notes pane (not on slide)
- Other callouts (note, tip, warning, important) → styled text with label prefix
- `> [!link](url)` → text with URL

**Templates (built-in):**

- **Simple** — 44pt titles, neutral colors, no slide numbers
- **Business** — 40pt titles, header line, slide numbers
- **Report** — 44pt titles, white-on-dark title color, slide numbers

**User-uploaded templates:**

- Import `.pptx`/`.potx` files via "Add Template" button in export dialog
- Templates stored in `~/Notesage/templates/` (global) and `<project>/templates/` (project)
- Per-project templates override global templates with the same name
- Delete on hover in template picker

**Architecture:**

- `ppt-rs` v0.2 crate for PPTX generation (ECMA-376 Office Open XML)
- Markdown parsed with `comrak` (already a dependency) into intermediate slide model
- Template config applied via font sizes and colors on SlideContent
- Tauri commands: `export_pptx` (generate), `import_pptx_template`, `list_pptx_templates`, `delete_pptx_template`

## HTML Export

Export markdown documents as self-contained HTML files with full feature parity.

**Export triggers:**

- Right-click sidebar context menu: Export as... > HTML

**Features:**

- Self-contained output: no external stylesheets, fonts, or scripts
- CSP meta tag prevents script injection when served from a web server

**Rendered feature mapping:**

| Feature | HTML Output |
| --- | --- |
| Callout blocks | Styled `<div class="callout callout-{type}">` with SVG icon |
| Table metadata | Footer `<tfoot>` row with computed aggregation |
| Sparklines | Inline `<svg>` polyline charts |
| Drawing blocks | Embedded SVG as data URI from `.svg` sidecar files |
| Link preview cards | Styled `<a>` cards with title and URL |
| Code blocks | Syntax highlighting via syntect with inline styles |
| Task lists | Custom checkbox styling |
| Footnotes | Superscript links with footnote section |

**Architecture:**

- `comrak` (v0.50.0 with `syntect`) for markdown parsing and syntax highlighting
- Pre-processing: table metadata extraction, drawing block resolution
- Post-processing: callout blocks, link previews, sparklines, table aggregation footers
- Embedded CSS with light and dark themes (static oklch approximations)
- Tauri command: `render_html` (full document or body-only fragment for clipboard)

## PPTX Viewer

View PowerPoint presentations directly in Notesage with high-fidelity slide rendering, master/layout inheritance, chart rendering, and search.

**Rendering:**

- Powered by JSZip (ZIP extraction) and browser-native DOMParser (XML parsing)
- Frontend-only — no Rust backend dependency for viewing
- Each slide rendered as positioned HTML/CSS elements preserving the PPTX coordinate system
- Slide master and layout inheritance: backgrounds, placeholder positions, and shape trees merged with correct z-order
- Aspect ratio detection (16:9 vs 4:3) from PPTX metadata

**Supported elements:**

| PPTX Element | Rendering |
| --- | --- |
| Text boxes | Styled `<div>` with paragraph/run formatting (bold, italic, underline, strikethrough, superscript/subscript, font, size, color, alignment, bullets, character spacing, text caps). `bodyPr` respected: vertical alignment (top/center/bottom), internal margins, font scaling (`normAutofit`), `spAutoFit` (grow shape to fit text via `height:auto` + `minHeight`), no-wrap mode. Line/paragraph spacing (`lnSpc`, `spcBef`, `spcAft`), first-line indent, left margin. Auto-numbered bullets (`buAutoNum`: arabic, alpha, roman formats) with bullet font, color, and size. Full OOXML text cascade: presentation `defaultTextStyle` → master `txStyles` (titleStyle/bodyStyle/otherStyle with per-level overrides) → shape `lstStyle` → paragraph `defRPr` → run `rPr` |
| Images | `<img>` with base64 data URLs extracted from ZIP media/. `alphaModFix` opacity support |
| Shapes (rect, ellipse, roundRect, + 44 presets) | `<div>` or SVG `<path>` with CSS border-radius, background, border. `flipH`/`flipV` combined with rotation. 11 OOXML dash presets mapped to CSS `border-style` and SVG `stroke-dasharray` |
| Lines and arrows | `<svg>` with `<line>` and arrowhead markers (head/tail, 5 arrow types: triangle, stealth, diamond, oval, arrow). Dash styles supported |
| Tables | HTML `<table>` with cell styling, colspan/rowspan, background colors, per-cell borders (width, color, dash style, noFill), per-cell margins, vertical alignment |
| Charts (bar, line, pie, area, scatter, doughnut, radar, bubble) | recharts components with titles, legends (positioned), axis labels/titles, and data labels |
| Groups | Nested container with offset child elements |
| Gradient fills (linear, radial) | CSS `linear-gradient()` / `radial-gradient()` from DrawingML `a:gradFill`, alpha transparency on stops |
| Preset geometries (44 shapes) | SVG `<path>` rendering for arrows, stars, polygons, flowchart symbols, callouts, etc. — replaces generic rectangles |
| Hyperlinks | External URLs open in system browser, internal slide links navigate within the viewer. Text run and shape-level `hlinkClick` supported |
| Shape shadows | `outerShdw` parsed (blur, distance/direction, color with alpha) → CSS `box-shadow` or SVG `drop-shadow` filter |
| Image crop | `srcRect` and `fillRect` crop percentages rendered as CSS `clip-path: inset()` |
| Master/layout slides | Slide masters and layouts parsed. Shape trees merged (master → layout → slide z-order). Background and placeholder positions inherited (including image backgrounds with tile/stretch modes). Placeholder deduplication |
| Slide headers/footers | `p:hf` visibility-aware rendering of date, footer, and slide number chrome placeholders. Slide numbers auto-populated from slide index |
| SmartArt | Fallback rasterized image, or placeholder if no fallback |

**Navigation:**

- Left/right arrow keys, clickable edge zones (15% width)
- Slide counter ("Slide N of M") with prev/next buttons
- Direct slide jump via clickable counter number

**Zoom:**

- Zoom in/out buttons (50%, 75%, 100%, 125%, 150%, 200%)
- "Fit to width" and "Fit to page" modes
- Cmd+= / Cmd+- / Cmd+0 keyboard shortcuts
- Cmd+scroll wheel zoom

**Speaker notes:**

- Toggle button in toolbar (StickyNote icon)
- Notes panel below the slide (150px)
- Empty state for slides without notes

**Search (Cmd+F):**

- Hybrid approach: plain text per slide extracted during parsing for total match counting
- DOM-based highlighting on current slide via shared `dom-search.ts` utility
- Cross-slide navigation with accurate global match count

**Dark mode:**

- Slide content renders with authored colors (not inverted)
- Slide sits on `bg-muted` neutral background
- Toolbar and chrome follow app theme

**Legacy .ppt handling:**

- `.ppt` files show "Legacy format not supported" message with conversion guidance

**Architecture:**

- `pptx-parser.ts` — pure TypeScript module: `parsePptx(Uint8Array) → PptxPresentation`
- Uses JSZip for ZIP extraction, DOMParser for XML parsing
- Theme color resolution: `schemeClr` → theme hex values with tint, shade, and luminance transforms. Alpha transparency on fills and gradient stops
- Master/layout inheritance: slide masters and layouts parsed and merged into each slide's shape tree with correct z-order and placeholder deduplication
- Preset geometry engine: 44 DrawingML preset shapes rendered as computed SVG paths
- EMU to pixel conversion: 1 pixel = 9525 EMU at 96 DPI
- 128 unit tests covering color transforms (26 tests), bullet numbering (36 tests), tier 4 features (17 tests), autoFit/bodyPr (14 tests), text cascade (19 tests), rendering regression (26 tests — smoke tests for all 12 fixture files)

## Key Files

| File | Purpose |
| --- | --- |
| `src-tauri/src/commands/export.rs` | PDF + DOCX + PPTX + HTML export commands, template management |
| `src-tauri/src/export/` | Typst engine + DOCX converter + PPTX converter + HTML renderer |
| `src-tauri/src/export/markdown_to_docx.rs` | Markdown → docx-rs document model converter |
| `src-tauri/src/export/table_utils.rs` | Shared table utilities (column metadata, aggregation, formatting) |
| `src-tauri/src/export/markdown_to_html.rs` | Markdown → HTML with Notesage extensions |
| `src-tauri/src/export/html_styles.rs` | Embedded CSS templates (light + dark themes) |
| `src-tauri/src/export/markdown_to_pptx.rs` | Markdown → ppt-rs slide model converter |
| `src-tauri/src/export/templates.rs` | PDF + PPTX template configurations |
| `src-tauri/fonts/` | Bundled fonts |
| `src-tauri/templates/` | Typst template presets |
| `src/components/editor/viewers/EpubViewer.tsx` | EPUB reader |
| `src/components/editor/viewers/PdfViewer.tsx` | PDF viewer |
| `src/lib/pdf-page-text.ts` | PDF page text (the join find and Knowledge share), literal and whitespace-tolerant matching, quote lookup |
| `src/lib/pdfjs-worker.ts` | pdf.js worker setup shared by everything that opens a PDF |
| `src/lib/knowledge/pdf-text.ts` | `readPdfText` — a PDF's text for Knowledge, read with the viewer's engine, with a mark at each page end |
| `src/lib/knowledge/pdf-ocr.ts` | `readScannedPdfText` — a scanned PDF's pages drawn and handed to text recognition |
| `src-tauri/src/commands/ocr.rs` | `ocr_available`, `ocr_recognize_image` — Apple's Vision framework reading a picture of a page (macOS) |
| `src/components/editor/viewers/DocxViewer.tsx` | DOCX viewer |
| `src/components/editor/viewers/PptxViewer.tsx` | PPTX slide viewer (orchestrator) |
| `src/components/editor/viewers/PptxSlideRenderer.tsx` | Slide element renderers (text, image, shape, table, group) |
| `src/components/editor/viewers/PptxChartRenderer.tsx` | Recharts-based chart rendering |
| `src/components/editor/viewers/PptxSearchBar.tsx` | Search hook + find bar UI |
| `src/components/editor/viewers/PptxZoomControls.tsx` | Zoom hook + toolbar controls |
| `src/lib/pptx-parser.ts` | PPTX ZIP extraction and XML parsing |
| `src/lib/pptx-types.ts` | PPTX parsed data model types |
| `src/components/editor/viewers/CodeEditor.tsx` | Editable CodeMirror 6 code file editor |
| `src/lib/codemirror-languages.ts` | Extension → language mapping, lazy loader, `isCodeFile()` |
| `src/components/editor/viewers/PlainTextViewer.tsx` | Plain text viewer + code file routing |
| `src/components/ExportDialog.tsx` | Export options dialog (PDF + DOCX + PowerPoint) |
| `src/hooks/useExportOperations.ts` | Export operations hook (PDF + DOCX + PPTX routing) |
| `src/stores/epub-store.ts` | EPUB viewer preferences and bookmarks |
| `public/foliate-js/` | Vendored EPUB renderer |

## Future Enhancements

- ~~DOCX export~~ — Complete: full content mapping, three templates, dynamic tables
- Custom template editor and template marketplace
- Code file syntax highlighting