// @vitest-environment jsdom
/**
 * `readScannedPdfText` with pdf.js mocked: which pages are drawn and
 * recognised, how the recognised pages are joined, where it stops, and that
 * a failure is one `PdfTextError`. And `renderPageImage` against a stubbed
 * canvas: the size a page is drawn at, the white ground, the clean-up.
 *
 * Text recognition itself is the Mac's (`ocr_recognize_image`); its test is
 * in `src-tauri/src/commands/ocr.rs` and runs on macOS.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PDFPageProxy } from "pdfjs-dist";

interface FakeDoc {
  numPages: number;
  getPage: ReturnType<typeof vi.fn<(pageNum: number) => Promise<{ pageNum: number }>>>;
}

const { getDocumentMock, readBinaryFileMock, ocrRecognizeImageMock } = vi.hoisted(() => ({
  getDocumentMock: vi.fn<(source: { data: Uint8Array }) => { promise: Promise<FakeDoc>; destroy: () => Promise<void> }>(),
  readBinaryFileMock: vi.fn<(path: string) => Promise<number[]>>(),
  ocrRecognizeImageMock: vi.fn<(image: string) => Promise<string>>(),
}));

vi.mock("pdfjs-dist", () => ({
  getDocument: getDocumentMock,
  GlobalWorkerOptions: { workerSrc: "" },
}));
vi.mock("@/lib/readablestream-asynciterator-polyfill", () => ({}));
vi.mock("@/lib/pdfjs-worker", () => ({ ensurePdfWorker: async () => {} }));
vi.mock("@/lib/tauri", () => ({
  tauriApi: {
    readBinaryFile: (path: string) => readBinaryFileMock(path),
    ocrRecognizeImage: (image: string) => ocrRecognizeImageMock(image),
  },
}));

import { OCR_GIVE_UP_AFTER, OCR_MAX_PAGES, OCR_PAGE_PIXELS, readScannedPdfText, renderPageImage } from "../pdf-ocr";
import { PdfTextError } from "../pdf-text";

function serve(pageCount: number) {
  const doc: FakeDoc = {
    numPages: pageCount,
    getPage: vi.fn(async (pageNum: number) => ({ pageNum })),
  };
  const destroy = vi.fn(async () => {});
  getDocumentMock.mockReturnValueOnce({ promise: Promise.resolve(doc), destroy });
  return { doc, destroy };
}

/** The page number a fake page was made for. */
function numberOf(page: PDFPageProxy): number {
  return (page as unknown as { pageNum: number }).pageNum;
}

beforeEach(() => {
  getDocumentMock.mockReset();
  readBinaryFileMock.mockReset();
  readBinaryFileMock.mockResolvedValue([37, 80, 68, 70]);
  ocrRecognizeImageMock.mockReset();
});

describe("readScannedPdfText", () => {
  it("draws each page, recognises its picture, and joins the pages like a text layer", async () => {
    serve(3);
    const render = vi.fn(async (page: PDFPageProxy) => `picture-${numberOf(page)}`);
    const recognize = vi.fn(async (image: string) =>
      image === "picture-2" ? "" : `  Text of ${image}.\n`,
    );

    const text = await readScannedPdfText("/lib/scan.pdf", { render, recognize });

    expect(render).toHaveBeenCalledTimes(3);
    expect(recognize.mock.calls.map(([image]) => image)).toEqual(["picture-1", "picture-2", "picture-3"]);
    // Page two had nothing on it: its mark is there, its text is not.
    expect(text).toBe("Text of picture-1.\f\f\n\nText of picture-3.");
  });

  it("reads the scan from the bytes it is given, without bringing the file over again", async () => {
    serve(1);
    const text = await readScannedPdfText("/lib/scan.pdf", {
      bytes: [37, 80, 68, 70, 45],
      render: async () => "p",
      recognize: async () => "Recognised.",
    });
    expect(text).toBe("Recognised.");
    expect(readBinaryFileMock).not.toHaveBeenCalled();
    expect(Array.from(getDocumentMock.mock.calls[0][0].data)).toEqual([37, 80, 68, 70, 45]);
  });

  it("asks the backend to recognise when nothing else is given", async () => {
    serve(1);
    ocrRecognizeImageMock.mockResolvedValue("Recognised on this Mac.");
    const text = await readScannedPdfText("/lib/scan.pdf", { render: async () => "base64-jpeg" });
    expect(ocrRecognizeImageMock).toHaveBeenCalledWith("base64-jpeg");
    expect(text).toBe("Recognised on this Mac.");
  });

  it(`reads no more than the first ${OCR_MAX_PAGES} pages of a long scan`, async () => {
    const { doc } = serve(OCR_MAX_PAGES + 25);
    const render = vi.fn(async () => "p");
    await readScannedPdfText("/lib/long.pdf", { render, recognize: async () => "x" });
    expect(render).toHaveBeenCalledTimes(OCR_MAX_PAGES);
    expect(doc.getPage).toHaveBeenCalledTimes(OCR_MAX_PAGES);
  });

  it("stops once it has as much text as it was asked for", async () => {
    serve(10);
    const render = vi.fn(async () => "p");
    const text = await readScannedPdfText("/lib/a.pdf", {
      render,
      recognize: async () => "x".repeat(40),
      maxChars: 60,
    });
    expect(render).toHaveBeenCalledTimes(2);
    expect(text.replace(/\f/g, "")).toHaveLength(60);
  });

  it("is one PdfTextError when recognising fails, with the document let go", async () => {
    const { destroy } = serve(2);
    const attempt = readScannedPdfText("/lib/a.pdf", {
      render: async () => "p",
      recognize: async () => {
        throw new Error("Text recognition is not available on this system");
      },
    });
    await expect(attempt).rejects.toBeInstanceOf(PdfTextError);
    await expect(attempt).rejects.toMatchObject({ reason: "unreadable" });
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it("takes a page that cannot be read as a page without text, and reads the rest", async () => {
    serve(3);
    const text = await readScannedPdfText("/lib/a.pdf", {
      render: async (page) => `picture-${numberOf(page)}`,
      recognize: async (image) => {
        if (image === "picture-2") throw new Error("The picture could not be read");
        return `Text of ${image}.`;
      },
    });
    expect(text).toBe("Text of picture-1.\f\f\n\nText of picture-3.");
  });

  it("reads on after a first page that cannot be drawn", async () => {
    serve(2);
    const text = await readScannedPdfText("/lib/a.pdf", {
      render: async (page) => {
        if (numberOf(page) === 1) throw new Error("The page could not be drawn");
        return "picture";
      },
      recognize: async () => "Second page.",
    });
    expect(text).toBe("\fSecond page.");
  });

  it("does not draw the whole scan to learn that none of it can be read", async () => {
    const { destroy } = serve(OCR_GIVE_UP_AFTER + 10);
    const render = vi.fn(async () => "p");
    const attempt = readScannedPdfText("/lib/a.pdf", {
      render,
      recognize: async () => {
        throw new Error("Text recognition is not available on this system");
      },
    });
    await expect(attempt).rejects.toMatchObject({ reason: "unreadable" });
    expect(render).toHaveBeenCalledTimes(OCR_GIVE_UP_AFTER);
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it("stops before the next page once it is no longer wanted", async () => {
    const { destroy } = serve(5);
    let stopped = false;
    const render = vi.fn(async () => "p");
    const recognize = vi.fn(async () => {
      stopped = true;
      return "First page.";
    });
    const attempt = readScannedPdfText("/lib/a.pdf", { render, recognize, stopped: () => stopped });
    await expect(attempt).rejects.toBeInstanceOf(PdfTextError);
    expect(render).toHaveBeenCalledTimes(1);
    expect(recognize).toHaveBeenCalledTimes(1);
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it("does not ask for a recognition after it was stopped while a page was being drawn", async () => {
    serve(2);
    let stopped = false;
    const recognize = vi.fn(async () => "never");
    const attempt = readScannedPdfText("/lib/a.pdf", {
      render: async () => {
        stopped = true;
        return "p";
      },
      recognize,
      stopped: () => stopped,
    });
    await expect(attempt).rejects.toBeInstanceOf(PdfTextError);
    expect(recognize).not.toHaveBeenCalled();
  });

  it("gives up after its time, and does not ask for a recognition nobody is waiting for", async () => {
    vi.useFakeTimers();
    try {
      serve(3);
      let release!: (image: string) => void;
      const render = vi.fn(
        () =>
          new Promise<string>((resolve) => {
            release = resolve;
          }),
      );
      const recognize = vi.fn(async () => "never");
      const attempt = readScannedPdfText("/lib/slow.pdf", { render, recognize, timeoutMs: 1000 });
      const settled = expect(attempt).rejects.toMatchObject({ reason: "timeout" });
      await vi.advanceTimersByTimeAsync(1001);
      await settled;
      // The page that was being drawn finishes afterwards.
      release("late");
      await vi.advanceTimersByTimeAsync(0);
      expect(recognize).not.toHaveBeenCalled();
      expect(render).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("renderPageImage", () => {
  const fillRect = vi.fn();
  let fillStyleAtFill = "";
  const context = {
    set fillStyle(value: string) {
      fillStyleAtFill = value;
    },
    fillRect,
  };
  const order: string[] = [];

  beforeEach(() => {
    order.length = 0;
    fillRect.mockReset();
    fillRect.mockImplementation(() => order.push("fill"));
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      context as unknown as CanvasRenderingContext2D,
    );
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(function (callback, type) {
      order.push(`encode:${type}`);
      callback(new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: "image/jpeg" }));
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function fakePage(width: number, height: number) {
    const canvases: HTMLCanvasElement[] = [];
    const page = {
      getViewport: ({ scale }: { scale: number }) => ({ width: width * scale, height: height * scale, scale }),
      render: vi.fn(({ canvas }: { canvas: HTMLCanvasElement }) => {
        canvases.push(canvas);
        order.push(`render:${canvas.width}x${canvas.height}`);
        return { promise: Promise.resolve() };
      }),
      cleanup: vi.fn(),
    };
    return { page, canvases };
  }

  it("draws a page with its longer side at the size asked for, on white, as a JPEG", async () => {
    // US Letter in points.
    const { page, canvases } = fakePage(612, 792);
    const image = await renderPageImage(page as unknown as PDFPageProxy);

    expect(order).toEqual(["fill", `render:${Math.round((612 * OCR_PAGE_PIXELS) / 792)}x${OCR_PAGE_PIXELS}`, "encode:image/jpeg"]);
    expect(fillStyleAtFill).toBe("#ffffff");
    // The bytes of the picture, base64 and nothing else (no data: prefix).
    expect(image).toBe(btoa(String.fromCharCode(0xff, 0xd8, 0xff, 0xd9)));
    // The canvas gives its memory back and the page its resources.
    expect([canvases[0].width, canvases[0].height]).toEqual([0, 0]);
    expect(page.cleanup).toHaveBeenCalledTimes(1);
  });

  it("does not blow a tiny page up without limit", async () => {
    const { page } = fakePage(50, 20);
    await renderPageImage(page as unknown as PDFPageProxy);
    // Four times its size at most.
    expect(order[1]).toBe("render:200x80");
  });

  it("cleans up when the page cannot be drawn", async () => {
    const { page } = fakePage(612, 792);
    page.render.mockImplementation(() => ({ promise: Promise.reject(new Error("bad page")) }));
    await expect(renderPageImage(page as unknown as PDFPageProxy)).rejects.toThrow("bad page");
    expect(page.cleanup).toHaveBeenCalledTimes(1);
  });
});
