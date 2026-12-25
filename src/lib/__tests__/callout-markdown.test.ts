/**
 * Tests for callout markdown preprocessing and serialization.
 *
 * @vitest-environment jsdom
 */

import { describe, it, expect, beforeAll } from "vitest";
import { JSDOM } from "jsdom";
import { Editor, type Extensions } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { Markdown } from "tiptap-markdown";
import { Callout } from "@/components/editor/extensions/callout";
import { MermaidBlock } from "@/components/editor/extensions/mermaid";
import { LinkPreview } from "@/components/editor/extensions/link-preview";
import { PageBreakNode } from "@/components/editor/extensions/page-break-node";
import { TableHeaderWithAttrs } from "@/components/editor/extensions/table-header-attrs";
import { serializeTable } from "@/components/editor/extensions/table-markdown";
import Highlight from "@tiptap/extension-highlight";
import { Table } from "@tiptap/extension-table";
import { TableRow } from "@tiptap/extension-table-row";
import { TableCell } from "@tiptap/extension-table-cell";
import {
  convertCalloutsToHtml,
  getMarkdownFromEditor,
  loadRawMarkdownIntoEditor,
} from "@/lib/markdown";
import { parseMarkdownToProseMirrorJson } from "@/workers/markdown-parse.core";

// ---------------------------------------------------------------------------
// jsdom bootstrap
// ---------------------------------------------------------------------------

let dom: JSDOM;

beforeAll(() => {
  dom = new JSDOM('<!DOCTYPE html><html><body><div id="editor"></div></body></html>');
  globalThis.document = dom.window.document as unknown as Document;
  globalThis.window = dom.window as unknown as Window & typeof globalThis;
  globalThis.navigator = dom.window.navigator as unknown as Navigator;
  globalThis.Node = dom.window.Node as unknown as typeof Node;
  globalThis.HTMLElement = dom.window.HTMLElement as unknown as typeof HTMLElement;
  globalThis.DOMParser = dom.window.DOMParser as unknown as typeof DOMParser;
  globalThis.getComputedStyle = dom.window.getComputedStyle as unknown as typeof getComputedStyle;
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createTestEditor(content: string): Editor {
  const el = document.createElement("div");
  return new Editor({
    element: el,
    extensions: [
      StarterKit.configure({ codeBlock: false }),
      Markdown.configure({ html: true, linkify: false }),
      Callout,
    ],
    content: convertCalloutsToHtml(content),
    editable: false,
  });
}

function getMarkdown(editor: Editor): string {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (editor.storage as any).markdown.getMarkdown();
}

function normalizeWhitespace(text: string): string {
  return text
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// ---------------------------------------------------------------------------
// Preprocessor tests
// ---------------------------------------------------------------------------

describe("convertCalloutsToHtml", () => {
  it("converts note callout to HTML div", () => {
    const input = "> [!note]\n> This is a note.";
    const result = convertCalloutsToHtml(input);
    expect(result).toContain('class="callout callout-note"');
    expect(result).toContain("This is a note.");
  });

  it("converts all four types", () => {
    for (const type of ["note", "tip", "warning", "important"]) {
      const input = `> [!${type}]\n> Content.`;
      const result = convertCalloutsToHtml(input);
      expect(result).toContain(`callout-${type}`);
    }
  });

  it("handles case-insensitive type", () => {
    const input = "> [!NOTE]\n> Uppercase.";
    const result = convertCalloutsToHtml(input);
    expect(result).toContain("callout-note");
  });

  it("handles mixed case type", () => {
    const input = "> [!Tip]\n> Mixed case.";
    const result = convertCalloutsToHtml(input);
    expect(result).toContain("callout-tip");
  });

  it("extracts custom title", () => {
    const input = "> [!tip] Pro Tip\n> Helpful info.";
    const result = convertCalloutsToHtml(input);
    expect(result).toContain('data-title="Pro Tip"');
  });

  it("preserves regular blockquotes", () => {
    const input = "> This is a regular blockquote.";
    const result = convertCalloutsToHtml(input);
    expect(result).toBe(input);
    expect(result).not.toContain("callout");
  });

  it("preserves blockquotes with invalid callout type", () => {
    const input = "> [!custom]\n> Invalid type.";
    const result = convertCalloutsToHtml(input);
    expect(result).not.toContain('class="callout');
    expect(result).toBe(input);
  });

  it("handles multi-paragraph callouts", () => {
    const input = "> [!note]\n> First paragraph.\n>\n> Second paragraph.";
    const result = convertCalloutsToHtml(input);
    expect(result).toContain("callout-note");
    expect(result).toContain("First paragraph.");
    expect(result).toContain("Second paragraph.");
  });

  it("does not affect content before or after callout", () => {
    const input = "Before.\n\n> [!tip]\n> Content.\n\nAfter.";
    const result = convertCalloutsToHtml(input);
    expect(result).toContain("Before.");
    expect(result).toContain("After.");
    expect(result).toContain("callout-tip");
  });
});

// ---------------------------------------------------------------------------
// Round-trip tests (parse → serialize → compare)
// ---------------------------------------------------------------------------

describe("Callout round-trip", () => {
  it("round-trips a note callout", () => {
    const input = "> [!note]\n> This is a note.";
    const editor = createTestEditor(input);
    const output = getMarkdown(editor);
    editor.destroy();
    expect(normalizeWhitespace(output)).toBe(normalizeWhitespace(input));
  });

  it("round-trips a tip with custom title", () => {
    const input = "> [!tip] Pro Tip\n> This is helpful.";
    const editor = createTestEditor(input);
    const output = getMarkdown(editor);
    editor.destroy();
    expect(normalizeWhitespace(output)).toBe(normalizeWhitespace(input));
  });

  it("round-trips all four types", () => {
    for (const type of ["note", "tip", "warning", "important"]) {
      const input = `> [!${type}]\n> Content for ${type}.`;
      const editor = createTestEditor(input);
      const output = getMarkdown(editor);
      editor.destroy();
      expect(normalizeWhitespace(output)).toBe(normalizeWhitespace(input));
    }
  });

  it("preserves regular blockquote without converting", () => {
    const input = "> This is a regular blockquote.";
    const editor = createTestEditor(input);
    const output = getMarkdown(editor);
    editor.destroy();
    expect(normalizeWhitespace(output)).toBe(normalizeWhitespace(input));
  });

  it("is idempotent (second pass matches first)", () => {
    const input = "> [!warning] Watch Out\n> Be careful with this.";
    const editor1 = createTestEditor(input);
    const pass1 = getMarkdown(editor1);
    editor1.destroy();

    const editor2 = createTestEditor(pass1);
    const pass2 = getMarkdown(editor2);
    editor2.destroy();

    expect(normalizeWhitespace(pass2)).toBe(normalizeWhitespace(pass1));
  });
});

// ---------------------------------------------------------------------------
// Load is the inverse of save (F1-editor-extensions-a-1)
//
// The serializer writes a callout's body as Markdown. The loader used to
// HTML-escape each body line into one paragraph, so bold, links and lists came
// back as literal characters and every later save added backslashes. These
// tests go through the production load and save functions.
// ---------------------------------------------------------------------------

const BODY_TEST_EXTENSIONS: Extensions = [
  StarterKit,
  Markdown.configure({ html: true, linkify: false }),
  Callout,
  MermaidBlock,
  LinkPreview,
];

/** The same, with the marks and nodes the raw-HTML and table tests need. */
const RICH_TEST_EXTENSIONS: Extensions = [
  ...BODY_TEST_EXTENSIONS,
  Highlight,
  PageBreakNode,
  Table.extend({
    addStorage() {
      return { ...this.parent?.(), markdown: { serialize: serializeTable, parse: {} } };
    },
  }).configure({ resizable: false }),
  TableRow,
  TableCell,
  TableHeaderWithAttrs,
];

function loadAndSave(markdown: string, extensions: Extensions = BODY_TEST_EXTENSIONS): string {
  const editor = new Editor({
    element: document.createElement("div"),
    extensions,
    content: "",
  });
  loadRawMarkdownIntoEditor(editor, markdown);
  const output = getMarkdownFromEditor(editor);
  editor.destroy();
  return output;
}

/** Load → save → load → save: both saves must give the file back unchanged. */
function expectStable(markdown: string): void {
  const pass1 = loadAndSave(markdown);
  expect(normalizeWhitespace(pass1)).toBe(normalizeWhitespace(markdown));
  const pass2 = loadAndSave(pass1);
  expect(normalizeWhitespace(pass2)).toBe(normalizeWhitespace(markdown));
}

interface JsonNode {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: { type: string }[];
  content?: JsonNode[];
}

function loadJson(markdown: string, extensions: Extensions = BODY_TEST_EXTENSIONS): JsonNode {
  const editor = new Editor({
    element: document.createElement("div"),
    extensions,
    content: "",
  });
  loadRawMarkdownIntoEditor(editor, markdown);
  const json = editor.getJSON() as JsonNode;
  editor.destroy();
  return json;
}

function findAll(node: JsonNode, type: string, acc: JsonNode[] = []): JsonNode[] {
  if (node.type === type) acc.push(node);
  for (const child of node.content ?? []) findAll(child, type, acc);
  return acc;
}

function textOf(node: JsonNode | undefined): string {
  return node ? findAll(node, "text").map((t) => t.text).join("") : "";
}

/** The top-level nodes with something in them (StarterKit adds a trailing paragraph). */
function topLevel(doc: JsonNode): JsonNode[] {
  return (doc.content ?? []).filter((node) => node.type !== "paragraph" || textOf(node) !== "");
}

describe("Callout body is Markdown on load, as it is on save", () => {
  it("keeps bold, a link and a list through load → save → load → save", () => {
    const input = [
      "> [!note] Title",
      "> Some **bold** and [link](https://x.y) text",
      ">",
      "> - item one",
      "> - item two",
      "",
      "after",
    ].join("\n");

    const doc = loadJson(input);
    const callout = doc.content?.[0];
    expect(callout?.type).toBe("callout");
    expect(callout?.attrs?.title).toBe("Title");
    const texts = findAll(callout as JsonNode, "text");
    expect(texts.find((t) => t.text === "bold")?.marks?.map((m) => m.type)).toEqual(["bold"]);
    expect(texts.find((t) => t.text === "link")?.marks?.map((m) => m.type)).toEqual(["link"]);
    expect(findAll(callout as JsonNode, "listItem")).toHaveLength(2);
    // The paragraph after the callout stays outside it.
    expect(doc.content?.[1]?.type).toBe("paragraph");

    expectStable(input);
  });

  it("keeps inline code and an ordered list", () => {
    expectStable("> [!tip]\n> Run `pnpm test` first.\n>\n> 1. one\n> 2. two");
  });

  it("keeps a fenced code block, blank line inside it included", () => {
    const input = [
      "> [!warning]",
      "> Before the code.",
      ">",
      "> ```js",
      "> const a = 1;",
      ">",
      "> const b = a > 0 ? \"<yes>\" : \"no\";",
      "> ```",
      ">",
      "> After the code.",
    ].join("\n");
    const callout = loadJson(input).content?.[0] as JsonNode;
    const code = findAll(callout, "codeBlock");
    expect(code).toHaveLength(1);
    expect(findAll(code[0], "text")[0].text).toBe(
      "const a = 1;\n\nconst b = a > 0 ? \"<yes>\" : \"no\";",
    );
    expectStable(input);
  });

  it("keeps a blank line as a paragraph break", () => {
    const input = "> [!note]\n> First paragraph.\n>\n> Second paragraph.";
    const callout = loadJson(input).content?.[0] as JsonNode;
    expect(callout.content?.map((n) => n.type)).toEqual(["paragraph", "paragraph"]);
    expectStable(input);
  });

  it("keeps a nested quote", () => {
    const input = "> [!note]\n> Someone said:\n>\n> > quoted **words**\n>\n> And then left.";
    const callout = loadJson(input).content?.[0] as JsonNode;
    expect(callout.content?.map((n) => n.type)).toEqual(["paragraph", "blockquote", "paragraph"]);
    expectStable(input);
  });

  it("keeps a callout nested in a callout", () => {
    const input = "> [!note] Outer\n> outer text\n>\n> > [!tip] Inner\n> > inner **text**";
    const outer = loadJson(input).content?.[0] as JsonNode;
    expect(outer.attrs).toMatchObject({ type: "note", title: "Outer" });
    const inner = outer.content?.[1] as JsonNode;
    expect(inner.type).toBe("callout");
    expect(inner.attrs).toMatchObject({ type: "tip", title: "Inner" });
    expectStable(input);
  });

  it("keeps a title with special characters", () => {
    const title = 'Q&A: "5 < 6" &amp; <b>*more*</b> \\ [x](y)';
    const input = `> [!tip] ${title}\n> Body.`;
    const callout = loadJson(input).content?.[0] as JsonNode;
    expect(callout.attrs?.title).toBe(title);
    expectStable(input);
  });

  it("does not damage further a callout already damaged by the old loader", () => {
    // What the old loader + serializer left on disk after one save.
    const damaged = [
      "> [!note] Title",
      "> Some \\*\\*bold\\*\\* and \\[link\\](https://x.y) text",
      ">",
      "> \\- item one - item two",
    ].join("\n");
    expectStable(damaged);
  });

  it("an unclosed code fence in a callout does not swallow what follows it", () => {
    const input = "> [!note]\n> ```js\n> const a = 1;\n\nAfter the callout.\n\n## Heading";
    const doc = loadJson(input);
    // (StarterKit adds an empty trailing paragraph after a final heading.)
    expect(doc.content?.map((n) => n.type).slice(0, 3)).toEqual(["callout", "paragraph", "heading"]);
    expect(findAll(doc, "codeBlock")).toHaveLength(1);
    // The code block is the callout's own content, not a quote inside it.
    expect((doc.content?.[0] as JsonNode).content?.map((n) => n.type)).toEqual(["codeBlock"]);
    expect(findAll(doc.content?.[1] as JsonNode, "text")[0].text).toBe("After the callout.");
  });

  it("a fence closed outside its list item does not swallow what follows the callout", () => {
    // The fence opened in the list item ends with the item; the unindented
    // ``` then OPENS a second one, which only the end of the quote closes.
    const input = [
      "> [!note]",
      "> - item",
      ">   ```js",
      ">   code",
      "> ```",
      "> more",
      "",
      "After the callout.",
    ].join("\n");
    const doc = loadJson(input);
    expect(doc.content?.map((n) => n.type).slice(0, 2)).toEqual(["callout", "paragraph"]);
    const callout = doc.content?.[0] as JsonNode;
    // The body is the callout's own content, not a quote inside it.
    expect(callout.content?.map((n) => n.type)).toEqual(["bulletList", "codeBlock"]);
    expect(findAll(doc.content?.[1] as JsonNode, "text")[0].text).toBe("After the callout.");
  });

  it("a body left in its blockquote is read out of it, on the main thread and in the worker", () => {
    // The converter's last resort for a body that would not end with its
    // callout; nothing known makes it write this form now, so it is given.
    const input = [
      '<div class="callout callout-note" data-callout-type="note" data-title="T" data-callout-body="quote">',
      "",
      "> first **bold**",
      ">",
      "> - item",
      "",
      "</div>",
      "",
      "After the callout.",
    ].join("\n");
    for (const doc of [loadJson(input), parseMarkdownToProseMirrorJson(input).doc as JsonNode]) {
      const top = topLevel(doc);
      expect(top.map((n) => n.type)).toEqual(["callout", "paragraph"]);
      expect(top[0].attrs).toMatchObject({ type: "note", title: "T" });
      expect(top[0].content?.map((n) => n.type)).toEqual(["paragraph", "bulletList"]);
    }
  });

  it("the worker parse ends a callout with an unclosed code fence the same way", () => {
    const input = "> [!note] T\n> ```js\n> const a = 1;\n\nAfter the callout.";
    const { doc } = parseMarkdownToProseMirrorJson(input);
    const top = (doc as JsonNode).content ?? [];
    expect(top.map((n) => n.type)).toEqual(["callout", "paragraph"]);
    expect(top[0].attrs).toMatchObject({ type: "note", title: "T" });
    expect(top[0].content?.map((n) => n.type)).toEqual(["codeBlock"]);
  });

  it("an unclosed HTML comment in a callout does not swallow what follows it", () => {
    const input = "> [!note]\n> text\n> <!-- never closed\n\nAfter the callout.";
    const doc = loadJson(input);
    expect(doc.content?.map((n) => n.type)).toEqual(["callout", "paragraph"]);
    expect(findAll(doc.content?.[1] as JsonNode, "text")[0].text).toBe("After the callout.");
    // It stays what it was before bodies were read as Markdown: visible text.
    expect(findAll(doc.content?.[0] as JsonNode, "text").map((t) => t.text).join(" ")).toContain(
      "<!-- never closed",
    );

    // The same inside a quote inside the callout, where the quote's end
    // closes it for the Markdown parser but not for the HTML parser.
    const nested = loadJson("> [!note]\n> text\n>\n> > <!-- never closed\n\nAfter the callout.");
    expect(nested.content?.map((n) => n.type)).toEqual(["callout", "paragraph"]);
    expect(findAll(nested.content?.[1] as JsonNode, "text")[0].text).toBe("After the callout.");
  });

  it("leaves callout syntax inside a quoted code block as code", () => {
    const input = "> How to write one:\n>\n> ```md\n> [!note] Title\n> body\n> ```";
    const doc = loadJson(input);
    expect(doc.content?.[0]?.type).toBe("blockquote");
    expect(findAll(doc, "callout")).toHaveLength(0);
    expect(findAll(findAll(doc, "codeBlock")[0], "text")[0].text).toBe("[!note] Title\nbody");
    expectStable(input);
  });

  it("still converts a callout that follows a fence left open in a list item", () => {
    // A line scan alone would think the fence is still open here.
    const input = "- item\n  ```js\n  code\n\nA paragraph.\n\n> [!tip] Still a callout\n> body";
    const doc = loadJson(input);
    expect(findAll(doc, "callout")).toHaveLength(1);
    expect(findAll(doc, "callout")[0].attrs).toMatchObject({ type: "tip", title: "Still a callout" });
  });

  it("leaves callout syntax inside a fenced code block as code", () => {
    const input = "```md\n> [!note] Title\n> body\n```";
    const doc = loadJson(input);
    expect(doc.content?.[0]?.type).toBe("codeBlock");
    expect(findAll(doc, "callout")).toHaveLength(0);
    expect(findAll(doc, "text")[0].text).toBe("> [!note] Title\n> body");
    expectStable(input);
  });

  it("keeps a mermaid diagram, with its source unchanged", () => {
    const input = "> [!note]\n> ```mermaid\n> graph TD\n>   A --> B\n> ```";
    const callout = loadJson(input).content?.[0] as JsonNode;
    expect(callout.type).toBe("callout");
    const diagrams = findAll(callout, "mermaidBlock");
    expect(diagrams).toHaveLength(1);
    expect(diagrams[0].attrs?.source).toBe("graph TD\n  A --> B");
    expectStable(input);
  });

  it("keeps a link preview", () => {
    const input = "> [!tip]\n> See:\n>\n> > [!link](https://example.com/a)\n> > **Example**\n> > A description\n> > example.com";
    const callout = loadJson(input).content?.[0] as JsonNode;
    const previews = findAll(callout, "linkPreview");
    expect(previews).toHaveLength(1);
    expect(previews[0].attrs).toMatchObject({ url: "https://example.com/a", title: "Example" });
    expectStable(input);
  });

  it("the worker parse gives the same rich body, and keeps the title", () => {
    const input = "> [!tip] Pro Tip\n> Body with **bold**.\n>\n> - item one\n> - item two\n";
    const { doc } = parseMarkdownToProseMirrorJson(input);
    const callout = (doc as JsonNode).content?.[0] as JsonNode;
    expect(callout.type).toBe("callout");
    expect(callout.attrs).toMatchObject({ type: "tip", title: "Pro Tip" });
    const texts = findAll(callout, "text");
    expect(texts.find((t) => t.text === "bold")?.marks?.map((m) => m.type)).toEqual(["bold"]);
    expect(findAll(callout, "listItem")).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Raw HTML in a callout body
//
// The body is set, as Markdown, between the callout's `<div>` and `</div>`.
// Nothing in it may close that `<div>` early, stay open past its `</div>`, or
// put the HTML parser in a mode where `</div>` is text.
// ---------------------------------------------------------------------------

const AFTER = "After the callout.";

/**
 * Load `body` in a callout followed by a paragraph. The paragraph must stay
 * outside the callout, unformatted, on the main thread and in the worker,
 * and the second save must equal the first.
 */
function expectCalloutToEnd(body: string[], literal: string): string {
  const input = ["> [!tip] HTML", ...body.map((line) => (line === "" ? ">" : `> ${line}`)), "", AFTER].join("\n");

  const doc = loadJson(input, RICH_TEST_EXTENSIONS);
  const top = topLevel(doc);
  expect(top.map((node) => node.type)).toEqual(["callout", "paragraph"]);
  expect(textOf(top[1])).toBe(AFTER);
  expect(findAll(top[1], "text")[0].marks ?? []).toEqual([]);
  // What could not be HTML is shown as the text it was written as.
  expect(textOf(top[0])).toContain(literal);

  const worker = topLevel(parseMarkdownToProseMirrorJson(input).doc as JsonNode);
  expect(worker.map((node) => node.type)).toEqual(["callout", "paragraph"]);
  expect(textOf(worker[1])).toBe(AFTER);
  expect(findAll(worker[1], "text")[0].marks ?? []).toEqual([]);

  const pass1 = loadAndSave(input, RICH_TEST_EXTENSIONS);
  expect(pass1.split("\n")).toContain(AFTER);
  expect(loadAndSave(pass1, RICH_TEST_EXTENSIONS)).toBe(pass1);
  return pass1;
}

describe("Raw HTML in a callout body cannot break out of the callout", () => {
  it("an inline <div> that is never closed", () => {
    expectCalloutToEnd(["Wrap it in a <div> and style it."], "Wrap it in a <div> and style it.");
  });

  it("a block-level <div> that is never closed", () => {
    expectCalloutToEnd(['<div align="center">', "centred"], '<div align="center">');
  });

  it("an inline <table>", () => {
    expectCalloutToEnd(["Use <table> for tabular data."], "Use <table> for tabular data.");
  });

  it("a stray </div>", () => {
    const saved = expectCalloutToEnd(["Close with </div> at the end.", "Second line."], "</div> at the end.");
    // A line break in a paragraph is saved as a space; the line is still in the callout.
    expect(saved).toMatch(/^> .*Second line\.$/m);
  });

  it("a <script> tag", () => {
    expectCalloutToEnd(["Put it in a <script> tag."], "Put it in a <script> tag.");
  });

  it("an <iframe> tag", () => {
    expectCalloutToEnd(["Embed with <iframe> here."], "Embed with <iframe> here.");
  });

  it("a <b> that is never closed", () => {
    expectCalloutToEnd(["Use <b> for bold."], "Use <b> for bold.");
  });

  it("a <div> opened in one list item and closed in the next", () => {
    expectCalloutToEnd(["- open <div> here", "- close </div> here"], "close </div> here");
  });

  it("a <div> opened in the callout and closed in a callout nested in it", () => {
    expectCalloutToEnd(["open <div>", "", "> [!note]", "> close </div>"], "close </div>");
  });

  it("an HTML block whose tag is cut off", () => {
    expectCalloutToEnd(['<div class="never closed', "text"], '<div class="never closed');
  });

  it("a <frameset>, a <textarea> and a <title>", () => {
    expectCalloutToEnd(["<frameset>", "", "x"], "<frameset>");
    expectCalloutToEnd(["Type in the <textarea> below."], "<textarea>");
    expectCalloutToEnd(["Set the <title> of the page."], "<title>");
  });

  it("keeps the rest of the body where a later line follows the HTML", () => {
    const input = "> [!tip]\n> Wrap it in a <div> and style it.\n>\n> - one\n> - two\n\n## Next\n\n" + AFTER;
    const top = topLevel(loadJson(input, RICH_TEST_EXTENSIONS));
    expect(top.map((node) => node.type)).toEqual(["callout", "heading", "paragraph"]);
    expect(findAll(top[0], "listItem")).toHaveLength(2);
  });

  it("leaves balanced HTML in a body as it is", () => {
    const marks = "> [!note]\n> A <u>x</u> b and <mark>m</mark> c.\n\n" + AFTER;
    const callout = topLevel(loadJson(marks, RICH_TEST_EXTENSIONS))[0];
    const texts = findAll(callout, "text");
    expect(texts.find((t) => t.text === "x")?.marks?.map((m) => m.type)).toEqual(["underline"]);
    expect(texts.find((t) => t.text === "m")?.marks?.map((m) => m.type)).toEqual(["highlight"]);
    expect(normalizeWhitespace(loadAndSave(marks, RICH_TEST_EXTENSIONS))).toBe(marks);

    const lineBreak = topLevel(loadJson("> [!note]\n> line<br>break\n\n" + AFTER, RICH_TEST_EXTENSIONS))[0];
    expect(findAll(lineBreak, "hardBreak")).toHaveLength(1);
    expect(textOf(lineBreak)).toBe("linebreak");
  });

  it("leaves a <div> that is closed in a later block as it is", () => {
    const input = '> [!note]\n> <div align="center">\n>\n> centred **text**\n>\n> </div>\n\n' + AFTER;
    const top = topLevel(loadJson(input, RICH_TEST_EXTENSIONS));
    expect(top.map((node) => node.type)).toEqual(["callout", "paragraph"]);
    expect(textOf(top[0])).toBe("centred text");
    expect(findAll(top[0], "text").find((t) => t.text === "text")?.marks?.map((m) => m.type)).toEqual(["bold"]);
    expect(convertCalloutsToHtml(input)).toContain('\n<div align="center">\n');
  });

  it("does not touch HTML in a code span or a code fence of a body it has to make literal", () => {
    const input = "> [!note]\n> Use `<b>` like <b> this.\n>\n> ```html\n> <div>\n> ```\n>\n>     <i>indented\n\n" + AFTER;
    const html = convertCalloutsToHtml(input);
    expect(html).toContain("Use `<b>` like &lt;b> this.");
    expect(html).toContain("\n<div>\n```");
    expect(html).toContain("\n    <i>indented\n");

    const callout = topLevel(loadJson(input, RICH_TEST_EXTENSIONS))[0];
    const code = findAll(callout, "text").find((t) => t.marks?.some((m) => m.type === "code"));
    expect(code?.text).toBe("<b>");
    expect(findAll(callout, "codeBlock").map((block) => textOf(block))).toEqual(["<div>", "<i>indented"]);
    expect(textOf(callout)).toContain(" like <b> this.");
  });

  it("makes literal exactly the tags, on a line where the same text is also code", () => {
    const html = convertCalloutsToHtml("> [!note]\n> `<b>` then <b> and `<b>` again, | a <b> | cell\n\n" + AFTER);
    expect(html).toContain("`<b>` then &lt;b> and `<b>` again, | a &lt;b> | cell");
  });

  it("a callout nested in one whose HTML is made literal is still a callout", () => {
    const input = "> [!note]\n> open <div>\n>\n> > [!tip] Inner\n> > inner <u>fine</u>\n\n" + AFTER;
    const top = topLevel(loadJson(input, RICH_TEST_EXTENSIONS));
    expect(top.map((node) => node.type)).toEqual(["callout", "paragraph"]);
    const inner = findAll(top[0], "callout")[1];
    expect(inner.attrs).toMatchObject({ type: "tip", title: "Inner" });
    expect(findAll(inner, "text").find((t) => t.text === "fine")?.marks?.map((m) => m.type)).toEqual(["underline"]);
  });
});

describe("An unclosed code fence in a callout body", () => {
  it("is closed, so what comes before it in the body is still converted", () => {
    const mermaid = "> [!note]\n> ```mermaid\n> graph TD\n>   A --> B\n> ```\n>\n> ```js\n> unclosed\n\n" + AFTER;
    const top = topLevel(loadJson(mermaid, RICH_TEST_EXTENSIONS));
    expect(top.map((node) => node.type)).toEqual(["callout", "paragraph"]);
    expect(findAll(top[0], "mermaidBlock")[0]?.attrs?.source).toBe("graph TD\n  A --> B");
    expect(textOf(findAll(top[0], "codeBlock")[0])).toBe("unclosed");
    expect(convertCalloutsToHtml(mermaid)).not.toContain("data-callout-body");

    const pageBreak = "> [!note]\n> <!-- pagebreak -->\n>\n> ~~~~js\n> unclosed\n\n" + AFTER;
    const broken = topLevel(loadJson(pageBreak, RICH_TEST_EXTENSIONS));
    expect(broken.map((node) => node.type)).toEqual(["callout", "paragraph"]);
    expect(findAll(broken[0], "pageBreak")).toHaveLength(1);
    expect(textOf(findAll(broken[0], "codeBlock")[0])).toBe("unclosed");
  });
});

describe("Callout syntax in a code block that also holds a fence line", () => {
  it("stays code when a quoted fence line sits in the block", () => {
    const input = "```md\n> ```\n> [!note] Title\n> body\n```\n\n" + AFTER;
    const top = topLevel(loadJson(input, RICH_TEST_EXTENSIONS));
    expect(top.map((node) => node.type)).toEqual(["codeBlock", "paragraph"]);
    expect(textOf(top[0])).toBe("> ```\n> [!note] Title\n> body");
    expect(convertCalloutsToHtml(input)).toBe(input);
  });

  it("stays code after a fence left open in a quote", () => {
    const input = "> ```\n> code\n\n```\n> [!note] Title\n> body\n```\n\n" + AFTER;
    expect(convertCalloutsToHtml(input)).toBe(input);
    expect(findAll(loadJson(input, RICH_TEST_EXTENSIONS), "callout")).toHaveLength(0);
  });

  it("stays code after a fence left open in a list item", () => {
    const input = "- item\n  ```\n  code\n\n```\n> [!note] Title\n> body\n```\n\n" + AFTER;
    expect(convertCalloutsToHtml(input)).toBe(input);
  });

  it("stays code in a tilde fence that holds a backtick fence", () => {
    const input = "~~~md\n```\n> [!note] Title\n> body\n```\n~~~\n\n" + AFTER;
    expect(convertCalloutsToHtml(input)).toBe(input);
  });
});

describe("Many unclosed HTML openers in one callout", () => {
  it("are settled in a bounded number of parses", () => {
    const body = Array.from({ length: 1600 }, (_, n) => `> <!-- open ${n}`).join("\n");
    const input = `> [!note]\n${body}\n\n${AFTER}`;
    const started = performance.now();
    const html = convertCalloutsToHtml(input);
    const elapsed = performance.now() - started;
    expect(html).toContain("&lt;!-- open 1599");
    expect(html).not.toContain("\n<!-- open");
    // One parse per opener took about two seconds here; a handful take a few ms.
    expect(elapsed).toBeLessThan(1000);
  });
});

describe("Table column metadata and callouts", () => {
  const TYPED = "| Item | Price <!-- type:number,currency:USD,summary:sum --> |";

  it("a typed table in a callout keeps its metadata over two saves", () => {
    const input = `> [!note]\n> ${TYPED}\n> | --- | --- |\n> | a | 1 |\n\n${AFTER}`;
    const doc = loadJson(input, RICH_TEST_EXTENSIONS);
    const headers = findAll(doc, "tableHeader");
    expect(headers[1].attrs).toMatchObject({ colType: "number", colCurrency: "USD", colAggregation: "sum" });
    const pass1 = loadAndSave(input, RICH_TEST_EXTENSIONS);
    expect(normalizeWhitespace(pass1)).toBe(input);
    expect(normalizeWhitespace(loadAndSave(pass1, RICH_TEST_EXTENSIONS))).toBe(input);
  });

  it("a table in a callout does not take the metadata of the table after it", () => {
    const input = `> [!note] Summary\n> | Name | Qty |\n> | --- | --- |\n> | a | 1 |\n\n${TYPED}\n| --- | --- |\n| a | 1 |\n\n${AFTER}`;
    const headers = findAll(loadJson(input, RICH_TEST_EXTENSIONS), "tableHeader");
    expect(headers.map((h) => h.attrs?.colType)).toEqual(["text", "text", "text", "number"]);
    const pass1 = loadAndSave(input, RICH_TEST_EXTENSIONS);
    expect(normalizeWhitespace(pass1)).toBe(input);
    expect(normalizeWhitespace(loadAndSave(pass1, RICH_TEST_EXTENSIONS))).toBe(input);
  });
});
