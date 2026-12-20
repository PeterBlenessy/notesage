// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  escapeHtml,
  EXPORT_GENERATOR,
  exportFileName,
  libraryPlace,
  topicToHtml,
  type ExportLabels,
} from "../topic-export";
import type { SourceRef, TopicPage } from "../types";

const LABELS: ExportLabels = {
  lang: "en",
  kind: "Idea",
  sourceCount: "2 documents",
  claimCount: "2 claims",
  exported: "Exported",
  related: "Related topics",
  alsoKnownAs: "Also known as",
  inLibrary: "In the library",
  original: "Original",
  read: (date) => `Read ${date}`,
  noClaims: "Mentions this topic; no claim from it was kept.",
  disagreements: "Where the documents disagree",
  disagreementsNote: "An AI model's reading, not a verdict.",
  checked: (date, model) => `Checked ${date} with ${model}.`,
  checkOutdated: "The claims have changed since this was checked.",
  footer: "Exported from Notesage.",
  openPassage: "Open this passage on the original page",
};

const ARTICLE: SourceRef = {
  id: "h1", title: "Panels in winter", url: "https://www.example.org/panels", kind: "html",
  digestedAt: "2026-12-10T09:00:00Z", path: "/Users/peter/Notesage/Inbox/panels.html", stale: false, missing: false,
};
const NOTE: SourceRef = {
  id: "h2", title: "Roof survey", url: null, kind: "markdown",
  digestedAt: "2026-12-11T09:00:00Z", path: "/Users/peter/Notesage/Projects/House/roof.md", stale: false, missing: false,
};
const GONE: SourceRef = { ...NOTE, id: "h3", title: "Grid notes", path: null, missing: true };

const PAGE: TopicPage = {
  name: "Solar power",
  kind: "concept",
  claims: [
    { text: "Output halves in December.", quote: "production fell by half in December", start: 120, source: ARTICLE },
    { text: "The roof faces south.", quote: "the roof faces due south", start: 12, source: NOTE },
  ],
  sources: [ARTICLE, NOTE, GONE],
  related: [{ name: "Heat pumps", kind: "concept", shared: 1 }],
  merged: ["Photovoltaics"],
  fingerprint: "fp",
  check: null,
};

const OPTIONS = { labels: LABELS, now: new Date("2026-12-19T12:00:00Z"), libraryRoot: "/Users/peter/Notesage" };

function parse(html: string): Document {
  return new DOMParser().parseFromString(html, "text/html");
}

describe("topicToHtml", () => {
  it("is one complete page with the topic, its documents and their claims", () => {
    const html = topicToHtml(PAGE, OPTIONS);
    expect(html.startsWith("<!doctype html>\n")).toBe(true);
    expect(html.endsWith("</html>\n")).toBe(true);

    const doc = parse(html);
    expect(doc.documentElement.lang).toBe("en");
    expect(doc.title).toBe("Solar power");
    expect(doc.querySelector("h1")?.textContent).toBe("Solar power");
    expect(doc.querySelector("header .meta")?.textContent).toContain("Idea · 2 documents · 2 claims · Exported ");
    expect(doc.querySelector("header")?.textContent).toContain("Also known as: Photovoltaics");
    expect(doc.querySelector("header")?.textContent).toContain("Related topics: Heat pumps");

    const sections = [...doc.querySelectorAll("main > section")];
    expect(sections.map((section) => section.querySelector("h2")?.textContent)).toEqual([
      "Panels in winter",
      "Roof survey",
      "Grid notes",
    ]);
    expect(sections[0].querySelector(".claim")?.textContent).toBe("Output halves in December.");
    expect(sections[0].querySelector("blockquote")?.textContent).toBe("production fell by half in December");
    // A document that is about the topic with nothing kept says so.
    expect(sections[2].textContent).toContain("Mentions this topic; no claim from it was kept.");
    expect(doc.querySelector("footer")?.textContent).toBe("Exported from Notesage.");
  });

  it("leads back to the original: the live page at the passage, or the file's place in the library", () => {
    const doc = parse(topicToHtml(PAGE, OPTIONS));
    const [web, note, gone] = [...doc.querySelectorAll("main > section")];

    // A captured page: the heading opens it, each quote opens it at the quote.
    expect(web.querySelector("h2 a")?.getAttribute("href")).toBe("https://www.example.org/panels");
    expect(web.querySelector("blockquote a")?.getAttribute("href")).toBe(
      "https://www.example.org/panels#:~:text=production%20fell%20by%20half%20in%20December",
    );
    expect(web.querySelector(".meta")?.textContent).toContain("Original: example.org");
    expect(web.querySelector(".place")?.textContent).toBe("Inbox/panels.html");
    for (const a of web.querySelectorAll("a")) expect(a.getAttribute("rel")).toBe("noopener noreferrer");

    // A note: no link to make, but where it is in the library.
    expect(note.querySelector("a")).toBeNull();
    expect(note.querySelector(".place")?.textContent).toBe("Projects/House/roof.md");
    // A document that is gone has no place to name.
    expect(gone.querySelector(".place")).toBeNull();
  });

  it("never puts the user's home folder in a file meant for someone else", () => {
    const outside = { ...NOTE, path: "/Users/peter/Desktop/secret plans/roof.md" };
    const html = topicToHtml({ ...PAGE, claims: [], sources: [outside] }, OPTIONS);
    expect(html).not.toContain("/Users/peter");
    expect(parse(html).querySelector(".place")?.textContent).toBe("roof.md");
    // And when the library is not known at all.
    expect(topicToHtml(PAGE, { ...OPTIONS, libraryRoot: null })).not.toContain("/Users/peter");
  });

  it("cannot run anything: no script, a policy that allows only its own stylesheet, every text escaped", () => {
    const hostile: SourceRef = {
      ...ARTICLE,
      title: `<script>alert("t")</script>`,
      url: `https://example.org/"><script>alert(1)</script>`,
    };
    const page: TopicPage = {
      ...PAGE,
      name: `</title><script>alert("n")</script>`,
      merged: [`<img src=x onerror=alert(1)>`],
      related: [{ name: `"><svg onload=alert(1)>`, kind: "other", shared: 1 }],
      claims: [{ text: `<b onmouseover="x()">bold</b>`, quote: `</blockquote><script>q()</script>`, start: 0, source: hostile }],
      sources: [hostile, { ...NOTE, url: "javascript:alert(1)", title: "JS" }],
    };
    const html = topicToHtml(page, OPTIONS);
    const doc = parse(html);

    expect(doc.querySelectorAll("script, img, svg, iframe, object, embed, link, base, form")).toHaveLength(0);
    for (const element of doc.querySelectorAll("*")) {
      for (const attribute of element.getAttributeNames()) expect(attribute.startsWith("on")).toBe(false);
    }
    // Only web links, and never one a title or a quote could have made up.
    for (const a of doc.querySelectorAll("a")) expect(a.getAttribute("href")).toMatch(/^https:\/\/example\.org\//);
    expect(doc.title).toBe(`</title><script>alert("n")</script>`);
    expect(doc.querySelector(".claim")?.textContent).toBe(`<b onmouseover="x()">bold</b>`);

    const policy = doc.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute("content");
    expect(policy).toBe("default-src 'none'; style-src 'unsafe-inline'");
    expect(doc.querySelector('meta[name="referrer"]')?.getAttribute("content")).toBe("no-referrer");
  });

  it("says what made it, in the words the backend refuses to read back in", () => {
    // Read back in as a document, every claim would cite the export and not
    // the document it came from. The backend looks for this exact line near
    // the top of the file (`is_knowledge_export` in knowledge/text.rs).
    const rust = readFileSync(path.resolve(__dirname, "../../../../src-tauri/src/knowledge/text.rs"), "utf8");
    const declared = /const EXPORT_GENERATOR: &str = "((?:[^"\\]|\\.)*)";/.exec(rust)?.[1].replace(/\\"/g, '"');
    const within = Number(/const EXPORT_GENERATOR_WITHIN: usize = (\d+);/.exec(rust)?.[1]);
    expect(declared).toBe(EXPORT_GENERATOR);
    expect(within).toBeGreaterThan(0);

    // Wherever the user's own text goes, the line stays within reach.
    const long = topicToHtml({ ...PAGE, name: "Solar ".repeat(2000) }, { ...OPTIONS, labels: { ...LABELS, lang: "sv" } });
    const at = new TextEncoder().encode(long.slice(0, long.indexOf(EXPORT_GENERATOR) + EXPORT_GENERATOR.length)).length;
    expect(long).toContain(EXPORT_GENERATOR);
    expect(at).toBeLessThan(within);
  });

  it("includes where the documents disagree, as a model's reading", () => {
    const check = {
      checkedAt: "2026-12-15T08:00:00Z",
      model: "Local / llama",
      claims: 2,
      outdated: true,
      contradictions: [{ a: PAGE.claims[0], b: PAGE.claims[1], why: "Both cannot hold <at once>." }],
    };
    const doc = parse(topicToHtml({ ...PAGE, check }, OPTIONS));
    const section = doc.querySelector("section.disagreements");
    expect(section?.querySelector("h2")?.textContent).toBe("Where the documents disagree");
    expect(section?.querySelector(".meta")?.textContent).toContain("An AI model's reading, not a verdict. Checked ");
    expect(section?.querySelector(".meta")?.textContent).toContain("with Local / llama.");
    expect(section?.querySelector(".meta")?.textContent).toContain("The claims have changed since this was checked.");
    expect([...(section?.querySelectorAll(".claim") ?? [])].map((p) => p.textContent)).toEqual([
      "Output halves in December. — Panels in winter",
      "The roof faces south. — Roof survey",
    ]);
    expect(section?.querySelector(".why")?.textContent).toBe("Both cannot hold <at once>.");
    // It comes before the documents.
    expect(doc.querySelector("main > section")?.className).toBe("disagreements");

    // A check that found nothing is not a section.
    const clean = parse(topicToHtml({ ...PAGE, check: { ...check, contradictions: [] } }, OPTIONS));
    expect(clean.querySelector(".disagreements")).toBeNull();
  });
});

describe("helpers", () => {
  it("escapes the five characters and drops control characters", () => {
    expect(escapeHtml(`<a href="x" title='y'>&</a>`)).toBe("&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;");
    expect(escapeHtml("a\u0000b\u0007c\td\ne")).toBe("abc\td\ne");
  });

  it("names a file's place relative to the library", () => {
    expect(libraryPlace("/lib/Inbox/a.html", "/lib")).toBe("Inbox/a.html");
    expect(libraryPlace("/lib/Inbox/a.html", "/lib/")).toBe("Inbox/a.html");
    expect(libraryPlace("/library-other/a.html", "/lib")).toBe("a.html");
    expect(libraryPlace(null, "/lib")).toBeNull();
  });

  it("makes a file name any file system and mail client accepts", () => {
    expect(exportFileName("Solar power")).toBe("Solar power.html");
    expect(exportFileName('AC/DC: "live" <1979>?')).toBe("AC DC live 1979.html");
    expect(exportFileName("  ..hidden.  ")).toBe("hidden.html");
    expect(exportFileName("///")).toBe("Topic.html");
    expect(exportFileName("x".repeat(300))).toBe(`${"x".repeat(80)}.html`);
  });
});
