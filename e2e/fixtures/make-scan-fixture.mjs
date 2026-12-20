#!/usr/bin/env node
/**
 * Writes the two PDFs of the Knowledge PDF tests next to this script, both
 * with the same two pages of words:
 *
 * - scan-two-pages.pdf  a "scanned" PDF: each page is one picture of printed
 *                       text and nothing else — no text layer.
 * - text-two-pages.pdf  the same pages as text, the way a browser prints them.
 *
 *     node e2e/fixtures/make-scan-fixture.mjs
 *
 * The scan's pages are drawn by a browser (Playwright's), saved as JPEG, and
 * wrapped in a hand-written PDF. The words on them are the ones the scan
 * test's stand-in for text recognition answers with, so the fixture is an
 * honest picture of what the test says was read.
 */
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

export const PAGES = [
  [
    "Annual report 1998",
    "Revenue grew by twelve percent during the year, to 412 million kronor.",
    "The harbour warehouse was sold in March and the proceeds were used to",
    "repay the long-term loan in full.",
    "Staff numbers were unchanged at 214 at the end of the year.",
  ],
  [
    "Proposals to the annual meeting",
    "The board proposes a dividend of 4 kronor per share, to be paid in May.",
    "The auditors had no remarks on the annual accounts.",
    "A new warehouse is planned at the northern quay, to open in 2000.",
  ],
];

// A4 at 150 dpi.
const WIDTH = 1240;
const HEIGHT = 1754;

const sheet = (lines, style = "") => `<div style="width:${WIDTH}px;height:${HEIGHT}px;box-sizing:border-box;padding:140px 120px;font:30px/1.7 Georgia,'Times New Roman',serif;color:#111;${style}">
<h1 style="font-size:44px;margin:0 0 48px">${lines[0]}</h1>
${lines.slice(1).map((line) => `<div>${line}</div>`).join("\n")}
</div>`;
const html = (body) => `<!doctype html><html><body style="margin:0;background:#fff">${body}</body></html>`;

function pdfOf(jpegs) {
  const chunks = [];
  const offsets = [];
  let length = 0;
  const push = (data) => {
    const bytes = typeof data === "string" ? Buffer.from(data, "latin1") : data;
    chunks.push(bytes);
    length += bytes.length;
  };
  const object = (id, body, stream) => {
    offsets[id] = length;
    push(`${id} 0 obj\n${body}\n`);
    if (stream) {
      push("stream\n");
      push(stream);
      push("\nendstream\n");
    }
    push("endobj\n");
  };
  push("%PDF-1.4\n");
  // 1 catalog, 2 pages; then per page: page, contents, image.
  const pageIds = jpegs.map((_, index) => 3 + index * 3);
  object(1, "<< /Type /Catalog /Pages 2 0 R >>");
  object(2, `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${jpegs.length} >>`);
  jpegs.forEach((jpeg, index) => {
    const id = pageIds[index];
    // A4 in points; the picture fills the page.
    const draw = "q 595 0 0 842 0 0 cm /Im0 Do Q";
    object(id, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im0 ${id + 2} 0 R >> >> /Contents ${id + 1} 0 R >>`);
    object(id + 1, `<< /Length ${draw.length} >>`, Buffer.from(draw, "latin1"));
    object(
      id + 2,
      `<< /Type /XObject /Subtype /Image /Width ${WIDTH} /Height ${HEIGHT} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>`,
      jpeg,
    );
  });
  const count = 3 + jpegs.length * 3;
  const xref = length;
  push(`xref\n0 ${count}\n0000000000 65535 f \n`);
  for (let id = 1; id < count; id++) push(`${String(offsets[id]).padStart(10, "0")} 00000 n \n`);
  push(`trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return Buffer.concat(chunks);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // PW_CHANNEL=chrome draws with an installed Chrome instead of the bundled browser.
  const browser = await chromium.launch(process.env.PW_CHANNEL ? { channel: process.env.PW_CHANNEL } : {});
  try {
    const page = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT }, deviceScaleFactor: 1 });
    const jpegs = [];
    for (const lines of PAGES) {
      await page.setContent(html(sheet(lines)));
      jpegs.push(await page.screenshot({ type: "jpeg", quality: 70 }));
    }
    const here = dirname(fileURLToPath(import.meta.url));
    const scan = join(here, "scan-two-pages.pdf");
    writeFileSync(scan, pdfOf(jpegs));
    console.log(`${scan}: ${jpegs.length} pages`);

    // The same pages as text. One sheet per printed page.
    await page.setContent(html(PAGES.map((lines) => sheet(lines, "break-after:page")).join("\n")));
    const text = join(here, "text-two-pages.pdf");
    writeFileSync(text, await page.pdf({ width: `${WIDTH}px`, height: `${HEIGHT}px`, printBackground: true }));
    console.log(`${text}: ${PAGES.length} pages`);
  } finally {
    await browser.close();
  }
}
