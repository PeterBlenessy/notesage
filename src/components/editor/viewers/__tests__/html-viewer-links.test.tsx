// @vitest-environment jsdom
/**
 * Links inside a saved web page, through the viewer itself.
 *
 * What each kind of link does, and — because the page is rendered in the
 * app's own webview — that no click on a link is ever left to the webview.
 * The decisions themselves are covered in
 * `src/lib/__tests__/html-viewer-links.test.ts`; this file is about the
 * viewer being wired to them on every render path.
 */

// Radix uses ResizeObserver; jsdom has none.
if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}

import "@/test/tauri-mock";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { openUrl } from "@tauri-apps/plugin-opener";
import { HtmlViewer } from "../HtmlViewer";
import { HTML_LINK_NS } from "../html-find-frame";
import { FRAGMENT_SCROLL_MARGIN } from "@/lib/html-viewer-links";
import { useSettingsStore } from "@/stores/settings-store";
import { setMockInvokeHandler } from "@/test/tauri-mock";

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(async (_url: string) => undefined),
}));

vi.mock("../CodeEditor", () => ({
  CodeEditor: ({ content }: { content: string }) => <div data-testid="code-editor">{content}</div>,
}));

const FILE_PATH = "/Users/me/Library/Inbox/capture.html";
const FILE_NAME = "capture.html";

const CAPTURE = `<!doctype html><html><head><title>t</title></head><body>
  <h1 id="top-heading">Article</h1>
  <p>
    <a id="web" href="https://example.com/article?ref=1"><img src="https://example.com/pixel.gif" alt="pixel"> read on the web</a>
    <a id="mail" href="mailto:author@example.com">write to the author</a>
    <a id="jump" href="#part-two">part two</a>
    <a id="jump-name" href="#named">named</a>
    <a id="jump-missing" href="#nowhere">nowhere</a>
    <a id="note" href="other-note.md">a note beside this page</a>
    <a id="up" href="../Notes/x.html">a page one folder over</a>
    <a id="gone" href="./missing.md">a note that is not there</a>
    <a id="site" href="/pricing">site-relative</a>
    <a id="phone" href="tel:+4612345">call</a>
    <a id="ftp" href="ftp://example.com/file.txt">ftp</a>
    <a id="js" href="javascript:window.__pwned = true">script</a>
  </p>
  <h2 id="part-two">Part two</h2>
  <a name="named">an old-style anchor</a>
</body></html>`;

/** Paths `path_exists` answers true for. */
const onDisk = new Set<string>();
const existsCalls: string[] = [];
const opened: Array<{ filePath?: string; fileName?: string }> = [];
const onOpenFile = (e: Event) => opened.push((e as CustomEvent<{ filePath?: string; fileName?: string }>).detail);
const registeredDocs: string[] = [];

beforeEach(() => {
  onDisk.clear();
  existsCalls.length = 0;
  opened.length = 0;
  registeredDocs.length = 0;
  vi.mocked(openUrl).mockClear();
  setMockInvokeHandler("path_exists", (args) => {
    const path = String((args as { path?: string })?.path ?? "");
    existsCalls.push(path);
    return onDisk.has(path);
  });
  setMockInvokeHandler("html_preview_register", (args) => {
    registeredDocs.push(String((args as { content?: string })?.content ?? ""));
    return undefined;
  });
  setMockInvokeHandler("html_preview_unregister", () => undefined);
  window.addEventListener("notesage:open-file", onOpenFile);
});

afterEach(() => {
  window.removeEventListener("notesage:open-file", onOpenFile);
  useSettingsStore.setState({
    htmlViewerAllowScripts: false,
    htmlViewerBlockExternalResources: false,
  } as Parameters<typeof useSettingsStore.setState>[0]);
  vi.restoreAllMocks();
});

function renderViewer(content: string = CAPTURE) {
  return render(
    <HtmlViewer
      content={content}
      fileName={FILE_NAME}
      filePath={FILE_PATH}
      tabId="tab-links"
      isDirty={false}
      updateTabContent={vi.fn()}
      saveFileWithContent={vi.fn()}
    />,
  );
}

function rendered(): HTMLElement {
  return screen.getByLabelText(`Rendered HTML: ${FILE_NAME}`);
}

function link(id: string): HTMLElement {
  const el = rendered().querySelector<HTMLElement>(`#${id}`);
  if (!el) throw new Error(`no #${id} in the rendered document`);
  return el;
}

/** Click; true when the viewer cancelled what the webview would have done. */
function click(el: Element, init: MouseEventInit = {}): boolean {
  return !fireEvent.click(el, { button: 0, detail: 1, ...init });
}

/** Long enough for a followed link's async work to have happened. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

describe("HtmlViewer links — sanitised view", () => {
  it("opens a web link in the system browser and keeps the webview where it is", () => {
    renderViewer();
    expect(click(link("web"))).toBe(true);
    expect(vi.mocked(openUrl)).toHaveBeenCalledExactlyOnceWith("https://example.com/article?ref=1");
  });

  it("opens a mail link in the mail app", () => {
    renderViewer();
    expect(click(link("mail"))).toBe(true);
    expect(vi.mocked(openUrl)).toHaveBeenCalledExactlyOnceWith("mailto:author@example.com");
  });

  it("follows Enter on a focused link", () => {
    renderViewer();
    // The webview turns Enter on a focused link into a click with no pointer.
    expect(click(link("web"), { detail: 0 })).toBe(true);
    expect(vi.mocked(openUrl)).toHaveBeenCalledTimes(1);
  });

  it("with external resources blocked, the image is blocked and the link still works", () => {
    useSettingsStore.setState({
      htmlViewerBlockExternalResources: true,
    } as Parameters<typeof useSettingsStore.setState>[0]);
    renderViewer();

    expect(link("web").getAttribute("href")).toBe("https://example.com/article?ref=1");
    expect(link("web").querySelector("img")?.hasAttribute("src")).toBe(false);

    expect(click(link("web"))).toBe(true);
    expect(vi.mocked(openUrl)).toHaveBeenCalledExactlyOnceWith("https://example.com/article?ref=1");
  });

  it("scrolls to a fragment's element inside the viewer's own scroller", () => {
    const { container } = renderViewer();
    const scroller = container.querySelector<HTMLElement>("[data-doc-scroll]")!;
    scroller.scrollTop = 120;
    scroller.getBoundingClientRect = () => ({ top: 40 } as DOMRect);
    link("part-two").getBoundingClientRect = () => ({ top: 1240 } as DOMRect);

    expect(click(link("jump"))).toBe(true);
    expect(scroller.scrollTop).toBe(120 + 1200 - FRAGMENT_SCROLL_MARGIN);
    expect(vi.mocked(openUrl)).not.toHaveBeenCalled();
  });

  it("scrolls to an <a name> target", () => {
    const { container } = renderViewer();
    const scroller = container.querySelector<HTMLElement>("[data-doc-scroll]")!;
    scroller.getBoundingClientRect = () => ({ top: 0 } as DOMRect);
    rendered().querySelector<HTMLElement>('a[name="named"]')!.getBoundingClientRect = () => ({ top: 800 } as DOMRect);

    expect(click(link("jump-name"))).toBe(true);
    expect(scroller.scrollTop).toBe(800 - FRAGMENT_SCROLL_MARGIN);
  });

  it("does nothing for a fragment with no target", () => {
    const { container } = renderViewer();
    const scroller = container.querySelector<HTMLElement>("[data-doc-scroll]")!;
    scroller.scrollTop = 300;

    expect(click(link("jump-missing"))).toBe(true);
    expect(scroller.scrollTop).toBe(300);
    expect(vi.mocked(openUrl)).not.toHaveBeenCalled();
  });

  it("opens a relative link that names a document in the capture's folder", async () => {
    onDisk.add("/Users/me/Library/Inbox/other-note.md");
    renderViewer();

    expect(click(link("note"))).toBe(true);
    await waitFor(() =>
      expect(opened).toEqual([{ filePath: "/Users/me/Library/Inbox/other-note.md", fileName: "other-note.md" }]),
    );
    expect(vi.mocked(openUrl)).not.toHaveBeenCalled();
  });

  it("resolves ../ against the capture's folder", async () => {
    onDisk.add("/Users/me/Library/Notes/x.html");
    renderViewer();

    expect(click(link("up"))).toBe(true);
    await waitFor(() =>
      expect(opened).toEqual([{ filePath: "/Users/me/Library/Notes/x.html", fileName: "x.html" }]),
    );
  });

  it("does nothing — no document, no browser, no toast — for a relative link to a missing file", async () => {
    const toastError = vi.spyOn(toast, "error");
    renderViewer();

    expect(click(link("gone"))).toBe(true);
    await settle();
    expect(existsCalls).toEqual(["/Users/me/Library/Inbox/missing.md"]);
    expect(opened).toEqual([]);
    expect(vi.mocked(openUrl)).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
  });

  it.each(["site", "phone", "ftp"])("cancels a click on #%s and follows it nowhere", async (id) => {
    const toastError = vi.spyOn(toast, "error");
    renderViewer();

    expect(click(link(id))).toBe(true);
    await settle();
    expect(vi.mocked(openUrl)).not.toHaveBeenCalled();
    expect(existsCalls).toEqual([]);
    expect(opened).toEqual([]);
    expect(toastError).not.toHaveBeenCalled();
  });

  it("a javascript: link reaches the page with no address at all", () => {
    renderViewer();
    expect(link("js").hasAttribute("href")).toBe(false);
  });

  it("never follows a dangerous address, even one that got past the sanitiser", async () => {
    renderViewer();
    // Not reachable through the sanitiser; put there by hand to show the
    // click handler does not depend on it.
    for (const href of [
      "javascript:window.__pwned = true",
      "java\tscript:window.__pwned = true",
      "data:text/html,<script>window.__pwned = true</script>",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "blob:https://example.com/1",
    ]) {
      const a = link("js");
      a.setAttribute("href", href);
      expect(click(a), href).toBe(true);
    }
    await settle();
    expect(vi.mocked(openUrl)).not.toHaveBeenCalled();
    expect(existsCalls).toEqual([]);
    expect(opened).toEqual([]);
    expect((window as unknown as { __pwned?: boolean }).__pwned).toBeUndefined();
  });

  it("follows a middle click (auxclick) without letting the webview open a window", () => {
    renderViewer();
    const event = new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1, detail: 1 });
    fireEvent(link("web"), event);
    expect(event.defaultPrevented).toBe(true);
    expect(vi.mocked(openUrl)).toHaveBeenCalledExactlyOnceWith("https://example.com/article?ref=1");
  });

  it("follows a ⌘-click; cancels a ⇧-click and an ⌥-click without following", () => {
    renderViewer();
    expect(click(link("web"), { metaKey: true })).toBe(true);
    expect(vi.mocked(openUrl)).toHaveBeenCalledTimes(1);

    expect(click(link("web"), { shiftKey: true })).toBe(true);
    expect(click(link("web"), { altKey: true })).toBe(true);
    expect(vi.mocked(openUrl)).toHaveBeenCalledTimes(1);
  });

  it("leaves a click on plain text alone", () => {
    renderViewer();
    expect(click(link("top-heading"))).toBe(false);
    expect(vi.mocked(openUrl)).not.toHaveBeenCalled();
  });

  it("keeps handling links after the document's content changes", () => {
    const view = renderViewer();
    view.rerender(
      <HtmlViewer
        content={`<html><body><a id="next" href="https://example.org/next">next</a></body></html>`}
        fileName={FILE_NAME}
        filePath={FILE_PATH}
        tabId="tab-links"
        isDirty={false}
        updateTabContent={vi.fn()}
        saveFileWithContent={vi.fn()}
      />,
    );
    expect(click(link("next"))).toBe(true);
    expect(vi.mocked(openUrl)).toHaveBeenCalledExactlyOnceWith("https://example.org/next");
  });
});

describe("HtmlViewer links — sandboxed frame (scripts enabled)", () => {
  async function mountIframe(): Promise<HTMLIFrameElement> {
    useSettingsStore.setState({
      htmlViewerAllowScripts: true,
    } as Parameters<typeof useSettingsStore.setState>[0]);
    renderViewer();
    let iframe: HTMLIFrameElement | null = null;
    await waitFor(() => {
      iframe = document.querySelector("iframe");
      expect(iframe).not.toBeNull();
      expect(iframe!.getAttribute("src")).toMatch(/^htmlpreview:\/\//);
    });
    return iframe!;
  }

  function frameSays(source: MessageEventSource | null, data: unknown): void {
    window.dispatchEvent(new MessageEvent("message", { source, data }));
  }

  it("the frame's sandbox is unchanged, and its document carries the link script", async () => {
    const iframe = await mountIframe();
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
    expect(registeredDocs[registeredDocs.length - 1]).toContain(HTML_LINK_NS);
  });

  it("opens a web link the frame reports in the system browser", async () => {
    const iframe = await mountIframe();
    frameSays(iframe.contentWindow, { ns: HTML_LINK_NS, href: "https://example.com/from-frame" });
    expect(vi.mocked(openUrl)).toHaveBeenCalledExactlyOnceWith("https://example.com/from-frame");
  });

  it("opens a relative link the frame reports, resolved against the file's folder", async () => {
    onDisk.add("/Users/me/Library/Notes/x.html");
    const iframe = await mountIframe();
    frameSays(iframe.contentWindow, { ns: HTML_LINK_NS, href: "../Notes/x.html" });
    await waitFor(() =>
      expect(opened).toEqual([{ filePath: "/Users/me/Library/Notes/x.html", fileName: "x.html" }]),
    );
  });

  it.each([
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "file:///etc/passwd",
    "/etc/passwd",
    "#fragment",
  ])("does nothing with %j from the frame", async (href) => {
    const iframe = await mountIframe();
    frameSays(iframe.contentWindow, { ns: HTML_LINK_NS, href });
    await settle();
    expect(vi.mocked(openUrl)).not.toHaveBeenCalled();
    expect(existsCalls).toEqual([]);
    expect(opened).toEqual([]);
  });

  it("ignores a link message that did not come from the frame", async () => {
    await mountIframe();
    frameSays(null, { ns: HTML_LINK_NS, href: "https://example.com/spoofed" });
    frameSays(window, { ns: HTML_LINK_NS, href: "https://example.com/spoofed" });
    await settle();
    expect(vi.mocked(openUrl)).not.toHaveBeenCalled();
  });

  it("ignores a malformed or oversized href", async () => {
    const iframe = await mountIframe();
    frameSays(iframe.contentWindow, { ns: HTML_LINK_NS, href: { toString: () => "https://example.com/" } });
    frameSays(iframe.contentWindow, { ns: HTML_LINK_NS });
    frameSays(iframe.contentWindow, { ns: HTML_LINK_NS, href: `https://example.com/${"a".repeat(9000)}` });
    await settle();
    expect(vi.mocked(openUrl)).not.toHaveBeenCalled();
  });

  it("follows one link from a burst — a script in the frame cannot open windows in a loop", async () => {
    const iframe = await mountIframe();
    for (let i = 0; i < 5; i++) {
      frameSays(iframe.contentWindow, { ns: HTML_LINK_NS, href: `https://example.com/${i}` });
    }
    await settle();
    expect(vi.mocked(openUrl)).toHaveBeenCalledExactlyOnceWith("https://example.com/0");
  });

  it("with external resources blocked, the framed document keeps its links and loses its images", async () => {
    useSettingsStore.setState({
      htmlViewerBlockExternalResources: true,
    } as Parameters<typeof useSettingsStore.setState>[0]);
    await mountIframe();
    await waitFor(() => expect(registeredDocs.length).toBeGreaterThan(0));
    const framed = new DOMParser().parseFromString(registeredDocs[registeredDocs.length - 1], "text/html");
    expect(framed.getElementById("web")?.getAttribute("href")).toBe("https://example.com/article?ref=1");
    expect(framed.querySelector("#web img")?.hasAttribute("src")).toBe(false);
  });
});
