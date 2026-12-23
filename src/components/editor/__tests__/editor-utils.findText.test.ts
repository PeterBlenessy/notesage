// @vitest-environment jsdom

import { describe, it, expect } from "vitest";
import { getSchema } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { parseMarkdownToProseMirrorJson } from "@/workers/markdown-parse.core";
import { workerExtensions } from "@/workers/worker-extensions";
import { findTextPositionInDoc, findTextRangeInDoc } from "@/components/editor/editor-utils";

// Going to a passage in a note or a transcript. The passage may be given as
// the document shows it (search results, comments, tasks, goals), or as a
// slice of the RAW Markdown file: a Knowledge claim's quote is one, accepted
// by the backend with whitespace collapsed, so it can cross blocks and it
// carries the file's syntax. These run on real documents, parsed from
// Markdown the way the app parses a file, in the editor's own schema.

const schema = getSchema(workerExtensions);

function docOf(markdown: string): PMNode {
  return schema.nodeFromJSON(parseMarkdownToProseMirrorJson(markdown).doc);
}

/** Text without whitespace, for saying what a range covers. */
const squeezed = (text: string) => text.replace(/\s+/g, "");

/** What the range covers in the document, blocks run together. */
function covered(doc: PMNode, range: { from: number; to: number } | null): string {
  if (!range) throw new Error("the passage was not found");
  return squeezed(doc.textBetween(range.from, range.to, " ", " "));
}

/** A quote the way the backend stores it: cut out of the raw file, verbatim. */
function slice(raw: string, from: string, to: string): string {
  const start = raw.indexOf(from);
  const end = raw.indexOf(to, start) + to.length;
  if (start === -1 || end < to.length) throw new Error(`not in the file: ${from} … ${to}`);
  return raw.slice(start, end);
}

const NOTE = [
  "# Heat pumps in old houses",
  "",
  "An opening paragraph with nothing to find in it, long enough to push the rest down the page.",
  "",
  "## What the survey found",
  "",
  "The survey covered forty houses built before 1950. Most kept their radiators.",
  "",
  "Running costs fell by a third in the first winter. The owners had expected less.",
  "",
  "- Insulate the attic before anything else",
  "- Replace the oldest radiators with larger ones",
  "- Keep the flow temperature below 45 degrees",
  "",
  "1. Measure the heat loss room by room",
  "2. Size the pump for the coldest week",
  "",
  "- [ ] Book the installer for September",
  "- [x] Ask the neighbours about noise",
  "",
  "> The pump was quieter than the old boiler,",
  "> said one owner after the first month.",
  "",
  "A hard-wrapped paragraph where the sentence about defrost cycles",
  "continues on the next line of the file without a break in the text.",
  "",
  "The supplier wrote that  doubled spaces are common in pasted text.",
  "",
  "The price was 5\\* rated and the file\\_name was kept, said the report.",
  "",
  "The result was **far better** than the *old* estimate and `COP` rose to 3.4 overall.",
  "",
  "Details are in [the full report](https://example.org/report_(final).pdf) from the agency.",
  "",
  "The last paragraph mentions snake_case names and 2 * 3 = 6 for good measure.",
  "",
].join("\n");

describe("findTextPositionInDoc — text as the document shows it (every caller before Knowledge)", () => {
  const doc = docOf(NOTE);
  /** Where a text node containing `text` puts its first character. */
  function positionOf(text: string): number {
    let found = -1;
    doc.descendants((node, pos) => {
      if (found === -1 && node.isText && node.text?.includes(text)) found = pos + node.text.indexOf(text);
    });
    if (found === -1) throw new Error(`no text node holds: ${text}`);
    return found;
  }

  it("finds a phrase where it is, without regard to case", () => {
    expect(findTextPositionInDoc(doc, "Running costs fell")).toBe(positionOf("Running costs fell"));
    expect(findTextPositionInDoc(doc, "running COSTS fell")).toBe(positionOf("Running costs fell"));
  });

  it("finds a phrase that runs across bold and italic text", () => {
    expect(findTextPositionInDoc(doc, "was far better than the old estimate")).toBe(positionOf("The result was ") + 11);
  });

  it("finds raw Markdown by stripping its inline formatting, as before", () => {
    expect(findTextPositionInDoc(doc, "was **far better** than the *old* estimate")).toBe(positionOf("The result was ") + 11);
  });

  it("finds the occurrence asked for behind a NUL", () => {
    const twice = docOf("The pump runs.\n\nThen the pump stops.\n\nAnd the pump rests.\n");
    const first = findTextPositionInDoc(twice, "the pump");
    const second = findTextPositionInDoc(twice, "the pump\x001");
    const third = findTextPositionInDoc(twice, "the pump\x002");
    expect(first).not.toBeNull();
    expect(second).toBeGreaterThan(first!);
    expect(third).toBeGreaterThan(second!);
    expect(twice.textBetween(third!, third! + 14)).toBe("the pump rests");
    // No fourth one.
    expect(findTextPositionInDoc(twice, "the pump\x003")).toBeNull();
  });

  it("gives the range of an exact match, end included", () => {
    const range = findTextRangeInDoc(doc, "Most kept their radiators.");
    expect(range).not.toBeNull();
    expect(doc.textBetween(range!.from, range!.to)).toBe("Most kept their radiators.");
  });

  it("returns null for text that is not in the document", () => {
    expect(findTextPositionInDoc(doc, "geothermal boreholes were drilled in every garden")).toBeNull();
    expect(findTextRangeInDoc(doc, "geothermal boreholes were drilled in every garden")).toBeNull();
    // Short text that is not there is not searched for loosely.
    expect(findTextPositionInDoc(doc, "zebra")).toBeNull();
    expect(findTextPositionInDoc(docOf(""), "anything at all in here")).toBeNull();
  });

  it("does not match a short phrase loosely: with spaces gone it would match by accident", () => {
    // "at tic" is not in the note; "attic" is.
    expect(findTextPositionInDoc(doc, "at tic")).toBeNull();
    expect(findTextPositionInDoc(doc, "the att ic")).toBeNull();
  });
});

describe("findTextRangeInDoc — a quote cut out of the raw Markdown file", () => {
  const doc = docOf(NOTE);
  const at = (text: string) => findTextPositionInDoc(doc, text);

  it("crossing a paragraph break", () => {
    const quote = slice(NOTE, "Most kept their radiators.", "fell by a third");
    expect(quote).toContain("\n\n");

    const range = findTextRangeInDoc(doc, quote);

    expect(range?.from).toBe(at("Most kept their radiators."));
    expect(covered(doc, range)).toBe(squeezed("Most kept their radiators. Running costs fell by a third"));
  });

  it("crossing two list items", () => {
    const quote = slice(NOTE, "Insulate the attic", "with larger ones");
    expect(quote).toContain("\n- ");

    const range = findTextRangeInDoc(doc, quote);

    expect(range?.from).toBe(at("Insulate the attic"));
    expect(covered(doc, range)).toBe(squeezed("Insulate the attic before anything else Replace the oldest radiators with larger ones"));
  });

  it("starting at a bullet, and crossing numbered items", () => {
    const bullets = slice(NOTE, "- Replace the oldest", "below 45 degrees");
    expect(findTextRangeInDoc(doc, bullets)?.from).toBe(at("Replace the oldest"));

    const numbered = slice(NOTE, "1. Measure the heat loss", "the coldest week");
    const range = findTextRangeInDoc(doc, numbered);
    expect(range?.from).toBe(at("Measure the heat loss"));
    expect(covered(doc, range)).toBe(squeezed("Measure the heat loss room by room Size the pump for the coldest week"));
  });

  it("a heading and the body under it", () => {
    const quote = slice(NOTE, "## What the survey found", "built before 1950.");

    const range = findTextRangeInDoc(doc, quote);

    expect(range?.from).toBe(at("What the survey found"));
    expect(covered(doc, range)).toBe(squeezed("What the survey found The survey covered forty houses built before 1950."));
  });

  it("task-list items, boxes and all", () => {
    const quote = slice(NOTE, "- [ ] Book the installer", "about noise");

    const range = findTextRangeInDoc(doc, quote);

    expect(range?.from).toBe(at("Book the installer"));
    expect(covered(doc, range)).toBe(squeezed("Book the installer for September Ask the neighbours about noise"));
  });

  it("a blockquote over two lines", () => {
    const quote = slice(NOTE, "> The pump was quieter", "after the first month.");

    const range = findTextRangeInDoc(doc, quote);

    expect(range?.from).toBe(at("The pump was quieter"));
    expect(covered(doc, range)).toBe(squeezed("The pump was quieter than the old boiler, said one owner after the first month."));
  });

  it("a hard-wrapped line", () => {
    const quote = slice(NOTE, "about defrost cycles", "on the next line");
    expect(quote).toContain("cycles\ncontinues");

    const range = findTextRangeInDoc(doc, quote);

    expect(range?.from).toBe(at("about defrost cycles"));
    expect(covered(doc, range)).toBe(squeezed("about defrost cycles continues on the next line"));
  });

  it("a doubled space", () => {
    const quote = slice(NOTE, "wrote that  doubled", "are common");
    expect(quote).toContain("  ");

    const range = findTextRangeInDoc(doc, quote);

    expect(range?.from).toBe(at("wrote that"));
    expect(covered(doc, range)).toBe(squeezed("wrote that doubled spaces are common"));
  });

  it("a backslash-escaped character", () => {
    const quote = slice(NOTE, "The price was 5\\*", "file\\_name was kept");
    expect(quote).toContain("\\*");

    const range = findTextRangeInDoc(doc, quote);

    expect(range?.from).toBe(at("The price was 5"));
    expect(doc.textBetween(range!.from, range!.to)).toBe("The price was 5* rated and the file_name was kept");
  });

  it("bold, italic and code inside the quote", () => {
    const quote = slice(NOTE, "was **far better**", "rose to 3.4 overall.");

    const range = findTextRangeInDoc(doc, quote);

    expect(range?.from).toBe(at("was far better"));
    expect(doc.textBetween(range!.from, range!.to)).toBe("was far better than the old estimate and COP rose to 3.4 overall.");
  });

  it("a quote that begins or ends inside a bold pair", () => {
    const quote = slice(NOTE, "better** than", "`COP` rose");

    const range = findTextRangeInDoc(doc, quote);

    expect(doc.textBetween(range!.from, range!.to)).toBe("better than the old estimate and COP rose");
  });

  it("a link, whose address is not in the text", () => {
    const quote = slice(NOTE, "Details are in [the full report]", "from the agency.");
    expect(quote).toContain("](https://");

    const range = findTextRangeInDoc(doc, quote);

    expect(range?.from).toBe(at("Details are in"));
    expect(doc.textBetween(range!.from, range!.to)).toBe("Details are in the full report from the agency.");
  });

  it("literal underscores and asterisks in the text cost nothing", () => {
    const quote = slice(NOTE, "mentions snake_case", "good\nmeasure".replace("\n", " "));

    const range = findTextRangeInDoc(doc, `${quote.replace("names and", "names\nand")}`);

    expect(range?.from).toBe(at("mentions snake_case"));
    expect(doc.textBetween(range!.from, range!.to)).toBe("mentions snake_case names and 2 * 3 = 6 for good measure");
  });

  it("a passage on a page, as Knowledge sends it (quote, NUL, page)", () => {
    const quote = slice(NOTE, "Most kept their radiators.", "fell by a third");

    expect(findTextPositionInDoc(doc, `${quote}\0p3`)).toBe(at("Most kept their radiators."));
  });

  it("the second occurrence of a passage that crosses blocks", () => {
    const raw = "Close the valve.\n\nOpen the window.\n\nWait an hour.\n\nClose the valve.\n\nOpen the window.\n";
    const twice = docOf(raw);
    const quote = "Close the valve.\n\nOpen the window.";

    const first = findTextRangeInDoc(twice, quote);
    const second = findTextRangeInDoc(twice, `${quote}\x001`);

    expect(first).not.toBeNull();
    expect(second!.from).toBeGreaterThan(first!.to);
    expect(covered(twice, second)).toBe(squeezed("Close the valve. Open the window."));
    expect(findTextRangeInDoc(twice, `${quote}\x002`)).toBeNull();
  });

  it("lands on the opening line when the rest of the passage is not text here", () => {
    // A picture in the middle: its address is in the file and not in the text.
    const raw = "The diagram below shows the loop.\n\n![loop](assets/loop-diagram.png)\n\nhttps://example.org/a-bare-address-the-parser-leaves-alone and the text after it.\n";
    const withPicture = docOf(raw);
    const quote = "The diagram below shows the loop.\n\n![loop](assets/loop-diagram.png)\n\nSomething the file no longer says here.";

    const range = findTextRangeInDoc(withPicture, quote);

    expect(range).not.toBeNull();
    expect(withPicture.textBetween(range!.from, range!.to)).toBe("The diagram below shows the loop.");
  });

  it("lands on the first sentence when only that much of the opening line is still there", () => {
    const edited = docOf("Running costs fell by a third in the first winter. Nobody had predicted that.\n");
    const quote = "Running costs fell by a third in the first winter. The owners had expected less.";

    const range = findTextRangeInDoc(edited, quote);

    expect(edited.textBetween(range!.from, range!.to)).toBe("Running costs fell by a third in the first winter.");
  });

  it("lands on a later line when the opening one is gone", () => {
    const quote = "A sentence that was deleted from the note since.\n\nRunning costs fell by a third in the first winter.";

    const range = findTextRangeInDoc(doc, quote);

    expect(range?.from).toBe(at("Running costs fell"));
  });

  it("returns null for a quote that is not in the document at all", () => {
    const quote = "Geothermal boreholes were drilled in every garden.\n\n- None of this is in the note\n- Not a line of it";

    expect(findTextRangeInDoc(doc, quote)).toBeNull();
    expect(findTextPositionInDoc(doc, quote)).toBeNull();
  });
});

describe("findTextRangeInDoc — a transcript", () => {
  const TRANSCRIPT = [
    "# Board meeting",
    "",
    "**Anna** [00:01:12]: We should move the launch to March,",
    "because the supplier cannot deliver before then.",
    "",
    "**Björn** [00:01:30]: Agreed. Två veckor räcker inte för testerna.",
    "",
  ].join("\n");
  const doc = docOf(TRANSCRIPT);

  it("finds a passage that crosses a speaker turn, with the speakers' bold names in it", () => {
    const quote = slice(TRANSCRIPT, "cannot deliver before then.", "räcker inte");

    const range = findTextRangeInDoc(doc, quote);

    expect(covered(doc, range)).toBe(
      squeezed("cannot deliver before then. Björn [00:01:30]: Agreed. Två veckor räcker inte"),
    );
  });

  it("finds a turn that starts at its speaker and runs over a wrapped line", () => {
    const quote = slice(TRANSCRIPT, "**Anna** [00:01:12]", "before then.");

    const range = findTextRangeInDoc(doc, quote);

    expect(range?.from).toBe(findTextPositionInDoc(doc, "Anna"));
    expect(covered(doc, range)).toBe(
      squeezed("Anna [00:01:12]: We should move the launch to March, because the supplier cannot deliver before then."),
    );
  });
});
