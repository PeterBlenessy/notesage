// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import JSZip from "jszip";
import { docxToMarkdown } from "../import-utils";

// The one thing that is adapted: under Node the importer takes its bytes as
// a `buffer`, in the app window as an `arrayBuffer`. Everything behind that
// (unzipping, XML parsing, the conversion) is the real code.
vi.mock("mammoth", async (importOriginal) => {
  const real = (await importOriginal<{ default: typeof import("mammoth") }>()).default;
  return {
    default: {
      ...real,
      convertToHtml: (input: { arrayBuffer: ArrayBuffer }) =>
        real.convertToHtml({ buffer: Buffer.from(input.arrayBuffer) }),
    },
  };
});

/**
 * Runs the real Word importer on a real (minimal) .docx. Nothing is mocked,
 * on purpose: the importer parses XML with a parser it was written against,
 * and a dependency override that moved that parser to its next line made
 * every conversion fail ("the provided mimeType "undefined" is not valid")
 * while every mocked test stayed green.
 */

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;

const RELS = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

function documentXml(paragraphs: string[]): string {
  const body = paragraphs.map((text) => `<w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`;
}

async function docx(paragraphs: string[]): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", CONTENT_TYPES);
  zip.file("_rels/.rels", RELS);
  zip.file("word/document.xml", documentXml(paragraphs));
  // A copy with a buffer of its own: `docxToMarkdown` hands on `data.buffer`.
  return new Uint8Array(await zip.generateAsync({ type: "uint8array" }));
}

describe("docxToMarkdown, with the real importer", () => {
  it("turns a Word document's paragraphs into Markdown", async () => {
    const markdown = await docxToMarkdown(await docx(["Hello from Word.", "A second paragraph, with åäö."]));
    expect(markdown).toContain("Hello from Word.");
    expect(markdown).toContain("A second paragraph, with åäö.");
    expect(markdown.indexOf("Hello from Word.")).toBeLessThan(markdown.indexOf("A second paragraph"));
  });
});
