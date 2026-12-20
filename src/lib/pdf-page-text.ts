/**
 * The text of a PDF page as the app reads it, and searching in it.
 *
 * One reading of a page serves two things that have to agree: the PDF
 * viewer's find, and the text Knowledge hands a model (`readPdfText`), against
 * which every claim's quote is verified. A quote can only be found again in
 * the viewer if it was verified against what the viewer searches, so the join
 * lives here and both use it.
 *
 * Nothing here imports pdf.js at run time (types only) — this module is safe
 * to reach from the startup bundle.
 */
import type { TextItem, TextMarkedContent } from "pdfjs-dist/types/src/display/api";
import { fold, isIgnorable, quoteProbe, squeeze } from "@/lib/knowledge/locate-quote";

/** One page's searchable text. */
export interface PageText {
  /** 1-based. */
  pageNum: number;
  text: string;
}

/** A search match: which page, and which occurrence on that page. */
export interface PdfSearchMatch {
  pageNum: number;
  /** 0-based occurrence index within the page. */
  indexOnPage: number;
}

/** Half-open range of UTF-16 offsets into the text that was searched. */
export interface TextRange {
  start: number;
  end: number;
}

/** The part of a pdf.js page this reads (`PDFPageProxy` satisfies it). */
export interface PdfTextPage {
  getTextContent(): Promise<{ items: ReadonlyArray<TextItem | TextMarkedContent> }>;
}

/**
 * A page's text items as one string: joined with spaces (a PDF splits words
 * and lines across items with no separator of its own), whitespace collapsed.
 */
export function joinTextItems(items: ReadonlyArray<TextItem | TextMarkedContent>): string {
  return items
    .filter((item): item is TextItem => "str" in item)
    .map((item) => item.str)
    .join(" ")
    .replace(/\s+/g, " ");
}

/** The searchable text of one page. A page with no text layer gives `""`. */
export async function extractPageText(page: PdfTextPage): Promise<string> {
  const content = await page.getTextContent();
  return joinTextItems(content.items);
}

/**
 * Every occurrence of `query` in `text`, compared literally apart from case.
 * This is the find bar's matching. Occurrences may overlap.
 */
export function findExactRanges(text: string, query: string): TextRange[] {
  if (!query.trim()) return [];
  const needle = query.toLowerCase();
  const haystack = text.toLowerCase();
  const ranges: TextRange[] = [];
  let searchFrom = 0;
  while (true) {
    const idx = haystack.indexOf(needle, searchFrom);
    if (idx === -1) break;
    ranges.push({ start: idx, end: idx + needle.length });
    searchFrom = idx + 1;
  }
  return ranges;
}

/**
 * Every occurrence of `query` in `text` with whitespace ignored on both
 * sides: the two are compared with it removed (and case and typographic
 * variants folded, as `locateQuote` does for HTML), and each match is mapped
 * back to offsets in `text`.
 *
 * That is what a quote needs. The same passage reads `"exam- ple"` in a
 * page's text, has a line break where the page has two spaces, or none where
 * a line ended — and the text layer on screen spaces it differently again.
 * With whitespace out of the comparison all of them are the same string.
 * Occurrences do not overlap. A range starts and ends on a matched character,
 * never on the whitespace around it.
 */
export function findLooseRanges(text: string, query: string): TextRange[] {
  const needle = squeeze(query);
  if (needle.length === 0) return [];

  // `text` squeezed, with where each UTF-16 unit of the result starts and
  // ends in the original (a folded character can be longer than its source).
  let haystack = "";
  const starts: number[] = [];
  const ends: number[] = [];
  for (let offset = 0; offset < text.length; ) {
    const char = String.fromCodePoint(text.codePointAt(offset) ?? 0);
    const next = offset + char.length;
    if (!isIgnorable(char)) {
      const folded = fold(char);
      haystack += folded;
      for (let unit = 0; unit < folded.length; unit++) {
        starts.push(offset);
        ends.push(next);
      }
    }
    offset = next;
  }

  const ranges: TextRange[] = [];
  let searchFrom = 0;
  while (true) {
    const idx = haystack.indexOf(needle, searchFrom);
    if (idx === -1) break;
    ranges.push({ start: starts[idx], end: ends[idx + needle.length - 1] });
    searchFrom = idx + needle.length;
  }
  return ranges;
}

/**
 * One `PdfSearchMatch` per occurrence of `query`, in page order.
 * `loose` ignores whitespace differences (see `findLooseRanges`).
 */
export function findMatches(
  pageTexts: PageText[],
  query: string,
  options: { loose?: boolean } = {},
): PdfSearchMatch[] {
  if (!query.trim()) return [];
  const matches: PdfSearchMatch[] = [];
  for (const page of pageTexts) {
    const ranges = options.loose ? findLooseRanges(page.text, query) : findExactRanges(page.text, query);
    for (let indexOnPage = 0; indexOnPage < ranges.length; indexOnPage++) {
      matches.push({ pageNum: page.pageNum, indexOnPage });
    }
  }
  return matches;
}

/** How many opening words the last, shortest probe keeps. */
export const QUOTE_FALLBACK_WORDS = 6;

/**
 * Shortest shortened probe worth searching for, in characters that count
 * (whitespace excluded). Below this a few common words would land anywhere.
 * The quote itself is searched for whatever its length.
 */
export const QUOTE_FALLBACK_MIN_CHARS = 12;

/**
 * What to search a PDF for to find `quote`, most specific first:
 *
 * 1. the whole quote — marks the whole passage;
 * 2. its first line — a quote that runs over a page break reads, in the text
 *    it was verified against, as two parts with a blank line between, and
 *    each page is searched on its own;
 * 3. `quoteProbe(quote)` — its opening, cut at a word boundary;
 * 4. its first `QUOTE_FALLBACK_WORDS` words.
 *
 * Shortened probes that say the same thing as an earlier one, or too little
 * to be told apart from the rest of the document, are left out.
 */
export function quoteCandidates(quote: string): string[] {
  const full = quote.trim();
  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string, minChars: number) => {
    const key = squeeze(candidate);
    if (key.length < minChars || seen.has(key)) return;
    seen.add(key);
    candidates.push(candidate);
  };
  add(full, 1);
  add(full.split(/[\r\n]/, 1)[0].trim(), QUOTE_FALLBACK_MIN_CHARS);
  add(quoteProbe(full), QUOTE_FALLBACK_MIN_CHARS);
  add(full.split(/\s+/).slice(0, QUOTE_FALLBACK_WORDS).join(" "), QUOTE_FALLBACK_MIN_CHARS);
  return candidates;
}

/** Where a quote was found: the page, and the probe that found it there. */
export interface PdfQuoteLocation {
  pageNum: number;
  /** Search for this with `loose` matching; its first occurrence on the page is the passage. */
  probe: string;
}

/**
 * Find `quote` in a document's page texts. The first page holding the most
 * specific probe wins — first occurrence, as in the backend's verifier.
 * `null` when not even the shortest probe is there.
 */
export function locateQuoteInPages(pageTexts: PageText[], quote: string): PdfQuoteLocation | null {
  const candidates = quoteCandidates(quote);
  if (candidates.length === 0) return null;
  const squeezedPages = pageTexts.map((page) => ({ pageNum: page.pageNum, text: squeeze(page.text) }));
  for (const probe of candidates) {
    const needle = squeeze(probe);
    for (const page of squeezedPages) {
      if (page.text.includes(needle)) return { pageNum: page.pageNum, probe };
    }
  }
  return null;
}
