/**
 * In-frame find-in-document for the HtmlViewer's sandboxed iframe paths.
 *
 * The viewer renders document HTML in a `sandbox="allow-scripts"` iframe with
 * NO `allow-same-origin` (opaque origin) — so the host cannot reach into
 * `iframe.contentDocument` to search/highlight (this is what broke find when the
 * viewer was hardened from a same-origin iframe). Instead we inject a small,
 * self-contained search script into the document and drive it over `postMessage`.
 * The frame highlights matches and reports the count + current index back.
 *
 * The same injected script also forwards app-level keyboard chords (⌘/Ctrl
 * combos + Escape) out to the host via postMessage, so window-level shortcuts
 * keep working while the sandboxed frame has focus (see HTML_KEY_NS below),
 * and reports clicks on links instead of letting them navigate the frame (see
 * HTML_LINK_NS below).
 *
 * Security: the injected script only walks the document's own text nodes and
 * wraps matches in <mark>; it accepts a fixed, tiny command vocabulary and never
 * evals. It runs inside the existing sandbox, so it gains no new privileges.
 */

/** Namespace tag on every host↔frame message so unrelated messages are ignored. */
export const HTML_FIND_NS = 'ns-html-find';

/** Namespace for keyboard chords forwarded out of the sandboxed frame. */
export const HTML_KEY_NS = 'ns-html-key';

/**
 * Frame → host forwarded keyboard chord. The iframe is cross-origin (sandboxed,
 * no allow-same-origin), so its keydown events never reach the parent `window`
 * where the app's keyboard shortcuts listen — clicking into the rendered page
 * would otherwise kill ⌘K / ⌘S / ⌘. / ⌘F / Escape etc. The injected script posts
 * app-level chords (and Escape) out; the host re-dispatches them on `window`.
 */
export interface HtmlKeyMessage {
    ns: typeof HTML_KEY_NS;
    key: string;
    code: string;
    metaKey: boolean;
    ctrlKey: boolean;
    shiftKey: boolean;
    altKey: boolean;
}

/** Namespace for links clicked inside the sandboxed frame. */
export const HTML_LINK_NS = 'ns-html-link';

/**
 * Frame → host: a link was clicked. A click on a link in the frame would
 * otherwise navigate the FRAME: to a web page (which then sits inside the
 * app), or — for a relative link — to `htmlpreview://localhost/<name>`, a
 * document that does not exist, leaving the frame blank with no way back.
 * The frame can open nothing itself (no `allow-popups`, no
 * `allow-top-navigation`), so it cancels the click and reports the `href`
 * as written; the host decides what it means.
 *
 * The href is untrusted: the document's own scripts share the frame and can
 * post this message without a click. The host therefore treats it exactly as
 * it treats a link in the sanitised view (`followHtmlLink`).
 */
export interface HtmlLinkMessage {
    ns: typeof HTML_LINK_NS;
    href: string;
}

/** Host → frame command. */
export interface HtmlFindCommand {
    ns: typeof HTML_FIND_NS;
    action: 'search' | 'next' | 'prev' | 'clear';
    query?: string;
}

/** Frame → host result. */
export interface HtmlFindResult {
    ns: typeof HTML_FIND_NS;
    /** Total match count. */
    count: number;
    /** Active match index (0-based), or -1 when there are no matches. */
    current: number;
}

// The frame-side script, as a string injected into the document. Plain JS (runs
// in the iframe, not through the app's TS build). Kept dependency-free and small.
const FRAME_SCRIPT = `(function () {
  var NS = ${JSON.stringify(HTML_FIND_NS)};
  var MARK = 'nshl-find';
  var ACTIVE = 'nshl-find-active';
  var marks = [];
  var current = -1;

  var style = document.createElement('style');
  style.textContent =
    'mark.' + MARK + '{background:#fde68a;color:inherit;border-radius:2px;}' +
    'mark.' + ACTIVE + '{background:#f59e0b;color:#000;}';
  (document.head || document.documentElement).appendChild(style);

  function post() {
    parent.postMessage({ ns: NS, count: marks.length, current: current }, '*');
  }

  function clear() {
    var existing = document.querySelectorAll('mark.' + MARK);
    for (var i = 0; i < existing.length; i++) {
      var m = existing[i];
      if (m.parentNode) m.parentNode.replaceChild(document.createTextNode(m.textContent || ''), m);
    }
    if (document.body) document.body.normalize();
    marks = [];
    current = -1;
  }

  function paint() {
    for (var i = 0; i < marks.length; i++) marks[i].classList.remove(ACTIVE);
    if (current >= 0 && marks[current]) {
      marks[current].classList.add(ACTIVE);
      if (marks[current].scrollIntoView) {
        marks[current].scrollIntoView({ block: 'center', inline: 'nearest' });
      }
    }
  }

  function search(query) {
    clear();
    if (!query || !document.body) { post(); return; }
    var q = String(query).toLowerCase();
    var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode: function (node) {
        if (!node.nodeValue || node.nodeValue.toLowerCase().indexOf(q) === -1) return NodeFilter.FILTER_REJECT;
        var p = node.parentElement;
        if (!p) return NodeFilter.FILTER_REJECT;
        var tag = p.tagName;
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    var targets = [];
    var n;
    while ((n = walker.nextNode())) targets.push(n);
    for (var t = 0; t < targets.length; t++) {
      var node = targets[t];
      var text = node.nodeValue;
      var lower = text.toLowerCase();
      var frag = document.createDocumentFragment();
      var pos = 0;
      var idx;
      while ((idx = lower.indexOf(q, pos)) !== -1) {
        if (idx > pos) frag.appendChild(document.createTextNode(text.slice(pos, idx)));
        var mk = document.createElement('mark');
        mk.className = MARK;
        mk.textContent = text.slice(idx, idx + q.length);
        frag.appendChild(mk);
        pos = idx + q.length;
      }
      if (pos < text.length) frag.appendChild(document.createTextNode(text.slice(pos)));
      if (node.parentNode) node.parentNode.replaceChild(frag, node);
    }
    marks = Array.prototype.slice.call(document.querySelectorAll('mark.' + MARK));
    current = marks.length ? 0 : -1;
    paint();
    post();
  }

  function step(delta) {
    if (!marks.length) { post(); return; }
    current = (current + delta + marks.length) % marks.length;
    paint();
    post();
  }

  window.addEventListener('message', function (e) {
    var d = e.data;
    if (!d || d.ns !== NS) return;
    if (d.action === 'search') search(d.query);
    else if (d.action === 'next') step(1);
    else if (d.action === 'prev') step(-1);
    else if (d.action === 'clear') clear();
  });

  // Forward app-level keyboard chords to the host. This frame is cross-origin
  // (sandboxed, no allow-same-origin) so its keydown events never reach the
  // parent window where the app shortcuts live — without this, clicking into the
  // rendered page kills ⌘K / ⌘S / ⌘. / ⌘F / Escape until focus leaves the frame.
  // Only modifier chords + Escape are forwarded, so plain typing in the document
  // is untouched; the native clipboard / select-all / undo chords are left to the
  // frame so copying from the rendered page still works.
  var KEY_NS = ${JSON.stringify(HTML_KEY_NS)};
  var NATIVE_EDIT = { c: 1, v: 1, x: 1, a: 1, z: 1 };
  window.addEventListener('keydown', function (e) {
    var chord = e.metaKey || e.ctrlKey;
    if (!chord && e.key !== 'Escape') return;
    if (chord && NATIVE_EDIT[(e.key || '').toLowerCase()]) return;
    e.preventDefault();
    parent.postMessage({
      ns: KEY_NS,
      key: e.key,
      code: e.code,
      metaKey: e.metaKey,
      ctrlKey: e.ctrlKey,
      shiftKey: e.shiftKey,
      altKey: e.altKey
    }, '*');
  }, true);

  // Links. Left to itself, a click on a link navigates this frame away from
  // the document (see HtmlLinkMessage). Cancel it and tell the host instead.
  //
  // Bubble phase on window, so the document's own handlers run first: a link
  // the page already handled (defaultPrevented) is the page's business. In-page
  // anchors (#...) and javascript: links are left alone too — both stay inside
  // this document, and scripted pages depend on them (hash routing, old-style
  // buttons). Everything else would leave the document.
  var LINK_NS = ${JSON.stringify(HTML_LINK_NS)};
  function linkFor(node) {
    while (node && node !== document) {
      if (node.localName === 'a' || node.localName === 'area') return node;
      node = node.parentNode;
    }
    return null;
  }
  // The href of the link an event is on, when following it would leave this
  // document; null otherwise.
  function leavingHref(e) {
    var link = linkFor(e.target);
    if (!link) return null;
    var href = link.getAttribute('href');
    if (href === null) href = link.getAttribute('xlink:href');
    if (href === null) return null;
    var compact = href.replace(/[\\x00-\\x20]+/g, '').toLowerCase();
    if (compact === '' || compact.charAt(0) === '#' || compact.indexOf('javascript:') === 0) return null;
    return href;
  }
  function onLinkClick(e) {
    if (e.defaultPrevented) return;
    // 0: primary button, 1: middle. The secondary button is the context menu's.
    if (e.button !== 0 && e.button !== 1) return;
    var href = leavingHref(e);
    if (href === null) return;
    e.preventDefault();
    // Shift-click extends a selection and alt-click is a download: neither is
    // "follow this link". Nor is the second click of a double-click.
    if (e.shiftKey || e.altKey || e.detail > 1) return;
    parent.postMessage({ ns: LINK_NS, href: String(href) }, '*');
  }
  window.addEventListener('click', onLinkClick);
  window.addEventListener('auxclick', onLinkClick);
  // The webview's own menu on such a link offers "Open Link", which is the
  // same navigation by another route.
  window.addEventListener('contextmenu', function (e) {
    if (!e.defaultPrevented && leavingHref(e) !== null) e.preventDefault();
  });
})();`;

/**
 * Inject the find script just before `</body>` (or append it) so it runs inside
 * the rendered document. Idempotent-safe: a fresh blob is built per render, so
 * the script is only ever present once.
 */
export function injectFindScript(html: string): string {
    const tag = `<script>${FRAME_SCRIPT}</script>`;
    const idx = html.toLowerCase().lastIndexOf('</body>');
    if (idx !== -1) {
        return html.slice(0, idx) + tag + html.slice(idx);
    }
    return html + tag;
}
