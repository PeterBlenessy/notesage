// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { locateQuote, QUOTE_FALLBACK_CLASS, QUOTE_PROBE_CHARS, quoteProbe, revealQuote } from "../locate-quote";

function render(html: string): HTMLElement {
  const host = document.createElement("div");
  host.innerHTML = html;
  document.body.replaceChildren(host);
  return host;
}

describe("locateQuote", () => {
  it("finds a quote inside one text node", () => {
    const host = render("<p>Riksbanken lämnar räntan oförändrad på 2,25 procent.</p>");
    expect(locateQuote(host, "lämnar räntan oförändrad")?.toString()).toBe("lämnar räntan oförändrad");
  });

  it("finds a quote that runs across inline elements", () => {
    const host = render('<p>The <a href="#">central bank</a> left the <em>policy rate</em> unchanged today.</p>');
    const range = locateQuote(host, "central bank left the policy rate unchanged");
    expect(range?.toString()).toBe("central bank left the policy rate unchanged");
    expect(range?.startContainer.parentElement?.tagName).toBe("A");
  });

  it("finds a quote that runs from one paragraph into the next", () => {
    // The extraction put a line break between the blocks; the DOM has nothing.
    const host = render("<p>The rate is unchanged.</p><p>Inflation is falling.</p>");
    const range = locateQuote(host, "rate is unchanged.\nInflation is falling");
    expect(range?.toString()).toBe("rate is unchanged.Inflation is falling");
  });

  it("ignores differences in whitespace, case and typographic quotes", () => {
    const host = render("<p>She said:   “It’s   not\n over” — and left.</p>");
    expect(locateQuote(host, 'she said: "it\'s not over" - and left')?.toString()).toBe(
      "She said:   “It’s   not\n over” — and left",
    );
  });

  it("returns the first occurrence", () => {
    const host = render("<p id='a'>same words here</p><p id='b'>same words here</p>");
    expect(locateQuote(host, "same words here")?.startContainer.parentElement?.id).toBe("a");
  });

  it("does not look inside script or style", () => {
    const host = render("<style>.hidden words { color: red }</style><script>var hiddenWords = 1</script><p>Visible.</p>");
    expect(locateQuote(host, "hidden words")).toBeNull();
    expect(locateQuote(host, "hiddenWords")).toBeNull();
  });

  it("keeps offsets right after characters outside the basic plane", () => {
    const host = render("<p>Launch 🚀 day: the rocket reached orbit.</p>");
    expect(locateQuote(host, "the rocket reached orbit")?.toString()).toBe("the rocket reached orbit");
    expect(locateQuote(host, "🚀 day")?.toString()).toBe("🚀 day");
  });

  it("returns null when the quote is absent or empty", () => {
    const host = render("<p>Something else entirely.</p>");
    expect(locateQuote(host, "not in the document")).toBeNull();
    expect(locateQuote(host, "   ")).toBeNull();
  });
});

describe("revealQuote", () => {
  it("marks the passage's element and undoes it, where highlights are not supported", () => {
    const host = render("<p id='p'>The rate is unchanged.</p>");
    const range = locateQuote(host, "rate is unchanged");
    expect(range).not.toBeNull();
    const clear = revealQuote(range as Range, null);
    expect(host.querySelector("#p")?.classList.contains(QUOTE_FALLBACK_CLASS)).toBe(true);
    clear();
    expect(host.querySelector("#p")?.classList.contains(QUOTE_FALLBACK_CLASS)).toBe(false);
  });
});

describe("quoteProbe", () => {
  it("keeps a short quote whole", () => {
    expect(quoteProbe("  Spring brought it back.  ")).toBe("Spring brought it back.");
  });

  it("cuts a long quote at a word, within what a literal search can match", () => {
    const probe = quoteProbe(
      "In the north, production fell by half in December and to nothing at all under snow.",
    );
    expect(probe).toBe("In the north, production fell by half in December and to");
    expect(probe.length).toBeLessThanOrEqual(QUOTE_PROBE_CHARS);
  });

  it("stops at a line break — a search never matches across one", () => {
    expect(quoteProbe("First line of it\nsecond line")).toBe("First line of it");
  });

  it("does not shrink to a fragment when the text has no early spaces", () => {
    const run = "x".repeat(200);
    expect(quoteProbe(run)).toHaveLength(QUOTE_PROBE_CHARS);
  });
});
