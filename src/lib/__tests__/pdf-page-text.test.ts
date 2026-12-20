/**
 * The page text the PDF viewer searches and Knowledge verifies quotes
 * against, and finding a quote in it whatever the whitespace did.
 */
import { describe, expect, it } from "vitest";
import {
  extractPageText,
  findExactRanges,
  findLooseRanges,
  findMatches,
  joinTextItems,
  locateQuoteInPages,
  quoteCandidates,
  QUOTE_FALLBACK_WORDS,
  type PageText,
} from "../pdf-page-text";
import { QUOTE_PROBE_CHARS } from "../knowledge/locate-quote";

type Items = Parameters<typeof joinTextItems>[0];

/** Text items as pdf.js hands them over: only `str` matters here. */
function items(...strs: Array<string | null>): Items {
  return strs.map((str) =>
    str === null ? { type: "beginMarkedContent", id: "mc0" } : { str, hasEOL: false },
  ) as unknown as Items;
}

function cut(text: string, range: { start: number; end: number }): string {
  return text.slice(range.start, range.end);
}

describe("joinTextItems", () => {
  it("joins items with single spaces and collapses whitespace runs", () => {
    expect(joinTextItems(items("Solar  panels", "", "in\twinter", " ", "produce less."))).toBe(
      "Solar panels in winter produce less.",
    );
  });

  it("skips marked-content markers, which carry no text", () => {
    expect(joinTextItems(items(null, "One", null, "two"))).toBe("One two");
  });

  it("is empty for a page without text", () => {
    expect(joinTextItems([])).toBe("");
  });
});

describe("extractPageText", () => {
  it("reads a page through its text content", async () => {
    const page = { getTextContent: async () => ({ items: items("Hel", "lo", "world") }) };
    expect(await extractPageText(page)).toBe("Hel lo world");
  });
});

describe("findExactRanges — the find bar's matching", () => {
  it("finds every occurrence, case-insensitively", () => {
    const text = "Rate up. The rate fell. RATE";
    expect(findExactRanges(text, "rate").map((r) => cut(text, r))).toEqual(["Rate", "rate", "RATE"]);
  });

  it("counts overlapping occurrences, as it always has", () => {
    expect(findExactRanges("aaa", "aa")).toEqual([
      { start: 0, end: 2 },
      { start: 1, end: 3 },
    ]);
  });

  it("does not look past a whitespace difference", () => {
    expect(findExactRanges("policy  rate", "policy rate")).toEqual([]);
  });

  it("finds nothing for a blank query", () => {
    expect(findExactRanges("anything", "  ")).toEqual([]);
  });
});

describe("findLooseRanges — whitespace-tolerant matching", () => {
  it("matches a quote with single spaces against text with runs of them", () => {
    const text = "The  policy   rate was left unchanged.";
    const [range] = findLooseRanges(text, "policy rate was left");
    expect(cut(text, range)).toBe("policy   rate was left");
  });

  it("matches a quote with line breaks where the text has spaces", () => {
    const text = "Production fell by half in December and to nothing under snow.";
    const [range] = findLooseRanges(text, "fell by half\nin December\r\nand to nothing");
    expect(cut(text, range)).toBe("fell by half in December and to nothing");
  });

  it("matches where the text has NO space at a line end", () => {
    // Two text items of one line run together in the text layer.
    const text = "in the northproduction fell";
    const [range] = findLooseRanges(text, "the north production fell");
    expect(cut(text, range)).toBe("the northproduction fell");
  });

  it("matches a word the page text split in two", () => {
    const text = "an exam- ple of hyphen ation";
    expect(cut(text, findLooseRanges(text, "exam-ple of hyphenation")[0])).toBe("exam- ple of hyphen ation");
  });

  it("stays case-insensitive", () => {
    const text = "RIKSBANKEN lämnar Räntan";
    expect(cut(text, findLooseRanges(text, "riksbanken LÄMNAR räntan")[0])).toBe(text);
  });

  it("folds typographic quotes and dashes, as the HTML lookup does", () => {
    const text = "It’s “fine” — really";
    expect(cut(text, findLooseRanges(text, "it's \"fine\" - really")[0])).toBe(text);
  });

  it("starts and ends the range on matched characters, not the whitespace around them", () => {
    const text = "  alpha   beta  ";
    expect(findLooseRanges(text, " alpha beta ")).toEqual([{ start: 2, end: 14 }]);
  });

  it("returns every non-overlapping occurrence, in order", () => {
    const text = "net zero, net  zero, netzero";
    expect(findLooseRanges(text, "net zero").map((r) => cut(text, r))).toEqual([
      "net zero",
      "net  zero",
      "netzero",
    ]);
    expect(findLooseRanges("aaa", "a a")).toEqual([{ start: 0, end: 2 }]);
  });

  it("maps offsets correctly past characters outside the basic plane", () => {
    const text = "😀 rate cut";
    expect(cut(text, findLooseRanges(text, "rate cut")[0])).toBe("rate cut");
    expect(cut(text, findLooseRanges(text, "😀rate")[0])).toBe("😀 rate");
  });

  it("finds nothing for a query that is only whitespace, or not there", () => {
    expect(findLooseRanges("some text", " \n ")).toEqual([]);
    expect(findLooseRanges("some text", "other text")).toEqual([]);
  });
});

describe("findMatches", () => {
  const pages: PageText[] = [
    { pageNum: 1, text: "The rate. The  rate again." },
    { pageNum: 2, text: "No match here." },
    { pageNum: 3, text: "the rate" },
  ];

  it("lists literal occurrences per page, in order", () => {
    expect(findMatches(pages, "the rate")).toEqual([
      { pageNum: 1, indexOnPage: 0 },
      { pageNum: 3, indexOnPage: 0 },
    ]);
  });

  it("lists whitespace-tolerant occurrences when asked to", () => {
    expect(findMatches(pages, "the rate", { loose: true })).toEqual([
      { pageNum: 1, indexOnPage: 0 },
      { pageNum: 1, indexOnPage: 1 },
      { pageNum: 3, indexOnPage: 0 },
    ]);
  });

  it("has no matches for a blank query", () => {
    expect(findMatches(pages, " ")).toEqual([]);
    expect(findMatches(pages, " ", { loose: true })).toEqual([]);
  });
});

describe("quoteCandidates", () => {
  it("is just the quote when it is short", () => {
    expect(quoteCandidates("  Spring brought it back.  ")).toEqual(["Spring brought it back."]);
  });

  it("goes from the whole quote to its opening to its first words", () => {
    const quote =
      "In the north, production fell by half in December and to nothing at all under snow, the report says.";
    const candidates = quoteCandidates(quote);
    expect(candidates[0]).toBe(quote);
    expect(candidates[1].length).toBeLessThanOrEqual(QUOTE_PROBE_CHARS);
    expect(quote.startsWith(candidates[1])).toBe(true);
    expect(candidates[2]).toBe(quote.split(" ").slice(0, QUOTE_FALLBACK_WORDS).join(" "));
    expect(candidates).toHaveLength(3);
  });

  it("offers the first line of a quote that has a break in it — the part on the first page", () => {
    const first = "the last sentence on one page of the document, which is a fairly long one";
    const candidates = quoteCandidates(`${first}\n\nand its end on the next`);
    expect(candidates[1]).toBe(first);
  });

  it("leaves out shortened probes too short to be told apart", () => {
    // Six words, nine letters: would match anywhere.
    const quote = "It is to be a or not, said the author of the well-known and much longer sentence here.";
    const candidates = quoteCandidates(quote);
    expect(candidates).not.toContain("It is to be a or");
    expect(candidates[0]).toBe(quote);
  });

  it("has nothing to offer for an empty quote", () => {
    expect(quoteCandidates(" \n ")).toEqual([]);
  });
});

describe("locateQuoteInPages", () => {
  const pages: PageText[] = [
    { pageNum: 1, text: "Panels in winter Most of the year the array covers the house." },
    { pageNum: 2, text: "In the north, production fell by half in December — and to nothing at all under" },
    { pageNum: 3, text: "snow. Spring brought it back. production fell by half in December" },
  ];

  it("finds the page holding the whole quote, first occurrence first", () => {
    expect(locateQuoteInPages(pages, "production fell by half\nin December")).toEqual({
      pageNum: 2,
      probe: "production fell by half\nin December",
    });
  });

  it("falls back to the opening of a quote that runs over a page break", () => {
    const quote = "production fell by half in December — and to nothing at all under\n\nsnow. Spring brought it back.";
    const found = locateQuoteInPages(pages, quote);
    expect(found?.pageNum).toBe(2);
    expect(found?.probe).toBe("production fell by half in December — and to nothing at all under");
  });

  it("falls back to the first words when the rest of the quote is no longer there", () => {
    const quote =
      "Most of the year the array covers the house, a sentence that has since been rewritten into something else entirely.";
    const found = locateQuoteInPages(pages, quote);
    expect(found).toEqual({ pageNum: 1, probe: "Most of the year the array" });
  });

  it("gives up when not even the first words are there", () => {
    expect(locateQuoteInPages(pages, "a sentence the document does not contain any more")).toBeNull();
    expect(locateQuoteInPages(pages, "")).toBeNull();
    expect(locateQuoteInPages([], "anything at all")).toBeNull();
  });
});
