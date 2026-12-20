// @vitest-environment jsdom
/**
 * The link half of the script injected into the HTML viewer's sandboxed
 * frame, run for real against a DOM rather than read as a string.
 *
 * Inside the frame a click on a link would navigate the frame away from the
 * document. The script cancels that and reports the href to the host — but
 * only for links that would LEAVE the document; anchors within it and the
 * page's own scripted links are the page's business.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { injectFindScript, HTML_LINK_NS } from "../html-find-frame";

const postMessage = vi.fn<(message: unknown, targetOrigin: string) => void>();

/** Messages the frame sent to the host about links. */
function linkMessages(): unknown[] {
  return postMessage.mock.calls.map((call) => call[0]).filter((m) => (m as { ns?: string }).ns === HTML_LINK_NS);
}

beforeAll(() => {
  const html = injectFindScript("");
  expect(html.startsWith("<script>")).toBe(true);
  expect(html.endsWith("</script>")).toBe(true);
  const source = html.slice("<script>".length, -"</script>".length);
  // The frame's `parent` is the app; here it is a recorder.
  new Function("window", "document", "parent", source)(window, document, { postMessage });
});

beforeEach(() => {
  postMessage.mockClear();
  document.body.innerHTML =
    `<p id="para">Text <a id="ext" href="https://example.com/a?b=1"><b id="inner">bold</b> link</a></p>` +
    `<a id="rel" href="../Notes/x.html">relative</a>` +
    `<a id="mail" href="mailto:a@example.com">mail</a>` +
    `<a id="frag" href="#section">jump</a>` +
    `<a id="js" href="javascript:void(0)">scripted</a>` +
    `<a id="js2" href=" JavaScript:void(0)">scripted</a>` +
    `<a id="js3" href="java&#x09;script:void(0)">scripted</a>` +
    `<a id="empty" href="">same page</a>` +
    `<a id="nohref">placeholder</a>` +
    `<map><area id="area" href="https://example.com/area"></map>` +
    `<svg><a id="svg" xlink:href="https://example.com/svg"><text id="svgtext">s</text></a></svg>` +
    `<h2 id="section">Section</h2>`;
});

afterEach(() => {
  document.body.innerHTML = "";
});

/**
 * Click, and report whether the frame script cancelled the default. A
 * listener registered after the script's notes that, then cancels the event
 * so jsdom does not attempt the navigation itself.
 */
function fire(id: string, type: "click" | "auxclick" = "click", init: MouseEventInit = {}): boolean {
  let cancelled = false;
  const sentinel = (e: Event) => {
    cancelled = e.defaultPrevented;
    e.preventDefault();
  };
  window.addEventListener(type, sentinel);
  try {
    document
      .getElementById(id)!
      .dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, detail: 1, ...init }));
  } finally {
    window.removeEventListener(type, sentinel);
  }
  return cancelled;
}

describe("in-frame link script — links that would leave the document", () => {
  it("cancels a click on a web link and reports the href as written", () => {
    expect(fire("ext")).toBe(true);
    expect(linkMessages()).toEqual([{ ns: HTML_LINK_NS, href: "https://example.com/a?b=1" }]);
    expect(postMessage.mock.calls[0][1]).toBe("*");
  });

  it("finds the link from an element inside it", () => {
    expect(fire("inner")).toBe(true);
    expect(linkMessages()).toEqual([{ ns: HTML_LINK_NS, href: "https://example.com/a?b=1" }]);
  });

  it("reports a relative link unresolved — the frame's own address means nothing", () => {
    expect(fire("rel")).toBe(true);
    expect(linkMessages()).toEqual([{ ns: HTML_LINK_NS, href: "../Notes/x.html" }]);
  });

  it("reports mailto, <area> and an SVG link with xlink:href", () => {
    expect(fire("mail")).toBe(true);
    expect(fire("area")).toBe(true);
    expect(fire("svgtext")).toBe(true);
    expect(linkMessages().map((m) => (m as { href: string }).href)).toEqual([
      "mailto:a@example.com",
      "https://example.com/area",
      "https://example.com/svg",
    ]);
  });

  it("reports a middle click (auxclick) too", () => {
    expect(fire("ext", "auxclick", { button: 1 })).toBe(true);
    expect(linkMessages()).toHaveLength(1);
  });

  it("reports a ⌘-click rather than leaving it to the frame", () => {
    expect(fire("ext", "click", { metaKey: true })).toBe(true);
    expect(linkMessages()).toHaveLength(1);
  });

  it("withholds the webview's own menu on such a link, and nowhere else", () => {
    const menuOn = (id: string): boolean => {
      const e = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
      document.getElementById(id)!.dispatchEvent(e);
      return e.defaultPrevented;
    };
    expect(menuOn("inner")).toBe(true);
    expect(menuOn("rel")).toBe(true);
    expect(menuOn("frag")).toBe(false);
    expect(menuOn("js")).toBe(false);
    expect(menuOn("para")).toBe(false);
    expect(linkMessages()).toEqual([]);
  });

  it("cancels a ⇧-click, an ⌥-click and the second click of a double-click without reporting them", () => {
    expect(fire("ext", "click", { shiftKey: true })).toBe(true);
    expect(fire("ext", "click", { altKey: true })).toBe(true);
    expect(fire("ext", "click", { detail: 2 })).toBe(true);
    expect(linkMessages()).toEqual([]);
  });
});

describe("in-frame link script — what stays the document's business", () => {
  it.each(["frag", "js", "js2", "js3", "empty", "nohref", "para"])("leaves #%s alone", (id) => {
    expect(fire(id)).toBe(false);
    expect(linkMessages()).toEqual([]);
  });

  it("leaves the context-menu button alone", () => {
    expect(fire("ext", "auxclick", { button: 2 })).toBe(false);
    expect(linkMessages()).toEqual([]);
  });

  it("leaves a link the page's own handler already dealt with", () => {
    const own = (e: Event) => e.preventDefault();
    document.getElementById("ext")!.addEventListener("click", own);
    fire("ext");
    expect(linkMessages()).toEqual([]);
  });
});

describe("in-frame link script — the injected source", () => {
  const html = injectFindScript("<body></body>");

  it("listens for click and auxclick after the page's own handlers (bubble phase)", () => {
    expect(html).toContain("window.addEventListener('click', onLinkClick);");
    expect(html).toContain("window.addEventListener('auxclick', onLinkClick);");
  });

  it("never navigates or opens anything itself", () => {
    expect(html).not.toMatch(/location\s*(\.href)?\s*=/);
    expect(html).not.toContain("window.open");
  });

  it("cannot close its own <script> element early", () => {
    const body = html.slice(html.indexOf("<script>") + "<script>".length, html.lastIndexOf("</script>"));
    expect(body.toLowerCase()).not.toContain("</script");
  });
});
