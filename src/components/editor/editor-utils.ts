import type { Editor as TiptapEditor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import type { MutableRefObject } from "react";
import type { ContentWidth } from "@/stores/settings-store";
import { fold, isIgnorable } from "@/lib/knowledge/locate-quote";

// 1 CSS px = 1/96 inch, 1 inch = 2.54 cm
export const PX_PER_CM = 96 / 2.54;

// Full page widths at 96 CSS DPI (1 CSS px = 1/96 inch)
// ProseMirror padding acts as page margins
export const CONTENT_WIDTHS: Record<ContentWidth, number | undefined> = {
  full: undefined,
  auto: 720,
  a4: 794,
  a5: 559,
  letter: 816,
};

// Full page heights at 96 CSS DPI (1 CSS px = 1/96 inch)
export const CONTENT_HEIGHTS: Record<string, number> = {
  a4: 1123,
  a5: 794,
  letter: 1056,
};

/**
 * Strip common markdown inline formatting markers from text.
 * Converts raw markdown like `Buy **groceries** and \`code\`` into
 * plain text like `Buy groceries and code` to match ProseMirror's textContent.
 */
export function stripMarkdownInline(text: string): string {
  return text
    .replace(/\*\*(.+?)\*\*/g, '$1')   // **bold**
    .replace(/__(.+?)__/g, '$1')         // __bold__
    .replace(/\*(.+?)\*/g, '$1')         // *italic*
    .replace(/_(.+?)_/g, '$1')           // _italic_
    .replace(/~~(.+?)~~/g, '$1')         // ~~strikethrough~~
    .replace(/`(.+?)`/g, '$1')           // `code`
    .replace(/\[(.+?)\]\(.+?\)/g, '$1'); // [link](url)
}

/** The document's text, and where each of its characters is. */
interface DocText {
  text: string;
  /** `posMap[i]` = ProseMirror position of the i-th character of `text`. */
  posMap: number[];
}

/**
 * Builds the full text and position map in a SINGLE PASS through the document
 * tree, so they're always in sync. This correctly handles non-text leaf nodes
 * (e.g. hardBreak → "\n") that contribute to textContent but aren't text nodes.
 * Nothing is put between blocks: the last word of one paragraph runs straight
 * into the first word of the next.
 */
function collectDocText(doc: PMNode): DocText {
  let text = '';
  const posMap: number[] = [];

  doc.descendants((node, pos) => {
    if (node.isText && node.text) {
      for (let i = 0; i < node.text.length; i++) {
        posMap.push(pos + i);
        text += node.text[i];
      }
    } else if (node.isLeaf && !node.isText) {
      // Non-text leaves (hardBreak, image, etc.) may contribute to textContent
      const leafText = node.type.spec.leafText?.(node) ?? '';
      for (let i = 0; i < leafText.length; i++) {
        posMap.push(pos);
        text += leafText[i];
      }
    }
  });

  return { text, posMap };
}

/** A passage of the document: `from` is its first character, `to` is just after its last. */
export interface DocTextRange {
  from: number;
  to: number;
}

// --- Tolerant matching -------------------------------------------------------
//
// The exact search below finds text as the document shows it. A passage can
// also arrive as a slice of the RAW Markdown file: a Knowledge claim's quote
// is one, and the backend accepts it with whitespace collapsed, so it may run
// across a paragraph break, list items or a heading and its body, and it
// carries the file's syntax (`- `, `## `, `**`, `\*`, a hard-wrapped line, a
// doubled space). None of that is in the document's text, where blocks are
// not even separated. So when the exact search finds nothing, both sides are
// compared with whitespace and Markdown's marker characters removed, and the
// match is mapped back to document positions.

/**
 * Shortest passage (counted as it is compared, without whitespace) the
 * tolerant search looks for. With whitespace gone a short needle matches by
 * accident, inside a word or across two; a dozen characters do not. The same
 * floor as the backend sets for a quote.
 */
const TOLERANT_MIN_CHARS = 12;

/**
 * Marker characters dropped from BOTH sides of the tolerant comparison:
 * emphasis, code, strikethrough, sub- and superscript, table bars, the angle
 * brackets of an autolink and the backslash of an escape. Dropping them from
 * the document's text as well means a literal one there (`snake_case`,
 * `2 * 3`) costs nothing, and a quote that begins or ends inside a pair
 * (`bold** and more`) still matches.
 */
const TOLERANT_DROPPED = new Set(['*', '_', '~', '`', '^', '|', '<', '>', '\\']);

/**
 * A line with no text of its own: a rule, a setext underline, a table's
 * delimiter row, or the fence of a code block (its language is not text).
 */
const RULE_LINE = /^(?:[\s|:=*_-]*[-=*_]{3,}[\s|:=*_-]*|\s*(?:`{3,}|~{3,})[^`]*)$/;

/** The character entities a note is likely to hold. */
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: ' ' };

/** One line of raw Markdown without what marks its block. */
function stripBlockMarkers(line: string): string {
  return line
    .replace(/^\s*(?:>\s?)+/, '')               // > blockquote, nested or not
    .replace(/^\s*#{1,6}\s+/, '')                // ## heading
    .replace(/^\s*(?:[-*+]|\d{1,3}[.)])\s+/, '') // - bullet, 1. number
    .replace(/^\[[ xX]\]\s+/, '')                // [ ] task box, after its bullet
    .replace(/\s+#+\s*$/, '');                   // closing hashes of a heading
}

/** Raw Markdown as the document shows it, as far as a line-by-line reading can tell. */
function stripMarkdownSyntax(raw: string): string[] {
  return raw
    .replace(/<!--[\s\S]*?-->/g, '')                                  // comments (block-size notes)
    .replace(/!\[[^\]]*\]\((?:[^()]|\([^()]*\))*\)/g, '')              // ![image](src)
    .replace(/\[([^\]]*)\]\((?:[^()]|\([^()]*\))*\)/g, '$1')           // [link](url)
    .replace(/\]\((?:[^()]|\([^()]*\))*\)/g, '')                      // …link](url), cut at its start
    .replace(/<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^<>\n]*)?\/?>/g, '')       // inline HTML tags
    .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_, name: string) => ENTITIES[name] ?? '')
    .split(/\r?\n/)
    .filter((line) => !RULE_LINE.test(line))
    .map(stripBlockMarkers);
}

/**
 * `text` as the tolerant search compares it: whitespace, invisible characters
 * and marker characters dropped, the rest folded (case, typographic quotes
 * and dashes). `onChar` is told, for every UTF-16 unit that is kept, which
 * unit of `text` it came from.
 */
function squeezeLoose(text: string, onChar?: (sourceIndex: number) => void): string {
  let out = '';
  for (let i = 0; i < text.length; ) {
    const char = String.fromCodePoint(text.codePointAt(i) ?? 0);
    if (!isIgnorable(char) && !TOLERANT_DROPPED.has(char)) {
      // Folding can lengthen a character (İ → i̇): one entry per unit kept,
      // because that is what `indexOf` counts in.
      const folded = fold(char);
      out += folded;
      if (onChar) for (let unit = 0; unit < folded.length; unit++) onChar(i);
    }
    i += char.length;
  }
  return out;
}

/** The first sentence of `line`, or the whole line when it has only one. */
function firstSentence(line: string): string {
  const end = line.search(/[.!?…](?=\s)/);
  return end === -1 ? line : line.slice(0, end + 1);
}

/**
 * Find a passage given as raw Markdown, comparing without whitespace and
 * syntax. Failing that, find where it begins: its first line, that line's
 * first sentence, then its later lines, so the reader lands at or next to
 * the passage rather than at the top of the document.
 */
function findTolerantRange(docText: DocText, rawNeedle: string, nth: number): DocTextRange | null {
  const lines = stripMarkdownSyntax(rawNeedle);
  const needle = squeezeLoose(lines.join('\n'));
  if (needle.length < TOLERANT_MIN_CHARS) return null;

  // The squeezed document, with the index in `docText.text` of each unit.
  const sources: number[] = [];
  const haystack = squeezeLoose(docText.text, (sourceIndex) => sources.push(sourceIndex));

  const rangeAt = (at: number, length: number): DocTextRange | null => {
    const from = docText.posMap[sources[at]];
    const last = docText.posMap[sources[at + length - 1]];
    return from === undefined || last === undefined ? null : { from, to: last + 1 };
  };

  // The whole passage, at the occurrence asked for.
  let at = -1;
  for (let found = 0; found <= nth; found++) {
    at = haystack.indexOf(needle, at + 1);
    if (at === -1) break;
  }
  if (at !== -1) return rangeAt(at, needle.length);
  // A later occurrence that is not there has no "near": only the first has.
  if (nth > 0) return null;

  // Something in the passage is not text here (a picture, a table, markup
  // this does not know). Where it begins is still worth going to.
  const firstLine = lines.find((line) => line.trim().length > 0) ?? '';
  const openings = [firstLine, firstSentence(firstLine), ...lines.filter((line) => line !== firstLine)];
  for (const opening of openings) {
    const probe = squeezeLoose(opening);
    if (probe.length < TOLERANT_MIN_CHARS) continue;
    const start = haystack.indexOf(probe);
    if (start !== -1) return rangeAt(start, probe.length);
  }
  return null;
}

/**
 * Find `searchText` in the document: where it starts and where it ends.
 *
 * The text as the document shows it is looked for first, exactly (without
 * regard to case), then with inline Markdown formatting stripped. An
 * occurrence index may ride behind a NUL ("searchText\0N").
 *
 * When that finds nothing, the passage is looked for as raw Markdown, without
 * regard to whitespace or syntax (see "Tolerant matching" above), and failing
 * that by how it begins. A range found that way covers the passage in the
 * document, or only its opening.
 */
export function findTextRangeInDoc(
  doc: PMNode,
  searchText: string,
): DocTextRange | null {
  const docText = collectDocText(doc);
  const { text: fullText, posMap } = docText;

  // Parse occurrence index if encoded as "searchText\0N"
  let rawNeedle: string;
  let nth = 0;
  const nullIdx = searchText.indexOf('\0');
  if (nullIdx !== -1) {
    rawNeedle = searchText.slice(0, nullIdx);
    nth = parseInt(searchText.slice(nullIdx + 1), 10) || 0;
  } else {
    rawNeedle = searchText;
  }
  const needle = rawNeedle.toLowerCase();

  const lowerText = fullText.toLowerCase();
  let strippedNeedle: string | null = null;

  // Find the Nth occurrence
  let found = 0;
  let startFrom = 0;
  while (startFrom < lowerText.length) {
    let textOffset = lowerText.indexOf(needle, startFrom);
    let matched = needle;
    // Fallback: try stripped markdown
    if (textOffset === -1 && !strippedNeedle) {
      strippedNeedle = stripMarkdownInline(needle);
      if (strippedNeedle !== needle) {
        textOffset = lowerText.indexOf(strippedNeedle, startFrom);
        matched = strippedNeedle;
      }
    }
    if (textOffset === -1) break;

    if (found === nth) {
      const from = posMap[textOffset];
      if (from === undefined) return null;
      const last = posMap[textOffset + matched.length - 1];
      return { from, to: last === undefined ? from : last + 1 };
    }
    found++;
    startFrom = textOffset + 1;
  }

  return findTolerantRange(docText, rawNeedle, nth);
}

/**
 * Find the ProseMirror position of `searchText` in the document: the start of
 * what {@link findTextRangeInDoc} finds.
 */
export function findTextPositionInDoc(
  doc: PMNode,
  searchText: string,
): number | null {
  return findTextRangeInDoc(doc, searchText)?.from ?? null;
}

/**
 * Scroll a ProseMirror position to the vertical center of the scroll container
 * and place the cursor there.
 *
 * Uses the simplest reliable approach:
 * 1. Get the DOM element at the position via view.domAtPos
 * 2. Call scrollIntoView({ block: "center" }) — lets the browser handle the math
 * 3. Set the ProseMirror selection (element is already in view, no auto-scroll)
 */
export function scrollPosToCenter(editor: TiptapEditor, pos: number, _scrollContainer: HTMLElement, programmaticScrollRef?: MutableRefObject<boolean>) {
  // Guard: prevent ResizeObserver and scroll-save from interfering
  if (programmaticScrollRef) programmaticScrollRef.current = true;

  try {
    // 1. Find the DOM element at this position
    const domInfo = editor.view.domAtPos(pos);
    const el: Element | null = domInfo.node instanceof Element
      ? domInfo.node
      : domInfo.node.parentElement;

    // 2. Scroll into view — browser handles all the container math
    if (el) {
      el.scrollIntoView({ block: "center", behavior: "instant" });
    }
  } catch {
    // Position not in DOM
  }

  // 3. Set cursor AFTER scroll — element is visible, browser won't fight us
  try {
    const tr = editor.view.state.tr.setSelection(
      TextSelection.create(editor.view.state.doc, pos)
    );
    editor.view.dispatch(tr);
  } catch {
    // Invalid position
  }

  // Clear guard after scroll settles
  if (programmaticScrollRef) {
    setTimeout(() => { programmaticScrollRef.current = false; }, 500);
  }
}

/**
 * Find text in the ProseMirror document, move the cursor there, and scroll to center it.
 *
 * The text may be a passage of the raw Markdown file (a Knowledge quote): see
 * `findTextRangeInDoc`. The cursor is put at the start of what was found and
 * the passage is NOT selected, although its end is known: every jump comes
 * through here (search results, comments, tasks, goals), and with a selection
 * the next key pressed would replace the text that was jumped to.
 */
export function scrollToTextInEditor(editor: TiptapEditor, searchText: string, scrollContainer?: HTMLElement | null, programmaticScrollRef?: MutableRefObject<boolean>) {
  const pos = findTextPositionInDoc(editor.state.doc, searchText);
  if (pos !== null && scrollContainer) {
    scrollPosToCenter(editor, pos, scrollContainer, programmaticScrollRef);
  }
}

/**
 * Find the ProseMirror position of the Nth occurrence (0-based) of `#tag` in the document.
 * Walks all text nodes and searches for the tag pattern.
 */
export function findNthTagInDoc(doc: { descendants: (fn: (node: { isText: boolean; text?: string }, pos: number) => boolean | void) => void }, tag: string, occurrence: number): number | null {
  const needle = `#${tag}`;
  // Characters that can follow a tag name (i.e., the tag ends here)
  const tagTerminators = new Set([' ', '\t', '\n', ',', '.', ';', ':', '!', '?', ')', ']', '}', '"', "'", '`']);
  let found = 0;
  let result: number | null = null;
  doc.descendants((node, pos) => {
    if (result !== null) return false;
    if (!node.isText || !node.text) return;
    let searchFrom = 0;
    while (searchFrom < node.text.length) {
      const idx = node.text.indexOf(needle, searchFrom);
      if (idx === -1) break;
      // Verify the character after the tag name is a terminator or end-of-text
      const afterIdx = idx + needle.length;
      const isEnd = afterIdx >= node.text.length || tagTerminators.has(node.text[afterIdx]) || !/[a-zA-Z0-9_-]/.test(node.text[afterIdx]);
      if (isEnd) {
        if (found === occurrence) {
          result = pos + idx;
          return false;
        }
        found++;
      }
      searchFrom = idx + 1;
    }
  });
  return result;
}
