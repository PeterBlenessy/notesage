/**
 * `readPdfText` with pdf.js mocked (the way the PdfViewer tests mock it): the
 * page order and join, where it stops, that the loading task is always
 * destroyed, and that every failure is one `PdfTextError` — never a hang,
 * never a rejection nobody is holding.
 *
 * The real engine on a real file is in `pdf-text.real.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

interface FakePage {
  getTextContent: () => Promise<{ items: Array<{ str: string } | { type: string }> }>;
}

interface FakeDoc {
  numPages: number;
  getPage: ReturnType<typeof vi.fn<(pageNum: number) => Promise<FakePage>>>;
}

interface FakeLoadTask {
  promise: Promise<FakeDoc>;
  destroy: ReturnType<typeof vi.fn<() => Promise<void>>>;
}

const { getDocumentMock, readBinaryFileMock } = vi.hoisted(() => ({
  getDocumentMock: vi.fn<(source: { data: Uint8Array }) => FakeLoadTask>(),
  readBinaryFileMock: vi.fn<(path: string) => Promise<number[]>>(),
}));

vi.mock("pdfjs-dist", () => ({
  GlobalWorkerOptions: { workerSrc: "" },
  getDocument: getDocumentMock,
}));
vi.mock("@/lib/readablestream-asynciterator-polyfill", () => ({}));
vi.mock("@/lib/tauri", () => ({
  tauriApi: { readBinaryFile: readBinaryFileMock },
}));

import {
  PDF_PAGE_SEPARATOR,
  PdfTextError,
  READ_PDF_TEXT_MAX_CHARS,
  READ_PDF_TEXT_TIMEOUT_MS,
  joinPdfPages,
  readPdfPages,
  readPdfText,
  withoutPageBreaks,
} from "../pdf-text";

/** A document whose pages are lists of text items. */
function fakeDoc(pages: string[][]): FakeDoc {
  return {
    numPages: pages.length,
    getPage: vi.fn(async (pageNum: number) => ({
      getTextContent: async () => ({ items: pages[pageNum - 1].map((str) => ({ str })) }),
    })),
  };
}

function loadTask(promise: Promise<FakeDoc>): FakeLoadTask {
  return { promise, destroy: vi.fn(async () => {}) };
}

/** Make the next `getDocument()` return a task for `doc`; hands the task back. */
function serve(doc: FakeDoc): FakeLoadTask {
  const task = loadTask(Promise.resolve(doc));
  getDocumentMock.mockReturnValueOnce(task);
  return task;
}

/** A pdf.js exception: an Error whose kind is its `name`. */
function pdfjsException(name: string, message: string): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function failure(promise: Promise<unknown>): Promise<PdfTextError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(PdfTextError);
    expect(error).toBeInstanceOf(Error);
    return error as PdfTextError;
  }
  throw new Error("expected readPdfText to reject");
}

describe("readPdfText", () => {
  beforeEach(() => {
    getDocumentMock.mockReset();
    readBinaryFileMock.mockReset();
    readBinaryFileMock.mockResolvedValue([37, 80, 68, 70]);
    // The worker-blob fetch falls back to the direct URL when it fails.
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false })));
  });

  it("has the documented defaults", () => {
    expect(READ_PDF_TEXT_MAX_CHARS).toBe(200_000);
    expect(READ_PDF_TEXT_TIMEOUT_MS).toBe(60_000);
    expect(PDF_PAGE_SEPARATOR).toBe("\n\n");
  });

  it("reads the file at the path it was given and hands pdf.js its bytes, with the viewer's transport settings", async () => {
    serve(fakeDoc([["Only page."]]));
    await readPdfText("/lib/Inbox/report.pdf");

    expect(readBinaryFileMock).toHaveBeenCalledWith("/lib/Inbox/report.pdf");
    const source = getDocumentMock.mock.calls[0][0];
    expect(source).toMatchObject({ disableStream: true, disableAutoFetch: true });
    expect(source.data).toBeInstanceOf(Uint8Array);
    expect(Array.from(source.data)).toEqual([37, 80, 68, 70]);
  });

  it("returns the pages in order, each in the viewer's join, with a blank line and a page mark between", async () => {
    const doc = fakeDoc([
      ["Solar  panels", "in winter"],
      ["produce", "", "less."],
      ["Spring brought it back."],
    ]);
    serve(doc);

    const text = await readPdfText("/lib/a.pdf");
    // A form feed where each page ends; the text without them is the pages
    // joined by blank lines, which is what a model is shown.
    expect(text).toBe("Solar panels in winter\f\n\nproduce less.\f\n\nSpring brought it back.");
    expect(withoutPageBreaks(text)).toBe("Solar panels in winter\n\nproduce less.\n\nSpring brought it back.");
    expect(doc.getPage.mock.calls.map(([pageNum]) => pageNum)).toEqual([1, 2, 3]);
  });

  it("leaves out pages that have no text, without doubling the blank line — but still marks them", async () => {
    serve(fakeDoc([["First."], [], [" ", ""], ["Last."]]));
    const text = await readPdfText("/lib/a.pdf");
    // Three marks: "Last." is on page four.
    expect(text).toBe("First.\f\f\f\n\nLast.");
    expect(withoutPageBreaks(text)).toBe("First.\n\nLast.");
  });

  it("resolves to page marks and no text for a scan — no text layer is not an error", async () => {
    const task = serve(fakeDoc([[], [], []]));
    const text = await readPdfText("/lib/scan.pdf");
    expect(text).toBe("\f\f");
    expect(withoutPageBreaks(text)).toBe("");
    expect(task.destroy).toHaveBeenCalledTimes(1);
  });

  it("reads no more pages than it is told to", async () => {
    const doc = fakeDoc([["one"], ["two"], ["three"]]);
    serve(doc);
    expect(await readPdfText("/lib/a.pdf", { maxPages: 2 })).toBe("one\f\n\ntwo");
    expect(doc.getPage).toHaveBeenCalledTimes(2);
  });

  it("stops reading pages once maxChars is reached", async () => {
    const page = "x".repeat(40);
    const doc = fakeDoc([[page], [page], [page], [page], [page]]);
    serve(doc);

    const text = await readPdfText("/lib/long.pdf", { maxChars: 60 });

    // 40 after page one, 82 after page two: the third is never asked for.
    expect(doc.getPage).toHaveBeenCalledTimes(2);
    // And what comes back is never longer than was asked for.
    // The limit is on the text; a page mark is not text.
    expect(text).toBe(`${page}\f\n\n${"x".repeat(18)}`);
    expect(withoutPageBreaks(text)).toHaveLength(60);
  });

  it("reads everything when the document is shorter than maxChars", async () => {
    const doc = fakeDoc([["one"], ["two"]]);
    serve(doc);
    expect(await readPdfText("/lib/short.pdf", { maxChars: 1000 })).toBe("one\f\n\ntwo");
    expect(doc.getPage).toHaveBeenCalledTimes(2);
  });

  it("destroys the loading task once the text has been read", async () => {
    const task = serve(fakeDoc([["Some text."]]));
    await readPdfText("/lib/a.pdf");
    expect(task.destroy).toHaveBeenCalledTimes(1);
  });

  it("destroys the loading task when a page fails, and rejects", async () => {
    const doc = fakeDoc([["Fine."], ["Never read."]]);
    doc.getPage.mockImplementation(async (pageNum: number) => {
      if (pageNum === 2) throw new Error("page 2 is broken");
      return { getTextContent: async () => ({ items: [{ str: "Fine." }] }) };
    });
    const task = serve(doc);

    const error = await failure(readPdfText("/lib/a.pdf"));

    expect(error.reason).toBe("unreadable");
    expect(error.message).toContain("page 2 is broken");
    expect(task.destroy).toHaveBeenCalledTimes(1);
  });

  it("still rejects with the read's own error when destroying fails too", async () => {
    const task = loadTask(Promise.reject(pdfjsException("InvalidPDFException", "Invalid PDF structure.")));
    task.destroy.mockRejectedValue(new Error("worker already gone"));
    getDocumentMock.mockReturnValueOnce(task);

    const error = await failure(readPdfText("/lib/a.pdf"));

    expect(error.reason).toBe("damaged");
    expect(task.destroy).toHaveBeenCalledTimes(1);
  });

  it("rejects for a password-protected PDF, and destroys the loading task", async () => {
    const cause = pdfjsException("PasswordException", "No password given");
    const task = loadTask(Promise.reject(cause));
    getDocumentMock.mockReturnValueOnce(task);

    const error = await failure(readPdfText("/lib/locked.pdf"));

    expect(error.reason).toBe("encrypted");
    expect(error.name).toBe("PdfTextError");
    expect(error.cause).toBe(cause);
    expect(task.destroy).toHaveBeenCalledTimes(1);
  });

  it("rejects for a damaged PDF, and destroys the loading task", async () => {
    const task = loadTask(Promise.reject(pdfjsException("InvalidPDFException", "Invalid PDF structure.")));
    getDocumentMock.mockReturnValueOnce(task);

    const error = await failure(readPdfText("/lib/broken.pdf"));

    expect(error.reason).toBe("damaged");
    expect(error.message).toContain("Invalid PDF structure.");
    expect(task.destroy).toHaveBeenCalledTimes(1);
  });

  it("rejects with an Error when the file cannot be read — the backend's reason is a string", async () => {
    readBinaryFileMock.mockRejectedValue("No such file or directory (os error 2)");

    const error = await failure(readPdfText("/lib/gone.pdf"));

    expect(error.reason).toBe("unreadable");
    expect(error.message).toContain("No such file or directory");
    expect(getDocumentMock).not.toHaveBeenCalled();
  });

  it("rejects with an Error when pdf.js throws something that is not one", async () => {
    const task = loadTask(Promise.reject({ name: "UnknownErrorException", message: "bad xref" }));
    getDocumentMock.mockReturnValueOnce(task);

    const error = await failure(readPdfText("/lib/odd.pdf"));

    expect(error.reason).toBe("unreadable");
    expect(error.message).toContain("bad xref");
  });

  it("rejects after timeoutMs when the document never loads, and destroys the loading task", async () => {
    const task = loadTask(new Promise<FakeDoc>(() => {}));
    getDocumentMock.mockReturnValueOnce(task);

    const error = await failure(readPdfText("/lib/slow.pdf", { timeoutMs: 40 }));

    expect(error.reason).toBe("timeout");
    expect(task.destroy).toHaveBeenCalledTimes(1);
  });

  it("rejects after timeoutMs when a page never arrives, and reads no further", async () => {
    const doc = fakeDoc([["First."], ["Second."], ["Third."]]);
    const stuck = deferred<FakePage>();
    doc.getPage.mockImplementation((pageNum: number) =>
      pageNum === 2
        ? stuck.promise
        : Promise.resolve({ getTextContent: async () => ({ items: [{ str: "First." }] }) }),
    );
    const task = serve(doc);

    const error = await failure(readPdfText("/lib/slow.pdf", { timeoutMs: 40 }));
    expect(error.reason).toBe("timeout");
    expect(task.destroy).toHaveBeenCalledTimes(1);

    // The stuck page turning up afterwards changes nothing.
    stuck.resolve({ getTextContent: async () => ({ items: [{ str: "Second." }] }) });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(doc.getPage).toHaveBeenCalledTimes(2);
    expect(task.destroy).toHaveBeenCalledTimes(1);
  });

  it("hands over the file's bytes once it has them, and reads from bytes it is given instead of the disk", async () => {
    serve(fakeDoc([[""]]));
    let kept: number[] | undefined;
    await readPdfText("/lib/Inbox/scan.pdf", {
      onBytes: (bytes) => {
        kept = bytes;
      },
    });
    expect(kept).toEqual([37, 80, 68, 70]);
    expect(readBinaryFileMock).toHaveBeenCalledTimes(1);

    // The second opening of the same file — a scan's pages as pictures.
    serve(fakeDoc([["Page."]]));
    const again = vi.fn();
    expect(await readPdfPages("/lib/Inbox/scan.pdf", { bytes: kept, onBytes: again }, async () => "Recognised.")).toBe(
      "Recognised.",
    );
    expect(readBinaryFileMock).toHaveBeenCalledTimes(1);
    expect(again).not.toHaveBeenCalled();
    // pdf.js is given a copy each time: it takes the buffer it is handed.
    const [first, second] = getDocumentMock.mock.calls.map(([source]) => source.data);
    expect(Array.from(second)).toEqual([37, 80, 68, 70]);
    expect(second).not.toBe(first);
  });

  it("does not hand over the bytes of a file that arrived after the timeout", async () => {
    const slowRead = deferred<number[]>();
    readBinaryFileMock.mockReturnValue(slowRead.promise);
    const onBytes = vi.fn();

    const error = await failure(readPdfText("/lib/slow-disk.pdf", { timeoutMs: 40, onBytes }));
    expect(error.reason).toBe("timeout");

    slowRead.resolve([37, 80, 68, 70]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Nobody will ask again: a large file's bytes are not kept for nothing.
    expect(onBytes).not.toHaveBeenCalled();
  });

  it("does not open the document at all when the file arrives after the timeout", async () => {
    const slowRead = deferred<number[]>();
    readBinaryFileMock.mockReturnValue(slowRead.promise);

    const error = await failure(readPdfText("/lib/slow-disk.pdf", { timeoutMs: 40 }));
    expect(error.reason).toBe("timeout");

    slowRead.resolve([37, 80, 68, 70]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(getDocumentMock).not.toHaveBeenCalled();
  });

  it("takes the load's own rejection when destroying a timed-out document aborts it", async () => {
    // What real pdf.js does: destroy() rejects the load that was in flight.
    // Vitest fails the run on an unhandled rejection, so this passing — with
    // exit code 0 and no Errors line — is the assertion.
    const load = deferred<FakeDoc>();
    const task = loadTask(load.promise);
    task.destroy.mockImplementation(async () => {
      load.reject(new Error("Loading aborted"));
    });
    getDocumentMock.mockReturnValueOnce(task);

    const error = await failure(readPdfText("/lib/slow.pdf", { timeoutMs: 40 }));

    expect(error.reason).toBe("timeout");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(task.destroy).toHaveBeenCalledTimes(1);
  });

  it("does not time out a read that finishes in time", async () => {
    vi.useFakeTimers();
    try {
      serve(fakeDoc([["Quick."]]));
      const text = await readPdfText("/lib/quick.pdf", { timeoutMs: 1000 });
      expect(text).toBe("Quick.");
      // The deadline timer is gone with the read: nothing is left to fire.
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("joinPdfPages", () => {
  it("marks the end of every page but the last, text or no text", () => {
    expect(joinPdfPages([])).toBe("");
    expect(joinPdfPages(["only"])).toBe("only");
    expect(joinPdfPages(["", ""])).toBe("\f");
    expect(joinPdfPages(["a", "", "b"])).toBe("a\f\f\n\nb");
    // No blank line before the first page that has text.
    expect(joinPdfPages(["", "b"])).toBe("\fb");
  });

  it("is the pages that have text joined by blank lines once the marks are out", () => {
    expect(withoutPageBreaks(joinPdfPages(["a", "", "b", "c", ""]))).toBe("a\n\nb\n\nc");
  });
});

describe("readPdfPages", () => {
  it("gets each page's text the caller's way, and tells it when the caller has stopped waiting", async () => {
    serve(fakeDoc([["ignored"], ["ignored"]]));
    const seen: boolean[] = [];
    const text = await readPdfPages("/lib/a.pdf", {}, async (_page, abandoned) => {
      seen.push(abandoned());
      return `page ${seen.length}`;
    });
    expect(text).toBe("page 1\f\n\npage 2");
    expect(seen).toEqual([false, false]);
  });

  it("turns a failure of the caller's reader into one PdfTextError, and still cleans up", async () => {
    const task = serve(fakeDoc([["x"]]));
    const error = await failure(
      readPdfPages("/lib/a.pdf", {}, async () => {
        throw new Error("recognition failed");
      }),
    );
    expect(error.reason).toBe("unreadable");
    expect(task.destroy).toHaveBeenCalledTimes(1);
  });
});
