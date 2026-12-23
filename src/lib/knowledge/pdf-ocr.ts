/**
 * The text of a scanned PDF — pictures of pages, no text layer — read by
 * drawing each page and recognising the text in the picture.
 *
 * The drawing is pdf.js in the app window (the engine the viewer shows the
 * file with); the recognising is the Mac's own (`ocr_recognize_image`, Apple's
 * Vision framework), on this Mac. Nothing leaves it, and no model is
 * downloaded. Where the system has no text recognition the caller does not
 * get here: a scan is set aside as before.
 *
 * Recognised text is not the file's own text. A quote verified against it is
 * one a model lifted from what was recognised, so it is honest about what the
 * page was read as — but the viewer cannot find it in a text layer that is
 * not there. That is why every claim from a PDF carries its page: a scan
 * opens at the page.
 */
import type { PDFPageProxy } from "pdfjs-dist";
import { tauriApi } from "@/lib/tauri";
import { PdfTextError, readPdfPages, type ReadPdfTextOptions } from "./pdf-text";

/** No more pages than this are read from one scan. Recognising a page takes
 *  around a second, and a document's first pages say what it is about. */
export const OCR_MAX_PAGES = 40;
/** How long one scan may take, all pages together. */
export const OCR_TIMEOUT_MS = 240_000;
/** The longer side of the picture a page is drawn as, in pixels. A4 at this
 *  size is about 190 dpi: small print is still read, and the picture stays
 *  a few hundred kilobytes. */
export const OCR_PAGE_PIXELS = 2200;
/** A scan whose first pages all fail to be read is not read further: what
 *  stops them (no text recognition here, a file that will not draw) stops
 *  the rest too, and drawing forty pages to learn it is minutes wasted. */
export const OCR_GIVE_UP_AFTER = 3;
/** A page is never drawn larger than this many times its own size. */
const MAX_SCALE = 4;
const JPEG_QUALITY = 0.85;

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("The page picture could not be encoded"));
    reader.onload = () => {
      const url = String(reader.result);
      resolve(url.slice(url.indexOf(",") + 1));
    };
    reader.readAsDataURL(blob);
  });
}

/** Draw one page and return it as a base64 JPEG. */
export async function renderPageImage(page: PDFPageProxy, longSide = OCR_PAGE_PIXELS): Promise<string> {
  const base = page.getViewport({ scale: 1 });
  const scale = Math.min(MAX_SCALE, longSide / Math.max(base.width, base.height, 1));
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(viewport.width));
  canvas.height = Math.max(1, Math.round(viewport.height));
  try {
    const context = canvas.getContext("2d");
    if (!context) throw new Error("2D canvas context unavailable");
    // A PDF page has no background of its own; JPEG has no transparency.
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: context, canvas, viewport }).promise;
    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (encoded) => (encoded ? resolve(encoded) : reject(new Error("The page picture could not be encoded"))),
        "image/jpeg",
        JPEG_QUALITY,
      );
    });
    return await blobToBase64(blob);
  } finally {
    // WebKit keeps a canvas's backing store until it is collected; forty
    // pages of 2200 px would be a lot of memory to leave to chance.
    canvas.width = 0;
    canvas.height = 0;
    page.cleanup();
  }
}

export interface ReadScannedPdfOptions extends ReadPdfTextOptions {
  /** Draws a page as a base64 image. Default: `renderPageImage`. */
  render?: (page: PDFPageProxy) => Promise<string>;
  /** Recognises the text in a base64 image. Default: the backend. */
  recognize?: (imageBase64: string) => Promise<string>;
  /** True once the reading is no longer wanted (the user paused). The scan
   *  then rejects before its next page instead of reading on for minutes. */
  stopped?: () => boolean;
}

/**
 * Read the text of the scanned PDF at absolute `path`: each of its first
 * `maxPages` pages drawn and recognised, joined the way `readPdfText` joins
 * a text layer (page breaks included).
 *
 * One page that cannot be drawn or recognised is a page without text, not a
 * scan that cannot be read: the other thirty-nine are still worth having.
 *
 * Rejects with a `PdfTextError`, like `readPdfText` — also when no page
 * could be read (the first `OCR_GIVE_UP_AFTER` failing in a row is taken as
 * that; so is a system that cannot recognise text at all, which the caller is
 * expected to have asked about first with `tauriApi.ocrAvailable`), and when
 * `stopped` turns true before the last page.
 */
export async function readScannedPdfText(path: string, options: ReadScannedPdfOptions = {}): Promise<string> {
  const render = options.render ?? ((page: PDFPageProxy) => renderPageImage(page));
  const recognize = options.recognize ?? ((image: string) => tauriApi.ocrRecognizeImage(image));
  const stopped = () => options.stopped?.() ?? false;
  let read = 0;
  let failed = 0;
  let firstFailure: unknown;
  const text = await readPdfPages(
    path,
    {
      maxChars: options.maxChars,
      timeoutMs: options.timeoutMs ?? OCR_TIMEOUT_MS,
      maxPages: options.maxPages ?? OCR_MAX_PAGES,
      // The caller has just opened this file to find it has no text.
      bytes: options.bytes,
      onBytes: options.onBytes,
    },
    async (page, abandoned) => {
      if (stopped()) throw new PdfTextError("unreadable", "Reading the scan was stopped");
      try {
        const image = await render(page);
        // Recognition cannot be cancelled once asked for; do not ask after a
        // timeout has already answered the caller, or after a stop.
        if (abandoned()) return "";
        if (stopped()) throw new PdfTextError("unreadable", "Reading the scan was stopped");
        const recognized = await recognize(image);
        read += 1;
        return recognized;
      } catch (error) {
        if (error instanceof PdfTextError) throw error;
        failed += 1;
        firstFailure ??= error;
        if (read === 0 && failed >= OCR_GIVE_UP_AFTER) throw error;
        return "";
      }
    },
  );
  if (read === 0 && failed > 0) {
    throw new PdfTextError("unreadable", `No page of the scan could be read: ${String(firstFailure)}`, firstFailure);
  }
  return text;
}
