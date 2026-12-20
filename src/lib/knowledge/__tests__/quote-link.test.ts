import { describe, expect, it } from "vitest";
import { quoteLink, siteName, webUrl } from "../quote-link";

describe("webUrl", () => {
  it("accepts pages on the web and nothing else", () => {
    expect(webUrl("https://example.org/a?b=1")).toBe("https://example.org/a?b=1");
    expect(webUrl("http://example.org")).toBe("http://example.org/");
    for (const not of [null, undefined, "", "notes.md", "file:///etc/passwd", "javascript:alert(1)", "data:text/html,x", "mailto:a@b.c"]) {
      expect(webUrl(not)).toBeNull();
    }
  });
});

describe("quoteLink", () => {
  it("points a short quote at its whole text", () => {
    expect(quoteLink("https://example.org/panels", "production fell by half")).toBe(
      "https://example.org/panels#:~:text=production%20fell%20by%20half",
    );
  });

  it("points a long quote at its first and last words", () => {
    const quote = "The panel array produced far less than expected during the darkest weeks of the winter season";
    expect(quoteLink("https://example.org/panels", quote)).toBe(
      "https://example.org/panels#:~:text=The%20panel%20array%20produced%20far,weeks%20of%20the%20winter%20season",
    );
  });

  it("escapes what is syntax inside a text fragment", () => {
    const link = quoteLink("https://example.org/", "well-known, R&D — 50% off");
    expect(link).toBe("https://example.org/#:~:text=well%2Dknown%2C%20R%26D%20%E2%80%94%2050%25%20off");
  });

  it("collapses whitespace, since a capture's line breaks are not the page's", () => {
    expect(quoteLink("https://example.org/", "  two\n\n words ")).toBe("https://example.org/#:~:text=two%20words");
  });

  it("keeps a page's own section and replaces an earlier text fragment", () => {
    expect(quoteLink("https://example.org/a#results", "half")).toBe("https://example.org/a#results:~:text=half");
    expect(quoteLink("https://example.org/a#:~:text=old", "half")).toBe("https://example.org/a#:~:text=half");
  });

  it("is the page itself without a quote, and nothing for a source that is not on the web", () => {
    expect(quoteLink("https://example.org/a", "   ")).toBe("https://example.org/a");
    expect(quoteLink(null, "half")).toBeNull();
    expect(quoteLink("javascript:alert(1)", "half")).toBeNull();
  });
});

describe("siteName", () => {
  it("is the host without www", () => {
    expect(siteName("https://www.example.org/panels")).toBe("example.org");
    expect(siteName("https://news.example.org/")).toBe("news.example.org");
    expect(siteName("notes.md")).toBeNull();
    expect(siteName(null)).toBeNull();
  });
});
