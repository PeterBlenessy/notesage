/**
 * `readPdfText` with the REAL pdf.js on real PDF files — nothing about the
 * engine is mocked. What the mocked tests assume (how items join, what an
 * encrypted or damaged file rejects with, that `destroy()` can be called on
 * a real loading task) is checked here against the library itself.
 *
 * What is replaced is only what Node does not have:
 * - the build of pdf.js: `pdfjs-dist/legacy`, the same engine at the same
 *   version, transpiled and polyfilled for older runtimes. The build the app
 *   bundles calls `Promise.try`, which Node 22 lacks (the load then never
 *   settles — which is what `timeoutMs` is for);
 * - the file comes from disk with `fs` instead of the `read_binary_file`
 *   command;
 * - the worker script is the package's own (legacy) file instead of the bundled asset
 *   (`ensurePdfWorker` resolves a Vite asset URL, which exists only in a
 *   build). Under Node pdf.js runs that script on the calling thread, where a
 *   webview spawns a Worker from it.
 * - `DOMMatrix`, which pdf.js constructs once as it is imported, for canvas
 *   rendering. Node has none (the optional `@napi-rs/canvas` is not
 *   installed), and reading text never touches it, so an empty class stands
 *   in.
 *
 * The fixtures are hand-built, about a kilobyte each
 * (`fixtures/make-pdf-fixtures.py` writes them): a two-page document set in
 * Helvetica, pages that only draw rectangles (a "scan": no text layer), the
 * first text page encrypted with a user password (RC4-40), and a text file
 * with a `.pdf` name.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { PdfjsWorkerHost } from "@/lib/pdfjs-worker";

vi.mock("@/lib/tauri", () => ({
  tauriApi: {
    readBinaryFile: async (path: string): Promise<number[]> => Array.from(readFileSync(path)),
  },
}));

vi.mock("pdfjs-dist", () => import("pdfjs-dist/legacy/build/pdf.mjs"));

vi.mock("@/lib/pdfjs-worker", () => ({
  ensurePdfWorker: async (pdfjs: PdfjsWorkerHost): Promise<void> => {
    const workerPath = createRequire(import.meta.url).resolve("pdfjs-dist/legacy/build/pdf.worker.min.mjs");
    pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(workerPath).toString();
  },
}));

vi.stubGlobal("DOMMatrix", class DOMMatrixStandIn {});

import { PdfTextError, readPdfText, withoutPageBreaks } from "../pdf-text";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const fixture = (name: string) => join(FIXTURES, name);

async function failure(promise: Promise<unknown>): Promise<PdfTextError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(PdfTextError);
    return error as PdfTextError;
  }
  throw new Error("expected readPdfText to reject");
}

describe("readPdfText — real pdf.js, real files", () => {
  it("extracts the text of a real PDF: pages in order, lines joined with spaces, a page mark and a blank line between pages", async () => {
    expect(await readPdfText(fixture("two-pages.pdf"))).toBe(
      "Solar panels in winter In the north, production fell by half in December.\f\n\n" +
        "Spring brought it back. The array covers the house again.",
    );
  });

  it("stops at maxChars on a real document", async () => {
    expect(await readPdfText(fixture("two-pages.pdf"), { maxChars: 22 })).toBe("Solar panels in winter");
  });

  it("resolves to no text for a PDF with no text layer", async () => {
    // Nothing but the marks between its pages.
    expect(withoutPageBreaks(await readPdfText(fixture("no-text.pdf")))).toBe("");
  });

  it("rejects as encrypted for a real password-protected PDF", async () => {
    const error = await failure(readPdfText(fixture("encrypted.pdf")));
    expect(error.reason).toBe("encrypted");
  });

  it("rejects as damaged for a file that is not a PDF", async () => {
    const error = await failure(readPdfText(fixture("not-a-pdf.pdf")));
    expect(error.reason).toBe("damaged");
  });

  it("rejects as unreadable for a file that is not there", async () => {
    const error = await failure(readPdfText(fixture("missing.pdf")));
    expect(error.reason).toBe("unreadable");
  });

  it("can read one document after another — each load is torn down", async () => {
    const first = await readPdfText(fixture("two-pages.pdf"));
    await failure(readPdfText(fixture("encrypted.pdf")));
    expect(await readPdfText(fixture("two-pages.pdf"))).toBe(first);
  });
});
