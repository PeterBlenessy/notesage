// @vitest-environment jsdom
/**
 * What a click on a link inside a rendered HTML document does.
 *
 * The document is untrusted and lives in the app's own webview, so the two
 * things asserted throughout are: the webview's own handling is always
 * cancelled, and only three destinations exist — the system browser, a place
 * in the document, another document that is really on disk.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest";

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(async (_url: string) => undefined),
}));
vi.mock("@/lib/tauri", () => ({
  tauriApi: { pathExists: vi.fn(async (_path: string) => false) },
}));

import { openUrl } from "@tauri-apps/plugin-opener";
import { tauriApi } from "@/lib/tauri";
import {
  classifyHtmlLink,
  findFragmentTarget,
  scrollToFragment,
  followHtmlLink,
  attachHtmlLinkHandler,
  linkHref,
  FRAGMENT_SCROLL_MARGIN,
  type HtmlLinkDeps,
} from "@/lib/html-viewer-links";

const DOC = "/Users/me/Library/Inbox/capture.html";

interface FakeDeps {
  openExternal: Mock<HtmlLinkDeps["openExternal"]>;
  pathExists: Mock<HtmlLinkDeps["pathExists"]>;
  openDocument: Mock<HtmlLinkDeps["openDocument"]>;
}

function fakeDeps(existing: string[] = []): FakeDeps {
  return {
    openExternal: vi.fn<HtmlLinkDeps["openExternal"]>(async () => undefined),
    pathExists: vi.fn<HtmlLinkDeps["pathExists"]>(async (path) => existing.includes(path)),
    openDocument: vi.fn<HtmlLinkDeps["openDocument"]>(),
  };
}

afterEach(() => {
  document.body.replaceChildren();
  vi.clearAllMocks();
});

describe("classifyHtmlLink", () => {
  it.each([
    ["https://example.com/a?b=1#c", "https://example.com/a?b=1#c"],
    ["http://example.com", "http://example.com/"],
    ["HTTPS://Example.COM/Path", "https://example.com/Path"],
    ["  https://example.com/x  ", "https://example.com/x"],
    ["//example.com/protocol-relative", "https://example.com/protocol-relative"],
    ["mailto:someone@example.com?subject=Hi", "mailto:someone@example.com?subject=Hi"],
    ["MAILTO:someone@example.com", "mailto:someone@example.com"],
  ])("%s is external", (href, url) => {
    expect(classifyHtmlLink(href, DOC)).toEqual({ kind: "external", url });
  });

  it.each([
    ["javascript:alert(1)"],
    ["JavaScript:alert(1)"],
    [" javascript:alert(1)"],
    ["\u0001javascript:alert(1)"],
    ["java\tscript:alert(1)"],
    ["java\nscript:alert(1)"],
    ["java\r\nscript:alert(1)"],
    ["vbscript:msgbox(1)"],
    ["data:text/html,<script>alert(1)</script>"],
    ["data:text/html;base64,PHNjcmlwdD4="],
    ["file:///etc/passwd"],
    ["FILE:///etc/passwd"],
    ["blob:https://example.com/3f1c"],
    ["about:blank"],
    ["ftp://example.com/file.txt"],
    ["tel:+4612345"],
    ["sms:+4612345"],
    ["notesage://open?x=1"],
    ["x-apple.systempreferences:com.apple.preference.security"],
    ["tauri://localhost/index.html"],
    ["htmlpreview://localhost/abc"],
    ["C:\\Users\\me\\x.md"],
    ["https://"],
  ])("%j is never followed", (href) => {
    expect(classifyHtmlLink(href, DOC)).toEqual({ kind: "none", reason: "scheme" });
  });

  it.each([
    ["#section", "section"],
    ["#", ""],
    ["  #top ", "top"],
    ["#a%20b", "a%20b"],
    // The document's own file, with a fragment.
    ["capture.html#notes", "notes"],
    ["./capture.html?x=1#notes", "notes"],
  ])("%s points inside the document", (href, fragment) => {
    expect(classifyHtmlLink(href, DOC)).toEqual({ kind: "fragment", fragment });
  });

  it.each([
    ["other-note.md", "/Users/me/Library/Inbox/other-note.md", "other-note.md"],
    ["./other-note.md", "/Users/me/Library/Inbox/other-note.md", "other-note.md"],
    ["./img/figure.png", "/Users/me/Library/Inbox/img/figure.png", "figure.png"],
    ["../Notes/x.html", "/Users/me/Library/Notes/x.html", "x.html"],
    ["../Notes/x.html#part-2", "/Users/me/Library/Notes/x.html", "x.html"],
    ["../Notes/x.html?utm=1", "/Users/me/Library/Notes/x.html", "x.html"],
    ["sub/./deep/../paper.pdf", "/Users/me/Library/Inbox/sub/paper.pdf", "paper.pdf"],
    ["My%20Note.md", "/Users/me/Library/Inbox/My Note.md", "My Note.md"],
    ["100%.md", "/Users/me/Library/Inbox/100%.md", "100%.md"],
    ["slides.pptx", "/Users/me/Library/Inbox/slides.pptx", "slides.pptx"],
  ])("%s resolves against the document's folder", (href, path, fileName) => {
    expect(classifyHtmlLink(href, DOC)).toEqual({ kind: "file", path, fileName });
  });

  it.each([
    // From the root: the site's root in a saved page, never the disk's.
    ["/about.html", "not-relative"],
    ["/Users/me/.ssh/config.txt", "not-relative"],
    ["~/Notes/x.md", "not-relative"],
    ["\\\\server\\share\\x.md", "not-relative"],
    ["/\\example.com/x.html", "not-relative"],
    ["?page=2", "not-relative"],
    // Not something the app shows.
    ["about", "not-a-document"],
    ["pricing/", "not-a-document"],
    ["../../../../../../dev/zero", "not-a-document"],
    ["archive.zip", "not-a-document"],
    ["run.app", "not-a-document"],
    ["..", "not-a-document"],
    // The document itself, with nowhere to go in it.
    ["capture.html", "empty"],
    ["", "empty"],
    ["   ", "empty"],
  ])("%j is not followed (%s)", (href, reason) => {
    expect(classifyHtmlLink(href, DOC)).toEqual({ kind: "none", reason });
  });

  it("cannot be talked into a scheme by percent-encoding a relative path", () => {
    // Decoded, this is a file NAME containing a colon — still a path under
    // the document's folder, never an address.
    expect(classifyHtmlLink("javascript%3Aalert(1).md", DOC)).toEqual({
      kind: "file",
      path: "/Users/me/Library/Inbox/javascript:alert(1).md",
      fileName: "javascript:alert(1).md",
    });
  });

  it("has nothing to resolve against when the document has no folder", () => {
    expect(classifyHtmlLink("other.md", "untitled.html")).toEqual({ kind: "none", reason: "not-relative" });
  });
});

describe("findFragmentTarget / scrollToFragment", () => {
  function tree(html: string): HTMLElement {
    const root = document.createElement("div");
    root.innerHTML = html;
    document.body.appendChild(root);
    return root;
  }

  it("finds an element by id, then an <a name>", () => {
    const root = tree(`<h2 id="one">1</h2><a name="two">2</a><a name="one">late</a><p name="three">not an anchor</p>`);
    expect(findFragmentTarget(root, "one")?.localName).toBe("h2");
    expect(findFragmentTarget(root, "two")?.textContent).toBe("2");
    expect(findFragmentTarget(root, "three")).toBeNull();
    expect(findFragmentTarget(root, "missing")).toBeNull();
    expect(findFragmentTarget(root, "")).toBeNull();
  });

  it("matches a percent-encoded fragment and ids no selector could hold", () => {
    const root = tree(`<h2 id="a b">spaced</h2><h2 id='x"]y'>quoted</h2><h2 id="1.2:3">numeric</h2>`);
    expect(findFragmentTarget(root, "a%20b")?.textContent).toBe("spaced");
    expect(findFragmentTarget(root, 'x"]y')?.textContent).toBe("quoted");
    expect(findFragmentTarget(root, "1.2:3")?.textContent).toBe("numeric");
  });

  it("does not look outside the document's own tree", () => {
    const root = tree(`<p>inside</p>`);
    const outside = document.createElement("div");
    outside.id = "app-chrome";
    document.body.appendChild(outside);
    expect(findFragmentTarget(root, "app-chrome")).toBeNull();
  });

  function scrollerAround(root: HTMLElement, scrollTop: number, top: number): HTMLElement {
    const scroller = document.createElement("div");
    scroller.appendChild(root);
    document.body.appendChild(scroller);
    scroller.scrollTop = scrollTop;
    scroller.getBoundingClientRect = () => ({ top } as DOMRect);
    return scroller;
  }

  it("scrolls the viewer's scroller so the target sits below the toolbar", () => {
    const root = tree(`<h2 id="s2">Two</h2>`);
    const scroller = scrollerAround(root, 100, 40);
    root.querySelector("#s2")!.getBoundingClientRect = () => ({ top: 940 } as DOMRect);

    expect(scrollToFragment(root, scroller, "s2")).toBe(true);
    // 100 already scrolled + (940 - 40) further down, less the margin.
    expect(scroller.scrollTop).toBe(100 + 900 - FRAGMENT_SCROLL_MARGIN);
  });

  it("never scrolls above the top", () => {
    const root = tree(`<h2 id="first">First</h2>`);
    const scroller = scrollerAround(root, 0, 40);
    root.querySelector("#first")!.getBoundingClientRect = () => ({ top: 50 } as DOMRect);
    expect(scrollToFragment(root, scroller, "first")).toBe(true);
    expect(scroller.scrollTop).toBe(0);
  });

  it("does nothing for a target that is not there, or for a bare #", () => {
    const root = tree(`<p>x</p>`);
    const scroller = scrollerAround(root, 250, 0);
    expect(scrollToFragment(root, scroller, "missing")).toBe(false);
    expect(scrollToFragment(root, scroller, "")).toBe(false);
    expect(scroller.scrollTop).toBe(250);
  });

  it("#top means the top when no element has that name", () => {
    const root = tree(`<p>x</p>`);
    const scroller = scrollerAround(root, 250, 0);
    expect(scrollToFragment(root, scroller, "Top")).toBe(true);
    expect(scroller.scrollTop).toBe(0);
  });
});

describe("followHtmlLink", () => {
  it("hands a web link to the system, normalised", async () => {
    const deps = fakeDeps();
    await expect(followHtmlLink(" https://example.com/a ", { documentPath: DOC, deps })).resolves.toBe("external");
    expect(deps.openExternal).toHaveBeenCalledExactlyOnceWith("https://example.com/a");
    expect(deps.pathExists).not.toHaveBeenCalled();
    expect(deps.openDocument).not.toHaveBeenCalled();
  });

  it("hands a mail link to the system", async () => {
    const deps = fakeDeps();
    await expect(followHtmlLink("mailto:a@example.com", { documentPath: DOC, deps })).resolves.toBe("external");
    expect(deps.openExternal).toHaveBeenCalledExactlyOnceWith("mailto:a@example.com");
  });

  it("fails quietly when there is no opener", async () => {
    const deps = fakeDeps();
    deps.openExternal.mockRejectedValue(new Error("plugin opener not found"));
    await expect(followHtmlLink("https://example.com/", { documentPath: DOC, deps })).resolves.toBe("ignored");

    deps.openExternal.mockImplementation(() => {
      throw new Error("no __TAURI_INTERNALS__");
    });
    await expect(followHtmlLink("https://example.com/", { documentPath: DOC, deps })).resolves.toBe("ignored");
  });

  it("scrolls to a fragment through the viewer, and reports a missing one as ignored", async () => {
    const deps = fakeDeps();
    const scroll = vi.fn((fragment: string) => fragment === "there");
    await expect(followHtmlLink("#there", { documentPath: DOC, scrollToFragment: scroll, deps })).resolves.toBe("fragment");
    await expect(followHtmlLink("#gone", { documentPath: DOC, scrollToFragment: scroll, deps })).resolves.toBe("ignored");
    expect(scroll.mock.calls).toEqual([["there"], ["gone"]]);
    expect(deps.openExternal).not.toHaveBeenCalled();
    expect(deps.openDocument).not.toHaveBeenCalled();
  });

  it("ignores a fragment where the document scrolls itself", async () => {
    const deps = fakeDeps();
    await expect(followHtmlLink("#there", { documentPath: DOC, deps })).resolves.toBe("ignored");
  });

  it("opens a relative link that names a document on disk", async () => {
    const deps = fakeDeps(["/Users/me/Library/Notes/x.html"]);
    await expect(followHtmlLink("../Notes/x.html", { documentPath: DOC, deps })).resolves.toBe("file");
    expect(deps.pathExists).toHaveBeenCalledExactlyOnceWith("/Users/me/Library/Notes/x.html");
    expect(deps.openDocument).toHaveBeenCalledExactlyOnceWith("/Users/me/Library/Notes/x.html", "x.html");
    expect(deps.openExternal).not.toHaveBeenCalled();
  });

  it("does nothing for a relative link whose document is not there", async () => {
    const deps = fakeDeps();
    await expect(followHtmlLink("other-note.md", { documentPath: DOC, deps })).resolves.toBe("ignored");
    expect(deps.pathExists).toHaveBeenCalledExactlyOnceWith("/Users/me/Library/Inbox/other-note.md");
    expect(deps.openDocument).not.toHaveBeenCalled();
    expect(deps.openExternal).not.toHaveBeenCalled();
  });

  it("does nothing when the disk cannot be asked", async () => {
    const deps = fakeDeps();
    deps.pathExists.mockRejectedValue(new Error("ipc down"));
    await expect(followHtmlLink("other-note.md", { documentPath: DOC, deps })).resolves.toBe("ignored");
    expect(deps.openDocument).not.toHaveBeenCalled();
  });

  it.each([
    "javascript:alert(1)",
    "java\tscript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
    "file:///etc/passwd",
    "blob:https://example.com/1",
    "tel:+4612345",
    "notesage://x",
    "/etc/passwd",
    "../../../../dev/zero",
  ])("never follows %j — not out, not in, not even a look at the disk", async (href) => {
    const deps = fakeDeps(["/etc/passwd", "/dev/zero"]);
    const scroll = vi.fn(() => true);
    await expect(followHtmlLink(href, { documentPath: DOC, scrollToFragment: scroll, deps })).resolves.toBe("ignored");
    expect(deps.openExternal).not.toHaveBeenCalled();
    expect(deps.pathExists).not.toHaveBeenCalled();
    expect(deps.openDocument).not.toHaveBeenCalled();
    expect(scroll).not.toHaveBeenCalled();
  });

  describe("with the app's own wiring", () => {
    const opened: Array<{ filePath?: string; fileName?: string }> = [];
    const onOpen = (e: Event) => opened.push((e as CustomEvent<{ filePath?: string; fileName?: string }>).detail);

    beforeEach(() => {
      opened.length = 0;
      window.addEventListener("notesage:open-file", onOpen);
    });
    afterEach(() => window.removeEventListener("notesage:open-file", onOpen));

    it("uses the system opener for a web link", async () => {
      await expect(followHtmlLink("https://example.com/", { documentPath: DOC })).resolves.toBe("external");
      expect(vi.mocked(openUrl)).toHaveBeenCalledExactlyOnceWith("https://example.com/");
    });

    it("asks the app to open an existing document the way the sidebar does", async () => {
      vi.mocked(tauriApi.pathExists).mockResolvedValueOnce(true);
      await expect(followHtmlLink("other-note.md", { documentPath: DOC })).resolves.toBe("file");
      expect(vi.mocked(tauriApi.pathExists)).toHaveBeenCalledExactlyOnceWith("/Users/me/Library/Inbox/other-note.md");
      expect(opened).toEqual([{ filePath: "/Users/me/Library/Inbox/other-note.md", fileName: "other-note.md" }]);
    });

    it("asks for nothing when the document is missing", async () => {
      await expect(followHtmlLink("other-note.md", { documentPath: DOC })).resolves.toBe("ignored");
      expect(opened).toEqual([]);
      expect(vi.mocked(openUrl)).not.toHaveBeenCalled();
    });
  });
});

describe("attachHtmlLinkHandler", () => {
  let host: HTMLElement;
  let followed: string[];
  let detach: () => void;

  beforeEach(() => {
    host = document.createElement("div");
    host.innerHTML =
      `<p id="para">Some <a id="ext" href="https://example.com/"><em id="inner">emphasised</em> link</a> text.</p>` +
      `<p><a id="nohref">placeholder</a> <a id="rel" href="other-note.md">note</a> <a id="js" href="javascript:alert(1)">js</a></p>` +
      `<map><area id="area" href="https://example.com/area"></map>` +
      `<svg><a id="svg" xlink:href="https://example.com/svg"><text id="svgtext">s</text></a></svg>` +
      `<form id="form" action="https://example.com/submit"><button id="go" type="submit">go</button></form>`;
    document.body.appendChild(host);
    followed = [];
    detach = attachHtmlLinkHandler(host, (href) => followed.push(href));
  });
  afterEach(() => detach());

  /**
   * Dispatch a mouse event the way the webview would; returns whether the
   * handler cancelled its default. A listener further up notes that, then
   * cancels the event itself so jsdom does not try to navigate on the cases
   * the handler deliberately leaves alone.
   */
  function fire(id: string, type: "click" | "auxclick", init: MouseEventInit = {}): boolean {
    let cancelled = false;
    const sentinel = (e: Event) => {
      cancelled = e.defaultPrevented;
      e.preventDefault();
    };
    document.addEventListener(type, sentinel);
    try {
      host
        .querySelector(`#${id}`)!
        .dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, detail: 1, ...init }));
    } finally {
      document.removeEventListener(type, sentinel);
    }
    return cancelled;
  }

  it("follows a plain click and cancels the webview's navigation", () => {
    expect(fire("ext", "click")).toBe(true);
    expect(followed).toEqual(["https://example.com/"]);
  });

  it("finds the link from an element inside it", () => {
    expect(fire("inner", "click")).toBe(true);
    expect(followed).toEqual(["https://example.com/"]);
  });

  it("follows Enter on a focused link (a click with no pointer behind it)", () => {
    expect(fire("ext", "click", { detail: 0 })).toBe(true);
    expect(followed).toEqual(["https://example.com/"]);
  });

  it("reports the href as written, whatever it is — deciding is not this function's job", () => {
    expect(fire("rel", "click")).toBe(true);
    expect(fire("js", "click")).toBe(true);
    expect(followed).toEqual(["other-note.md", "javascript:alert(1)"]);
  });

  it("handles <area> and an SVG link that only has xlink:href", () => {
    expect(fire("area", "click")).toBe(true);
    expect(fire("svgtext", "click")).toBe(true);
    expect(followed).toEqual(["https://example.com/area", "https://example.com/svg"]);
    expect(linkHref(host.querySelector("#svg")!)).toBe("https://example.com/svg");
  });

  it("follows a middle click, as auxclick or (older WebKit) as click", () => {
    expect(fire("ext", "auxclick", { button: 1 })).toBe(true);
    expect(fire("ext", "click", { button: 1 })).toBe(true);
    expect(followed).toEqual(["https://example.com/", "https://example.com/"]);
  });

  it("follows a ⌘-click and a Ctrl-click instead of letting the webview open a window", () => {
    expect(fire("ext", "click", { metaKey: true })).toBe(true);
    expect(fire("ext", "click", { ctrlKey: true })).toBe(true);
    expect(followed).toEqual(["https://example.com/", "https://example.com/"]);
  });

  it("cancels a ⇧-click and an ⌥-click without following them", () => {
    expect(fire("ext", "click", { shiftKey: true })).toBe(true);
    expect(fire("ext", "click", { altKey: true })).toBe(true);
    expect(fire("ext", "auxclick", { button: 1, shiftKey: true })).toBe(true);
    expect(followed).toEqual([]);
  });

  it("follows a double-click once", () => {
    expect(fire("ext", "click", { detail: 1 })).toBe(true);
    expect(fire("ext", "click", { detail: 2 })).toBe(true);
    expect(followed).toEqual(["https://example.com/"]);
  });

  it("leaves the context-menu button alone", () => {
    expect(fire("ext", "auxclick", { button: 2 })).toBe(false);
    expect(followed).toEqual([]);
  });

  it("withholds the webview's own menu on a link (its Open Link would navigate the app), and only there", () => {
    const onLink = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
    host.querySelector("#inner")!.dispatchEvent(onLink);
    expect(onLink.defaultPrevented).toBe(true);

    for (const id of ["para", "nohref"]) {
      const elsewhere = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
      host.querySelector(`#${id}`)!.dispatchEvent(elsewhere);
      expect(elsewhere.defaultPrevented, id).toBe(false);
    }
    expect(followed).toEqual([]);
  });

  it("leaves a click that is not on a link alone — where a drag-selection ending on a link lands", () => {
    // Mouse down in the paragraph, up on the link: the click is dispatched on
    // the element both share.
    expect(fire("para", "click")).toBe(false);
    expect(followed).toEqual([]);
  });

  it("leaves an <a> with no href alone", () => {
    expect(fire("nohref", "click")).toBe(false);
    expect(followed).toEqual([]);
  });

  it("does not touch mousedown, so text can still be selected", () => {
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    host.querySelector("#ext")!.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(false);
    const selectStart = new Event("selectstart", { bubbles: true, cancelable: true });
    host.querySelector("#ext")!.dispatchEvent(selectStart);
    expect(selectStart.defaultPrevented).toBe(false);
  });

  it("keeps a form in the document from submitting (a submit navigates the webview)", () => {
    const submit = new Event("submit", { bubbles: true, cancelable: true });
    host.querySelector("#form")!.dispatchEvent(submit);
    expect(submit.defaultPrevented).toBe(true);
  });

  it("stops when detached", () => {
    detach();
    expect(fire("ext", "click")).toBe(false);
    expect(fire("ext", "auxclick", { button: 1 })).toBe(false);
    const menu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
    host.querySelector("#ext")!.dispatchEvent(menu);
    expect(menu.defaultPrevented).toBe(false);
    expect(followed).toEqual([]);
  });
});
