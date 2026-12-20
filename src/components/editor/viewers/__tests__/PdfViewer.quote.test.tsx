// @vitest-environment jsdom
/**
 * Opening a PDF at a passage — what a claim on a Knowledge page does. The
 * quote travels as the open document's `scrollToText`; `EditorViewerContainer`
 * hands it to the viewer, which finds it in the page texts, scrolls to its
 * page and marks it in the text layer.
 *
 * pdf.js is mocked the way `PdfViewer.destroy.test.tsx` mocks it, with pages
 * that have text and a `TextLayer` that lays that text out as spans, as the
 * real one does (one span per non-empty text item). jsdom has no layout and
 * no canvas, so what is checked is which words end up marked, on which page,
 * and when — not where the viewport ends up.
 */
import "@/test/tauri-mock";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, waitFor } from "@testing-library/react";

interface FakeItem {
  str: string;
  hasEOL?: boolean;
}

interface FakeLoadTask {
  promise: Promise<unknown>;
  destroy: ReturnType<typeof vi.fn<() => Promise<void>>>;
}

const pdfjs = vi.hoisted(() => {
  /** Documents by the first byte of their "file". */
  const documents = new Map<number, FakeItem[][]>();
  const state = {
    /** When set, the next load waits for it. */
    gate: null as Promise<void> | null,
    /** When set, the next load fails with it. */
    failure: null as Error | null,
    textLayerRenders: 0,
    textReads: 0,
  };
  const loadTasks: FakeLoadTask[] = [];
  const getDocumentMock = vi.fn((source: { data: Uint8Array }): FakeLoadTask => {
    const pages = documents.get(source.data[0]) ?? [];
    const gate = state.gate;
    const failure = state.failure;
    state.gate = null;
    state.failure = null;
    const doc = {
      numPages: pages.length,
      getPage: async (pageNum: number) => ({
        getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale }),
        render: () => ({ promise: Promise.resolve() }),
        getTextContent: async () => {
          state.textReads++;
          return { items: pages[pageNum - 1] };
        },
      }),
    };
    const task: FakeLoadTask = {
      promise: (async () => {
        if (gate) await gate;
        if (failure) throw failure;
        return doc;
      })(),
      destroy: vi.fn(async () => {}),
    };
    loadTasks.push(task);
    return task;
  });
  return { documents, state, loadTasks, getDocumentMock };
});

vi.mock("pdfjs-dist", () => ({
  GlobalWorkerOptions: { workerSrc: "" },
  getDocument: pdfjs.getDocumentMock,
  // As the real text layer: a span per text item that has text, a <br> after
  // an item that ends a line.
  TextLayer: class {
    private readonly items: FakeItem[];
    private readonly container: HTMLElement;
    constructor(options: { textContentSource: { items: FakeItem[] }; container: HTMLElement }) {
      this.items = options.textContentSource.items;
      this.container = options.container;
    }
    async render(): Promise<void> {
      pdfjs.state.textLayerRenders++;
      for (const item of this.items) {
        if (item.str !== "") {
          const span = document.createElement("span");
          span.textContent = item.str;
          this.container.append(span);
        }
        if (item.hasEOL) this.container.append(document.createElement("br"));
      }
    }
  },
}));

vi.mock("@/lib/readablestream-asynciterator-polyfill", () => ({}));

/**
 * Pages are drawn when they scroll into view. `visiblePages` says which ones
 * are in view ("all" by default); `reveal(n)` scrolls one in later.
 */
let visiblePages: Set<number> | "all" = "all";
const liveObservers = new Set<FakeIntersectionObserver>();
class FakeIntersectionObserver {
  private readonly targets = new Set<Element>();
  constructor(private readonly callback: IntersectionObserverCallback) {
    liveObservers.add(this);
  }
  observe(target: Element) {
    this.targets.add(target);
    const pageNum = Number((target as HTMLElement).dataset.pageNum);
    if (visiblePages === "all" || visiblePages.has(pageNum)) {
      queueMicrotask(() => this.report(target));
    }
  }
  unobserve(target: Element) {
    this.targets.delete(target);
  }
  disconnect() {
    this.targets.clear();
    liveObservers.delete(this);
  }
  report(target: Element) {
    if (!this.targets.has(target)) return;
    this.callback(
      [{ isIntersecting: true, target } as IntersectionObserverEntry],
      this as unknown as IntersectionObserver,
    );
  }
}
function reveal(pageNum: number) {
  for (const observer of [...liveObservers]) {
    const target = document.querySelector(`[data-page-num="${pageNum}"]`);
    if (target) observer.report(target);
  }
}
class FakeResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
globalThis.IntersectionObserver = FakeIntersectionObserver as unknown as typeof IntersectionObserver;

import { EditorViewerContainer } from "../../EditorViewerContainer";
import { PdfViewer, type PdfMobileFindHandle, type PdfMobileFindState } from "../PdfViewer";
import { useEditorStore } from "@/stores/editor-store";
import { usePdfStore } from "@/stores/pdf-store";
import { clearAllBinaryData, setBinaryData } from "@/lib/binary-cache";

const REPORT = "/lib/Inbox/panels.pdf";
const OTHER = "/lib/Inbox/rates.pdf";

/** panels.pdf: the passage on page 2 is cut into lines and has a stray space item. */
const PANELS: FakeItem[][] = [
  [{ str: "Panels in winter", hasEOL: true }, { str: "" }, { str: "Most of the year the array" }, { str: "covers the house." }],
  [
    { str: "In the north, production" },
    { str: "fell by half in", hasEOL: true },
    { str: " " },
    { str: "December — and to nothing" },
    { str: "at all under snow." },
  ],
  [{ str: "Spring brought it back." }, { str: "Production fell by half in spring too." }],
];
const RATES: FakeItem[][] = [
  [{ str: "The policy rate" }, { str: "was left unchanged at 2.25 per cent." }],
];

/** Which fake document a path holds: its one byte picks it. */
const FILES: Record<string, number> = { [REPORT]: 1, [OTHER]: 2 };

/** The app's own way in: `openFile` reads the bytes into the cache, then calls `openTab`. */
function open(path: string, quote?: string) {
  const name = path.slice(path.lastIndexOf("/") + 1);
  act(() => {
    setBinaryData(path, new Uint8Array([FILES[path]]));
    useEditorStore.getState().openTab(path, name, "", null, "pdf", undefined, quote);
  });
}

/** Let state that was set from a promise reach the screen (and its effects run). */
async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function pendingQuote(): string | undefined {
  const { openDocuments, activeTabId } = useEditorStore.getState();
  return openDocuments.find((d) => d.id === activeTabId)?.scrollToText;
}

/** What `Editor` does for a document that is not markdown. */
function Shell() {
  const doc = useEditorStore((s) => s.openDocuments.find((d) => d.id === s.activeTabId));
  if (!doc) return null;
  return (
    <EditorViewerContainer
      activeTab={{
        id: doc.id,
        filePath: doc.filePath,
        fileName: doc.fileName,
        fileType: doc.fileType ?? "pdf",
        content: doc.content,
        isDirty: doc.isDirty,
      }}
      focusMode
    />
  );
}

function quoteMarks(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>("mark.pdf-quote-highlight")];
}
function findMarks(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>("mark.pdf-find-highlight:not(.pdf-quote-highlight)")];
}
/** Page number the marks are on (all of them must be on one page). */
function pageOf(marks: HTMLElement[]): number[] {
  return [...new Set(marks.map((m) => Number(m.closest<HTMLElement>("[data-page-num]")?.dataset.pageNum)))];
}
/** The marked words with whitespace taken out — how a quote is compared. */
function squeezed(text: string): string {
  return text.replace(/\s+/g, "").toLowerCase();
}
function markedText(marks: HTMLElement[]): string {
  return squeezed(marks.map((m) => m.textContent ?? "").join(""));
}

async function pagesDrawn(count: number) {
  await waitFor(() => expect(document.querySelectorAll(".textLayer span").length).toBeGreaterThan(0));
  await waitFor(() =>
    expect(
      [...document.querySelectorAll(".textLayer")].filter((layer) => layer.querySelector("span")).length,
    ).toBe(count),
  );
}

function findInput(): HTMLInputElement | null {
  return document.querySelector<HTMLInputElement>('input[type="text"]');
}
function openFindBar() {
  act(() => {
    window.dispatchEvent(new Event("notesage:find-open"));
  });
}
function pressEscape(target: EventTarget = document.body) {
  act(() => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
}

const scrollTo = vi.fn();

describe("PdfViewer — opened at a quoted passage", () => {
  beforeEach(() => {
    pdfjs.documents.clear();
    pdfjs.documents.set(1, PANELS);
    pdfjs.documents.set(2, RATES);
    pdfjs.state.gate = null;
    pdfjs.state.failure = null;
    pdfjs.state.textLayerRenders = 0;
    pdfjs.state.textReads = 0;
    pdfjs.loadTasks.length = 0;
    pdfjs.getDocumentMock.mockClear();
    useEditorStore.setState({ openDocuments: [], activeTabId: null });
    clearAllBinaryData();
    visiblePages = "all";
    liveObservers.clear();
    scrollTo.mockClear();

    // jsdom: no layout, so no scrolling, and no canvas without the `canvas` package.
    Element.prototype.scrollTo = scrollTo as unknown as typeof Element.prototype.scrollTo;
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
      setTransform() {},
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    // The worker-blob fetch falls back to the direct URL when it fails.
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false })));

    usePdfStore.setState({ fitMode: "width", zoomIndex: 7, bookmarks: {} });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("marks the passage on its page across lines and stray whitespace, and uses the quote up", async () => {
    // The quote as the text it was verified against has it: one line, with a
    // line break where the model put one.
    const quote = "production fell by half\nin December — and to nothing at all under snow.";
    open(REPORT, quote);
    render(<Shell />);

    await waitFor(() => expect(quoteMarks().length).toBeGreaterThan(0));
    const marks = quoteMarks();
    expect(pageOf(marks)).toEqual([2]);
    expect(markedText(marks)).toBe(squeezed(quote));
    // Only the passage: "In the north," before it on the same line is not marked.
    expect(marks[0].textContent).toBe("production");
    // Scrolled to it.
    expect(scrollTo).toHaveBeenCalled();
    // Consumed: switching away and back must not jump again.
    expect(pendingQuote()).toBeUndefined();
    // No find bar was opened for it, and nothing is counted as a find match.
    expect(findInput()).toBeNull();
    expect(findMarks()).toHaveLength(0);
  });

  it("waits for a PDF that is still loading, and jumps when it has arrived", async () => {
    let arrive!: () => void;
    pdfjs.state.gate = new Promise<void>((resolve) => {
      arrive = resolve;
    });
    const quote = "Spring brought it back.";
    open(REPORT, quote);
    render(<Shell />);

    await waitFor(() => expect(pdfjs.getDocumentMock).toHaveBeenCalledTimes(1));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    // Still loading: nothing to search yet, and the request is not lost.
    expect(pendingQuote()).toBe(quote);
    expect(quoteMarks()).toHaveLength(0);
    expect(pdfjs.state.textReads).toBe(0);

    await act(async () => {
      arrive();
    });

    await waitFor(() => expect(quoteMarks().length).toBeGreaterThan(0));
    expect(pageOf(quoteMarks())).toEqual([3]);
    expect(markedText(quoteMarks())).toBe(squeezed(quote));
    expect(pendingQuote()).toBeUndefined();
  });

  it("scrolls to the page first when it is not drawn yet, and marks the passage once it is", async () => {
    visiblePages = new Set([1]);
    open(REPORT, "December — and to nothing at all under snow.");
    render(<Shell />);

    // Page 2 is out of view: no text layer, so nothing to mark — but the
    // viewer has gone to the page, and the request is taken.
    await waitFor(() => expect(pendingQuote()).toBeUndefined());
    await waitFor(() => expect(scrollTo).toHaveBeenCalled());
    expect(quoteMarks()).toHaveLength(0);
    const scrollsBefore = scrollTo.mock.calls.length;

    // Scrolling there brings the page into view; it is drawn, then marked.
    await act(async () => {
      reveal(2);
    });
    await waitFor(() => expect(quoteMarks().length).toBeGreaterThan(0));
    expect(pageOf(quoteMarks())).toEqual([2]);
    expect(markedText(quoteMarks())).toBe(squeezed("December — and to nothing at all under snow."));
    // And scrolled to the mark itself.
    expect(scrollTo.mock.calls.length).toBeGreaterThan(scrollsBefore);
  });

  it("goes to the page the passage is on when the text is not in the file — a scan — and marks nothing", async () => {
    visiblePages = new Set([1]);
    // Read by text recognition: these words are in no text layer.
    open(REPORT, "A dividend of four kronor was proposed.\0p3");
    render(<Shell />);

    await waitFor(() => expect(pendingQuote()).toBeUndefined());
    await waitFor(() => expect(scrollTo).toHaveBeenCalled());
    expect(quoteMarks()).toHaveLength(0);
    // Asked for by number: the page from its top, not a third of the way down.
    expect(scrollTo).toHaveBeenLastCalledWith({ top: expect.any(Number), behavior: "auto" });
  });

  it("stays where it is when the page it was given is not in the document", async () => {
    visiblePages = new Set([1]);
    open(REPORT, "Nowhere in the file.\0p99");
    render(<Shell />);
    await waitFor(() => expect(pendingQuote()).toBeUndefined());
    await settle();
    await settle();
    expect(scrollTo).not.toHaveBeenCalled();
    expect(quoteMarks()).toHaveLength(0);
  });

  it("marks the passage where it finds it, whatever page came with it", async () => {
    open(REPORT, "Spring brought it back.\0p1");
    render(<Shell />);
    await waitFor(() => expect(quoteMarks().length).toBeGreaterThan(0));
    expect(pageOf(quoteMarks())).toEqual([3]);
  });

  it("jumps again when another quote is asked for in the document that is already open", async () => {
    open(REPORT, "Spring brought it back.");
    render(<Shell />);
    await waitFor(() => expect(pageOf(quoteMarks())).toEqual([3]));
    const loads = pdfjs.getDocumentMock.mock.calls.length;
    const reads = pdfjs.state.textReads;

    open(REPORT, "Most of the year the array covers the house.");

    await waitFor(() => expect(pageOf(quoteMarks())).toEqual([1]));
    expect(markedText(quoteMarks())).toBe(squeezed("Most of the year the array covers the house."));
    expect(pendingQuote()).toBeUndefined();
    // Same document, same reading of it: not loaded again, its text not read again.
    expect(pdfjs.getDocumentMock.mock.calls.length).toBe(loads);
    expect(pdfjs.state.textReads).toBe(reads);
  });

  it("drops the earlier passage when the next one asked for is not in the file", async () => {
    open(REPORT, "Spring brought it back.");
    render(<Shell />);
    await waitFor(() => expect(pageOf(quoteMarks())).toEqual([3]));

    open(REPORT, "a sentence the report does not contain any more");

    await waitFor(() => expect(pendingQuote()).toBeUndefined());
    await waitFor(() => expect(document.querySelectorAll("mark")).toHaveLength(0));
  });

  it("jumps to the same quote again when it is asked for twice", async () => {
    open(REPORT, "Spring brought it back.");
    render(<Shell />);
    await waitFor(() => expect(quoteMarks().length).toBeGreaterThan(0));
    await settle();
    pressEscape();
    expect(quoteMarks()).toHaveLength(0);

    open(REPORT, "Spring brought it back.");
    await waitFor(() => expect(pageOf(quoteMarks())).toEqual([3]));
  });

  it("marks the first occurrence only", async () => {
    // "fell by half in" is on page 2 and again on page 3.
    open(REPORT, "production fell by half in");
    render(<Shell />);
    await pagesDrawn(3);
    await waitFor(() => expect(quoteMarks().length).toBeGreaterThan(0));
    expect(pageOf(quoteMarks())).toEqual([2]);
    expect(markedText(quoteMarks())).toBe(squeezed("production fell by half in"));
  });

  it("falls back to the opening words when the whole quote is no longer in the file", async () => {
    open(
      REPORT,
      "In the north, production fell by a third every single year, as an older version of this report had it.",
    );
    render(<Shell />);
    await waitFor(() => expect(quoteMarks().length).toBeGreaterThan(0));
    expect(pageOf(quoteMarks())).toEqual([2]);
    expect(markedText(quoteMarks())).toBe(squeezed("In the north, production fell by"));
  });

  it("opens at the top, silently, when the passage is not there at all", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    usePdfStore.setState({ bookmarks: { [REPORT]: { page: 3 } } });
    open(REPORT, "a sentence the report does not contain any more");
    render(<Shell />);

    await pagesDrawn(3);
    await waitFor(() => expect(pendingQuote()).toBeUndefined());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(quoteMarks()).toHaveLength(0);
    expect(findInput()).toBeNull();
    // Not moved: neither to a passage nor to where reading stopped last time.
    expect(scrollTo).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it("still restores the reading position when no passage is asked for", async () => {
    usePdfStore.setState({ bookmarks: { [REPORT]: { page: 3 } } });
    open(REPORT);
    render(<Shell />);
    await pagesDrawn(3);
    await waitFor(() => expect(scrollTo).toHaveBeenCalled());
    expect(quoteMarks()).toHaveLength(0);
  });

  it("goes to the passage, not to where reading stopped, when both are known", async () => {
    usePdfStore.setState({ bookmarks: { [REPORT]: { page: 3 } } });
    open(REPORT, "Most of the year the array covers the house.");
    render(<Shell />);
    await waitFor(() => expect(pageOf(quoteMarks())).toEqual([1]));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    // One move, a smooth one to the mark; the instant jump to the bookmarked page never ran.
    expect(scrollTo.mock.calls.map(([options]) => (options as ScrollToOptions).behavior)).toEqual(["smooth"]);
  });

  it("takes the quote of the document being opened, not of the one it replaces", async () => {
    open(REPORT, "Spring brought it back.");
    render(<Shell />);
    await waitFor(() => expect(pageOf(quoteMarks())).toEqual([3]));

    // Only in rates.pdf. Looked up in the previous document's text it would
    // be "not found" and used up — and the new document would open at the top.
    const quote = "policy rate was left unchanged";
    open(OTHER, quote);

    await waitFor(() => expect(pdfjs.getDocumentMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(markedText(quoteMarks())).toBe(squeezed(quote)));
    expect(pageOf(quoteMarks())).toEqual([1]);
    expect(pendingQuote()).toBeUndefined();
    expect(pdfjs.loadTasks[0].destroy).toHaveBeenCalledTimes(1);
    expect(pdfjs.loadTasks[1].destroy).not.toHaveBeenCalled();
  });

  it("does not leave the quote pending on a PDF that fails to load", async () => {
    pdfjs.state.failure = new Error("Invalid PDF structure.");
    open(REPORT, "Spring brought it back.");
    const { findByText } = render(<Shell />);

    expect(await findByText(/Failed to load PDF/)).toBeTruthy();
    await waitFor(() => expect(pendingQuote()).toBeUndefined());
  });

  it("keeps the passage marked when the pages are drawn again at another zoom", async () => {
    open(REPORT, "Spring brought it back.");
    const { getByLabelText } = render(<Shell />);
    await waitFor(() => expect(quoteMarks().length).toBeGreaterThan(0));
    const drawn = pdfjs.state.textLayerRenders;

    fireEvent.click(getByLabelText("Zoom in"));

    await waitFor(() => expect(pdfjs.state.textLayerRenders).toBeGreaterThanOrEqual(drawn + 3));
    await waitFor(() => expect(markedText(quoteMarks())).toBe(squeezed("Spring brought it back.")));
    expect(pageOf(quoteMarks())).toEqual([3]);
  });

  it("clears the passage on Escape", async () => {
    open(REPORT, "Spring brought it back.");
    render(<Shell />);
    await waitFor(() => expect(quoteMarks().length).toBeGreaterThan(0));
    await settle();

    pressEscape();

    expect(quoteMarks()).toHaveLength(0);
    expect(document.querySelectorAll("mark")).toHaveLength(0);
    // The words are still there, unmarked and in one piece.
    expect(document.querySelector('[data-page-num="3"] .textLayer span')?.textContent).toBe("Spring brought it back.");
  });

  it("leaves the passage alone when Escape was typed into something outside the viewer", async () => {
    open(REPORT, "Spring brought it back.");
    render(<Shell />);
    await waitFor(() => expect(quoteMarks().length).toBeGreaterThan(0));
    await settle();

    const field = document.createElement("input");
    document.body.append(field);
    pressEscape(field);
    expect(quoteMarks().length).toBeGreaterThan(0);
    field.remove();
  });

  it("gives way to the user's own search, and Escape then clears that as find always has", async () => {
    open(REPORT, "Spring brought it back.");
    render(<Shell />);
    await waitFor(() => expect(quoteMarks().length).toBeGreaterThan(0));

    // Opening the find bar alone does not disturb the passage…
    openFindBar();
    const input = await waitFor(() => {
      const found = findInput();
      expect(found).not.toBeNull();
      return found as HTMLInputElement;
    });
    expect(input.value).toBe("");
    expect(quoteMarks().length).toBeGreaterThan(0);

    // …searching does: the marks are the find's now.
    fireEvent.change(input, { target: { value: "fell by half" } });
    await waitFor(() => expect(findMarks().length).toBeGreaterThan(0));
    expect(quoteMarks()).toHaveLength(0);
    expect(pageOf(findMarks())).toEqual([2, 3]);
    await waitFor(() => expect(document.body.textContent).toContain("1 of 2"));

    pressEscape(input);
    await waitFor(() => expect(findInput()).toBeNull());
    expect(document.querySelectorAll("mark")).toHaveLength(0);
  });

  it("clears the passage when the find bar is closed with Escape before anything was typed", async () => {
    open(REPORT, "Spring brought it back.");
    render(<Shell />);
    await waitFor(() => expect(quoteMarks().length).toBeGreaterThan(0));

    openFindBar();
    await waitFor(() => expect(findInput()).not.toBeNull());
    pressEscape();

    await waitFor(() => expect(findInput()).toBeNull());
    expect(document.querySelectorAll("mark")).toHaveLength(0);
  });

  it("closes a find in progress when a passage is asked for, and marks the passage instead", async () => {
    open(REPORT);
    render(<Shell />);
    await pagesDrawn(3);
    openFindBar();
    const input = await waitFor(() => {
      const found = findInput();
      expect(found).not.toBeNull();
      return found as HTMLInputElement;
    });
    fireEvent.change(input, { target: { value: "spring" } });
    await waitFor(() => expect(findMarks().length).toBe(2));

    open(REPORT, "Most of the year the array covers the house.");

    await waitFor(() => expect(pageOf(quoteMarks())).toEqual([1]));
    expect(findMarks()).toHaveLength(0);
    expect(findInput()).toBeNull();
  });
});

describe("PdfViewer — find is what it was", () => {
  beforeEach(() => {
    pdfjs.documents.clear();
    pdfjs.documents.set(1, PANELS);
    pdfjs.state.gate = null;
    pdfjs.state.failure = null;
    pdfjs.loadTasks.length = 0;
    pdfjs.getDocumentMock.mockClear();
    clearAllBinaryData();
    setBinaryData(REPORT, new Uint8Array([1]));
    visiblePages = "all";
    liveObservers.clear();
    scrollTo.mockClear();
    Element.prototype.scrollTo = scrollTo as unknown as typeof Element.prototype.scrollTo;
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
      setTransform() {},
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false })));
    usePdfStore.setState({ fitMode: "width", zoomIndex: 7, bookmarks: {} });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("counts matches over all pages, marks them, steps through them, and clears on close", async () => {
    render(<PdfViewer filePath={REPORT} fileName="panels.pdf" />);
    await pagesDrawn(3);
    openFindBar();
    const input = await waitFor(() => {
      const found = findInput();
      expect(found).not.toBeNull();
      return found as HTMLInputElement;
    });

    fireEvent.change(input, { target: { value: "PRODUCTION" } });
    await waitFor(() => expect(document.body.textContent).toContain("1 of 2"));
    expect(findMarks().map((m) => m.textContent)).toEqual(["production", "Production"]);
    expect(pageOf(findMarks())).toEqual([2, 3]);
    expect(document.querySelectorAll("mark.pdf-find-highlight-active")).toHaveLength(1);
    expect(document.querySelector("mark.pdf-quote-highlight")).toBeNull();

    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(document.body.textContent).toContain("2 of 2"));
    expect(document.querySelector("mark.pdf-find-highlight-active")?.textContent).toBe("Production");

    // A literal search does not look past a whitespace difference (unchanged).
    fireEvent.change(input, { target: { value: "production  fell" } });
    await waitFor(() => expect(document.body.textContent).toContain("No results"));
    expect(findMarks()).toHaveLength(0);

    fireEvent.change(input, { target: { value: "array" } });
    await waitFor(() => expect(document.body.textContent).toContain("1 of 1"));
    pressEscape(input);
    await waitFor(() => expect(findInput()).toBeNull());
    expect(document.querySelectorAll("mark")).toHaveLength(0);
  });

  it("takes a passage as props too, and the mobile island settling on an empty query does not wipe it", async () => {
    // The mobile Reader has no editor store; the viewer's contract is the two props.
    const consumed = vi.fn();
    const { rerender } = render(
      <PdfViewer
        filePath={REPORT}
        fileName="panels.pdf"
        mobileChrome
        nativeFind
        jumpToText="Spring brought it back."
        onJumpToTextConsumed={consumed}
      />,
    );
    await waitFor(() => expect(quoteMarks().length).toBeGreaterThan(0));
    expect(consumed).toHaveBeenCalledTimes(1);
    rerender(<PdfViewer filePath={REPORT} fileName="panels.pdf" mobileChrome nativeFind onJumpToTextConsumed={consumed} />);

    // The island reports its (empty) query 200 ms after mounting.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect(markedText(quoteMarks())).toBe(squeezed("Spring brought it back."));
    expect(consumed).toHaveBeenCalledTimes(1);
  });

  it("drives the mobile find through mobileFindRef and reports its state", async () => {
    const handle: { current: PdfMobileFindHandle | null } = { current: null };
    const states: PdfMobileFindState[] = [];
    const { unmount } = render(
      <PdfViewer
        filePath={REPORT}
        fileName="panels.pdf"
        mobileChrome
        nativeFind
        mobileFindRef={handle}
        onMobileFindState={(s) => states.push(s)}
      />,
    );
    await pagesDrawn(3);
    expect(handle.current).not.toBeNull();

    act(() => handle.current?.setQuery("production"));
    await waitFor(() => expect(states[states.length - 1]).toMatchObject({ current: 0, total: 2, pages: 3 }));
    expect(findMarks()).toHaveLength(2);

    act(() => handle.current?.next());
    await waitFor(() => expect(states[states.length - 1]).toMatchObject({ current: 1, total: 2 }));

    act(() => handle.current?.setQuery(""));
    await waitFor(() => expect(states[states.length - 1]).toMatchObject({ current: -1, total: 0 }));
    expect(document.querySelectorAll("mark")).toHaveLength(0);

    unmount();
    expect(handle.current).toBeNull();
    expect(pdfjs.loadTasks[0].destroy).toHaveBeenCalledTimes(1);
  });
});
