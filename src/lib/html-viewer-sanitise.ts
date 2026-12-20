/**
 * The HTML viewer's default render path: turn an untrusted `.html` file into
 * a sanitised body that can be shown inside the app's own webview.
 *
 * Split from `HtmlViewer.tsx` so the pipeline can be tested, and compared
 * against the one it replaced, without mounting the component.
 */
import DOMPurify from "dompurify";
import {
  liftDataUris,
  restoreDataUris,
  NOTHING_LIFTED,
  type LiftedDataUris,
} from "@/lib/html-data-uri-lift";
import { createHtmlSanitiseCache } from "@/lib/html-sanitise-cache";

/** The viewer's DOMPurify configuration. Do not loosen. */
export const HTML_VIEWER_PURIFY_CONFIG = {
  ALLOW_DATA_ATTR: false,
  FORBID_TAGS: ["script", "iframe", "object", "embed"],
} as const;

/**
 * Elements whose `href` is a link the reader follows on purpose, not a
 * resource the page loads by itself. Their `href` survives "block external
 * resources": nothing is fetched until the reader clicks, and a click never
 * navigates the webview — the viewer hands it to the system browser instead
 * (see `html-viewer-links.ts`). Every other `href` (`<link>`, `<base>`, SVG
 * `<image>` / `<use>`, …) is a load, and is still removed.
 */
const FOLLOWED_LINK_TAGS: ReadonlySet<string> = new Set(["a", "area"]);

const XLINK_NAMESPACE = "http://www.w3.org/1999/xlink";

/**
 * Attributes, other than `src` / `href` / `srcset`, whose URL the page loads,
 * submits to or pings without the reader choosing to.
 */
const RESOURCE_ATTRIBUTES = ["poster", "formaction", "ping", "action", "data", "background"] as const;

/** Attributes holding a comma-separated list of image candidates. */
const CANDIDATE_LIST_ATTRIBUTES = ["srcset", "imagesrcset"] as const;

/** How much of an address decides where it points: `https:` is six characters. */
const URL_HEAD_CHARS = 6;
const EXTERNAL_HEAD = /^(?:https?:|[\\/]{2})/i;

/**
 * The first characters of the address that starts at `from`, as the URL
 * parser reads them rather than as they are written: the parser drops leading
 * spaces and control characters and every tab and line break, so
 * `" https://…"` and `"ht\ntps://…"` are both live URLs.
 *
 * Only the head is read, so a multi-megabyte `data:` URI costs nothing.
 */
function urlHead(text: string, from: number): string {
  let head = "";
  for (let i = from; i < text.length && head.length < URL_HEAD_CHARS; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (head === "" && code <= 0x20) continue;
    head += text[i];
  }
  return head;
}

/**
 * Whether the browser would take the address at `from` off this machine:
 * `http:` / `https:`, or a scheme-relative URL (`//host/…`, or the same with
 * backslashes). Where the latter goes depends on the scheme of the page it is
 * in, which is `http:` under `tauri dev` and on any platform whose app origin
 * is `http://tauri.localhost`.
 */
function isExternalUrl(text: string, from: number = 0): boolean {
  return EXTERNAL_HEAD.test(urlHead(text, from));
}

/** Index just past the `url(…)` whose argument starts at `from`. */
function cssUrlEnd(css: string, from: number, quote: string): number {
  let i = from;
  if (quote) {
    // A line break ends a CSS string early; the rest is skipped to the `)`.
    while (i < css.length && css[i] !== quote && css[i] !== "\n") i += css[i] === "\\" ? 2 : 1;
  }
  while (i < css.length && css[i] !== ")") i += css[i] === "\\" ? 2 : 1;
  return Math.min(i + 1, css.length);
}

/**
 * Replace every external `url(…)` in `css` with `url()`.
 *
 * Each `url(` is read by hand from its opening, never matched whole by a
 * pattern: a stylesheet is as large and as hostile as the page it came with,
 * and one pass must stay one pass whatever is in it.
 */
function stripExternalCssUrls(css: string): string {
  const opening = /url\(\s*/gi;
  let out = "";
  let copied = 0;
  for (let open = opening.exec(css); open !== null; open = opening.exec(css)) {
    let at = open.index + open[0].length;
    const quote = css[at] === '"' || css[at] === "'" ? css[at] : "";
    if (quote) at += 1;
    if (!isExternalUrl(css, at)) continue;
    const end = cssUrlEnd(css, at, quote);
    out += css.slice(copied, open.index) + "url()";
    copied = end;
    opening.lastIndex = end;
  }
  return copied === 0 ? css : out + css.slice(copied);
}

/**
 * The address in the `content` of a `<meta http-equiv="refresh">`: what is
 * left after the delay, the separator and an optional `url=`.
 */
function metaRefreshTarget(content: string): string {
  const match = /^\s*[\d.]*\s*[;,]?\s*(?:url\s*=\s*)?["']?([\s\S]*)$/i.exec(content);
  return match ? match[1] : "";
}

// Strip attributes containing external URLs from a raw HTML string.
// Applied before content reaches any render path when blockExternal is ON,
// so the guarantee holds for the sanitised-div, allowScripts iframe, and
// unsafe-preview iframe paths equally.
//
// "External" is decided by `isExternalUrl`: `http:` / `https:` and
// scheme-relative URLs, however they are padded.
//
// The one exception is the `href` of a link (`<a>`, `<area>`), in either
// spelling (`href`, `xlink:href`): see FOLLOWED_LINK_TAGS.
export function stripExternalResources(html: string): string {
  // Preserve DOCTYPE — DOMParser strips it from outerHTML serialisation.
  const doctypeMatch = html.match(/^(\s*<!DOCTYPE[^>]*>)/i);
  const doctype = doctypeMatch ? doctypeMatch[1] : "";

  const parser = new DOMParser();
  const doc = parser.parseFromString(html, "text/html");

  for (const el of Array.from(doc.querySelectorAll("[src]"))) {
    const val = el.getAttribute("src");
    if (val && isExternalUrl(val)) el.removeAttribute("src");
  }
  for (const el of Array.from(doc.querySelectorAll("[href]"))) {
    if (FOLLOWED_LINK_TAGS.has(el.localName)) continue;
    const val = el.getAttribute("href");
    if (val && isExternalUrl(val)) el.removeAttribute("href");
  }
  // SVG's older spelling, `xlink:href`, is an attribute in the XLink
  // namespace: `[href]` does not select it, and `<image>`, `<use>`,
  // `<feImage>` load from it all the same.
  for (const el of Array.from(doc.querySelectorAll("svg *"))) {
    if (FOLLOWED_LINK_TAGS.has(el.localName)) continue;
    const val = el.getAttributeNS(XLINK_NAMESPACE, "href");
    if (val && isExternalUrl(val)) el.removeAttributeNS(XLINK_NAMESPACE, "href");
  }
  for (const attr of CANDIDATE_LIST_ATTRIBUTES) {
    for (const el of Array.from(doc.querySelectorAll(`[${attr}]`))) {
      const val = el.getAttribute(attr);
      if (!val) continue;
      const filtered = val
        .split(",")
        .filter((candidate) => !isExternalUrl(candidate))
        .join(",");
      if (filtered.trim()) {
        el.setAttribute(attr, filtered);
      } else {
        el.removeAttribute(attr);
      }
    }
  }
  // Strip CSS url(https://…) from inline style attributes.
  for (const el of Array.from(doc.querySelectorAll("[style]"))) {
    const val = el.getAttribute("style");
    if (val) {
      const stripped = stripExternalCssUrls(val);
      if (stripped !== val) el.setAttribute("style", stripped);
    }
  }
  // Strip CSS url(https://…) from <style> block text content.
  for (const el of Array.from(doc.querySelectorAll("style"))) {
    if (el.textContent) {
      el.textContent = stripExternalCssUrls(el.textContent);
    }
  }
  // Strip external URLs from additional resource-bearing attributes.
  for (const attr of RESOURCE_ATTRIBUTES) {
    for (const el of Array.from(doc.querySelectorAll(`[${attr}]`))) {
      const val = el.getAttribute(attr);
      if (val && isExternalUrl(val)) el.removeAttribute(attr);
    }
  }
  // A refresh to a remote address would take a framed document (the two
  // iframe render paths) off to that page without a click.
  for (const el of Array.from(doc.querySelectorAll("meta[http-equiv][content]"))) {
    if (el.getAttribute("http-equiv")?.trim().toLowerCase() !== "refresh") continue;
    if (isExternalUrl(metaRefreshTarget(el.getAttribute("content") ?? ""))) {
      el.removeAttribute("content");
    }
  }
  return doctype + doc.documentElement.outerHTML;
}

/** A sanitised body, ready to mount with `mountPreparedHtml`. */
export interface PreparedHtmlBody {
  /**
   * DOMPurify's output. Large inlined images appear as short stand-ins and
   * are only made whole on the mounted DOM (see `html-data-uri-lift.ts`), so
   * this string stays small however big the file is.
   */
  readonly html: string;
  readonly lifted: LiftedDataUris;
  /** Length of the string DOMPurify was given. */
  readonly sanitisedChars: number;
}

/**
 * Sanitise the body of an HTML file.
 *
 * The file is parsed once. Large inlined raster images are lifted off that
 * tree, the now-small body goes through exactly the steps it always did
 * (serialise, optional external-resource stripping, DOMPurify with the
 * viewer's configuration), and the images are restored at mount time.
 *
 * The `<head>` is dropped — global selectors in the file's stylesheet would
 * bleed into the surrounding app chrome.
 */
export function prepareHtmlBody(content: string, blockExternal: boolean): PreparedHtmlBody {
  // Use DOMParser to extract body content — handles false </body> tags
  // inside <pre> blocks or HTML comments that would truncate a regex approach.
  const parsed = new DOMParser().parseFromString(content, "text/html");
  let lifted = liftDataUris(parsed.body);
  let fragment = parsed.body.innerHTML;
  if (!fragment) {
    // Nothing in the body: fall back to the raw text, as before. Nothing can
    // have been lifted from an empty body.
    fragment = content;
    lifted = NOTHING_LIFTED;
  }

  // Apply external-resource stripping before DOMPurify so the guarantee
  // is consistent with the iframe render paths (which use the same utility).
  const processedFragment = blockExternal ? stripExternalResources(fragment) : fragment;

  const html = DOMPurify.sanitize(processedFragment, {
    ALLOW_DATA_ATTR: HTML_VIEWER_PURIFY_CONFIG.ALLOW_DATA_ATTR,
    FORBID_TAGS: [...HTML_VIEWER_PURIFY_CONFIG.FORBID_TAGS],
  });
  return { html, lifted, sanitisedChars: processedFragment.length };
}

/**
 * Show a prepared body in `host`: parse the (small) sanitised string in
 * place, exactly as `dangerouslySetInnerHTML` did, then restore the lifted
 * images on the resulting elements.
 *
 * With `imageHints`, a restored `<img>` is also marked `decoding="async"` so
 * a multi-megabyte bitmap is not decoded on the main thread. `loading="lazy"`
 * is deliberately NOT set: captured images carry no dimensions, so a lazy
 * image has no height until it loads, and the document would grow under the
 * reader as they scroll — which is what reading progress is measured against.
 */
export function mountPreparedHtml(
  host: HTMLElement,
  prepared: PreparedHtmlBody,
  imageHints: boolean = false,
): void {
  host.innerHTML = prepared.html;
  restoreDataUris(
    host,
    prepared.lifted,
    imageHints
      ? (el, attr) => {
          if (attr === "src" && el.localName === "img" && !el.hasAttribute("decoding")) {
            el.setAttribute("decoding", "async");
          }
        }
      : undefined,
  );
}

/**
 * Documents at least this long are sanitised after a paint rather than
 * during render, and their result is cached. Shorter ones are handled
 * synchronously, as they always were.
 */
export const HTML_DEFER_MIN_CHARS = 200_000;

/** What a cache entry keeps alive, in characters. */
export function preparedHtmlCost(content: string, prepared: PreparedHtmlBody): number {
  return content.length + prepared.lifted.chars + prepared.html.length;
}

/**
 * Prepared bodies of the last few large documents — about four 3 MB
 * captures. An entry holds the file's text (to prove it is still the same
 * file) and its lifted images.
 */
export const htmlSanitiseCache = createHtmlSanitiseCache<PreparedHtmlBody>({
  maxChars: 24_000_000,
  maxEntries: 8,
});

/** Cache variant: the two settings give different output for one file. */
export function htmlSanitiseVariant(blockExternal: boolean): string {
  return blockExternal ? "block-external" : "default";
}
