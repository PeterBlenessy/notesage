/**
 * Markdown ↔ HTML converter bank — the pure-ish preprocessor/postprocessor
 * helpers that run around the Tiptap markdown round-trip.
 *
 * Extracted verbatim from `markdown.ts` (behavior-preserving refactor) so the
 * round-trip contract (`getMarkdownFromEditor`, `setMarkdownInEditor`,
 * `loadRawMarkdownIntoEditor`, `loadParsedJsonIntoEditor`, `streamingHydrate`,
 * `prepareInitialContent`) stays readable in isolation over there.
 *
 * Everything here is re-exported from `@/lib/markdown` for compatibility —
 * existing import paths keep resolving. Contents:
 *
 *   - `convert*ToHtml` preprocessors (callouts, link previews, drawings,
 *     charts, mermaid, inline fenced blocks, data-URI images, images with
 *     block metadata, TOC, page breaks)
 *   - `restore*` postprocessors (TOC, page breaks)
 *   - `strip*` / `inject*` / `apply*` side-channel families (annotations,
 *     node IDs, table column metadata, ghost task items)
 *   - image path space encoding/decoding
 *
 * Worker-safety note: the pure string→string transforms here are consumed by
 * the markdown-parse Web Worker via the curated `markdown-preprocess-pure.ts`
 * re-export. This module's only imports are the type-only `Editor` and
 * markdown-it (pure JS; the callout converter asks it where code blocks and
 * raw HTML are)
 * — no DOM, no Tauri IPC, no editor-storage — so it stays worker-bundle-safe. The
 * `apply*ToEditor` / `inject*` helpers take an `Editor` at runtime and are
 * main-thread-only by construction (they are not re-exported to the worker).
 */
import type { Editor } from "@tiptap/core";
import markdownit from "markdown-it";
// ---------------------------------------------------------------------------
// Annotation serialization helpers (Task #12)
// ---------------------------------------------------------------------------

/**
 * Regex matching `{emoji}` prefix immediately after a list item marker.
 * Supports bullet (`- `, `* `, `+ `), ordered (`1. `), and task (`- [ ] `)
 * list items. Indented items (nested lists) are supported via `[ \t]*`.
 *
 * Captured groups:
 *   1. Full list marker + optional task checkbox (e.g. `- `, `- [x] `)
 *   2. The content inside braces (the emoji / annotation icon)
 */
const ANNOTATION_PREFIX_RE =
  /^([ \t]*(?:[*+-]|\d+\.)[ \t]+(?:\[[ xX]\][ \t]+)?)\{(.+?)\}[ \t]?/gm;

/**
 * Strip `{emoji}` prefixes from markdown list items and collect an ordered
 * map of list-item-index → emoji for later application to ProseMirror nodes.
 *
 * Returns:
 *   - `cleaned`: markdown with all `{emoji}` prefixes removed
 *   - `annotations`: Map<itemIndex, emoji> (0-based, document order)
 */
/**
 * @workerSafe Pure regex transform — exported so the markdown-parse Web Worker
 * (Phase 2) can extract annotations off the main thread.
 */
export function stripAnnotationsFromMarkdown(markdown: string): {
  cleaned: string;
  annotations: Map<number, string>;
} {
  const annotations = new Map<number, string>();

  // Collect ALL list marker positions in document order
  const allMarkerPositions: number[] = [];
  for (const m of markdown.matchAll(
    /^[ \t]*(?:[*+-]|\d+\.)[ \t]+(?:\[[ xX]\][ \t]+)?/gm
  )) {
    allMarkerPositions.push(m.index ?? 0);
  }

  // Find annotated markers and map them to their global list-item index
  ANNOTATION_PREFIX_RE.lastIndex = 0;
  for (const m of markdown.matchAll(ANNOTATION_PREFIX_RE)) {
    const offset = m.index ?? 0;
    const emoji = m[2];
    const idx = allMarkerPositions.indexOf(offset);
    if (idx >= 0) {
      annotations.set(idx, emoji);
    }
  }

  // Strip `{emoji} ` from the text (keep marker, remove annotation)
  const cleaned = markdown.replace(
    ANNOTATION_PREFIX_RE,
    (_match, prefix: string) => prefix
  );

  return { cleaned, annotations };
}

/**
 * Apply collected annotations (from `stripAnnotationsFromMarkdown`) to the
 * ProseMirror document after content has been set.
 *
 * Dispatches a single transaction with `addToHistory: false` so the initial
 * load doesn't pollute the undo stack.
 */
export function applyAnnotationsToEditor(
  editor: Editor,
  annotations: Map<number, string>
): void {
  if (annotations.size === 0) return;
  if (editor.isDestroyed) return;

  editor.chain().command(({ tr, state }) => {
    tr.setMeta("addToHistory", false);
    let itemIndex = 0;
    let modified = false;

    state.doc.descendants((node, pos) => {
      if (node.type.name !== "listItem" && node.type.name !== "taskItem") return;
      const icon = annotations.get(itemIndex);
      itemIndex++;
      if (!icon) return;
      tr.setNodeAttribute(pos, "annotation", JSON.stringify({ icon }));
      modified = true;
    });

    return modified;
  }).run();
}

/**
 * After serialising markdown from the editor, inject `{emoji} ` prefixes
 * into list item lines by walking the ProseMirror document to collect
 * which items have annotations, in document order.
 *
 * The ProseMirror document order and the markdown list-item order match 1:1
 * for non-pathological documents.
 */
export function injectAnnotationsIntoMarkdown(
  markdown: string,
  editor: Editor
): string {
  // Collect icon per list item, in document order
  const icons: string[] = [];
  editor.state.doc.descendants((node) => {
    if (node.type.name !== "listItem" && node.type.name !== "taskItem") return;
    const raw: unknown = node.attrs.annotation;
    let icon = "";
    if (typeof raw === "string" && raw) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (
          parsed !== null &&
          typeof parsed === "object" &&
          "icon" in parsed &&
          typeof (parsed as Record<string, unknown>).icon === "string"
        ) {
          icon = (parsed as { icon: string }).icon;
        }
      } catch {
        // Expected: annotation attr may contain invalid JSON from corrupted state
      }
    }
    icons.push(icon);
  });

  if (icons.every((i) => i === "")) return markdown;

  // Match every list item marker line and inject the corresponding icon
  let itemIndex = 0;
  return markdown.replace(
    /^([ \t]*(?:[*+-]|\d+\.)[ \t]+(?:\[[ xX]\][ \t]+)?)/gm,
    (match) => {
      const icon = icons[itemIndex] ?? "";
      itemIndex++;
      return icon ? `${match}{${icon}} ` : match;
    }
  );
}

// ---------------------------------------------------------------------------
// Task list normalization
// ---------------------------------------------------------------------------

/**
 * Normalize empty task list items so they survive round-tripping.
 *
 * `markdown-it-task-lists` requires a space after the checkbox bracket
 * (e.g. `[ ] ` not `[ ]`). Empty task items serialize to `- [ ]` with no
 * trailing content — the trailing space may be stripped during save. On
 * reload, the parser fails to recognize them and they render as raw `[ ]`
 * text inside a bullet list item.
 *
 * This function ensures every checkbox bracket has at least one trailing
 * space so the parser always matches.
 */
/** @workerSafe Pure regex transform — exported for Phase 2 worker pipeline. */
export function normalizeEmptyTaskItems(markdown: string): string {
  // Match task items where the checkbox bracket is the last thing on the line
  // (no content after it). Add a trailing space so markdown-it-task-lists matches.
  return markdown.replace(
    /^([ \t]*[-+*][ \t]+\[[ xX]\])$/gm,
    "$1 ",
  );
}

// ---------------------------------------------------------------------------
// Ghost task item cleanup
// ---------------------------------------------------------------------------

/**
 * Remove ghost empty task items and fix corrupted bracket escaping.
 *
 * ProseMirror can create invisible empty task items (Tiptap "Bullet List
 * Limbo" — issue #3128). These serialize as `- [ ]` or `- [ ] ` lines.
 * When they appear adjacent to regular bullet items, subsequent round-trips
 * corrupt the list: `markdown-it-task-lists` marks the parent `<ul>` as a
 * task list, plain `<li>` children get mis-parsed, and `[ ]` text content
 * is escaped to `\[ \]` by prosemirror-markdown. Each cycle adds another
 * ghost item and more escaped brackets.
 *
 * This function:
 * 1. Removes ALL empty task items (no content after checkbox) — these are
 *    ProseMirror ghosts, not user content.
 * 2. Converts `- \[ \]` (escaped brackets from previous corruption) back
 *    to regular bullet items `- ` to prevent further accumulation.
 * 3. Cleans up blank lines left behind by removed items.
 */
export function stripGhostTaskItems(markdown: string): string {
  const lines = markdown.split("\n");
  const listItemRe = /^[ \t]*(?:[-+*]|\d+\.)[ \t]+/;
  const emptyTaskItemRe = /^[ \t]*[-+*][ \t]+\[[ xX]\][ \t]*$/;
  const escapedBracketsRe = /^[ \t]*[-+*][ \t]+\\?\[[ \t]?\\?\][ \t]*$/;

  // Identify consecutive list-item runs, then strip ghost items from
  // the tail of each run. Ghost items are: empty task items (`- [ ]`)
  // and corrupted escaped-bracket items (`- \[ \]`).
  const remove = new Set<number>();

  let i = 0;
  while (i < lines.length) {
    // Find the start of a list-item run
    if (!listItemRe.test(lines[i])) {
      i++;
      continue;
    }

    // Walk to the end of this run (consecutive list items + blank lines between)
    const runStart = i;
    while (i < lines.length && (listItemRe.test(lines[i]) || lines[i].trim() === "")) {
      i++;
    }
    // runEnd is exclusive; trim trailing blank lines from the run
    let runEnd = i;
    while (runEnd > runStart && lines[runEnd - 1].trim() === "") {
      runEnd--;
    }

    // Walk backwards within the run to find trailing ghost items
    for (let j = runEnd - 1; j >= runStart; j--) {
      const line = lines[j];
      if (line.trim() === "") continue;
      if (emptyTaskItemRe.test(line) || escapedBracketsRe.test(line)) {
        remove.add(j);
        continue;
      }
      // Non-ghost list item — stop stripping
      break;
    }
  }

  if (remove.size === 0) return markdown;

  // Remove ghost lines and collapse double blank lines left behind
  const result: string[] = [];
  for (let k = 0; k < lines.length; k++) {
    if (remove.has(k)) continue;
    // Avoid double blank lines from removed items
    if (lines[k].trim() === "" && result.length > 0 && result[result.length - 1].trim() === "") {
      continue;
    }
    result.push(lines[k]);
  }
  return result.join("\n");
}

// ---------------------------------------------------------------------------
// Callout preprocessing
// ---------------------------------------------------------------------------

/**
 * Valid callout types (case-insensitive match).
 */
const VALID_CALLOUT_TYPES = new Set(["note", "tip", "warning", "important"]);

/** A run of backticks or tildes long enough to open or close a code fence. */
const FENCE_MARK_RE = /`{3}|~{3}/;

type MarkdownParser = ReturnType<typeof markdownit>;
type MarkdownToken = ReturnType<MarkdownParser["parse"]>[number];

/**
 * The block parser the documents are loaded with, less its inline pass:
 * block structure is all that is asked of it. Made on first use.
 */
let blockParser: MarkdownParser | null = null;

function parseBlocks(markdown: string): MarkdownToken[] {
  if (!blockParser) {
    blockParser = markdownit({ html: true });
    blockParser.core.ruler.disable(["inline", "linkify", "replacements", "smartquotes", "text_join"]);
  }
  return blockParser.parse(markdown, {});
}

/** The lines (0-based) that are code or raw HTML, where `> [!note]` is text. */
function linesOfCodeAndHtml(markdown: string): Set<number> {
  const lines = new Set<number>();
  for (const token of parseBlocks(markdown)) {
    if (!token.map) continue;
    if (token.type !== "fence" && token.type !== "code_block" && token.type !== "html_block") continue;
    for (let line = token.map[0]; line < token.map[1]; line++) lines.add(line);
  }
  return lines;
}

// --- Raw HTML in a callout body ---------------------------------------------
//
// A callout's body is handed on as Markdown between `<div class="callout">`
// and `</div>`, so raw HTML in it is live. In the file the body is a
// blockquote and its HTML cannot reach past the quote; between the two tags
// it can: `</div>` closes the callout early, an unclosed `<div>` or `<b>`
// takes in everything after the callout, `<script>` turns the rest of the
// document into script text. The body is therefore checked, and a body whose
// HTML does not add up has its tags made literal text (`<` → `&lt;`), which
// is how the whole body was shown before it was read as Markdown.

/** Where raw HTML starts, as markdown-it sees it: `<` and a letter, `/`, `!` or `?`. */
const HTML_START_RE = /<[A-Za-z/!?]/;

/** The `<` of everything that can be a tag, and of everything that can be HTML at all. */
const TAG_START_RE = /<(?=[A-Za-z/])/g;
const ANY_HTML_START_RE = /<(?=[A-Za-z/!?])/g;

/** What an escaped line of an HTML block must not turn into: a code fence. */
const LEADING_FENCE_RE = /^((?:\s|>)*)(`{3,}|~{3,})/;

/** Elements without content: they are never open. `</br>` and the like close nothing. */
const VOID_ELEMENTS = new Set(
  "area base basefont bgsound br col embed frame hr image img input keygen link meta param source track wbr".split(" "),
);

/**
 * Elements a body cannot hold however they are closed. Most make the HTML
 * parser read what follows as text; `frameset` can replace the document's
 * body; in `svg` and `math` the parser follows other rules (`<x/>` closes
 * there and nowhere else), and the editor has no node for either.
 */
const UNSAFE_ELEMENTS = new Set(
  "script style textarea title iframe xmp noembed noframes noscript plaintext frameset svg math".split(" "),
);

const HTML_SPACE_RE = /[\t\n\f\r ]/;
const TAG_NAME_END_RE = /[\t\n\f\r />]/;
const ATTRIBUTE_NAME_END_RE = /[\t\n\f\r />=]/;
const UNQUOTED_VALUE_END_RE = /[\t\n\f\r >]/;
const COMMENT_END_RE = /--!?>/g;

interface HtmlTag {
  name: string;
  /** `<x/>` is an opening tag too: HTML takes no notice of the slash. */
  closing: boolean;
}

/**
 * The tags in a piece of raw HTML, read the way the HTML parser reads them
 * (not the way markdown-it decided the piece was HTML). `null` if something
 * in it does not end within it: a comment, a tag cut off in an attribute —
 * the HTML parser would go on looking for the end in what follows.
 */
function scanHtmlTags(html: string): HtmlTag[] | null {
  const tags: HtmlTag[] = [];
  let at = 0;
  while ((at = html.indexOf("<", at)) !== -1) {
    const rest = at + 1;
    const first = html[rest] ?? "";

    if (html.startsWith("!--", rest)) {
      const text = rest + 3;
      // `<!-->` and `<!--->` are whole comments.
      if (html.startsWith(">", text)) { at = text + 1; continue; }
      if (html.startsWith("->", text)) { at = text + 2; continue; }
      COMMENT_END_RE.lastIndex = text;
      if (!COMMENT_END_RE.exec(html)) return null;
      at = COMMENT_END_RE.lastIndex;
      continue;
    }
    // Not HTML: a comment that ends at the first `>`, whatever was meant.
    if (html.startsWith("![CDATA[", rest)) return null;

    const closing = first === "/";
    let i = closing ? rest + 1 : rest;
    if (first === "!" || first === "?" || (closing && !/[A-Za-z>]/.test(html[i] ?? ""))) {
      // A declaration, a processing instruction, `</3`: all end at the next `>`.
      const end = html.indexOf(">", rest);
      if (end === -1) return null;
      at = end + 1;
      continue;
    }
    if (!/[A-Za-z]/.test(html[i] ?? "")) { at = rest; continue; } // `<` as text, `</>`

    const nameStart = i;
    while (i < html.length && !TAG_NAME_END_RE.test(html[i])) i++;
    const name = html.slice(nameStart, i).toLowerCase();

    for (;;) {
      while (i < html.length && HTML_SPACE_RE.test(html[i])) i++;
      if (i >= html.length) return null;
      if (html[i] === ">") { i++; break; }
      if (html[i] === "/") { i++; continue; }
      // An attribute: its name, then perhaps `=` and a value.
      i++;
      while (i < html.length && !ATTRIBUTE_NAME_END_RE.test(html[i])) i++;
      while (i < html.length && HTML_SPACE_RE.test(html[i])) i++;
      if (html[i] !== "=") continue;
      i++;
      while (i < html.length && HTML_SPACE_RE.test(html[i])) i++;
      const quote = html[i];
      if (quote === '"' || quote === "'") {
        const end = html.indexOf(quote, i + 1);
        if (end === -1) return null;
        i = end + 1;
      } else {
        while (i < html.length && !UNQUOTED_VALUE_END_RE.test(html[i])) i++;
      }
    }
    tags.push({ name, closing });
    at = i;
  }
  return tags;
}

interface HtmlProbeEnv {
  /** The inline token being parsed. */
  current: MarkdownToken | null;
  /** Per inline token, every offset of its content at which a tag was looked for. */
  positions: Map<MarkdownToken, number[]>;
}

interface ParsedBody {
  tokens: MarkdownToken[];
  positions: Map<MarkdownToken, number[]>;
}

/**
 * markdown-it, set up to also say WHERE in a paragraph its inline HTML is.
 * An `html_inline` token carries the tag's text but not its place, and
 * searching the paragraph for that text can land in a code span that holds
 * the same tag. So a rule that never matches is put just before the
 * `html_inline` rule and notes each position it is tried at; every inline
 * tag starts at one of them.
 */
let htmlParser: MarkdownParser | null = null;

function parseBody(markdown: string): ParsedBody {
  if (!htmlParser) {
    const md = markdownit({ html: true });
    md.inline.ruler.before("html_inline", "html_position", (state, silent) => {
      const env = state.env as HtmlProbeEnv;
      // Not while a link label is only being measured, and not in an image's
      // alt text, which is parsed as a text of its own.
      if (!silent && env.current && state.src === env.current.content) {
        const found = env.positions.get(env.current);
        if (found) found.push(state.pos);
        else env.positions.set(env.current, [state.pos]);
      }
      return false;
    });
    // markdown-it's own `inline` core rule, which also says which token is parsed.
    md.core.ruler.at("inline", (state) => {
      const env = state.env as HtmlProbeEnv;
      for (const token of state.tokens) {
        if (token.type !== "inline") continue;
        env.current = token;
        state.md.inline.parse(token.content, state.md, state.env, token.children ?? []);
      }
      env.current = null;
    });
    htmlParser = md;
  }
  const env: HtmlProbeEnv = { current: null, positions: new Map() };
  return { tokens: htmlParser.parse(markdown, env), positions: env.positions };
}

const CALLOUT_CLOSE = "</div>";

/** A body as it is parsed: followed by the tag that has to end its callout. */
function withCalloutClose(body: string[]): string {
  return `${body.join("\n")}\n\n${CALLOUT_CLOSE}\n`;
}

/** Whether the body ends by itself, so that the closing tag after it is seen as one. */
function endsBeforeCalloutClose(tokens: MarkdownToken[], bodyLength: number): boolean {
  const last = tokens[tokens.length - 1];
  return (
    last?.type === "html_block" &&
    last.level === 0 &&
    last.map !== null &&
    last.map[0] >= bodyLength &&
    last.content.trim() === CALLOUT_CLOSE
  );
}

/**
 * The HTML blocks that do not end at a blank line, as markdown-it's
 * `html_block` rule lists them: what opens one and what closes it.
 */
const OPEN_ENDED_HTML_BLOCKS: [open: RegExp, close: RegExp][] = [
  [/^<(script|pre|style|textarea)(?=(\s|>|$))/i, /<\/(script|pre|style|textarea)>/i],
  [/^<!--/, /-->/],
  [/^<\?/, /\?>/],
  [/^<![A-Za-z]/, />/],
  [/^<!\[CDATA\[/, /\]\]>/],
];

/** An HTML block the parser found that never reaches its closing sequence. */
function isUnclosedHtmlBlock(token: MarkdownToken): boolean {
  if (token.type !== "html_block") return false;
  const content = token.content.trimStart();
  const kind = OPEN_ENDED_HTML_BLOCKS.find(([open]) => open.test(content));
  return kind !== undefined && !kind[1].test(content);
}

/**
 * Whether the raw HTML of a body adds up: every element it opens is closed
 * again, in order, and inside the same block or mark of the Markdown around
 * it. The last part matters as much as the first. Markdown closes its own
 * elements (`</li>`, `</td>`, `</blockquote>`) and the HTML parser closes
 * with them whatever the body left open inside; the body's own closing tag,
 * found later, then closes the nearest element of that name — for `</div>`,
 * the callout.
 *
 * `own` says which lines are the body's own: the lines of a callout nested
 * in it were made by this converter, hold a body that has passed this check
 * already, and are not looked at.
 */
function isHtmlBalanced(tokens: MarkdownToken[], own: boolean[]): boolean {
  // An element name, or null for a block or mark Markdown opened.
  const open: (string | null)[] = [];

  const read = (html: string): boolean => {
    const tags = scanHtmlTags(html);
    if (!tags) return false;
    for (const tag of tags) {
      if (UNSAFE_ELEMENTS.has(tag.name)) return false;
      if (VOID_ELEMENTS.has(tag.name)) continue;
      if (!tag.closing) open.push(tag.name);
      else if (open.pop() !== tag.name) return false;
    }
    return true;
  };
  const structure = (nesting: number): boolean => {
    if (nesting === 1) open.push(null);
    return nesting !== -1 || open.pop() === null;
  };

  let lastMap: [number, number] | null = null;
  for (const token of tokens) {
    if (token.map) lastMap = token.map;
    const start = (token.map ?? lastMap)?.[0] ?? 0;
    if (start >= own.length) break;
    if (token.type === "html_block") {
      const mine = token.content.split("\n").filter((_, k) => own[start + k]);
      if (!read(mine.join("\n"))) return false;
    } else if (token.type === "inline") {
      if (!own[start]) continue;
      for (const child of token.children ?? []) {
        if (!(child.type === "html_inline" ? read(child.content) : structure(child.nesting))) return false;
      }
    } else if (!structure(token.nesting)) {
      return false;
    }
  }
  return open.length === 0;
}

/**
 * The places of an inline token's tags in the body: for each `<` of each
 * `html_inline` child, its line and column. `null` where they cannot be
 * told for certain (a table cell that holds `\|`, an indent with a tab in
 * it, the same text twice on a line); the caller then takes the whole lines.
 *
 * A paragraph's content is its lines less their container prefix (`> `, a
 * list indent), so each line of it is found whole in its line of the body.
 */
function locateInlineTags(
  token: MarkdownToken,
  tried: number[],
  firstLine: number,
  body: string[],
): [line: number, column: number][] | null {
  const contentLines = token.content.split("\n");
  // Per content line: where it starts in the content, and in its body line.
  const starts: number[] = [];
  const columns: number[] = [];
  let offset = 0;
  for (let k = 0; k < contentLines.length; k++) {
    const source = body[firstLine + k];
    if (source === undefined) return null;
    const column = contentLines[k] === "" ? -1 : source.indexOf(contentLines[k]);
    if (column === -1 || source.indexOf(contentLines[k], column + 1) !== -1) return null;
    starts.push(offset);
    columns.push(column);
    offset += contentLines[k].length + 1;
  }

  const found: [number, number][] = [];
  let next = 0;
  let from = 0;
  for (const child of token.children ?? []) {
    if (child.type !== "html_inline") continue;
    while (next < tried.length && !(tried[next] >= from && token.content.startsWith(child.content, tried[next]))) next++;
    if (next >= tried.length) return null;
    const at = tried[next];
    from = at + child.content.length;
    // A whole comment or declaration is no tag and stays what it is.
    if (/^<[!?]/.test(child.content) && scanHtmlTags(child.content)) continue;
    for (let i = child.content.indexOf("<"); i !== -1; i = child.content.indexOf("<", i + 1)) {
      let k = starts.length - 1;
      while (starts[k] > at + i) k--;
      const column = columns[k] + (at + i - starts[k]);
      if (body[firstLine + k][column] !== "<") return null;
      found.push([firstLine + k, column]);
    }
  }
  return found;
}

/**
 * A body with every tag of its own raw HTML made literal text. Code spans
 * and code blocks are not HTML and are not touched.
 */
function makeHtmlLiteral(parsed: ParsedBody, body: string[], own: boolean[]): string[] {
  // Lines to take whole: of a paragraph whose tags could not be placed, of an
  // HTML block, and of an HTML block in which something does not end.
  const whole = new Set<number>();
  const blockLines = new Set<number>();
  const brokenLines = new Set<number>();
  const columns = new Map<number, number[]>();

  let lastMap: [number, number] | null = null;
  for (const token of parsed.tokens) {
    if (token.map) lastMap = token.map;
    const map = token.map ?? lastMap;
    if (!map || map[0] >= body.length) continue;
    if (token.type === "html_block") {
      const start = map[0];
      const tags = scanHtmlTags(token.content.split("\n").filter((_, k) => own[start + k]).join("\n"));
      // A whole comment and nothing else: no tag, and it stays what it is.
      if (tags?.length === 0) continue;
      for (let line = start; line < map[1]; line++) (tags ? blockLines : brokenLines).add(line);
    } else if (token.type === "inline" && own[map[0]] && token.children?.some((child) => child.type === "html_inline")) {
      const found = locateInlineTags(token, parsed.positions.get(token) ?? [], map[0], body);
      if (!found) {
        for (let line = map[0]; line < map[1]; line++) whole.add(line);
        continue;
      }
      for (const [line, column] of found) {
        const onLine = columns.get(line);
        if (onLine) onLine.push(column);
        else columns.set(line, [column]);
      }
    }
  }

  return body.map((line, n) => {
    if (!own[n]) return line;
    // An HTML block's lines become Markdown; a fence line among them must
    // not start a code block that runs on over what follows.
    if (brokenLines.has(n)) return line.replace(ANY_HTML_START_RE, "&lt;").replace(LEADING_FENCE_RE, "$1\\$2");
    if (blockLines.has(n)) return line.replace(TAG_START_RE, "&lt;").replace(LEADING_FENCE_RE, "$1\\$2");
    if (whole.has(n)) return line.replace(TAG_START_RE, "&lt;");
    const at = columns.get(n);
    if (!at) return line;
    let escaped = line;
    for (const column of [...at].sort((a, b) => b - a)) {
      escaped = `${escaped.slice(0, column)}&lt;${escaped.slice(column + 1)}`;
    }
    return escaped;
  });
}

/**
 * How many times the openers of unclosed HTML blocks are escaped one parse at
 * a time before the rest are taken in one step, and how many passes a body
 * gets in all before every `<` in it is escaped.
 */
const EXACT_OPENER_PASSES = 3;
const MAX_HTML_PASSES = 8;

/**
 * One step towards a body whose raw HTML cannot reach outside its callout.
 * Returns the changed body, or `null` when there is nothing left to change.
 *
 *   1. An HTML block that never reaches its closing sequence (`<!--` without
 *      `-->`, `<pre>` without `</pre>`) hides the rest of the body — to the
 *      HTML parser, the rest of the document. Only its opener is escaped:
 *      what it hid is Markdown again and is looked at in the next step.
 *   2. Otherwise, HTML that does not add up (`isHtmlBalanced`) is made
 *      literal, every tag of it.
 */
function settleHtmlStep(parsed: ParsedBody, body: string[], own: boolean[], pass: number): string[] | null {
  const openers = new Set<number>();
  for (const token of parsed.tokens) {
    if (token.map && token.map[0] < body.length && own[token.map[0]] && isUnclosedHtmlBlock(token)) {
      openers.add(token.map[0]);
    }
  }
  if (openers.size > 0) {
    if (pass >= EXACT_OPENER_PASSES) {
      // Each escaped opener can uncover the next, one parse apiece. After a
      // few of those, take every line that starts like an opener and has no
      // closing sequence anywhere after it: none of them can be closed.
      const lastClose = OPEN_ENDED_HTML_BLOCKS.map(([, close]) => {
        let n = body.length - 1;
        while (n >= 0 && !close.test(body[n])) n--;
        return n;
      });
      body.forEach((line, n) => {
        const start = line.replace(/^[\s>]+/, "");
        const kind = OPEN_ENDED_HTML_BLOCKS.findIndex(([open]) => open.test(start));
        if (own[n] && kind !== -1 && lastClose[kind] < n) openers.add(n);
      });
    }
    return body.map((line, n) => (openers.has(n) ? line.replace("<", "&lt;") : line));
  }
  return isHtmlBalanced(parsed.tokens, own) ? null : makeHtmlLiteral(parsed, body, own);
}

/** A span of lines, `end` not included. */
interface LineRange {
  start: number;
  end: number;
}

/**
 * Make a callout's body, with its `> ` prefixes gone, end where the callout
 * does.
 *
 * In the file the body is a blockquote, and the end of the quote ends
 * whatever was left open in it. Between `<div>` and `</div>` nothing does:
 * raw HTML reaches the HTML parser as it is, and an unclosed code fence runs
 * on through the closing tag and takes the rest of the document into a code
 * block. Only raw HTML and fences can do that, so a body with neither is
 * returned untouched and unparsed. Otherwise:
 *
 *   - raw HTML that could reach outside the callout is made literal text
 *     (`settleHtmlStep`, repeated until a parse finds nothing more);
 *   - a code fence still open at the end of the body is closed;
 *   - if the body still does not end by itself, `quote` is true and the
 *     caller leaves the body in its blockquote.
 *
 * `nested` are the lines of the callouts nested in the body, already
 * converted: each is a closed block of its own.
 */
function settleCalloutBody(body: string[], nested: LineRange[]): { lines: string[]; quote: boolean } {
  const own = body.map(() => true);
  for (const range of nested) own.fill(false, range.start, range.end);
  const ownText = nested.length === 0 ? body.join("\n") : body.filter((_, n) => own[n]).join("\n");
  const hasHtml = HTML_START_RE.test(ownText);
  if (!hasHtml && !FENCE_MARK_RE.test(ownText)) return { lines: body, quote: false };

  let lines = body;
  // Without raw HTML only the blocks matter (is a fence left open?).
  let parsed: ParsedBody = hasHtml
    ? parseBody(withCalloutClose(lines))
    : { tokens: parseBlocks(withCalloutClose(lines)), positions: new Map() };
  for (let pass = 0; hasHtml; pass++) {
    const settled = settleHtmlStep(parsed, lines, own, pass);
    if (!settled) break;
    // Out of passes, or a step that changed nothing: leave no `<` at all.
    const giveUp = pass >= MAX_HTML_PASSES || settled.every((line, n) => line === lines[n]);
    lines = giveUp ? lines.map((line, n) => (own[n] ? line.replace(/</g, "&lt;") : line)) : settled;
    parsed = parseBody(withCalloutClose(lines));
    if (giveUp) break;
  }
  if (endsBeforeCalloutClose(parsed.tokens, lines.length)) return { lines, quote: false };

  // What is left is a code fence that was never closed. Close it, with the
  // marker it was opened with: the body can then stand unquoted, where the
  // converters that run after this one (diagrams, page breaks) can read it.
  const last = parsed.tokens[parsed.tokens.length - 1];
  if (last?.type === "fence" && last.level === 0) {
    const closed = [...lines, last.markup];
    if (endsBeforeCalloutClose(parseBlocks(withCalloutClose(closed)), closed.length)) {
      return { lines: closed, quote: false };
    }
  }
  return { lines, quote: true };
}

/**
 * The element whose children are a callout's content: the callout's `<div>`,
 * or — for a body `convertCalloutsToHtml` left quoted — the blockquote in it.
 * Shared by the Callout node and its worker shim (`parseHTML`'s
 * `contentElement`), so both read what the converter writes.
 */
export function calloutContentElement(dom: HTMLElement): HTMLElement {
  if (dom.getAttribute("data-callout-body") !== "quote") return dom;
  const quote = Array.from(dom.children).find((child) => child.tagName === "BLOCKQUOTE");
  return (quote as HTMLElement | undefined) ?? dom;
}

/**
 * Convert Obsidian-style callout syntax (`> [!type]`) to HTML `<div>` elements
 * before tiptap-markdown parses the content. This ensures callout blocks are
 * recognized as `Callout` nodes instead of plain blockquotes.
 *
 * This is the inverse of the Callout node's serializer, which writes the body
 * as Markdown with `> ` before each line. So the body is handed on AS
 * MARKDOWN: the prefixes are removed and the lines are set between the `<div>`
 * and `</div>` with a blank line on each side, which is what makes markdown-it
 * end the HTML block there and parse the body (bold, links, lists, code, a
 * nested quote or callout). It used to be HTML-escaped into one `<p>`, where
 * no Markdown is parsed, so formatting came back as literal characters and
 * each later save escaped them once more.
 *
 * Unquoted, the body has lost the quote that kept it together; see
 * `settleCalloutBody` for what is done about raw HTML and unclosed code
 * fences in it. A body that would still not end with its callout keeps its
 * `> ` prefixes and is marked `data-callout-body="quote"`;
 * `calloutContentElement` then reads the content out of that blockquote.
 *
 * Callout syntax inside a code block is code and is left alone.
 *
 * Regular blockquotes starting with `[!` but with an invalid type are left
 * as plain blockquotes.
 */
export function convertCalloutsToHtml(markdown: string): string {
  return convertCalloutLines(markdown.split("\n")).lines.join("\n");
}

/** `convertCalloutsToHtml` on lines; also says which lines of the result it made. */
function convertCalloutLines(lines: string[]): { lines: string[]; converted: LineRange[] } {
  const result: string[] = [];
  const converted: LineRange[] = [];
  let sawFenceMark = false;
  let codeLines: Set<number> | null = null;
  let i = 0;

  while (i < lines.length) {
    // Check for a callout start: `> [!type]` or `> [!type] Title`
    const headerMatch = lines[i].match(
      /^>\s*\[!(\w+)\](?:\s+(.+))?$/
    );

    if (headerMatch) {
      const type = headerMatch[1].toLowerCase();
      const title = headerMatch[2]?.trim() || null;
      // Only after a line that could open a code fence can this one be code,
      // and whether it is depends on lists and quotes a line scan cannot
      // follow: the block parser says (once per document).
      const isCode = sawFenceMark && (codeLines ??= linesOfCodeAndHtml(lines.join("\n"))).has(i);

      if (VALID_CALLOUT_TYPES.has(type) && !isCode) {
        // Collect all continuation lines (lines starting with `>`)
        const bodyLines: string[] = [];
        i++;
        while (i < lines.length && /^>/.test(lines[i])) {
          // Strip the leading `> ` or `>` prefix
          const content = lines[i].replace(/^>\s?/, "");
          bodyLines.push(content);
          i++;
        }
        while (bodyLines.length > 0 && bodyLines[0].trim() === "") bodyLines.shift();
        while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1].trim() === "") bodyLines.pop();

        // Build HTML div for tiptap-markdown to parse
        const titleAttr = title ? ` data-title="${escapeHtml(title).replace(/"/g, "&quot;")}"` : "";
        const attrs = `class="callout callout-${type}" data-callout-type="${type}"${titleAttr}`;
        const start = result.length;

        if (bodyLines.length === 0) {
          result.push(`<div ${attrs}>`, "<p></p>", CALLOUT_CLOSE, "");
        } else {
          // A callout inside this one is converted the same way, and first:
          // its body is settled by itself, and this one's around it.
          const inner = convertCalloutLines(bodyLines);
          const body = settleCalloutBody(inner.lines, inner.converted);
          if (body.quote) {
            const quoted = body.lines.map((line) => (line === "" ? ">" : `> ${line}`));
            result.push(`<div ${attrs} data-callout-body="quote">`, "", ...quoted, "", CALLOUT_CLOSE, "");
          } else {
            result.push(`<div ${attrs}>`, "", ...body.lines, "", CALLOUT_CLOSE, "");
          }
        }
        converted.push({ start, end: result.length });
        continue;
      }
    }

    sawFenceMark ||= FENCE_MARK_RE.test(lines[i]);
    result.push(lines[i]);
    i++;
  }

  return { lines: result, converted };
}

/**
 * Minimal HTML entity escaping for text set inside an attribute value.
 */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// ---------------------------------------------------------------------------
// Link preview preprocessing
// ---------------------------------------------------------------------------

/**
 * Convert link preview blockquote syntax (`> [!link](url)`) to HTML
 * `<div data-link-preview>` elements before tiptap-markdown parses the content.
 *
 * Format:
 * ```
 * > [!link](https://example.com)
 * > **Title**
 * > Description text
 * > site.com
 * ```
 *
 * The `[!link]` marker distinguishes these from callouts (`[!note]`, etc.)
 * and regular blockquotes.
 */
export function convertLinkPreviewsToHtml(markdown: string): string {
  const lines = markdown.split("\n");
  const result: string[] = [];
  let i = 0;

  while (i < lines.length) {
    // Match: > [!link](url)
    const headerMatch = lines[i].match(
      /^>\s*\[!link\]\((.+)\)\s*$/
    );

    if (headerMatch) {
      const url = headerMatch[1];
      let title: string | null = null;
      let description: string | null = null;
      let siteName: string | null = null;
      let imageUrl: string | null = null;
      let faviconUrl: string | null = null;

      // Collect continuation lines
      i++;
      const bodyLines: string[] = [];
      while (i < lines.length && /^>/.test(lines[i])) {
        const content = lines[i].replace(/^>\s?/, "").trim();
        if (content) bodyLines.push(content);
        i++;
      }

      let blockWidth: string | null = null;
      let align: string | null = null;

      // Parse body lines: extract metadata comments, **bold** = title, rest = description/siteName
      for (const line of bodyLines) {
        // Hidden metadata: <!--image:url--> and <!--favicon:url-->
        const imageMatch = line.match(/^<!--image:(.+)-->$/);
        if (imageMatch) { imageUrl = imageMatch[1]; continue; }
        const faviconMatch = line.match(/^<!--favicon:(.+)-->$/);
        if (faviconMatch) { faviconUrl = faviconMatch[1]; continue; }

        // Hidden metadata: <!--blockWidth:N--> <!--align:X--> <!--blockWidth:N,align:X-->
        const blockMeta = line.match(/^<!--(blockWidth:\d+|align:(?:left|center|right)|blockWidth:\d+,align:(?:left|center|right)|align:(?:left|center|right),blockWidth:\d+)-->$/);
        if (blockMeta) {
          const meta = blockMeta[1];
          const bwMatch = meta.match(/blockWidth:(\d+)/);
          if (bwMatch) blockWidth = bwMatch[1];
          const alMatch = meta.match(/align:(left|center|right)/);
          if (alMatch) align = alMatch[1];
          continue;
        }

        const boldMatch = line.match(/^\*\*(.+)\*\*$/);
        if (boldMatch && !title) {
          title = boldMatch[1];
        } else if (siteName === null && description !== null) {
          siteName = line;
        } else if (description === null) {
          description = line;
        } else {
          if (siteName) {
            description += " " + siteName;
          }
          siteName = line;
        }
      }

      const attrs = [
        `data-link-preview="${escapeHtml(url)}"`,
        title ? `data-title="${escapeHtml(title)}"` : "",
        description ? `data-description="${escapeHtml(description)}"` : "",
        siteName ? `data-site-name="${escapeHtml(siteName)}"` : "",
        imageUrl ? `data-image-url="${escapeHtml(imageUrl)}"` : "",
        faviconUrl ? `data-favicon-url="${escapeHtml(faviconUrl)}"` : "",
        blockWidth ? `data-block-width="${blockWidth}"` : "",
        align ? `data-align="${align}"` : "",
      ].filter(Boolean).join(" ");

      result.push(`<div ${attrs}></div>`, "");
      continue;
    }

    result.push(lines[i]);
    i++;
  }

  return result.join("\n");
}

// ---------------------------------------------------------------------------
// Drawing (Excalidraw) preprocessing
// ---------------------------------------------------------------------------

/**
 * Convert Excalidraw image references to Drawing node HTML elements
 * before tiptap-markdown parses the content.
 *
 * Matches: ![drawing](/.notesage/drawings/abc123.excalidraw)
 * Outputs: <div data-drawing-id="abc123" data-type="drawing" class="drawing-block"></div>
 *
 * Regular images (non-.excalidraw) are left unchanged.
 */
export function convertDrawingsToHtml(markdown: string): string {
  return markdown.replace(
    // Optional trailing `<!--blockWidth:N,align:X-->` carries width/align metadata
    // for sidecar drawings that haven't been auto-migrated to inline form.
    /!\[([^\]]*)\]\(([^)]+\.excalidraw)\)(?:\s*<!--((?:blockWidth:\d+|align:(?:left|center|right))(?:,(?:blockWidth:\d+|align:(?:left|center|right)))?)-->)?/g,
    (_match, _alt: string, src: string, meta?: string) => {
      const filename = src.split("/").pop() || "";
      const drawingId = filename.replace(".excalidraw", "");
      const blockWidth = meta?.match(/blockWidth:(\d+)/)?.[1];
      const align = meta?.match(/align:(left|center|right)/)?.[1];
      const blockWidthAttr = blockWidth
        ? ` data-block-width="${blockWidth}"`
        : "";
      const alignAttr = align ? ` data-align="${align}"` : "";
      return `<div data-drawing-id="${drawingId}" data-type="drawing" class="drawing-block"${blockWidthAttr}${alignAttr}></div>`;
    },
  );
}

/**
 * Convert chart JSON image references to Chart node HTML elements
 * before tiptap-markdown parses the content.
 *
 * Matches: ![chart](/.notesage/charts/abc123.json)
 * Outputs: <div data-chart-id="abc123" data-type="chart" class="chart-block"></div>
 *
 * Regular images and other paths are left unchanged.
 */
export function convertChartsToHtml(markdown: string): string {
  return markdown.replace(
    /!\[([^\]]*)\]\(([^)]*\/\.notesage\/charts\/[^)]+\.json)\)(?:\s*<!--((?:blockWidth:\d+|align:(?:left|center|right))(?:,(?:blockWidth:\d+|align:(?:left|center|right)))?)-->)?/g,
    (_match, _alt: string, src: string, meta?: string) => {
      const filename = src.split("/").pop() || "";
      const chartId = filename.replace(".json", "");
      const blockWidth = meta?.match(/blockWidth:(\d+)/)?.[1];
      const align = meta?.match(/align:(left|center|right)/)?.[1];
      const blockWidthAttr = blockWidth
        ? ` data-block-width="${blockWidth}"`
        : "";
      const alignAttr = align ? ` data-align="${align}"` : "";
      return `<div data-chart-id="${chartId}" data-type="chart" class="chart-block"${blockWidthAttr}${alignAttr}></div>`;
    },
  );
}

/**
 * Convert fenced mermaid code blocks to MermaidBlock node HTML elements
 * before tiptap-markdown parses the content.
 *
 * Matches: ```mermaid\n...\n```
 * Outputs: <div data-mermaid-source="..." data-type="mermaid" class="mermaid-block"></div>
 *
 * The source is HTML-escaped and stored as a data attribute.
 */
export function convertMermaidToHtml(markdown: string): string {
  return markdown.replace(
    /```mermaid\n([\s\S]*?)```/g,
    (_match, source: string) => {
      // HTML-escape the source for safe attribute embedding.
      // Newlines must also be escaped — literal newlines inside HTML attributes
      // can cause parsers to split the tag at blank lines.
      const escaped = source.trimEnd()
        .replace(/&/g, "&amp;")
        .replace(/"/g, "&quot;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/\n/g, "&#10;");
      return `<div data-mermaid-source="${escaped}" data-type="mermaid" class="mermaid-block"></div>`;
    },
  );
}

// ---------------------------------------------------------------------------
// Inline fenced code block → HTML converters
// ---------------------------------------------------------------------------

/**
 * Convert fenced ```chart code blocks to Chart node HTML elements
 * before tiptap-markdown parses the content.
 *
 * Matches: ```chart\n{...json...}\n``` or ```chart {width=N align=X}\n{...json...}\n```
 * Outputs: <div data-chart-json="..." data-type="chart" class="chart-block"></div>
 *
 * The JSON content is HTML-attribute-escaped. Regular code blocks are unchanged.
 */
export function convertInlineChartsToHtml(markdown: string): string {
  return markdown.replace(
    /```chart(?:[ \t]+\{([^}]*)\})?\n([\s\S]*?)```/g,
    (_match, attrs: string | undefined, json: string) => {
      const escaped = json.trimEnd()
        .replace(/&/g, "&amp;")
        .replace(/"/g, "&quot;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
      const blockWidth = attrs?.match(/width=(\d+)/)?.[1];
      const align = attrs?.match(/align=(left|center|right)/)?.[1];
      const blockWidthAttr = blockWidth ? ` data-block-width="${blockWidth}"` : "";
      const alignAttr = align ? ` data-align="${align}"` : "";
      return `<div data-chart-json="${escaped}" data-type="chart" class="chart-block"${blockWidthAttr}${alignAttr}></div>`;
    },
  );
}

/**
 * Convert fenced ```excalidraw code blocks to Drawing node HTML elements
 * before tiptap-markdown parses the content.
 *
 * Matches: ```excalidraw\n{...json...}\n``` or ```excalidraw {width=N align=X}\n{...json...}\n```
 * Outputs: <div data-drawing-json="..." data-type="drawing" class="drawing-block"></div>
 *
 * The JSON content is HTML-attribute-escaped. Regular code blocks are unchanged.
 */
export function convertInlineDrawingsToHtml(markdown: string): string {
  return markdown.replace(
    /```excalidraw(?:[ \t]+\{([^}]*)\})?\n([\s\S]*?)```/g,
    (_match, attrs: string | undefined, json: string) => {
      const escaped = json.trimEnd()
        .replace(/&/g, "&amp;")
        .replace(/"/g, "&quot;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
      const blockWidth = attrs?.match(/width=(\d+)/)?.[1];
      const align = attrs?.match(/align=(left|center|right)/)?.[1];
      const blockWidthAttr = blockWidth ? ` data-block-width="${blockWidth}"` : "";
      const alignAttr = align ? ` data-align="${align}"` : "";
      return `<div data-drawing-json="${escaped}" data-type="drawing" class="drawing-block"${blockWidthAttr}${alignAttr}></div>`;
    },
  );
}

// ---------------------------------------------------------------------------
// Image path space encoding
// ---------------------------------------------------------------------------

/**
 * Convert data URI images to HTML `<img>` tags before markdown-it parsing.
 * markdown-it rejects bare `data:` destinations because they contain `;`, `,`
 * and other characters it doesn't accept in link destinations. HTML `<img>` tags
 * pass through unchanged (html: true) and Tiptap's Image node parses them.
 *
 * Handles both standard `![alt](data:...)` and escaped `!\[alt\](data:...)` forms
 * (some import tools write escaped brackets). Also handles inline data URIs that
 * aren't on their own line.
 */
export function convertDataUriImagesToHtml(markdown: string): string {
  return markdown.replace(
    /!\\?\[([^\]\\]*?)\\?\]\((data:[^)]+)\)/g,
    (_, alt: string, src: string) => {
      const escapedSrc = src.replace(/"/g, '&quot;');
      const altAttr = alt ? ` alt="${alt.replace(/"/g, '&quot;')}"` : '';
      return `<img src="${escapedSrc}"${altAttr}>`;
    },
  );
}

/**
 * Convert image references that carry block-level metadata into HTML so the
 * `data-block-width` / `data-align` attributes survive the markdown-it parse
 * step. Plain images (no metadata comment) are left alone — markdown-it
 * handles them natively.
 *
 * Matches: `![alt](src "optional title") <!--blockWidth:N,align:X-->`
 * Outputs: `<img src="..." alt="..." title="..." data-block-width="N" data-align="X">`
 *
 * The metadata comment is only attached to the image immediately preceding
 * it (regex enforces a single space between the `)` and `<!--`). This must
 * run AFTER `convertChartsToHtml` / `convertDrawingsToHtml` so chart/drawing
 * sidecars consume their dedicated patterns first.
 */
export function convertImagesWithMetaToHtml(markdown: string): string {
  return markdown.replace(
    // ![alt](src) optionally followed by ` "title"` then `[ \t]*<!--metadata-->`
    // — the comment must sit on the SAME line as the image, otherwise it
    // belongs to whatever block follows the blank line.
    /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)[ \t]*<!--((?:blockWidth:\d+|align:(?:left|center|right))(?:,(?:blockWidth:\d+|align:(?:left|center|right)))?)-->/g,
    (_match, alt: string, src: string, title: string | undefined, meta: string) => {
      const blockWidth = meta.match(/blockWidth:(\d+)/)?.[1];
      const align = meta.match(/align:(left|center|right)/)?.[1];
      const escAttr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
      const altAttr = alt ? ` alt="${escAttr(alt)}"` : "";
      const titleAttr = title ? ` title="${escAttr(title)}"` : "";
      const widthAttr = blockWidth ? ` data-block-width="${blockWidth}"` : "";
      const alignAttr = align ? ` data-align="${align}"` : "";
      return `<img src="${escAttr(src)}"${altAttr}${titleAttr}${widthAttr}${alignAttr}>`;
    },
  );
}

/**
 * Encode spaces in local image paths so markdown-it can parse them.
 * CommonMark doesn't allow spaces in bare link/image destinations.
 * We encode them as %20 before parsing and decode on serialization
 * so the on-disk markdown is unchanged.
 */
export function encodeImagePathSpaces(markdown: string): string {
  return markdown.replace(
    /!\[([^\]]*)\]\(([^)]+)\)/g,
    (match, alt, dest: string) => {
      if (!dest.includes(" ")) return match;
      // Angle-bracket destinations are already valid with spaces
      if (dest.startsWith("<") && dest.endsWith(">")) return match;
      // Remote URLs and data URIs — already handled by wrapDataUriImages
      if (/^https?:\/\//.test(dest) || dest.startsWith("data:")) return match;
      // Split optional title: path "title" or path 'title'
      const titleMatch = dest.match(/^(.+?)(\s+["'].*["'])$/);
      if (titleMatch) {
        const path = titleMatch[1].replace(/ /g, "%20");
        return `![${alt}](${path}${titleMatch[2]})`;
      }
      return `![${alt}](${dest.replace(/ /g, "%20")})`;
    },
  );
}

/**
 * Decode %20 back to spaces in local image paths for saving.
 */
export function decodeImagePathSpaces(markdown: string): string {
  return markdown.replace(
    /!\[([^\]]*)\]\(([^)]+)\)/g,
    (match, alt, dest: string) => {
      if (!dest.includes("%20")) return match;
      if (/^https?:\/\//.test(dest) || dest.startsWith("data:")) return match;
      return `![${alt}](${dest.replace(/%20/g, " ")})`;
    },
  );
}

// ---------------------------------------------------------------------------
// Table column metadata preprocessing
// ---------------------------------------------------------------------------

/**
 * Regex matching an HTML comment with column metadata inside a table cell.
 * Matches: ` <!-- type:number,currency:USD,summary:sum -->`
 */
const TABLE_METADATA_COMMENT_RE = /\s*<!--\s*((?:\w+:\w+)(?:,\s*\w+:\w+)*)\s*-->/g;

/**
 * Per-column metadata extracted from HTML comments in table header cells.
 */
export interface ColumnMetadata {
  colType?: string;
  colCurrency?: string;
  colAggregation?: string;
}

/**
 * Metadata for all tables in a markdown document.
 * Outer key: table occurrence index (0-based).
 * Inner key: column index (0-based).
 */
export type TableColumnMetadataMap = Map<number, Map<number, ColumnMetadata>>;

/**
 * Parse a `key:value,key:value` metadata string into a ColumnMetadata object.
 */
function parseMetadataString(raw: string): ColumnMetadata {
  const KEY_TO_ATTR: Record<string, keyof ColumnMetadata> = {
    type: "colType",
    currency: "colCurrency",
    summary: "colAggregation",
  };

  const meta: ColumnMetadata = {};
  const pairs = raw.split(",");

  for (const pair of pairs) {
    const colonIdx = pair.indexOf(":");
    if (colonIdx < 0) continue;
    const key = pair.slice(0, colonIdx).trim();
    const value = pair.slice(colonIdx + 1).trim();
    const attrName = KEY_TO_ATTR[key];
    if (attrName && value) {
      meta[attrName] = value;
    }
  }

  return meta;
}

/** The `>` markers of a line inside one or more blockquotes. */
const QUOTE_MARKERS_RE = /^(?:[ \t]*>[ \t]?)+/;

/**
 * Extract column metadata comments from GFM table header rows and strip
 * them from the markdown text.
 *
 * Scans for GFM table patterns (header row followed by `| --- | --- |`
 * separator), extracts `<!-- key:value -->` comments from each header cell,
 * and returns both the cleaned markdown and a metadata map.
 */
export function extractTableColumnMetadata(markdown: string): {
  cleaned: string;
  metadata: TableColumnMetadataMap;
} {
  const metadata: TableColumnMetadataMap = new Map();
  const lines = markdown.split("\n");
  let tableIdx = 0;

  for (let i = 0; i < lines.length - 1; i++) {
    // A table in a quote or a callout is a table node like any other, and
    // `applyTableColumnMetadata` counts it: so must this. Its rows carry the
    // quote's `>` markers, which are set aside here and put back below.
    const quote = lines[i].match(QUOTE_MARKERS_RE)?.[0] ?? "";
    const line = lines[i].slice(quote.length);
    const nextLine = lines[i + 1].replace(QUOTE_MARKERS_RE, "");

    // Check if this looks like a table header row: starts and ends with |
    // and the next line is a separator row (| --- | --- |)
    if (
      !line.trim().startsWith("|") ||
      !line.trim().endsWith("|") ||
      !nextLine.trim().startsWith("|") ||
      !/^\|[\s:]*-{3,}[\s:]*(\|[\s:]*-{3,}[\s:]*)*\|$/.test(nextLine.trim())
    ) {
      continue;
    }

    // This is a table header row. Check if any cells have metadata comments.
    if (!line.includes("<!--")) {
      tableIdx++;
      continue;
    }

    // Split header cells (remove leading/trailing |)
    const cellTexts = line
      .trim()
      .slice(1, -1)
      .split("|");

    const columnMetadata = new Map<number, ColumnMetadata>();
    const cleanedCells: string[] = [];
    let hasMetadata = false;

    for (let colIdx = 0; colIdx < cellTexts.length; colIdx++) {
      const cellText = cellTexts[colIdx];
      TABLE_METADATA_COMMENT_RE.lastIndex = 0;
      const match = TABLE_METADATA_COMMENT_RE.exec(cellText);

      if (match) {
        const meta = parseMetadataString(match[1]);
        if (Object.keys(meta).length > 0) {
          columnMetadata.set(colIdx, meta);
          hasMetadata = true;
        }
        // Strip the comment from the cell text
        cleanedCells.push(cellText.replace(TABLE_METADATA_COMMENT_RE, ""));
      } else {
        cleanedCells.push(cellText);
      }
    }

    if (hasMetadata) {
      metadata.set(tableIdx, columnMetadata);
      // Reconstruct the header line without metadata comments
      lines[i] = `${quote}|${cleanedCells.join("|")}|`;
    }

    tableIdx++;
  }

  return {
    cleaned: lines.join("\n"),
    metadata,
  };
}

/**
 * Apply extracted column metadata to TableHeader nodes in the ProseMirror
 * document. Dispatches a single transaction with `addToHistory: false`.
 */
export function applyTableColumnMetadata(
  editor: Editor,
  metadata: TableColumnMetadataMap,
): void {
  if (metadata.size === 0) return;

  editor.chain().command(({ tr, state }) => {
    tr.setMeta("addToHistory", false);
    let tableIdx = 0;
    let modified = false;

    state.doc.descendants((node, pos) => {
      if (node.type.name !== "table") return;

      const colMeta = metadata.get(tableIdx);
      tableIdx++;

      if (!colMeta) return;

      // Walk the first row to find header cells
      const firstRow = node.firstChild;
      if (!firstRow) return;

      let colIdx = 0;
      firstRow.forEach((_cell, cellOffset) => {
        const meta = colMeta.get(colIdx);
        colIdx++;
        if (!meta) return;

        // pos is the table position, +1 for inside table, +cellOffset+1 for inside row
        const cellPos = pos + 1 + cellOffset + 1;

        if (meta.colType) {
          tr.setNodeAttribute(cellPos, "colType", meta.colType);
          modified = true;
        }
        if (meta.colCurrency) {
          tr.setNodeAttribute(cellPos, "colCurrency", meta.colCurrency);
          modified = true;
        }
        if (meta.colAggregation) {
          tr.setNodeAttribute(cellPos, "colAggregation", meta.colAggregation);
          modified = true;
        }
      });
    });

    return modified;
  }).run();
}

// ---------------------------------------------------------------------------
// Table of Contents preprocessing
// ---------------------------------------------------------------------------

/**
 * Convert `<!-- toc -->` HTML comments to a `<div>` element that
 * tiptap-markdown can parse and preserve as a TOC node in ProseMirror.
 *
 * On serialization, `getMarkdownFromEditor` converts these back to the
 * comment form via `restoreTocComments`.
 */
export function convertTocToHtml(markdown: string): string {
  return markdown.replace(
    /^<!-- toc -->$/gm,
    '<div data-toc="true" class="toc-block"></div>',
  );
}

/**
 * Restore `<!-- toc -->` comments from the serialized HTML div form.
 * Called during `getMarkdownFromEditor` to produce clean markdown.
 */
export function restoreTocComments(markdown: string): string {
  return markdown.replace(
    /^<div data-toc[^>]*><\/div>$/gm,
    '<!-- toc -->',
  );
}

// ---------------------------------------------------------------------------
// Node ID preprocessing (UniqueID extension)
// ---------------------------------------------------------------------------

/**
 * Regex matching `<!-- id:uuid -->` HTML comments on their own line,
 * immediately before a block element. These persist node IDs through
 * markdown round-trips.
 *
 * The UUID format: 8-4-4-4-12 hex digits (standard crypto.randomUUID).
 */
const NODE_ID_COMMENT_RE = /^<!-- id:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}) -->$/;

/**
 * Strip `<!-- id:uuid -->` HTML comments from markdown and collect them
 * as an ordered list. The IDs are applied to top-level ProseMirror block
 * nodes in order after parsing via `applyNodeIdsToEditor`.
 *
 * The map keys are 0-based indices corresponding to the sequential
 * position of each ID comment relative to the blocks they precede.
 * ID comments must appear on the line immediately before their block.
 */
export function stripNodeIdComments(markdown: string): {
  cleaned: string;
  nodeIds: Map<number, string>;
} {
  const lines = markdown.split('\n');
  const result: string[] = [];
  // Collect IDs in order: orderedIds[i] = the UUID for the i-th block that had an ID
  const orderedIds: Array<{ id: string; blockNumber: number }> = [];

  // First pass: strip ID comments and figure out which block they precede
  let pendingId: string | null = null;
  let blockCount = 0;

  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(NODE_ID_COMMENT_RE);
    if (match) {
      pendingId = match[1];
      // Don't add to result — strip this line
      continue;
    }

    result.push(lines[i]);

    // Detect block starts in the cleaned output for numbering
    if (lines[i].trim() !== '') {
      const cleanedIdx = result.length - 1;
      const prevCleanedLine = cleanedIdx > 0 ? result[cleanedIdx - 1] : '';
      const isBlockStart = cleanedIdx === 0 || prevCleanedLine.trim() === '';

      if (isBlockStart) {
        if (pendingId) {
          orderedIds.push({ id: pendingId, blockNumber: blockCount });
          pendingId = null;
        }
        blockCount++;
      }
    }
  }

  const nodeIds = new Map<number, string>();
  for (const entry of orderedIds) {
    nodeIds.set(entry.blockNumber, entry.id);
  }

  return { cleaned: result.join('\n'), nodeIds };
}

/**
 * Apply node IDs extracted from HTML comments to top-level block nodes
 * in the ProseMirror document. Dispatches a single transaction with
 * `addToHistory: false`.
 */
export function applyNodeIdsToEditor(
  editor: Editor,
  nodeIds: Map<number, string>,
): void {
  if (nodeIds.size === 0) return;

  const { state } = editor;
  const tr = state.tr.setMeta('addToHistory', false);
  let blockIndex = 0;
  let modified = false;

  // Walk top-level children of the document (0-based index)
  state.doc.forEach((node, offset) => {
    const id = nodeIds.get(blockIndex);
    if (id && node.type.name !== 'doc' && node.type.name !== 'text') {
      tr.setNodeAttribute(offset, 'id', id);
      modified = true;
    }
    blockIndex++;
  });

  if (modified) {
    editor.view.dispatch(tr);
  }
}

/**
 * Inject `<!-- id:uuid -->` HTML comments into serialized markdown before
 * each top-level block that has a node ID. Called during `getMarkdownFromEditor`.
 */
export function injectNodeIdComments(markdown: string, editor: Editor): string {
  // Collect IDs from top-level block nodes in document order
  const blockIds: Array<{ id: string }> = [];
  editor.state.doc.forEach((node) => {
    const id: unknown = node.attrs.id;
    blockIds.push({ id: typeof id === 'string' && id ? id : '' });
  });

  // If no blocks have IDs, return unchanged
  if (blockIds.every((b) => !b.id)) return markdown;

  // Split markdown into blocks (separated by blank lines) and inject comments
  const lines = markdown.split('\n');
  const result: string[] = [];
  let blockIndex = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Detect block start: non-empty line after a blank line or at start
    if (line.trim() !== '') {
      const prevLine = i > 0 ? lines[i - 1] : '';
      const isBlockStart = i === 0 || prevLine.trim() === '';

      if (isBlockStart && blockIndex < blockIds.length) {
        const id = blockIds[blockIndex].id;
        if (id) {
          result.push(`<!-- id:${id} -->`);
        }
        blockIndex++;
      }
    }

    result.push(line);
  }

  return result.join('\n');
}

// ---------------------------------------------------------------------------
// Page break preprocessing
// ---------------------------------------------------------------------------

/**
 * Convert `<!-- pagebreak -->` HTML comments to a `<div>` element that
 * tiptap-markdown can parse and preserve as an HTML block in ProseMirror.
 *
 * On serialization, `getMarkdownFromEditor` converts these back to the
 * comment form via `restorePageBreaks`.
 */
export function convertPageBreaksToHtml(markdown: string): string {
  return markdown.replace(
    /^<!-- pagebreak -->$/gm,
    '<div data-page-break="true" style="page-break-before: always"></div>',
  );
}

/**
 * Restore `<!-- pagebreak -->` comments from the serialized HTML div form.
 * Called during `getMarkdownFromEditor` to produce clean markdown.
 */
export function restorePageBreaks(markdown: string): string {
  return markdown.replace(
    /^<div data-page-break[^>]*><\/div>$/gm,
    '<!-- pagebreak -->',
  );
}
