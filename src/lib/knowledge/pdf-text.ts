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
import { extractPageText } from "@/lib/pdf-page-text";
import { ensurePdfWorker } from "@/lib/pdfjs-worker";

/** Characters after which no further page is read. The backend uses 60,000. */
export const READ_PDF_TEXT_MAX_CHARS = 200_000;
/** How long one PDF may take, from reading the file to the last page. */
export const READ_PDF_TEXT_TIMEOUT_MS = 60_000;
/** Pages are joined with a blank line. */
export const PDF_PAGE_SEPARATOR = "\n\n";

export interface ReadPdfTextOptions {
  /** Stop reading pages once this much text is in hand; the result is never longer. Default 200,000. */
  maxChars?: number;
  /** Reject after this long. Default 60,000 ms. */
  timeoutMs?: number;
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
 * the viewer's own join, pages separated by a blank line. Pages without text
 * are left out, so a scan (no text layer at all) resolves to `""` — that is
 * not an error.
 *
 * Rejects with a `PdfTextError` — never anything else, never an unhandled
 * rejection, and never later than `timeoutMs` — for a password-protected,
 * damaged or unreadable file. The pdf.js document and its worker are destroyed
 * before this settles, or as it rejects on a timeout.
 */
export async function readPdfText(path: string, options: ReadPdfTextOptions = {}): Promise<string> {
  const maxChars = options.maxChars ?? READ_PDF_TEXT_MAX_CHARS;
  const timeoutMs = options.timeoutMs ?? READ_PDF_TEXT_TIMEOUT_MS;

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
    try {
      bytes = await tauriApi.readBinaryFile(path);
    } catch (error) {
      throw new PdfTextError("unreadable", `The PDF could not be read: ${messageOf(error)}`, error);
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
      for (let pageNum = 1; pageNum <= doc.numPages && length < maxChars && !abandoned; pageNum++) {
        const text = (await extractPageText(await doc.getPage(pageNum))).trim();
        if (!text) continue;
        length += text.length + (pages.length > 0 ? PDF_PAGE_SEPARATOR.length : 0);
        pages.push(text);
      }
      return pages.join(PDF_PAGE_SEPARATOR).slice(0, Math.max(0, maxChars));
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
