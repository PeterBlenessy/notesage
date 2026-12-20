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

  it("keeps an SVG <a>'s xlink:href, the older spelling of the same link", () => {
    const doc = parse(
      stripExternalResources(`<svg><a id="xa" xlink:href="https://example.com/svg"><text>t</text></a></svg>`),
    );
    expect(doc.getElementById("xa")?.getAttribute("xlink:href")).toBe("https://example.com/svg");
  });

  it("keeps a link's href however the address is written", () => {
    const doc = parse(
      stripExternalResources(
        `<a id="w" href=" https://example.com/padded">w</a><a id="r" href="//example.com/relative">r</a>`,
      ),
    );
    expect(doc.getElementById("w")?.getAttribute("href")).toBe(" https://example.com/padded");
    expect(doc.getElementById("r")?.getAttribute("href")).toBe("//example.com/relative");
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
    ["table background", `<table background="${EXTERNAL}.png"><tbody><tr><td>x</td></tr></tbody></table>`, "table", "background"],
    ["table cell background", `<table><tbody><tr><td background="${EXTERNAL}.png">x</td></tr></tbody></table>`, "td", "background"],
    ["link preload imagesrcset", `<link rel="preload" as="image" imagesrcset="${EXTERNAL}.png 1x, ${EXTERNAL}@2x.png 2x">`, "link", "imagesrcset"],
    ["meta refresh", `<meta http-equiv="refresh" content="0;url=${EXTERNAL}">`, "meta", "content"],
    ["meta refresh, quoted and spaced", `<meta http-equiv="Refresh" content="5 ; URL = '${EXTERNAL}'">`, "meta", "content"],
    ["meta refresh without url=", `<meta http-equiv="refresh" content="0,${EXTERNAL}">`, "meta", "content"],

    // SVG's older spelling of href: an attribute in the XLink namespace,
    // which `[href]` does not select.
    ["svg image xlink:href", `<svg><image xlink:href="${EXTERNAL}.png"/></svg>`, "image", "xlink:href"],
    ["svg use xlink:href", `<svg><use xlink:href="${EXTERNAL}.svg#i"/></svg>`, "use", "xlink:href"],
    ["svg feImage xlink:href", `<svg><filter><feImage xlink:href="${EXTERNAL}.png"/></filter></svg>`, "feImage", "xlink:href"],
    ["svg image xlink:href behind a space", `<svg><image xlink:href=" ${EXTERNAL}.png"/></svg>`, "image", "xlink:href"],

    // The URL parser drops leading spaces and control characters, so a
    // padded address is as live as a bare one. One row per checked attribute.
    ["src behind a space", `<img src=" ${EXTERNAL}.png">`, "img", "src"],
    ["src behind a tab and a line break", `<img src="&#x09;&#x0a;${EXTERNAL}.png">`, "img", "src"],
    ["src behind a control character", `<img src="&#x01;${EXTERNAL}.png">`, "img", "src"],
    ["src with a line break inside the scheme", `<img src="ht&#x0a;tps://evil.example/x.png">`, "img", "src"],
    ["src with a tab inside the scheme", `<img src="h&#x09;ttp://evil.example/x.png">`, "img", "src"],
    ["href behind a space", `<link rel="stylesheet" href=" ${EXTERNAL}.css">`, "link", "href"],
    ["svg image href behind a space", `<svg><image href=" ${EXTERNAL}.png"/></svg>`, "image", "href"],
    ["srcset behind a space", `<img srcset=" ${EXTERNAL}.png 1x">`, "img", "srcset"],
    ["srcset entries behind line breaks", `<img srcset="&#x0a;${EXTERNAL}.png 1x,&#x0a;&#x09;${EXTERNAL}@2x.png 2x">`, "img", "srcset"],
    ["poster behind a space", `<video poster=" ${EXTERNAL}.jpg"></video>`, "video", "poster"],
    ["formaction behind a space", `<form><button formaction=" ${EXTERNAL}">go</button></form>`, "button", "formaction"],
    ["ping behind a space", `<a href="/local" ping=" ${EXTERNAL}">l</a>`, "a", "ping"],
    ["action behind a space", `<form action=" ${EXTERNAL}"></form>`, "form", "action"],
    ["data behind a space", `<object data=" ${EXTERNAL}.swf"></object>`, "object", "data"],
    ["background behind a space", `<table background=" ${EXTERNAL}.png"></table>`, "table", "background"],

    // Scheme-relative: where it goes depends on the scheme of the page it is
    // in, which is http: under `tauri dev`.
    ["scheme-relative src", `<img src="//evil.example/x.png">`, "img", "src"],
    ["scheme-relative src with backslashes", `<img src="\\\\evil.example/x.png">`, "img", "src"],
    ["scheme-relative src behind a space", `<img src=" //evil.example/x.png">`, "img", "src"],
    ["scheme-relative srcset", `<img srcset="//evil.example/x.png 2x">`, "img", "srcset"],
    ["scheme-relative link href", `<link rel="stylesheet" href="//evil.example/x.css">`, "link", "href"],
    ["scheme-relative svg image xlink:href", `<svg><image xlink:href="//evil.example/x.png"/></svg>`, "image", "xlink:href"],
    ["scheme-relative form action", `<form action="//evil.example/submit"></form>`, "form", "action"],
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

  it.each([
    ["a space inside the quotes", `url(' ${EXTERNAL}.png')`],
    ["a tab inside the quotes", `url("\t${EXTERNAL}.png")`],
    ["a space in the address", `url('https://evil.example/a b.png')`],
    ["an escaped quote in the address", `url("https://evil.example/a\\"b.png")`],
    ["no scheme", `url(//evil.example/x.png)`],
    ["no scheme, quoted", `url( "//evil.example/x.png" )`],
    ["a long run of spaces inside the quotes", `url('${" ".repeat(500)}${EXTERNAL}.png')`],
    ["tabs through the scheme", `url("h\tt\tt${"\t".repeat(200)}ps://evil.example/x.png")`],
    ["capitals", `URL(HTTPS://evil.example/x.png)`],
    ["a bracket escaped in the address", `url(https://evil.example/a\\).png)`],
  ])("CSS url() with %s", (_name, url) => {
    const out = stripExternalResources(
      `<style>body{background:${url}}</style><div id="d" style="background:${url.replace(/"/g, "&quot;")}">x</div>`,
    );
    expect(out).not.toContain("evil.example");
    const doc = parse(out);
    expect(doc.querySelector("style")?.textContent).toBe("body{background:url()}");
    expect(doc.getElementById("d")?.getAttribute("style")).toBe("background:url()");
  });

  it("CSS url() left open at the end of the sheet, which CSS still loads", () => {
    const doc = parse(stripExternalResources(`<style>a{color:red}b{background:url(${EXTERNAL}.png</style>`));
    expect(doc.querySelector("style")?.textContent).toBe("a{color:red}b{background:url()");
  });

  it("several CSS url()s in one sheet: each external one goes, the rest stay", () => {
    const doc = parse(
      stripExternalResources(
        `<style>a{background:url(a.png)}b{background:url("${EXTERNAL}.png")}c{background:url(c.png),url( //evil.example/d.png )}e{color:red}</style>`,
      ),
    );
    expect(doc.querySelector("style")?.textContent).toBe(
      "a{background:url(a.png)}b{background:url()}c{background:url(c.png),url()}e{color:red}",
    );
  });

  it("CSS url() that stays on this machine is left alone", () => {
    const css = `a{background:url(img/a.png)}b{background:url("./b c.png")}c{background:url(data:image/png;base64,AAAA)}d{background:url('#grad')}`;
    const doc = parse(stripExternalResources(`<style>${css}</style>`));
    expect(doc.querySelector("style")?.textContent).toBe(css);
  });

  it("local addresses are left as they were, padded or not", () => {
    const html =
      `<img id="a" src=" img/a.png"><img id="b" src="/abs/b.png"><img id="c" src="data:image/png;base64,AAAA">` +
      `<img id="d" srcset="img/d.png 1x, img/d@2x.png 2x"><svg><use id="e" xlink:href="#icon"/><image id="f" xlink:href="img/f.png"/></svg>` +
      `<table id="g" background="img/g.png"></table>`;
    const doc = parse(stripExternalResources(html));
    expect(doc.getElementById("a")?.getAttribute("src")).toBe(" img/a.png");
    expect(doc.getElementById("b")?.getAttribute("src")).toBe("/abs/b.png");
    expect(doc.getElementById("c")?.getAttribute("src")).toBe("data:image/png;base64,AAAA");
    expect(doc.getElementById("d")?.getAttribute("srcset")).toBe("img/d.png 1x, img/d@2x.png 2x");
    expect(doc.getElementById("e")?.getAttribute("xlink:href")).toBe("#icon");
    expect(doc.getElementById("f")?.getAttribute("xlink:href")).toBe("img/f.png");
    expect(doc.getElementById("g")?.getAttribute("background")).toBe("img/g.png");
  });

  it("a srcset keeps its local entries and loses only the external ones", () => {
    const doc = parse(stripExternalResources(`<img srcset="img/a.png 1x, ${EXTERNAL}.png 2x,\n//evil.example/x.png 3x">`));
    expect(doc.querySelector("img")?.getAttribute("srcset")).toBe("img/a.png 1x");
  });

  it("a meta refresh that reloads or stays local keeps its content", () => {
    const doc = parse(
      stripExternalResources(
        `<meta id="r" http-equiv="refresh" content="30"><meta id="l" http-equiv="refresh" content="0;url=next.html"><meta id="v" name="description" content="https://example.com/">`,
      ),
    );
    expect(doc.getElementById("r")?.getAttribute("content")).toBe("30");
    expect(doc.getElementById("l")?.getAttribute("content")).toBe("0;url=next.html");
    expect(doc.getElementById("v")?.getAttribute("content")).toBe("https://example.com/");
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

  it.each([
    ["an SVG image's xlink:href", `<svg><image xlink:href="https://evil.example/x.png"/></svg>`],
    ["an SVG filter image's xlink:href", `<svg><filter><feImage xlink:href="https://evil.example/x.png"/></filter></svg>`],
    ["an image address behind a space", `<img src=" https://evil.example/x.png" alt="p">`],
    ["an image address with no scheme", `<img src="//evil.example/x.png" alt="p">`],
    ["a table background", `<table background="https://evil.example/x.png"><tbody><tr><td background=" https://evil.example/x.png">x</td></tr></tbody></table>`],
    ["a CSS background behind a space", `<div style="background:url(' https://evil.example/x.png')">x</div>`],
  ])("%s reaches the page only when blocking is off", (_name, html) => {
    const host = mounted(html, blockExternal);
    expect(host.innerHTML.includes("evil.example")).toBe(!blockExternal);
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
