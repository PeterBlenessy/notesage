// @vitest-environment jsdom
/**
 * "Block external resources" and links.
 *
 * A link is not a resource: nothing is fetched until the reader clicks it,
 * and the viewer never lets that click navigate (see html-viewer-links.ts).
 * So an `<a>` / `<area>` keeps its `href` when blocking is on — and every
 * attribute that DOES load something by itself must still be stripped.
 */
import { describe, it, expect } from "vitest";
import { stripExternalResources, prepareHtmlBody, mountPreparedHtml } from "@/lib/html-viewer-sanitise";

function parse(html: string): Document {
  return new DOMParser().parseFromString(html, "text/html");
}

/** The body of `html` as the sanitised view mounts it. */
function mounted(html: string, blockExternal: boolean): HTMLElement {
  const host = document.createElement("div");
  mountPreparedHtml(host, prepareHtmlBody(html, blockExternal));
  return host;
}

describe("stripExternalResources — links keep their href", () => {
  it("keeps http and https hrefs on <a>", () => {
    const doc = parse(
      stripExternalResources(
        `<p><a id="s" href="https://example.com/a?b=1#c">secure</a> <a id="p" href="http://example.com/">plain</a></p>`,
      ),
    );
    expect(doc.getElementById("s")?.getAttribute("href")).toBe("https://example.com/a?b=1#c");
    expect(doc.getElementById("p")?.getAttribute("href")).toBe("http://example.com/");
  });

  it("keeps the href on <area>", () => {
    const doc = parse(
      stripExternalResources(
        `<map name="m"><area id="ar" shape="rect" coords="0,0,10,10" href="https://example.com/area"></map>`,
      ),
    );
    expect(doc.getElementById("ar")?.getAttribute("href")).toBe("https://example.com/area");
  });

  it("keeps the href on an SVG <a>", () => {
    const doc = parse(
      stripExternalResources(`<svg><a id="sa" href="https://example.com/svg"><text>t</text></a></svg>`),
    );
    expect(doc.getElementById("sa")?.getAttribute("href")).toBe("https://example.com/svg");
  });

  it("leaves relative, fragment and mailto hrefs as they were", () => {
    const doc = parse(
      stripExternalResources(
        `<a id="r" href="../Notes/x.html">r</a><a id="f" href="#top">f</a><a id="m" href="mailto:a@example.com">m</a>`,
      ),
    );
    expect(doc.getElementById("r")?.getAttribute("href")).toBe("../Notes/x.html");
    expect(doc.getElementById("f")?.getAttribute("href")).toBe("#top");
    expect(doc.getElementById("m")?.getAttribute("href")).toBe("mailto:a@example.com");
  });

  it("still strips the tracking ping from a link that keeps its href", () => {
    const doc = parse(
      stripExternalResources(`<a id="a" href="https://example.com/" ping="https://tracker.example/p">x</a>`),
    );
    const a = doc.getElementById("a");
    expect(a?.getAttribute("href")).toBe("https://example.com/");
    expect(a?.hasAttribute("ping")).toBe(false);
  });
});

describe("stripExternalResources — everything that loads by itself is still stripped", () => {
  const EXTERNAL = "https://evil.example/x";

  /** [name, html, selector of the element, attribute that must be gone]. */
  const RESOURCES: Array<[string, string, string, string]> = [
    ["img src", `<img src="${EXTERNAL}.png">`, "img", "src"],
    ["img srcset", `<img srcset="${EXTERNAL}.png 1x, ${EXTERNAL}@2x.png 2x">`, "img", "srcset"],
    ["picture source srcset", `<picture><source srcset="${EXTERNAL}.webp"><img alt=""></picture>`, "source", "srcset"],
    ["video source src", `<video><source src="${EXTERNAL}.mp4"></video>`, "source", "src"],
    ["video src", `<video src="${EXTERNAL}.mp4"></video>`, "video", "src"],
    ["video poster", `<video poster="${EXTERNAL}.jpg"></video>`, "video", "poster"],
    ["audio src", `<audio src="${EXTERNAL}.mp3"></audio>`, "audio", "src"],
    ["track src", `<video><track src="${EXTERNAL}.vtt"></video>`, "track", "src"],
    ["script src", `<script src="${EXTERNAL}.js"></script>`, "script", "src"],
    ["iframe src", `<iframe src="${EXTERNAL}.html"></iframe>`, "iframe", "src"],
    ["embed src", `<embed src="${EXTERNAL}.swf">`, "embed", "src"],
    ["object data", `<object data="${EXTERNAL}.swf"></object>`, "object", "data"],
    ["input image src", `<input type="image" src="${EXTERNAL}.png">`, "input", "src"],
    ["link stylesheet href", `<link rel="stylesheet" href="${EXTERNAL}.css">`, "link", "href"],
    ["link preload href", `<link rel="preload" as="image" href="${EXTERNAL}.png">`, "link", "href"],
    ["link prefetch href", `<link rel="prefetch" href="${EXTERNAL}.html">`, "link", "href"],
    ["base href", `<base href="${EXTERNAL}/">`, "base", "href"],
    ["svg image href", `<svg><image href="${EXTERNAL}.png"/></svg>`, "image", "href"],
    ["svg use href", `<svg><use href="${EXTERNAL}.svg#i"/></svg>`, "use", "href"],
    ["form action", `<form action="${EXTERNAL}"></form>`, "form", "action"],
    ["button formaction", `<form><button formaction="${EXTERNAL}">go</button></form>`, "button", "formaction"],
    ["anchor ping", `<a href="/local" ping="${EXTERNAL}">l</a>`, "a", "ping"],
  ];

  it.each(RESOURCES)("%s", (_name, html, selector, attribute) => {
    const doc = parse(stripExternalResources(`<html><head></head><body>${html}</body></html>`));
    const el = doc.querySelector(selector);
    expect(el, `<${selector}> should still be in the document`).not.toBeNull();
    expect(el?.hasAttribute(attribute)).toBe(false);
  });

  it("CSS url() in a style attribute and a <style> block", () => {
    const out = stripExternalResources(
      `<style>body{background:url(${EXTERNAL}.png)}</style><div id="d" style="background:url('${EXTERNAL}.gif')">x</div>`,
    );
    expect(out).not.toContain("evil.example");
    expect(parse(out).getElementById("d")?.getAttribute("style")).toContain("url()");
  });

  it("a page of links and resources: only the links' hrefs mention the outside", () => {
    const out = stripExternalResources(
      `<link rel="stylesheet" href="https://cdn.example/a.css">` +
        `<img src="https://cdn.example/a.png" srcset="https://cdn.example/a2.png 2x">` +
        `<a href="https://site.example/read">read</a>` +
        `<map><area href="https://site.example/map"></map>` +
        `<script src="https://cdn.example/a.js"></script>`,
    );
    expect(out).not.toContain("cdn.example");
    const doc = parse(out);
    const external = Array.from(doc.querySelectorAll("*")).flatMap((el) =>
      Array.from(el.attributes)
        .filter((attr) => /https?:/i.test(attr.value))
        .map((attr) => `${el.localName}[${attr.name}]`),
    );
    expect(external.sort()).toEqual(["a[href]", "area[href]"]);
  });
});

describe.each([true, false])("sanitised view links (blockExternal=%s)", (blockExternal) => {
  it("a web link is the same link whether blocking is on or off", () => {
    const host = mounted(
      `<p><a href="https://example.com/article">read</a> <a href="mailto:a@example.com">write</a> <a href="other-note.md">note</a> <a href="#s2">jump</a></p><h2 id="s2">Two</h2>`,
      blockExternal,
    );
    const hrefs = Array.from(host.querySelectorAll("a")).map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual(["https://example.com/article", "mailto:a@example.com", "other-note.md", "#s2"]);
  });

  it("an image beside a link is blocked only when blocking is on", () => {
    const host = mounted(
      `<a href="https://example.com/"><img src="https://example.com/pixel.gif" alt="p"></a>`,
      blockExternal,
    );
    expect(host.querySelector("a")?.getAttribute("href")).toBe("https://example.com/");
    expect(host.querySelector("img")?.hasAttribute("src")).toBe(!blockExternal);
  });

  const DANGEROUS: Array<[string, string]> = [
    ["javascript:", `javascript:alert(1)`],
    ["javascript: in mixed case", `JaVaScRiPt:alert(1)`],
    ["javascript: behind a leading space", ` javascript:alert(1)`],
    ["javascript: split by a tab", `java&#x09;script:alert(1)`],
    ["javascript: split by a line break", `java&#x0a;script:alert(1)`],
    ["vbscript:", `vbscript:msgbox(1)`],
    ["data: text/html", `data:text/html,<script>alert(1)</script>`],
    ["data: base64 html", `data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==`],
    ["file:", `file:///etc/passwd`],
    ["blob:", `blob:https://example.com/3f1c`],
  ];

  it.each(DANGEROUS)("a %s link is left with nothing to follow", (_name, href) => {
    const host = mounted(`<p><a id="x" href="${href}">x</a></p><map><area id="y" href="${href}"></map>`, blockExternal);
    // The elements survive as text; the address does not.
    expect(host.querySelector("#x")?.hasAttribute("href")).toBe(false);
    expect(host.querySelector("#y")?.hasAttribute("href")).toBe(false);
    expect(host.innerHTML.toLowerCase()).not.toContain("alert(1)");
  });

  it("an SVG link cannot carry a script in either spelling of href", () => {
    const host = mounted(
      `<svg><a id="h" href="javascript:alert(1)"><text>a</text></a><a id="x" xlink:href="javascript:alert(1)"><text>b</text></a></svg>`,
      blockExternal,
    );
    for (const a of Array.from(host.querySelectorAll("a"))) {
      for (const attr of Array.from(a.attributes)) {
        expect(attr.value.toLowerCase()).not.toContain("javascript:");
      }
    }
  });
});
