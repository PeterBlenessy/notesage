/**
 * Find a quote in a rendered document and point at it.
 *
 * A claim's quote was verified against the text the backend EXTRACTED from
 * the file. What is on screen is that file rendered: the same words, cut into
 * text nodes by every link and emphasis, with whitespace the extraction
 * collapsed or invented at block boundaries. So the search ignores whitespace
 * altogether — both sides are compared with it removed — and maps the match
 * back to real nodes. For a passage of a dozen characters or more that cannot
 * match the wrong place by accident, and it finds a quote that runs across a
 * link or from one paragraph into the next.
 */

const SKIPPED = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"]);

/** Typographic variants the extraction may have kept and the DOM normalised,
 *  or the reverse. Mapped one to one so offsets do not move. */
const FOLD: Record<string, string> = {
  "‘": "'",
  "’": "'",
  "“": '"',
  "”": '"',
  "–": "-",
  "—": "-",
  "−": "-",
};

export function fold(char: string): string {
  return FOLD[char] ?? char.toLowerCase();
}

/** Characters dropped from both sides: whitespace and the invisible ones. */
export function isIgnorable(char: string): boolean {
  return /\s/.test(char) || char === "​" || char === "‌" || char === "‍" || char === "﻿" || char === "­";
}

/** `text` as the search compares it: ignorable characters dropped, the rest folded. */
export function squeeze(text: string): string {
  let out = "";
  for (const char of text) if (!isIgnorable(char)) out += fold(char);
  return out;
}

interface Position {
  node: Text;
  /** UTF-16 offset within the node. */
  offset: number;
}

/**
 * The range covering `quote` inside `container`, or `null` when it is not
 * there. The first occurrence wins, as it does in the backend's verifier.
 */
export function locateQuote(container: Node, quote: string): Range | null {
  const needle = squeeze(quote);
  if (needle.length === 0) return null;

  const document = container.ownerDocument ?? (container as Document);
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => {
      for (let parent = node.parentElement; parent && parent !== container; parent = parent.parentElement) {
        if (SKIPPED.has(parent.tagName)) return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  // One squeezed string for the whole document, with where each of its
  // characters starts and ends in the real nodes.
  let haystack = "";
  const starts: Position[] = [];
  const ends: Position[] = [];
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const data = node.data;
    for (let offset = 0; offset < data.length; ) {
      const codePoint = data.codePointAt(offset) ?? 0;
      const char = String.fromCodePoint(codePoint);
      const next = offset + char.length;
      if (!isIgnorable(char)) {
        // One position per UTF-16 unit of what is appended, because that is
        // what `indexOf` counts in: a character outside the basic plane is two
        // units, and `toLowerCase` can lengthen one (İ → i̇).
        const folded = fold(char);
        haystack += folded;
        for (let unit = 0; unit < folded.length; unit++) {
          starts.push({ node, offset });
          ends.push({ node, offset: next });
        }
      }
      offset = next;
    }
  }

  const at = haystack.indexOf(needle);
  if (at === -1) return null;
  const start = starts[at];
  const end = ends[at + needle.length - 1];
  const range = document.createRange();
  range.setStart(start.node, start.offset);
  range.setEnd(end.node, end.offset);
  return range;
}

/** Name of the CSS custom highlight the quote is painted with. */
export const QUOTE_HIGHLIGHT = "knowledge-quote";
/** Fallback class for engines without the CSS Custom Highlight API. */
export const QUOTE_FALLBACK_CLASS = "knowledge-quote-block";

interface HighlightRegistry {
  set(name: string, highlight: unknown): void;
  delete(name: string): void;
}

function highlightRegistry(): { registry: HighlightRegistry; create: (range: Range) => unknown } | null {
  const css = (globalThis as { CSS?: { highlights?: HighlightRegistry } }).CSS;
  const Highlight = (globalThis as { Highlight?: new (range: Range) => unknown }).Highlight;
  if (!css?.highlights || !Highlight) return null;
  return { registry: css.highlights, create: (range) => new Highlight(range) };
}

/**
 * Scroll `range` into view inside `scroller` and mark it. Returns a function
 * that removes the mark.
 *
 * Painted with the CSS Custom Highlight API so the document's own nodes are
 * left alone — the find bar wraps and unwraps `<mark>` elements in the same
 * tree, and two things rewriting it would undo each other.
 */
export function revealQuote(range: Range, scroller: HTMLElement | null): () => void {
  const anchor =
    range.startContainer.nodeType === Node.ELEMENT_NODE
      ? (range.startContainer as Element)
      : range.startContainer.parentElement;

  const rect = typeof range.getBoundingClientRect === "function" ? range.getBoundingClientRect() : null;
  if (scroller && rect && (rect.height > 0 || rect.width > 0)) {
    const frame = scroller.getBoundingClientRect();
    // A third of the way down: room above to see what led up to the passage.
    scroller.scrollTo({ top: scroller.scrollTop + rect.top - frame.top - scroller.clientHeight / 3 });
  } else {
    anchor?.scrollIntoView?.({ block: "center" });
  }

  const highlights = highlightRegistry();
  if (highlights) {
    highlights.registry.set(QUOTE_HIGHLIGHT, highlights.create(range));
    return () => highlights.registry.delete(QUOTE_HIGHLIGHT);
  }
  anchor?.classList.add(QUOTE_FALLBACK_CLASS);
  return () => anchor?.classList.remove(QUOTE_FALLBACK_CLASS);
}

/** Longest opening of a quote an exact-match find is likely to hit. */
export const QUOTE_PROBE_CHARS = 60;

/**
 * The opening words of a quote, for viewers whose only way in is a literal
 * text search (a sandboxed frame). Cut at a word boundary, and at the first
 * line break — a search never matches across one.
 */
export function quoteProbe(quote: string): string {
  const line = quote.trim().split(/[\r\n]/, 1)[0].trim();
  if (line.length <= QUOTE_PROBE_CHARS) return line;
  const cut = line.slice(0, QUOTE_PROBE_CHARS);
  const space = cut.lastIndexOf(" ");
  return (space > 20 ? cut.slice(0, space) : cut).trim();
}

/**
 * A passage to open a document at, with the page it is on when that is known.
 *
 * It travels as the open document's `scrollToText`, which is a string: the
 * page rides behind a NUL, as an occurrence index does for a tag ("text\0N").
 * The "p" keeps the two apart. A viewer that finds the quote does not need
 * the page; one that cannot (a scan has no text to find it in) goes to it.
 */
export function quoteHint(quote: string, page?: number | null): string {
  return page && Number.isInteger(page) && page > 0 ? `${quote}\0p${page}` : quote;
}

/** The quote and the page (1-based, or null) of a `quoteHint`. */
export function parseQuoteHint(hint: string): { quote: string; page: number | null } {
  const [quote, extra = ""] = hint.split("\0", 2);
  const page = /^p[1-9]\d{0,6}$/.test(extra) ? Number(extra.slice(1)) : null;
  return { quote, page };
}
