import { useEffect, useRef, useState, useCallback } from "react";
import {
  ZoomIn,
  ZoomOut,
  RectangleVertical,
  SquareDashedBottom,
  ChevronLeft,
  ChevronRight,
  Search,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { getBinaryData } from "@/lib/binary-cache";
import { FindBar } from "@/components/editor/FindBar";
import { ViewerToolbarPill } from "./ViewerToolbarPill";
import { SearchIsland } from "@/components/mobile/Chrome";
import { usePdfStore } from "@/stores/pdf-store";
import { registerZoomController } from "@/hooks/useEditorZoom";
import { cn } from "@/lib/utils";
import "@/lib/readablestream-asynciterator-polyfill"; // WebKit lacks ReadableStream async iteration; pdf.js getTextContent needs it
import * as pdfjsLib from "pdfjs-dist";
import { ensurePdfWorker } from "@/lib/pdfjs-worker";
import { parseQuoteHint } from "@/lib/knowledge/locate-quote";
import {
  extractPageText,
  findExactRanges,
  findLooseRanges,
  findMatches,
  locateQuoteInPages,
  type PageText,
  type PdfQuoteLocation,
  type PdfSearchMatch,
} from "@/lib/pdf-page-text";

interface PdfViewerProps {
  filePath: string;
  fileName: string;
  /**
   * iOS island chrome instead of the desktop pill + FindBar (issue #581):
   * search lives in the bottom-center SearchIsland (collapsed status = the
   * page indicator, Files-style), zoom is fit-width, and the mobile Reader
   * owns the back island. Nothing from the desktop toolbar renders.
   */
  mobileChrome?: boolean;
  /** When the native chrome owns search, the CSS island is not rendered and
   * the viewer is driven through `mobileFindRef` instead. */
  nativeFind?: boolean;
  /** Imperative find handle for the native search island (mobile). */
  mobileFindRef?: React.MutableRefObject<PdfMobileFindHandle | null>;
  /** Live find/page state for the native island's counter + status. */
  onMobileFindState?: (s: PdfMobileFindState) => void;
  /**
   * Open at a passage (a claim on a Knowledge page leads here): once the
   * document is loaded the viewer scrolls to this text and marks it. Pending
   * until `onJumpToTextConsumed` is called; the owner clears it then, and sets
   * it again for the next passage — also in a document that is already open.
   */
  jumpToText?: string;
  /** The viewer has taken `jumpToText` (found or not): forget it. */
  onJumpToTextConsumed?: () => void;
}

export interface PdfMobileFindHandle {
  setQuery: (q: string) => void;
  next: () => void;
  prev: () => void;
}

export interface PdfMobileFindState {
  current: number;
  total: number;
  page: number;
  pages: number;
}

const ZOOM_STEPS = [
  0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0,
  2.5, 3.0, 4.0,
];
const DEFAULT_ZOOM_INDEX = 7; // 1.0

type FitMode = "width" | "page" | null;

const PAGE_GAP = 16;

/**
 * Extract searchable text from all pages, each with the join the app reads a
 * PDF with everywhere (`extractPageText` — Knowledge verifies quotes against
 * the same text, which is why a quote can be found here again).
 */
async function extractAllPageText(
  pdf: pdfjsLib.PDFDocumentProxy,
): Promise<PageText[]> {
  const pages: PageText[] = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    pages.push({ pageNum: i, text: await extractPageText(page) });
  }
  return pages;
}

/**
 * Render a pdfjs TextLayer into a container div for the given page.
 * The TextLayer creates invisible, positioned <span> elements that overlay
 * the canvas, enabling text selection and DOM-based search highlighting.
 */
async function renderTextLayer(
  page: pdfjsLib.PDFPageProxy,
  viewport: pdfjsLib.PageViewport,
  container: HTMLDivElement,
): Promise<pdfjsLib.TextLayer> {
  container.innerHTML = "";
  const textContentSource = await page.getTextContent();
  const textLayer = new pdfjsLib.TextLayer({
    textContentSource,
    container,
    viewport,
  });
  await textLayer.render();
  return textLayer;
}

/** Class on the marks of a quoted passage, on top of `pdf-find-highlight`. */
const QUOTE_MARK_CLASS = "pdf-quote-highlight";

interface HighlightOptions {
  /**
   * Match with whitespace ignored (`findLooseRanges`) rather than literally.
   * A passage of several lines only matches this way: the spans here are
   * joined with a single space each, the page text collapses runs of them,
   * and a quote has its own idea of where the spaces are.
   */
  loose?: boolean;
  /** Mark the first occurrence only. */
  firstOnly?: boolean;
  /** Extra class for the marks. */
  className?: string;
}

/**
 * Walk through a text layer's DOM spans, concatenate their text with spaces
 * (matching the text extraction logic), find all matches in the concatenated
 * text, and highlight by wrapping matched portions in <mark> elements.
 *
 * Returns one <mark> element per match (the first span segment of each match).
 * This ensures the DOM highlight count matches the text-based match count.
 */
function highlightTextLayerMatches(
  container: HTMLDivElement,
  query: string,
  options: HighlightOptions = {},
): HTMLElement[] {
  if (!query.trim()) return [];

  // Collect text-bearing spans (skip structural wrappers)
  const spans: HTMLSpanElement[] = [];
  const collectSpans = (node: Element) => {
    for (const child of node.children) {
      if (child.tagName === "BR") continue;
      if (child.classList.contains("markedContent")) {
        collectSpans(child);
      } else if (child.tagName === "SPAN") {
        spans.push(child as HTMLSpanElement);
      }
    }
  };
  collectSpans(container);
  if (spans.length === 0) return [];

  // Build concatenated text with spaces between spans, matching extractAllPageText
  // Also build a character map: for each char position in fullText, record (spanIdx, charOffset)
  // Spaces between spans get spanIdx = -1.
  const charMap: Array<{ spanIdx: number; offset: number }> = [];
  let fullText = "";

  for (let i = 0; i < spans.length; i++) {
    const text = spans[i].textContent || "";
    if (i > 0) {
      fullText += " ";
      charMap.push({ spanIdx: -1, offset: -1 });
    }
    for (let j = 0; j < text.length; j++) {
      charMap.push({ spanIdx: i, offset: j });
    }
    fullText += text;
  }

  // Find all match positions in the concatenated text. The page text the
  // match count comes from has its whitespace collapsed; this text keeps the
  // charMap mapping instead, so a literal search is done on the raw text
  // (single-word queries won't be affected by whitespace differences). A
  // loose search has no such gap: with whitespace out of the comparison this
  // text and the page text are the same string.
  let matchRanges = options.loose
    ? findLooseRanges(fullText, query)
    : findExactRanges(fullText, query);
  if (options.firstOnly) matchRanges = matchRanges.slice(0, 1);
  if (matchRanges.length === 0) return [];

  // For each span, collect segments that need to be wrapped in <mark>
  type MarkSegment = { startOffset: number; endOffset: number; matchIdx: number };
  const spanSegments = new Map<number, MarkSegment[]>();

  for (let mi = 0; mi < matchRanges.length; mi++) {
    const { start, end } = matchRanges[mi];
    for (let pos = start; pos < end; pos++) {
      const { spanIdx, offset } = charMap[pos];
      if (spanIdx === -1) continue; // inter-span space

      if (!spanSegments.has(spanIdx)) spanSegments.set(spanIdx, []);
      const segs = spanSegments.get(spanIdx)!;
      const last = segs[segs.length - 1];

      if (last && last.matchIdx === mi && last.endOffset === offset) {
        // Extend current segment
        last.endOffset = offset + 1;
      } else {
        // Start new segment
        segs.push({ startOffset: offset, endOffset: offset + 1, matchIdx: mi });
      }
    }
  }

  // Rebuild affected spans with <mark> wrappers
  const primaryMarks = new Map<number, HTMLElement>(); // matchIdx → first mark

  for (const [spanIdx, segments] of spanSegments) {
    const span = spans[spanIdx];
    const text = span.textContent || "";

    const frag = document.createDocumentFragment();
    let lastEnd = 0;

    for (const seg of segments) {
      if (seg.startOffset > lastEnd) {
        frag.appendChild(document.createTextNode(text.slice(lastEnd, seg.startOffset)));
      }
      const mark = document.createElement("mark");
      mark.className = options.className
        ? `pdf-find-highlight ${options.className}`
        : "pdf-find-highlight";
      mark.textContent = text.slice(seg.startOffset, seg.endOffset);
      frag.appendChild(mark);

      if (!primaryMarks.has(seg.matchIdx)) {
        primaryMarks.set(seg.matchIdx, mark);
      }
      lastEnd = seg.endOffset;
    }

    if (lastEnd < text.length) {
      frag.appendChild(document.createTextNode(text.slice(lastEnd)));
    }

    span.textContent = "";
    span.appendChild(frag);
  }

  // Return one primary mark per match, in match order
  const highlights: HTMLElement[] = [];
  for (let mi = 0; mi < matchRanges.length; mi++) {
    const mark = primaryMarks.get(mi);
    if (mark) highlights.push(mark);
  }
  return highlights;
}

/**
 * Clear all highlights from a text layer container.
 */
function clearTextLayerHighlights(container: HTMLDivElement) {
  const marks = container.querySelectorAll("mark.pdf-find-highlight");
  for (const mark of marks) {
    const parent = mark.parentNode;
    if (parent) {
      parent.replaceChild(document.createTextNode(mark.textContent || ""), mark);
      // Normalize to merge adjacent text nodes
      parent.normalize();
    }
  }
}

export function PdfViewer({
  filePath,
  fileName,
  mobileChrome = false,
  nativeFind = false,
  mobileFindRef,
  onMobileFindState,
  jumpToText,
  onJumpToTextConsumed,
}: PdfViewerProps) {
  const viewerRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const canvasRefs = useRef<Map<number, HTMLCanvasElement>>(new Map());
  const textLayerRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const pdfStore = usePdfStore();
  const [pdf, setPdf] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [totalPages, setTotalPages] = useState(0);
  const [currentPage, setCurrentPage] = useState(1);
  const [zoomIndex, setZoomIndex] = useState(pdfStore.zoomIndex);
  const [fitMode, setFitMode] = useState<FitMode>(pdfStore.fitMode);
  const [error, setError] = useState<string | null>(null);
  const renderingPages = useRef<Set<number>>(new Set());
  const renderedScales = useRef<Map<number, number>>(new Map());
  const pageHeights = useRef<Map<number, number>>(new Map());
  const textLayerScales = useRef<Map<number, number>>(new Map());
  // Counter to trigger re-renders when scale changes (for fit modes + resize)
  const [scaleVersion, setScaleVersion] = useState(0);
  // Base page dimensions (from page 1 at scale=1) for placeholder sizing
  const [pageBaseDims, setPageBaseDims] = useState<{ width: number; height: number } | null>(null);

  // Search state
  const [findBarOpen, setFindBarOpen] = useState(false);
  const [searchMatches, setSearchMatches] = useState<PdfSearchMatch[]>([]);
  const [searchCurrentIndex, setSearchCurrentIndex] = useState(-1);
  // Page texts are extracted once per document, on the first search or the
  // first passage to jump to, and shared by both.
  const pageTextsTaskRef = useRef<{
    pdf: pdfjsLib.PDFDocumentProxy;
    promise: Promise<PageText[]>;
  } | null>(null);
  const lastSearchQueryRef = useRef("");
  // All <mark> elements across all pages, for navigating between matches
  const highlightMarksRef = useRef<HTMLElement[]>([]);
  // Ref mirrors of state for access from renderPage callback (avoids stale closures)
  const searchMatchesRef = useRef<PdfSearchMatch[]>([]);
  // Pending navigation: execute after a specific page finishes rendering
  const pendingNavRef = useRef<{ pageNum: number; execute: () => void } | null>(null);

  // Jump to a passage (`jumpToText`). The marked passage shares the find's
  // <mark> pipeline but not its state: no query, no match count, no find bar.
  // It and a find never show together — whichever came last owns the marks.
  const quoteHighlightRef = useRef<PdfQuoteLocation | null>(null);
  // Mirrors "a passage is marked", for the Escape listener.
  const [quoteActive, setQuoteActive] = useState(false);
  // Bumped whenever a jump in flight must not land any more: a newer jump,
  // the user's own search, the document changing.
  const quoteRequestRef = useRef(0);
  // The document that is loaded AND laid out (placeholder sizes known), with
  // the path it was loaded for — `pdf` alone is, for one commit after
  // `filePath` changes, still the previous document.
  const [laidOut, setLaidOut] = useState<{
    doc: pdfjsLib.PDFDocumentProxy;
    filePath: string;
  } | null>(null);
  const jumpToTextRef = useRef(jumpToText);
  const onJumpConsumedRef = useRef(onJumpToTextConsumed);
  useEffect(() => {
    jumpToTextRef.current = jumpToText;
    onJumpConsumedRef.current = onJumpToTextConsumed;
  });
  const findBarOpenRef = useRef(false);
  useEffect(() => {
    findBarOpenRef.current = findBarOpen;
  }, [findBarOpen]);

  const zoom = ZOOM_STEPS[zoomIndex];

  // Load the PDF document
  useEffect(() => {
    const data = getBinaryData(filePath);
    if (!data) {
      setError("No PDF data available");
      return;
    }

    let cancelled = false;
    let loadTask: ReturnType<typeof pdfjsLib.getDocument> | null = null;
    const startLoad = async () => {
    await ensurePdfWorker(pdfjsLib);
    if (cancelled) return;
    loadTask = pdfjsLib.getDocument({
      data: data.slice(),
      // Disable ReadableStream transport — WKWebView doesn't fully support it
      disableStream: true,
      disableAutoFetch: true,
    });

    loadTask.promise
      .then(async (doc) => {
        if (cancelled) return;
        setPdf(doc);
        setTotalPages(doc.numPages);
        setCurrentPage(1);
        setError(null);
        // Reset rendering state for new document
        restoredRef.current = false;
        renderingPages.current.clear();
        renderedScales.current.clear();
        pageHeights.current.clear();
        canvasRefs.current.clear();
        textLayerRefs.current.clear();
        textLayerScales.current.clear();
        pageTextsTaskRef.current = null;
        // Get base page dimensions for placeholder sizing
        try {
          const page1 = await doc.getPage(1);
          const vp = page1.getViewport({ scale: 1 });
          if (!cancelled) setPageBaseDims({ width: vp.width, height: vp.height });
        } catch { /* ignore */ }
        // Same batch as the dimensions: a jump to a passage waits for this,
        // so that it scrolls among pages that already have their sizes.
        if (!cancelled) setLaidOut({ doc, filePath });
      })
      .catch((err) => {
        if (cancelled) return;
        setError(`Failed to load PDF: ${err.message}`);
      });
    };
    void startLoad();

    return () => {
      cancelled = true;
      // A marked passage, and a jump still waiting for the page texts, belong
      // to the document that is going away.
      quoteRequestRef.current++;
      quoteHighlightRef.current = null;
      setQuoteActive(false);
      setLaidOut(null);
      // `destroy()` lives on the loading task: it terminates the dedicated
      // pdf.js worker this load spawned and releases the parsed document, its
      // page/font caches and the copied buffer. Without it every mount and
      // every `filePath` change leaked all of that (audit 2026-11-22 §1).
      // The same call covers a load still in flight and a document already
      // handed to state, so drop the state too — it must never hold a
      // destroyed document.
      if (loadTask) {
        setPdf(null);
        void loadTask.destroy().catch(() => {});
      }
    };
  }, [filePath]);

  // Compute the effective scale for a given page
  const getEffectiveScale = useCallback(
    (pageWidth: number, pageHeight: number) => {
      if (!fitMode || !scrollContainerRef.current) return zoom;

      const container = scrollContainerRef.current;
      const containerWidth = container.clientWidth - 64; // padding (p-8 = 32px each side)

      if (fitMode === "width") {
        return containerWidth / pageWidth;
      }
      // fitMode === "page"
      const containerHeight = container.clientHeight - 64;
      return Math.min(containerWidth / pageWidth, containerHeight / pageHeight);
    },
    [fitMode, zoom],
  );

  // Render a single page onto its canvas + text layer
  const renderPage = useCallback(
    async (pageNum: number) => {
      if (!pdf || renderingPages.current.has(pageNum)) return;

      const canvas = canvasRefs.current.get(pageNum);
      if (!canvas) return;

      renderingPages.current.add(pageNum);

      try {
        const page = await pdf.getPage(pageNum);
        const baseViewport = page.getViewport({ scale: 1 });
        const scale = getEffectiveScale(
          baseViewport.width,
          baseViewport.height,
        );

        // Skip if already rendered at this scale
        if (renderedScales.current.get(pageNum) === scale) {
          renderingPages.current.delete(pageNum);
          // Still check pending nav — page may have highlights from applySearchHighlights
          if (pendingNavRef.current && pendingNavRef.current.pageNum === pageNum) {
            const nav = pendingNavRef.current;
            pendingNavRef.current = null;
            nav.execute();
          }
          return;
        }

        const viewport = page.getViewport({ scale });
        const dpr = window.devicePixelRatio || 1;

        canvas.width = viewport.width * dpr;
        canvas.height = viewport.height * dpr;
        canvas.style.width = `${viewport.width}px`;
        canvas.style.height = `${viewport.height}px`;

        const ctx = canvas.getContext("2d");
        if (!ctx) return;

        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

        await page.render({
          canvasContext: ctx,
          canvas,
          viewport,
        }).promise;

        renderedScales.current.set(pageNum, scale);
        pageHeights.current.set(pageNum, viewport.height);

        // Set --total-scale-factor on the page wrapper for TextLayer CSS
        const wrapper = canvas.parentElement;
        if (wrapper) {
          wrapper.style.setProperty("--total-scale-factor", String(scale));
        }

        // Render text layer for this page
        const textLayerDiv = textLayerRefs.current.get(pageNum);
        if (textLayerDiv) {
          await renderTextLayer(page, viewport, textLayerDiv);
          textLayerScales.current.set(pageNum, scale);

          // If a search is active or a passage is marked, re-apply highlights
          // and rebuild the marks array
          if (lastSearchQueryRef.current || quoteHighlightRef.current) {
            highlightTextLayer(pageNum, textLayerDiv);
            rebuildHighlightMarks();

            // Execute pending navigation if waiting for this specific page
            if (pendingNavRef.current && pendingNavRef.current.pageNum === pageNum) {
              const nav = pendingNavRef.current;
              pendingNavRef.current = null;
              nav.execute();
            }
          }
        }
      } catch (err) {
        // Suppress pdfjs ReadableStream errors — WKWebView doesn't fully
        // support ReadableStream but rendering completes fine regardless.
        if (!String(err).includes("readableStream")) {
          console.error(`Failed to render PDF page ${pageNum}:`, err);
        }
      } finally {
        renderingPages.current.delete(pageNum);
      }
    },
    [pdf, getEffectiveScale],
  );

  // IntersectionObserver for lazy rendering
  useEffect(() => {
    if (!pdf || totalPages === 0) return;

    const container = scrollContainerRef.current;
    if (!container) return;

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            const pageNum = Number(
              (entry.target as HTMLElement).dataset.pageNum,
            );
            if (pageNum) renderPage(pageNum);
          }
        }
      },
      {
        root: container,
        rootMargin: "200px 0px",
        threshold: 0,
      },
    );

    // Observe all page wrappers
    const wrappers = container.querySelectorAll("[data-page-num]");
    wrappers.forEach((el) => observer.observe(el));

    return () => observer.disconnect();
  }, [pdf, totalPages, renderPage, scaleVersion]);

  // Track current page from scroll position and save bookmark (debounced)
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container || totalPages === 0) return;

    let bookmarkTimer: ReturnType<typeof setTimeout> | null = null;

    const handleScroll = () => {
      const wrappers = container.querySelectorAll("[data-page-num]");
      const containerTop = container.scrollTop;
      const containerMid = containerTop + container.clientHeight / 3;

      let closest = 1;
      let closestDist = Infinity;

      wrappers.forEach((el) => {
        const htmlEl = el as HTMLElement;
        const top = htmlEl.offsetTop;
        const dist = Math.abs(top - containerMid);
        if (dist < closestDist) {
          closestDist = dist;
          closest = Number(htmlEl.dataset.pageNum) || 1;
        }
      });

      setCurrentPage(closest);

      // Debounce bookmark save (500ms after scrolling stops)
      if (bookmarkTimer) clearTimeout(bookmarkTimer);
      bookmarkTimer = setTimeout(() => {
        usePdfStore.getState().setBookmark(filePath, closest);
      }, 500);
    };

    container.addEventListener("scroll", handleScroll, { passive: true });
    return () => {
      container.removeEventListener("scroll", handleScroll);
      if (bookmarkTimer) clearTimeout(bookmarkTimer);
    };
  }, [totalPages, scaleVersion, filePath]);

  // Re-render all visible pages on resize (for fit modes)
  useEffect(() => {
    if (!fitMode || !scrollContainerRef.current) return;

    const observer = new ResizeObserver(() => {
      // Invalidate all rendered scales so pages re-render at new size
      renderedScales.current.clear();
      textLayerScales.current.clear();
      setScaleVersion((v) => v + 1);
    });

    observer.observe(scrollContainerRef.current);
    return () => observer.disconnect();
  }, [fitMode]);

  // When zoom/fit changes, invalidate rendered scales
  useEffect(() => {
    renderedScales.current.clear();
    textLayerScales.current.clear();
    setScaleVersion((v) => v + 1);
  }, [zoom, fitMode]);

  // Restore reading position from bookmark once PDF and page dimensions are ready
  const restoredRef = useRef(false);
  useEffect(() => {
    if (!pdf || !pageBaseDims || restoredRef.current) return;
    restoredRef.current = true;

    // Opened at a passage: that is where to go, not where reading stopped.
    // (If the passage turns out not to be there, the document stays at the top.)
    if (jumpToTextRef.current) return;

    const bookmark = usePdfStore.getState().getBookmark(filePath);
    if (bookmark && bookmark.page > 1) {
      setCurrentPage(bookmark.page);
      // Defer scroll until page wrappers have been laid out with placeholder dimensions
      requestAnimationFrame(() => {
        const container = scrollContainerRef.current;
        if (!container) return;
        const wrapper = container.querySelector(
          `[data-page-num="${bookmark.page}"]`,
        ) as HTMLElement | null;
        if (!wrapper) return;
        const containerRect = container.getBoundingClientRect();
        const wrapperRect = wrapper.getBoundingClientRect();
        const wrapperTop =
          wrapperRect.top - containerRect.top + container.scrollTop;
        container.scrollTo({
          top: wrapperTop - container.clientHeight / 3,
          behavior: "auto",
        });
      });
    }
  }, [pdf, pageBaseDims, filePath]);

  const zoomIn = () => {
    setFitMode(null);
    pdfStore.setFitMode(null);
    setZoomIndex((i) => {
      const next = Math.min(ZOOM_STEPS.length - 1, i + 1);
      pdfStore.setZoomIndex(next);
      return next;
    });
  };

  const zoomOut = () => {
    setFitMode(null);
    pdfStore.setFitMode(null);
    setZoomIndex((i) => {
      const next = Math.max(0, i - 1);
      pdfStore.setZoomIndex(next);
      return next;
    });
  };

  const toggleFitWidth = () => {
    setFitMode((f) => {
      const next = f === "width" ? null : "width";
      pdfStore.setFitMode(next);
      return next;
    });
    setZoomIndex(DEFAULT_ZOOM_INDEX);
    pdfStore.setZoomIndex(DEFAULT_ZOOM_INDEX);
  };

  const toggleFitPage = () => {
    setFitMode((f) => {
      const next = f === "page" ? null : "page";
      pdfStore.setFitMode(next);
      return next;
    });
    setZoomIndex(DEFAULT_ZOOM_INDEX);
    pdfStore.setZoomIndex(DEFAULT_ZOOM_INDEX);
  };

  const resetZoom = () => {
    setFitMode(null);
    pdfStore.setFitMode(null);
    setZoomIndex(DEFAULT_ZOOM_INDEX);
    pdfStore.setZoomIndex(DEFAULT_ZOOM_INDEX);
  };

  // ⌘+ / ⌘- / ⌘0 — route the global zoom chord to this viewer's zoom while
  // a PDF tab is open. Cleanup on unmount restores the markdown editor zoom.
  useEffect(() => {
    return registerZoomController({
      in: zoomIn,
      out: zoomOut,
      reset: resetZoom,
    });
  }, []);

  // Compute display zoom percentage
  const getDisplayZoom = useCallback(() => {
    if (!fitMode) return `${Math.round(zoom * 100)}%`;
    if (!pdf || !scrollContainerRef.current) return "Fit";

    // Approximate from first page dimensions (most PDFs are uniform)
    const container = scrollContainerRef.current;
    const containerWidth = container.clientWidth - 64;
    // Use a standard A4-ish ratio as approximation: 595 x 842 points
    const approxPageW = 595;
    const approxPageH = 842;

    let scale: number;
    if (fitMode === "width") {
      scale = containerWidth / approxPageW;
    } else {
      const containerHeight = container.clientHeight - 64;
      scale = Math.min(containerWidth / approxPageW, containerHeight / approxPageH);
    }
    return `${Math.round(scale * 100)}%`;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fitMode, zoom, pdf, scaleVersion]);

  // Collect all <mark> elements from text layers in page order.
  // Called after highlighting or after a new text layer renders.
  function rebuildHighlightMarks() {
    const allMarks: HTMLElement[] = [];
    const sortedPages = [...textLayerRefs.current.entries()].sort(
      ([a], [b]) => a - b,
    );
    for (const [, div] of sortedPages) {
      const marks = div.querySelectorAll("mark.pdf-find-highlight");
      for (const mark of marks) {
        allMarks.push(mark as HTMLElement);
      }
    }
    highlightMarksRef.current = allMarks;
  }

  // Mark one page's text layer with whatever is current: the passage a jump
  // found (on its page only, first occurrence only), or else the find query.
  function highlightTextLayer(pageNum: number, div: HTMLDivElement) {
    const quote = quoteHighlightRef.current;
    if (quote) {
      if (quote.pageNum === pageNum) {
        highlightTextLayerMatches(div, quote.probe, {
          loose: true,
          firstOnly: true,
          className: QUOTE_MARK_CLASS,
        });
      }
      return;
    }
    const query = lastSearchQueryRef.current;
    if (query.trim()) {
      highlightTextLayerMatches(div, query);
    }
  }

  // Apply the current highlights (see `highlightTextLayer`) to all rendered
  // text layers and collect all <mark> elements
  function applyHighlights() {
    const sortedPages = [...textLayerRefs.current.entries()].sort(
      ([a], [b]) => a - b,
    );
    for (const [pageNum, div] of sortedPages) {
      clearTextLayerHighlights(div);
      highlightTextLayer(pageNum, div);
    }
    rebuildHighlightMarks();
  }

  // Page texts of `doc`, extracted once and shared by find and jump-to-passage.
  // A failed extraction is not kept, so the next search tries again.
  const loadPageTexts = useCallback((doc: pdfjsLib.PDFDocumentProxy) => {
    const cached = pageTextsTaskRef.current;
    if (cached && cached.pdf === doc) return cached.promise;
    const promise = extractAllPageText(doc);
    pageTextsTaskRef.current = { pdf: doc, promise };
    promise.catch(() => {
      if (pageTextsTaskRef.current?.promise === promise) pageTextsTaskRef.current = null;
    });
    return promise;
  }, []);

  // Drop the marked passage (and a jump still on its way to one).
  const clearQuoteHighlight = useCallback(() => {
    quoteRequestRef.current++;
    const quote = quoteHighlightRef.current;
    if (!quote) return;
    quoteHighlightRef.current = null;
    setQuoteActive(false);
    pendingNavRef.current = null;
    const div = textLayerRefs.current.get(quote.pageNum);
    if (div) clearTextLayerHighlights(div);
    rebuildHighlightMarks();
  }, []);

  // Navigate to a specific DOM mark — scrolls within the scroll container only
  const scrollToMark = useCallback(
    (mark: HTMLElement) => {
      const container = scrollContainerRef.current;
      if (!container) return;

      // Clear previous active highlight
      for (const m of highlightMarksRef.current) {
        m.classList.remove("pdf-find-highlight-active");
      }
      mark.classList.add("pdf-find-highlight-active");

      // Compute mark position relative to the scroll container
      const containerRect = container.getBoundingClientRect();
      const markRect = mark.getBoundingClientRect();
      const markTop = markRect.top - containerRect.top + container.scrollTop;
      const targetScroll = markTop - container.clientHeight / 2;
      container.scrollTo({ top: targetScroll, behavior: "smooth" });
    },
    [],
  );

  // Scroll to a page's wrapper div within the scroll container (instant for reliable positioning)
  const scrollToPage = useCallback((pageNum: number, atTop = false) => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const wrapper = container.querySelector(`[data-page-num="${pageNum}"]`) as HTMLElement | null;
    if (!wrapper) return;
    const containerRect = container.getBoundingClientRect();
    const wrapperRect = wrapper.getBoundingClientRect();
    const wrapperTop = wrapperRect.top - containerRect.top + container.scrollTop;
    // A match is somewhere down its page; a page asked for by number is
    // wanted from its top.
    const targetScroll = atTop ? wrapperTop - PAGE_GAP : wrapperTop - container.clientHeight / 3;
    container.scrollTo({ top: Math.max(0, targetScroll), behavior: "auto" });
  }, []);

  // Navigate to a search match by index. If the page's text layer is rendered,
  // scroll to the specific mark. Otherwise scroll to the page and defer navigation
  // until renderPage completes for that page.
  const navigateToSearchMatch = useCallback(
    (matchIndex: number, matches: PdfSearchMatch[]) => {
      if (matchIndex < 0 || matchIndex >= matches.length) return;

      const match = matches[matchIndex];

      // Helper: try to find and scroll to the mark on the page
      const tryScrollToMark = (): boolean => {
        const textLayerDiv = textLayerRefs.current.get(match.pageNum);
        if (!textLayerDiv) return false;
        const pageMarks = textLayerDiv.querySelectorAll("mark.pdf-find-highlight");
        const targetMark = pageMarks[match.indexOnPage] as HTMLElement | undefined;
        if (!targetMark) return false;
        scrollToMark(targetMark);
        return true;
      };

      if (tryScrollToMark()) return;

      // Text layer not ready — scroll to the page and defer navigation
      // until renderPage completes for this specific page
      pendingNavRef.current = { pageNum: match.pageNum, execute: () => tryScrollToMark() };
      scrollToPage(match.pageNum);
    },
    [scrollToMark, scrollToPage],
  );

  // Search handlers
  const handleSearch = useCallback(
    async (query: string) => {
      lastSearchQueryRef.current = query;

      if (!query.trim() || !pdf) {
        // An empty query is the find UI settling (the mobile island reports
        // "" as it mounts), not the user searching: a marked passage stays.
        if (!quoteHighlightRef.current) {
          // Clear all highlights
          for (const [, div] of textLayerRefs.current) {
            clearTextLayerHighlights(div);
          }
          highlightMarksRef.current = [];
        }
        setSearchMatches([]);
        setSearchCurrentIndex(-1);
        return;
      }

      // The user's own search takes the marks over from a passage.
      clearQuoteHighlight();

      // Lazy-extract text on first search
      let pageTexts: PageText[];
      try {
        pageTexts = await loadPageTexts(pdf);
      } catch {
        // The document was closed under the search, or has no readable text.
        return;
      }
      // A newer query, or a jump to a passage, started while the text was
      // being read: this one is stale.
      if (lastSearchQueryRef.current !== query || quoteHighlightRef.current) return;

      // Find all matches across all pages (text-based, accurate count)
      const matches = findMatches(pageTexts, query);
      setSearchMatches(matches);
      searchMatchesRef.current = matches;

      // Apply highlights to rendered text layers
      applyHighlights();

      if (matches.length > 0) {
        setSearchCurrentIndex(0);
        navigateToSearchMatch(0, matches);
      } else {
        setSearchCurrentIndex(-1);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pdf, navigateToSearchMatch, loadPageTexts, clearQuoteHighlight],
  );

  const handleSearchNext = useCallback(() => {
    if (searchMatches.length === 0) return;
    const next = (searchCurrentIndex + 1) % searchMatches.length;
    setSearchCurrentIndex(next);
    navigateToSearchMatch(next, searchMatches);
  }, [searchCurrentIndex, searchMatches, navigateToSearchMatch]);

  const handleSearchPrev = useCallback(() => {
    if (searchMatches.length === 0) return;
    const prev = (searchCurrentIndex - 1 + searchMatches.length) % searchMatches.length;
    setSearchCurrentIndex(prev);
    navigateToSearchMatch(prev, searchMatches);
  }, [searchCurrentIndex, searchMatches, navigateToSearchMatch]);

  const handleFindClose = useCallback(() => {
    // Focus the viewer before closing to prevent ancestor scrolling when FindBar unmounts
    viewerRef.current?.focus({ preventScroll: true });
    setFindBarOpen(false);
    lastSearchQueryRef.current = "";
    pendingNavRef.current = null;
    // Escape / close clears a marked passage along with the find's own marks.
    quoteRequestRef.current++;
    quoteHighlightRef.current = null;
    setQuoteActive(false);
    for (const [, div] of textLayerRefs.current) {
      clearTextLayerHighlights(div);
    }
    highlightMarksRef.current = [];
    setSearchMatches([]);
    searchMatchesRef.current = [];
    setSearchCurrentIndex(-1);
  }, []);

  // Listen for Cmd+F / notesage:find-open event
  useEffect(() => {
    const handleFindOpen = () => {
      setFindBarOpen(true);
    };
    window.addEventListener("notesage:find-open", handleFindOpen);
    return () => window.removeEventListener("notesage:find-open", handleFindOpen);
  }, []);

  // Always use text-based match count (accurate across all pages)
  const displayMatchCount = searchMatches.length;

  // Page navigation handlers — scroll to neighbouring page
  const goToPrevPage = useCallback(() => {
    if (currentPage > 1) scrollToPage(currentPage - 1);
  }, [currentPage, scrollToPage]);

  const goToNextPage = useCallback(() => {
    if (currentPage < totalPages) scrollToPage(currentPage + 1);
  }, [currentPage, totalPages, scrollToPage]);

  const toggleFindBar = useCallback(() => {
    setFindBarOpen((open) => !open);
  }, []);

  // Mobile island search: the SearchIsland is controlled (query in/out), the
  // desktop FindBar owns its own input — so mobile keeps a query string here
  // and debounces it into the shared handleSearch pipeline.
  const [mobileQuery, setMobileQuery] = useState("");
  useEffect(() => {
    if (!mobileChrome) return;
    const t = window.setTimeout(() => void handleSearch(mobileQuery), 200);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mobileChrome, mobileQuery]);

  // Native-island bridge: the Reader drives search through this handle and
  // mirrors our counter/page state into the native chrome spec.
  useEffect(() => {
    if (!mobileFindRef) return;
    mobileFindRef.current = {
      setQuery: (q: string) => setMobileQuery(q),
      next: handleSearchNext,
      prev: handleSearchPrev,
    };
    return () => {
      mobileFindRef.current = null;
    };
  }, [mobileFindRef, handleSearchNext, handleSearchPrev]);
  useEffect(() => {
    onMobileFindState?.({
      current: searchCurrentIndex,
      total: displayMatchCount,
      page: currentPage,
      pages: totalPages,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchCurrentIndex, displayMatchCount, currentPage, totalPages]);

  // Jump to a passage: find it in the page texts, scroll to its page and mark
  // it. The quote was verified against text read with this viewer's own page
  // join (`readPdfText`), so it is looked up in that text — whitespace aside,
  // which a quote, the page text and the text layer each put differently.
  const showQuote = useCallback(
    async (doc: pdfjsLib.PDFDocumentProxy, quote: string, page: number | null = null) => {
      // The passage marked before is not the one asked for now — also when
      // this one turns out not to be in the file.
      clearQuoteHighlight();
      const request = ++quoteRequestRef.current;
      let pageTexts: PageText[];
      try {
        pageTexts = await loadPageTexts(doc);
      } catch {
        return; // closed while its text was being read
      }
      if (request !== quoteRequestRef.current) return;

      const found = locateQuoteInPages(pageTexts, quote);
      // Not there. A scan has no text to find it in (it was read by text
      // recognition), and a file can have changed since it was read: go to
      // the page the passage was on when that is known, and mark nothing.
      if (!found) {
        if (page !== null && page <= doc.numPages) scrollToPage(page, true);
        return;
      }

      // The passage takes the marks over from a find in progress. The find
      // bar closes rather than stay open over marks that are not its matches.
      if (findBarOpenRef.current) {
        // Focus first, as closing by hand does: no ancestor scrolls when the bar unmounts.
        viewerRef.current?.focus({ preventScroll: true });
        setFindBarOpen(false);
      }
      setMobileQuery("");
      lastSearchQueryRef.current = "";
      setSearchMatches([]);
      searchMatchesRef.current = [];
      setSearchCurrentIndex(-1);
      pendingNavRef.current = null;

      quoteHighlightRef.current = found;
      setQuoteActive(true);
      applyHighlights();
      // Scrolls to the mark if the page's text layer is rendered; otherwise to
      // the page, and to the mark once `renderPage` has drawn it.
      navigateToSearchMatch(0, [{ pageNum: found.pageNum, indexOnPage: 0 }]);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [loadPageTexts, navigateToSearchMatch, clearQuoteHighlight, scrollToPage],
  );

  // Take a pending passage as soon as this document is loaded and laid out —
  // it can arrive with the document (still loading: this runs again when it
  // is ready) or later, for a document that is already open.
  const laidOutDoc =
    laidOut && laidOut.filePath === filePath && laidOut.doc === pdf ? laidOut.doc : null;
  useEffect(() => {
    if (!jumpToText) return;
    if (error) {
      // Nothing to jump in. Do not leave it pending for whatever opens next.
      onJumpConsumedRef.current?.();
      return;
    }
    if (!laidOutDoc) return;
    onJumpConsumedRef.current?.();
    // The request can carry something after a NUL: an occurrence index
    // ("text\0N", for tags — a PDF has none), or the page the passage is on
    // ("text\0pN"), which is where to go when the text cannot be found.
    const { quote, page } = parseQuoteHint(jumpToText);
    showQuote(laidOutDoc, quote, page).catch((err) => {
      // Not finding the passage is silent; failing to look is worth a trace.
      console.error("Failed to jump to the passage:", err);
    });
  }, [jumpToText, laidOutDoc, error, showQuote]);

  // Escape clears the marked passage, as it clears a find. Only while one is
  // marked, and not when the key was typed into something outside the viewer
  // (a dialog, a field) — that Escape is theirs.
  useEffect(() => {
    if (!quoteActive) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const target = e.target;
      if (
        target instanceof Element &&
        target !== document.body &&
        !viewerRef.current?.contains(target)
      ) {
        return;
      }
      clearQuoteHighlight();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [quoteActive, clearQuoteHighlight]);

  // Compute placeholder dimensions for unrendered pages so scroll positions are correct
  // even before canvases render (critical for deterministic search navigation)
  const placeholderScale = pageBaseDims
    ? getEffectiveScale(pageBaseDims.width, pageBaseDims.height)
    : null;
  const placeholderStyle: React.CSSProperties | undefined =
    placeholderScale && pageBaseDims
      ? {
          minWidth: `${pageBaseDims.width * placeholderScale}px`,
          minHeight: `${pageBaseDims.height * placeholderScale}px`,
        }
      : undefined;

  if (error) {
    return (
      <div className="h-full flex flex-col items-center justify-center gap-4 text-muted-foreground">
        <p className="text-sm">{error}</p>
      </div>
    );
  }

  return (
    <div
      ref={viewerRef}
      className="h-full flex flex-col"
      tabIndex={-1}
      aria-label={`PDF viewer: ${fileName}`}
    >
      {/* Scrollable page area with floating pill toolbar + FindBar overlay */}
      <div className="flex-1 overflow-hidden relative">
        {mobileChrome && !nativeFind && (
          <SearchIsland
            query={mobileQuery}
            onQueryChange={setMobileQuery}
            placeholder="Find in document"
            status={totalPages > 0 ? `${currentPage} / ${totalPages}` : undefined}
            matches={
              mobileQuery && displayMatchCount > 0
                ? {
                    current: searchCurrentIndex + 1,
                    total: displayMatchCount,
                    onNext: handleSearchNext,
                    onPrev: handleSearchPrev,
                  }
                : undefined
            }
          />
        )}
        {!mobileChrome && (
        <ViewerToolbarPill viewerId="pdf" scrollRef={scrollContainerRef}>
          <PillIconButton
            onClick={zoomOut}
            title="Zoom out"
            disabled={!!fitMode ? false : zoomIndex <= 0}
          >
            <ZoomOut className="h-3.5 w-3.5" strokeWidth={1.5} />
          </PillIconButton>
          <span className="text-xs text-muted-foreground tabular-nums min-w-[40px] text-center select-none">
            {getDisplayZoom()}
          </span>
          <PillIconButton
            onClick={zoomIn}
            title="Zoom in"
            disabled={!!fitMode ? false : zoomIndex >= ZOOM_STEPS.length - 1}
          >
            <ZoomIn className="h-3.5 w-3.5" strokeWidth={1.5} />
          </PillIconButton>
          <PillSeparator />
          <PillIconButton
            onClick={toggleFitWidth}
            title="Fit to width"
            active={fitMode === "width"}
          >
            <SquareDashedBottom className="h-3.5 w-3.5" strokeWidth={1.5} />
          </PillIconButton>
          <PillIconButton
            onClick={toggleFitPage}
            title="Fit to page"
            active={fitMode === "page"}
          >
            <RectangleVertical className="h-3.5 w-3.5" strokeWidth={1.5} />
          </PillIconButton>
          <PillSeparator />
          <PillIconButton
            onClick={goToPrevPage}
            title="Previous page"
            disabled={currentPage <= 1}
          >
            <ChevronLeft className="h-3.5 w-3.5" strokeWidth={1.5} />
          </PillIconButton>
          <span className="text-xs text-muted-foreground tabular-nums min-w-[60px] text-center select-none">
            {totalPages > 0 ? `${currentPage} / ${totalPages}` : "— / —"}
          </span>
          <PillIconButton
            onClick={goToNextPage}
            title="Next page"
            disabled={currentPage >= totalPages}
          >
            <ChevronRight className="h-3.5 w-3.5" strokeWidth={1.5} />
          </PillIconButton>
          <PillSeparator />
          <PillIconButton
            onClick={toggleFindBar}
            title="Find (Cmd+F)"
            active={findBarOpen}
          >
            <Search className="h-3.5 w-3.5" strokeWidth={1.5} />
          </PillIconButton>
        </ViewerToolbarPill>
        )}
        {!mobileChrome && (
        <FindBar
          open={findBarOpen}
          onClose={handleFindClose}
          matchCount={displayMatchCount}
          currentMatch={searchCurrentIndex}
          onSearch={handleSearch}
          onNext={handleSearchNext}
          onPrevious={handleSearchPrev}
          replaceEnabled={false}
          replaceExpanded={false}
          onReplaceExpandedChange={() => {}}
        />
        )}
        <div data-doc-scroll=""
          ref={scrollContainerRef}
          className={cn(
            "h-full overflow-auto bg-muted/50",
            mobileChrome ? "px-2" : "px-8 pb-8 pt-16",
          )}
          style={
            mobileChrome
              ? {
                  paddingTop: "calc(3.75rem + env(safe-area-inset-top))",
                  paddingBottom: "calc(4.25rem + env(safe-area-inset-bottom))",
                }
              : undefined
          }
        >
          <div className="flex flex-col items-center" style={{ gap: `${PAGE_GAP}px` }}>
            {Array.from({ length: totalPages }, (_, i) => i + 1).map((pageNum) => (
              <div
                key={pageNum}
                data-page-num={pageNum}
                className="shrink-0 relative"
                style={placeholderStyle}
              >
                <canvas
                  ref={(el) => {
                    if (el) {
                      canvasRefs.current.set(pageNum, el);
                    } else {
                      canvasRefs.current.delete(pageNum);
                    }
                  }}
                  className="shadow-md rounded-sm"
                  style={{ backgroundColor: "white" }}
                />
                {/* Text layer overlay for search highlighting and text selection */}
                <div
                  ref={(el) => {
                    if (el) {
                      textLayerRefs.current.set(pageNum, el);
                    } else {
                      textLayerRefs.current.delete(pageNum);
                    }
                  }}
                  className="textLayer"
                />
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

// --- Pill toolbar helpers (scoped to PdfViewer) ---

function PillSeparator() {
  return (
    <span className="w-px h-3.5 bg-border/60 mx-0.5" aria-hidden="true" />
  );
}

function PillIconButton({
  onClick,
  title,
  disabled,
  active,
  children,
}: {
  onClick: () => void;
  title: string;
  disabled?: boolean;
  active?: boolean;
  children: React.ReactNode;
}) {
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      onClick={onClick}
      disabled={disabled}
      title={title}
      aria-label={title}
      aria-pressed={active ? true : undefined}
      className={cn(
        "disabled:opacity-50 active:scale-90",
        active ? "bg-[var(--color-accent-primary)] text-[oklch(100%_0_0)]" : "text-muted-foreground",
      )}
    >
      {children}
    </Button>
  );
}
