/**
 * Links inside a rendered HTML document (a saved web page, a report).
 *
 * The document is untrusted and is shown inside the app's own webview, so a
 * click on one of its links must never be left to the webview: that would
 * replace the app with whatever the link points at. Every click is taken over
 * here and turned into one of three things the reader could have done anyway —
 * open a web address in the system browser, scroll within the document, or
 * open another document that already exists on disk. Anything else is
 * dropped without comment.
 *
 * Why not `handleLinkNavigation` (`link-utils.ts`), which markdown links use:
 * it is written for links the user typed. It hands any href it does not
 * recognise to the system opener whatever its scheme, falls back to
 * `window.open`, and raises an error toast for every link that resolves to
 * nothing — which, in a saved web page full of site-relative links, is most
 * of them.
 */
import { openUrl } from "@tauri-apps/plugin-opener";
import { tauriApi } from "@/lib/tauri";
import { getFileType } from "@/lib/file-utils";
import { OPENABLE_EXTENSIONS, normalizePath } from "@/lib/link-utils";
import { log } from "@/lib/logger";

/** What a link's `href` means for a document stored at a given path. */
export type HtmlLinkTarget =
  /** A web or mail address, normalised, for the system browser / mail app. */
  | { kind: "external"; url: string }
  /** A place inside the document itself. `fragment` has no leading `#`. */
  | { kind: "fragment"; fragment: string }
  /** Another document, as an absolute path. It may not exist. */
  | { kind: "file"; path: string; fileName: string }
  /** Never followed. `reason` is for logs and tests. */
  | { kind: "none"; reason: "empty" | "scheme" | "not-relative" | "not-a-document" };

/** The only schemes that ever leave the app. */
const EXTERNAL_PROTOCOLS: ReadonlySet<string> = new Set(["http:", "https:", "mailto:"]);

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/**
 * An href the way a browser reads it before parsing: tabs and line breaks
 * removed wherever they are, control characters and spaces trimmed from both
 * ends. Without this `java\tscript:` and ` javascript:` would not look like
 * the scheme they are.
 */
function normaliseHref(rawHref: string): string {
  // eslint-disable-next-line no-control-regex
  return rawHref.replace(/[\t\n\r]/g, "").replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, "");
}

function decodePath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    // A stray `%` that is not an escape: the name is what it says.
    return path;
  }
}

/** True for a file the app has a viewer or an editor for. */
function isOpenableDocument(fileName: string): boolean {
  return getFileType(fileName) !== "other" || OPENABLE_EXTENSIONS.test(fileName);
}

/**
 * Decide what a link means. Pure: nothing is opened and the disk is not
 * consulted, so a `file` result is where the document would be, not proof
 * that it is there.
 *
 * - `http:`, `https:` and `mailto:` are external; `//host/path` is read as
 *   `https:`.
 * - Every other scheme (`javascript:`, `data:`, `vbscript:`, `file:`, `blob:`,
 *   `tel:`, custom app schemes, …) is refused.
 * - `#fragment`, and a link to the document's own file with a fragment, point
 *   inside the document.
 * - A relative path is resolved against the document's folder. A path from
 *   the root (`/about`, `~/x`) is refused: in a saved page it means the root
 *   of the site it came from, and `file:` is refused for the same target.
 * - Only a file the app can show counts, which also keeps a link from making
 *   the app read `../../dev/zero`.
 */
export function classifyHtmlLink(rawHref: string, documentPath: string): HtmlLinkTarget {
  let href = normaliseHref(rawHref);
  if (!href) return { kind: "none", reason: "empty" };

  if (href.startsWith("#")) return { kind: "fragment", fragment: href.slice(1) };

  // Scheme-relative: a web address that left its scheme to the page.
  if (href.startsWith("//")) href = `https:${href}`;

  if (SCHEME.test(href)) {
    let url: URL;
    try {
      url = new URL(href);
    } catch {
      return { kind: "none", reason: "scheme" };
    }
    if (!EXTERNAL_PROTOCOLS.has(url.protocol)) return { kind: "none", reason: "scheme" };
    if (url.protocol !== "mailto:" && !url.hostname) return { kind: "none", reason: "scheme" };
    return { kind: "external", url: url.href };
  }

  if (href.startsWith("/") || href.startsWith("\\") || href.startsWith("~")) {
    return { kind: "none", reason: "not-relative" };
  }

  const hashAt = href.indexOf("#");
  const fragment = hashAt === -1 ? null : href.slice(hashAt + 1);
  const relativePath = decodePath(href.split(/[?#]/, 1)[0]);
  const slashAt = documentPath.lastIndexOf("/");
  if (!relativePath || relativePath.includes("\0") || slashAt === -1) {
    return { kind: "none", reason: "not-relative" };
  }

  const path = normalizePath(`${documentPath.slice(0, slashAt)}/${relativePath}`);
  if (path === documentPath) {
    // `page.html#notes`, written inside page.html.
    return fragment === null ? { kind: "none", reason: "empty" } : { kind: "fragment", fragment };
  }

  const fileName = path.slice(path.lastIndexOf("/") + 1);
  if (!fileName || !isOpenableDocument(fileName)) return { kind: "none", reason: "not-a-document" };
  return { kind: "file", path, fileName };
}

/** The address a link element carries, or null when it is not a link. */
export function linkHref(link: Element): string | null {
  // An SVG `<a>` may still spell it the old way.
  return link.getAttribute("href") ?? link.getAttribute("xlink:href");
}

/**
 * The element a fragment names inside `root`: the first with that `id`, or
 * failing that the first `<a name>` — the order the HTML standard gives.
 * The fragment is tried as written and percent-decoded.
 */
export function findFragmentTarget(root: ParentNode, fragment: string): Element | null {
  if (!fragment) return null;
  const wanted = new Set([fragment, decodePath(fragment)]);
  // Compared in code rather than built into a selector: the fragment comes
  // from the document, and nothing here has to escape it.
  for (const el of Array.from(root.querySelectorAll("[id]"))) {
    if (wanted.has(el.id)) return el;
  }
  for (const el of Array.from(root.querySelectorAll("a[name]"))) {
    if (wanted.has(el.getAttribute("name") ?? "")) return el;
  }
  return null;
}

/**
 * Room left above a fragment's target, so it does not land underneath the
 * viewer's floating toolbar.
 */
export const FRAGMENT_SCROLL_MARGIN = 56;

/**
 * Scroll `scroller` so the element `fragment` names in `root` is at the top.
 * Returns false, having done nothing, when there is no such element.
 *
 * `#top` with no element of that name means the top of the document, as it
 * does in a browser. A bare `#` is left alone: saved pages use it as a
 * placeholder on links that only ever did something through a script.
 */
export function scrollToFragment(
  root: ParentNode,
  scroller: HTMLElement | null,
  fragment: string,
): boolean {
  const target = findFragmentTarget(root, fragment);
  if (target === null) {
    if (scroller === null || fragment.toLowerCase() !== "top") return false;
    scroller.scrollTop = 0;
    return true;
  }
  if (scroller === null) {
    target.scrollIntoView?.({ block: "start" });
    return true;
  }
  const offset = target.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  scroller.scrollTop = Math.max(0, scroller.scrollTop + offset - FRAGMENT_SCROLL_MARGIN);
  return true;
}

/** The three things following a link can reach. Replaceable in tests. */
export interface HtmlLinkDeps {
  /** Hand a web or mail address to the system. */
  openExternal: (url: string) => Promise<void>;
  /** Whether something exists at an absolute path. */
  pathExists: (path: string) => Promise<boolean>;
  /** Show the document at `path` in the app. */
  openDocument: (path: string, fileName: string) => void;
}

const DEFAULT_DEPS: HtmlLinkDeps = {
  openExternal: (url) => openUrl(url),
  pathExists: (path) => tauriApi.pathExists(path),
  // The app-level listener opens it the way the sidebar does: the document
  // being left is saved first, and a file that turns out to be unreadable is
  // dropped quietly.
  openDocument: (path, fileName) => {
    window.dispatchEvent(
      new CustomEvent("notesage:open-file", { detail: { filePath: path, fileName } }),
    );
  },
};

export interface HtmlLinkContext {
  /** Absolute path of the document the link is in. */
  documentPath: string;
  /**
   * Scroll to a place inside the document; returns whether it was there.
   * Left out where the document scrolls itself (a sandboxed frame).
   */
  scrollToFragment?: (fragment: string) => boolean;
  deps?: Partial<HtmlLinkDeps>;
}

/** What following a link did. */
export type HtmlLinkOutcome = "external" | "fragment" | "file" | "ignored";

/**
 * Follow a link from a rendered HTML document. Never throws and never raises
 * a toast: a saved web page is full of links that lead nowhere once it is a
 * file, and a link that cannot be followed simply does nothing.
 */
export async function followHtmlLink(
  rawHref: string,
  context: HtmlLinkContext,
): Promise<HtmlLinkOutcome> {
  const deps: HtmlLinkDeps = { ...DEFAULT_DEPS, ...context.deps };
  const target = classifyHtmlLink(rawHref, context.documentPath);

  if (target.kind === "external") {
    try {
      await deps.openExternal(target.url);
      return "external";
    } catch (error) {
      // No opener on this platform, or the system refused the address.
      log.warn("html-viewer", "Could not hand a link to the system", { error: String(error) });
      return "ignored";
    }
  }

  if (target.kind === "fragment") {
    return context.scrollToFragment?.(target.fragment) ? "fragment" : "ignored";
  }

  if (target.kind === "file") {
    let exists = false;
    try {
      exists = await deps.pathExists(target.path);
    } catch (error) {
      log.debug("html-viewer", "Could not look for a linked document", { error: String(error) });
    }
    if (!exists) {
      log.debug("html-viewer", "A link names a document that is not there", { path: target.path });
      return "ignored";
    }
    deps.openDocument(target.path, target.fileName);
    return "file";
  }

  log.debug("html-viewer", "A link was not followed", { reason: target.reason });
  return "ignored";
}

/**
 * Take over every click on a link inside `host`, and report the ones that
 * should be followed. Returns the function that undoes it.
 *
 * - The webview's own handling is cancelled for EVERY click on a link, with
 *   any button short of the context-menu one and any modifier, so nothing —
 *   a plain click, Enter on a focused link (which arrives as a click), a
 *   middle click, ⌘-click, ⌥-click (a download, to WebKit) — can navigate
 *   the app away or open a window.
 * - A plain click, a middle click and a ⌘/Ctrl-click are followed.
 * - A ⇧-click or ⌥-click is not: ⇧-click is how a selection is extended, and
 *   the reader who does it over a link wants the text.
 * - The second click of a double-click is not followed again.
 *
 * Nothing is done on `mousedown`, so selecting text is untouched: a drag
 * that ends on a link has its `click` on the element both ends share, which
 * is not the link.
 *
 * The webview's own context menu is withheld on a link: on WebKit it offers
 * "Open Link", which navigates the webview exactly as an unhandled click
 * would. Everywhere else in the document the menu is untouched.
 *
 * A form inside the document is kept from submitting for the same reason a
 * link is kept from navigating — a submit is a navigation of the webview.
 */
export function attachHtmlLinkHandler(
  host: HTMLElement,
  onFollow: (href: string) => void,
): () => void {
  /** The address of the link an event happened on, or null. */
  const hrefAt = (event: Event): string | null => {
    const link = event.target instanceof Element ? event.target.closest("a, area") : null;
    if (link === null || !host.contains(link)) return null;
    return linkHref(link);
  };

  const onClick = (event: MouseEvent) => {
    // 0 is the primary button, 1 the middle one. The secondary button is the
    // context menu's, and navigates nothing by itself.
    if (event.button !== 0 && event.button !== 1) return;
    const href = hrefAt(event);
    if (href === null) return;

    event.preventDefault();
    if (event.shiftKey || event.altKey) return;
    if (event.detail > 1) return;
    onFollow(href);
  };
  const onContextMenu = (event: Event) => {
    if (hrefAt(event) !== null) event.preventDefault();
  };
  const onSubmit = (event: Event) => event.preventDefault();

  host.addEventListener("click", onClick);
  host.addEventListener("auxclick", onClick);
  host.addEventListener("contextmenu", onContextMenu);
  host.addEventListener("submit", onSubmit);
  return () => {
    host.removeEventListener("click", onClick);
    host.removeEventListener("auxclick", onClick);
    host.removeEventListener("contextmenu", onContextMenu);
    host.removeEventListener("submit", onSubmit);
  };
}
