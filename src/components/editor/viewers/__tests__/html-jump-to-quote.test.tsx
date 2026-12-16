// @vitest-environment jsdom
/**
 * Opening an HTML document at a passage — what a claim on a Knowledge page
 * does. The quote travels as the open document's `scrollToText`.
 */

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}

import "@/test/tauri-mock";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import { HtmlViewer } from "../HtmlViewer";
import { setMockInvokeHandler } from "@/test/tauri-mock";
import { useEditorStore } from "@/stores/editor-store";
import { useSettingsStore } from "@/stores/settings-store";
import { QUOTE_FALLBACK_CLASS, QUOTE_HIGHLIGHT } from "@/lib/knowledge/locate-quote";

vi.mock("../CodeEditor", () => ({
  CodeEditor: ({ content }: { content: string }) => <div data-testid="code-editor">{content.length}</div>,
}));

const TAB = "doc-1";
const ARTICLE = `<html><body>
  <h1>Panels in winter</h1>
  <p>Most of the year the array covers the house.</p>
  <p>In the north, production <em>fell by half</em> in&nbsp;December — and to
     nothing at all under snow.</p>
  <p>Spring brought it back.</p>
</body></html>`;

function openDocument(scrollToText?: string) {
  useEditorStore.setState({
    openDocuments: [{ id: TAB, filePath: "/lib/Inbox/panels.html", fileName: "panels.html", content: ARTICLE, scrollToText }],
    activeTabId: TAB,
  } as unknown as Parameters<typeof useEditorStore.setState>[0]);
}

function pendingQuote(): string | undefined {
  return useEditorStore.getState().openDocuments.find((d) => d.id === TAB)?.scrollToText;
}

/** Text of the block carrying the mark (the fallback where there is no highlight registry). */
function marked(): string | undefined {
  return document.querySelector(`.${QUOTE_FALLBACK_CLASS}`)?.textContent ?? undefined;
}

function viewer(content = ARTICLE) {
  return (
    <HtmlViewer
      content={content}
      fileName="panels.html"
      filePath="/lib/Inbox/panels.html"
      tabId={TAB}
      isDirty={false}
      updateTabContent={vi.fn()}
      saveFileWithContent={vi.fn()}
    />
  );
}

describe("HtmlViewer — opened at a quoted passage", () => {
  beforeEach(() => {
    useSettingsStore.setState({ htmlViewerAllowScripts: false } as Parameters<typeof useSettingsStore.setState>[0]);
    setMockInvokeHandler("html_preview_register", () => undefined);
    setMockInvokeHandler("html_preview_unregister", () => undefined);
  });

  afterEach(() => {
    delete (globalThis as { Highlight?: unknown }).Highlight;
    delete (globalThis.CSS as { highlights?: unknown } | undefined)?.highlights;
  });

  it("finds the passage across inline markup and whitespace, marks it, and uses the quote up", async () => {
    // The quote as the text extraction saw it: one line, plain spaces.
    openDocument("production fell by half in December — and to nothing at all under snow");
    render(viewer());

    await waitFor(() => expect(document.querySelector(`.${QUOTE_FALLBACK_CLASS}`)).not.toBeNull());
    expect(marked()).toContain("nothing at all under snow");
    // Consumed: switching away and back must not jump again.
    expect(pendingQuote()).toBeUndefined();
    // The document itself is untouched — no wrapper elements were added.
    expect(document.querySelectorAll("mark")).toHaveLength(0);
  });

  it("paints with the CSS highlight registry where there is one, leaving the tree alone", async () => {
    const registry = new Map<string, unknown>();
    class FakeHighlight {
      constructor(public range: Range) {}
    }
    (globalThis as { Highlight?: unknown }).Highlight = FakeHighlight;
    (globalThis as { CSS?: object }).CSS = Object.assign(globalThis.CSS ?? {}, { highlights: registry });

    openDocument("Spring brought it back.");
    const { unmount } = render(viewer());

    await waitFor(() => expect(registry.has(QUOTE_HIGHLIGHT)).toBe(true));
    const painted = registry.get(QUOTE_HIGHLIGHT) as FakeHighlight;
    expect(painted.range.toString()).toBe("Spring brought it back.");
    expect(document.querySelector(`.${QUOTE_FALLBACK_CLASS}`)).toBeNull();

    // The mark does not outlive the document it was made for.
    unmount();
    expect(registry.has(QUOTE_HIGHLIGHT)).toBe(false);
  });

  it("opens normally when the passage is no longer there", async () => {
    openDocument("a sentence the page does not contain any more");
    render(viewer());
    expect(await screen.findByText("Spring brought it back.")).toBeTruthy();
    await waitFor(() => expect(pendingQuote()).toBeUndefined());
    expect(document.querySelector(`.${QUOTE_FALLBACK_CLASS}`)).toBeNull();
  });

  it("jumps again when another claim from the same document is opened", async () => {
    openDocument("Spring brought it back.");
    render(viewer());
    await waitFor(() => expect(marked()).toBe("Spring brought it back."));

    act(() => useEditorStore.getState().setScrollToText(TAB, "Most of the year the array covers the house."));
    await waitFor(() => expect(marked()).toBe("Most of the year the array covers the house."));
    // One mark at a time.
    expect(document.querySelectorAll(`.${QUOTE_FALLBACK_CLASS}`)).toHaveLength(1);
  });

  it("with scripts allowed, hands the opening words to the frame's own find", async () => {
    useSettingsStore.setState({ htmlViewerAllowScripts: true } as Parameters<typeof useSettingsStore.setState>[0]);
    openDocument("In the north, production fell by half in December — and to nothing at all under snow, as the logs from that year show");
    render(viewer());

    const input = (await screen.findByRole("textbox")) as HTMLInputElement;
    // Sixty characters at most, cut at a word.
    expect(input.value).toBe("In the north, production fell by half in December — and to");
    expect(pendingQuote()).toBeUndefined();
  });
});
