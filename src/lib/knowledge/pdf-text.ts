/**
 * The text of a PDF, read in the app window with pdf.js.
 *
 * Knowledge shows a model the text of a source and verifies every claim's
 * quote against that same text. For a PDF the backend does not extract it —
 * this does, with the engine and the per-page join the PDF viewer searches
 * with (`extractPageText`), so a quote that was verified here can be found
 * again when the viewer opens the file at it.
 *
 * pdf.js is heavy and is not part of the startup bundle: the viewers that use
 * it are lazy. It is imported inside `readPdfText` for the same reason, so
 * importing this module costs nothing until a PDF is actually read.
 */
import { tauriApi } from "@/lib/tauri";
import type { PDFPageProxy } from "pdfjs-dist";
import { extractPageText } from "@/lib/pdf-page-text";
import { ensurePdfWorker } from "@/lib/pdfjs-worker";

/** Characters after which no further page is read. The backend uses 60,000. */
export const READ_PDF_TEXT_MAX_CHARS = 200_000;
/** How long one PDF may take, from reading the file to the last page. */
export const READ_PDF_TEXT_TIMEOUT_MS = 60_000;
/** Pages are joined with a blank line. */
export const PDF_PAGE_SEPARATOR = "\n\n";
/**
 * Where a page ends: a form feed, as text taken from paged documents has
 * always marked it. One after every page but the last, whether or not the
 * page had any text, so the Nth mark is the end of page N. The backend takes
 * the marks out of the text (a model never sees them, and quotes are verified
 * without them) and uses them to say which page a claim's quote is on.
 */
export const PDF_PAGE_BREAK = "\f";

export interface ReadPdfTextOptions {
  /** Stop reading pages once this much text is in hand; the result is never longer. Default 200,000. */
  maxChars?: number;
  /** Reject after this long. Default 60,000 ms. */
  timeoutMs?: number;
  /** Read at most this many pages. Default: all of them. */
  maxPages?: number;
  /**
   * The file's bytes, when the caller has them already: the file is then not
   * read again. A scan is opened twice — once to find it has no text, once to
   * read its pages as pictures — and a large PDF is slow to bring over.
   */
  bytes?: number[];
  /** Handed the file's bytes once they are read, for a caller that may ask
   *  again with `bytes`. Not called when `bytes` was given. */
  onBytes?: (bytes: number[]) => void;
}

/** How one page's text is got: from its text layer, or by recognising the
 *  text in a picture of it. `abandoned` turns true when the caller has its
 *  answer and the rest of the work is wasted. */
export type PageTextReader = (page: PDFPageProxy, abandoned: () => boolean) => Promise<string>;

/**
 * The pages' texts as one text: pages that have text separated by a blank
 * line, and a page break after every page but the last. With the breaks
 * taken out it is exactly the pages that have text, joined by blank lines.
 */
export function joinPdfPages(pages: readonly string[]): string {
  let out = "";
  let any = false;
  pages.forEach((text, index) => {
    if (index > 0) out += PDF_PAGE_BREAK;
    if (!text) return;
    if (any) out += PDF_PAGE_SEPARATOR;
    out += text;
    any = true;
  });
  return out;
}

/** `text` without its page breaks: what a model is shown. */
export function withoutPageBreaks(text: string): string {
  return text.split(PDF_PAGE_BREAK).join("");
}

/**
 * Why a PDF gave no text:
 * - `encrypted` — it needs a password;
 * - `damaged` — it is not a PDF pdf.js can parse (empty, truncated, not a PDF);
 * - `timeout` — it took longer than `timeoutMs`;
 * - `unreadable` — the file could not be read, or anything else went wrong.
 */
export type PdfTextFailure = "encrypted" | "damaged" | "timeout" | "unreadable";

/** What `readPdfText` rejects with. `message` is for logs, `reason` for deciding what to do. */
export class PdfTextError extends Error {
  readonly cause?: unknown;

  constructor(
    readonly reason: PdfTextFailure,
    message: string,
    cause?: unknown,
  ) {
    super(message);
    this.name = "PdfTextError";
    this.cause = cause;
  }
}

function messageOf(error: unknown): string {
  if (typeof error === "string") return error;
  if (typeof error === "object" && error !== null && "message" in error) return String(error.message);
  return String(error);
}

/** pdf.js exceptions carry their kind in `name`; other failures do not have one. */
function toPdfTextError(error: unknown): PdfTextError {
  if (error instanceof PdfTextError) return error;
  const name = typeof error === "object" && error !== null && "name" in error ? String(error.name) : "";
  if (name === "PasswordException") {
    return new PdfTextError("encrypted", "The PDF is password-protected", error);
  }
  if (name === "InvalidPDFException" || name === "FormatError") {
    return new PdfTextError("damaged", `The PDF is damaged: ${messageOf(error)}`, error);
  }
  return new PdfTextError("unreadable", `The PDF could not be read: ${messageOf(error)}`, error);
}

/**
 * Read the text of the PDF at absolute `path`: each page's text in order, in
 * the viewer's own join, pages separated by a blank line and marked with
 * `PDF_PAGE_BREAK` (see `joinPdfPages`). A page without text contributes
 * nothing but its mark, so a scan (no text layer at all) resolves to marks
 * only — no text, and not an error.
 *
 * Rejects with a `PdfTextError` — never anything else, never an unhandled
 * rejection, and never later than `timeoutMs` — for a password-protected,
 * damaged or unreadable file. The pdf.js document and its worker are destroyed
 * before this settles, or as it rejects on a timeout.
 */
export function readPdfText(path: string, options: ReadPdfTextOptions = {}): Promise<string> {
  return readPdfPages(path, options, (page) => extractPageText(page));
}

/**
 * `readPdfText` with the way a page's text is got left to the caller: the
 * loading, the limits, the timeout and the clean-up are the same for a text
 * layer and for text recognition. Rejects with a `PdfTextError` only; an
 * error thrown by `textOf` is `unreadable`.
 */
export async function readPdfPages(
  path: string,
  options: ReadPdfTextOptions,
  textOf: PageTextReader,
): Promise<string> {
  const maxChars = options.maxChars ?? READ_PDF_TEXT_MAX_CHARS;
  const timeoutMs = options.timeoutMs ?? READ_PDF_TEXT_TIMEOUT_MS;
  const maxPages = options.maxPages ?? Number.POSITIVE_INFINITY;

  // Set once the caller has its answer; a read still in flight then stops.
  let abandoned = false;
  // `destroy()` lives on the loading task: it terminates the worker this load
  // spawned and releases the parsed document. Called exactly once.
  let destroyTask: (() => Promise<void>) | null = null;
  const release = async (): Promise<void> => {
    const destroy = destroyTask;
    destroyTask = null;
    if (!destroy) return;
    try {
      await destroy();
    } catch {
      // Nothing to do about a document that will not let go.
    }
  };

  const read = async (): Promise<string> => {
    let bytes: number[];
    if (options.bytes) {
      bytes = options.bytes;
    } else {
      try {
        bytes = await tauriApi.readBinaryFile(path);
      } catch (error) {
        throw new PdfTextError("unreadable", `The PDF could not be read: ${messageOf(error)}`, error);
      }
      // Not after a timeout: nobody is going to ask again, and the bytes
      // of a large file would be kept for nothing.
      if (!abandoned) options.onBytes?.(bytes);
    }
    const [pdfjs] = await Promise.all([
      import("pdfjs-dist"),
      // WebKit lacks ReadableStream async iteration; pdf.js getTextContent needs it.
      import("@/lib/readablestream-asynciterator-polyfill"),
    ]);
    await ensurePdfWorker(pdfjs);
    if (abandoned) return "";

    const loadingTask = pdfjs.getDocument({
      data: new Uint8Array(bytes),
      // Same transport settings as the viewer: WKWebView does not fully
      // support the ReadableStream transport.
      disableStream: true,
      disableAutoFetch: true,
    });
    destroyTask = () => loadingTask.destroy();
    try {
      const doc = await loadingTask.promise;
      const pages: string[] = [];
      let length = 0;
      const last = Math.min(doc.numPages, maxPages);
      for (let pageNum = 1; pageNum <= last && length < maxChars && !abandoned; pageNum++) {
        const text = (await textOf(await doc.getPage(pageNum), () => abandoned)).trim();
        if (text) length += text.length + (length > 0 ? PDF_PAGE_SEPARATOR.length : 0);
        pages.push(text);
      }
      // The limit is on the text; the page marks are not text. Cut what is
      // over it from the last page that has any.
      let over = length - Math.max(0, maxChars);
      for (let index = pages.length - 1; index >= 0 && over > 0; index--) {
        const cut = Math.min(over, pages[index].length);
        pages[index] = pages[index].slice(0, pages[index].length - cut);
        over -= cut + (pages[index] ? 0 : PDF_PAGE_SEPARATOR.length);
      }
      return joinPdfPages(pages);
    } finally {
      await release();
    }
  };

  const work = read();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    // No timer for "no limit": a delay that is not finite fires at once.
    if (!Number.isFinite(timeoutMs)) return;
    timer = setTimeout(
      () => reject(new PdfTextError("timeout", `The PDF took longer than ${timeoutMs} ms to read`)),
      Math.min(Math.max(0, timeoutMs), 2 ** 31 - 1),
    );
  });

  try {
    return await Promise.race([work, deadline]);
  } catch (error) {
    throw toPdfTextError(error);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    abandoned = true;
    // After a timeout the read is still in flight. Destroying the document
    // cuts it short; its rejection, when it comes, has nowhere else to go.
    work.catch(() => {});
    void release();
  }
}
