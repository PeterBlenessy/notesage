import { quoteLink, siteName, webUrl } from "./quote-link";
import type { ClaimView, SourceRef, TopicPage } from "./types";

/**
 * A topic as one self-contained HTML file.
 *
 * The file is for handing to someone who has neither Notesage nor the
 * library: it opens in any browser, needs no network, and keeps the one
 * property the Knowledge screen is built around — every statement stands
 * under the document it came from, with the passage it rests on. Where the
 * document was captured from the web, each passage links to that sentence on
 * the live page; where it is a file in the library, its place there is named.
 *
 * Nothing in it can run: there is no script, the page carries a
 * Content-Security-Policy that allows only its own inline stylesheet, and
 * every piece of text is escaped. Text from captures and from a model's
 * answer is data here and nothing else.
 */

/** The words the export uses, so it is written in the app's language. */
export interface ExportLabels {
  /** `<html lang>` */
  lang: string;
  /** "Person", "Concept" … for the topic's kind. */
  kind: string;
  /** "3 documents" */
  sourceCount: string;
  /** "12 statements" */
  claimCount: string;
  /** "Exported 19 Dec 2026" */
  exported: string;
  related: string;
  /** "Also known as" — names merged into this topic. */
  alsoKnownAs: string;
  /** "In the library" — before a file's place in the library. */
  inLibrary: string;
  /** "Original" — the link to the page a capture came from. */
  original: string;
  /** "Read 3 Dec 2026" given the date. */
  read: (date: string) => string;
  /** Under a document with no statements about this topic. */
  noClaims: string;
  /** "Where the documents disagree" */
  disagreements: string;
  /** Said once under that heading: these are a model's reading. */
  disagreementsNote: string;
  /** "Checked 3 Dec 2026 with <model>" */
  checked: (date: string, model: string) => string;
  /** The check predates the statements now shown. */
  checkOutdated: string;
  /** The last line: what this file is. */
  footer: string;
  /** Tooltip of a passage's link to the live page. */
  openPassage: string;
}

export interface ExportOptions {
  labels: ExportLabels;
  /** When the file was made. */
  now: Date;
  /** The library's folder, so a file's place is given relative to it. */
  libraryRoot: string | null;
}

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/** Escape text for an element's content or a quoted attribute value. */
export function escapeHtml(text: string): string {
  // Control characters have no place in the output and some (NUL) are
  // rewritten by parsers in surprising ways.
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").replace(/[&<>"']/g, (c) => ESCAPES[c]);
}

function formatDate(iso: string | Date, lang: string): string | null {
  const date = typeof iso === "string" ? new Date(iso) : iso;
  if (Number.isNaN(date.getTime())) return null;
  try {
    return date.toLocaleDateString(lang, { dateStyle: "medium" });
  } catch {
    return date.toLocaleDateString(undefined, { dateStyle: "medium" });
  }
}

/** A file's place as someone would say it: relative to the library. */
export function libraryPlace(path: string | null, libraryRoot: string | null): string | null {
  if (!path) return null;
  const root = libraryRoot?.replace(/\/+$/, "");
  if (root && path.startsWith(`${root}/`)) return path.slice(root.length + 1);
  // Outside the library (or the library is not known): the file's name only.
  // An absolute path would put the name of someone's home folder in a file
  // they are about to send to somebody else.
  return path.slice(path.lastIndexOf("/") + 1);
}

interface Group {
  source: SourceRef;
  claims: ClaimView[];
}

function groupBySource(page: TopicPage): Group[] {
  const groups = new Map<string, Group>();
  for (const claim of page.claims) {
    const group = groups.get(claim.source.id) ?? { source: claim.source, claims: [] };
    group.claims.push(claim);
    groups.set(claim.source.id, group);
  }
  for (const source of page.sources) {
    if (!groups.has(source.id)) groups.set(source.id, { source, claims: [] });
  }
  return [...groups.values()];
}

function link(href: string, body: string, title?: string): string {
  const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
  return `<a href="${escapeHtml(href)}" rel="noopener noreferrer"${titleAttr}>${body}</a>`;
}

function claimHtml(claim: ClaimView, labels: ExportLabels): string {
  const passage = quoteLink(claim.source.url, claim.quote);
  const quote = escapeHtml(claim.quote);
  return [
    "<li>",
    `<p class="claim">${escapeHtml(claim.text)}</p>`,
    `<blockquote>${passage ? link(passage, quote, labels.openPassage) : quote}</blockquote>`,
    "</li>",
  ].join("");
}

function sourceHtml(group: Group, options: ExportOptions): string {
  const { labels, libraryRoot } = options;
  const { source } = group;
  const original = webUrl(source.url);
  const site = siteName(source.url);
  const read = formatDate(source.digestedAt, labels.lang);
  const place = libraryPlace(source.path, libraryRoot);

  const details: string[] = [];
  if (original && site) details.push(`${escapeHtml(labels.original)}: ${link(original, escapeHtml(site))}`);
  if (read) details.push(escapeHtml(labels.read(read)));
  if (place) details.push(`${escapeHtml(labels.inLibrary)}: <span class="place">${escapeHtml(place)}</span>`);

  const title = escapeHtml(source.title);
  return [
    "<section>",
    `<h2>${original ? link(original, title) : title}</h2>`,
    details.length > 0 ? `<p class="meta">${details.join(" · ")}</p>` : "",
    group.claims.length > 0
      ? `<ul>${group.claims.map((claim) => claimHtml(claim, labels)).join("")}</ul>`
      : `<p class="meta">${escapeHtml(labels.noClaims)}</p>`,
    "</section>",
  ].join("");
}

function disagreementsHtml(page: TopicPage, labels: ExportLabels): string {
  const check = page.check;
  if (!check || check.contradictions.length === 0) return "";
  const date = formatDate(check.checkedAt, labels.lang) ?? "";
  const side = (claim: ClaimView) =>
    `<p class="claim">${escapeHtml(claim.text)} <span class="meta">— ${escapeHtml(claim.source.title)}</span></p>`;
  return [
    '<section class="disagreements">',
    `<h2>${escapeHtml(labels.disagreements)}</h2>`,
    `<p class="meta">${escapeHtml(labels.disagreementsNote)} ${escapeHtml(labels.checked(date, check.model))}${
      check.outdated ? ` ${escapeHtml(labels.checkOutdated)}` : ""
    }</p>`,
    "<ol>",
    ...check.contradictions.map(
      (pair) => `<li>${side(pair.a)}${side(pair.b)}${pair.why ? `<p class="why">${escapeHtml(pair.why)}</p>` : ""}</li>`,
    ),
    "</ol>",
    "</section>",
  ].join("");
}

/** Marks the file as a topic exported from Knowledge. Matched byte for byte in the backend. */
export const EXPORT_GENERATOR = '<meta name="generator" content="Notesage Knowledge export">';

const STYLE = `
:root { color-scheme: light dark; --ink: #1c1b19; --soft: #6b6862; --rule: #dedbd4; --paper: #fbfaf7; --mark: #f1eee6; }
@media (prefers-color-scheme: dark) {
  :root { --ink: #e9e6df; --soft: #a19d94; --rule: #3a3833; --paper: #1b1a18; --mark: #26241f; }
}
* { box-sizing: border-box; }
html { background: var(--paper); }
body { margin: 0 auto; max-width: 44rem; padding: 3rem 1.25rem 4rem; color: var(--ink);
  font: 17px/1.55 "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif; }
h1 { font-size: 2rem; line-height: 1.2; margin: 0 0 .35rem; }
h2 { font-size: 1.15rem; line-height: 1.3; margin: 2.25rem 0 .2rem; }
a { color: inherit; text-decoration-color: var(--soft); text-underline-offset: .15em; }
a:hover { text-decoration-color: currentColor; }
.meta, footer { color: var(--soft); font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 0; }
.place { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; overflow-wrap: anywhere; }
ul, ol { margin: .8rem 0 0; padding: 0; list-style: none; }
li { margin: 0 0 1.1rem; }
.claim { margin: 0; }
blockquote { margin: .3rem 0 0; padding: .1rem 0 .1rem .8rem; border-left: 2px solid var(--rule);
  color: var(--soft); font-style: italic; font-size: 15px; }
blockquote a { text-decoration: none; }
blockquote a:hover { text-decoration: underline; }
.disagreements li { padding: .75rem .9rem; background: var(--mark); border-radius: 6px; }
.disagreements .claim + .claim { margin-top: .5rem; }
.why { margin: .5rem 0 0; font-size: 15px; }
footer { margin-top: 3rem; padding-top: 1rem; border-top: 1px solid var(--rule); }
@media print { body { padding: 0; max-width: none; font-size: 11pt; } section { break-inside: avoid-page; } }
`.trim();

/** The whole file. */
export function topicToHtml(page: TopicPage, options: ExportOptions): string {
  const { labels, now } = options;
  const groups = groupBySource(page);
  const exported = formatDate(now, labels.lang) ?? "";
  const summary = [labels.kind, labels.sourceCount, labels.claimCount, exported ? `${labels.exported} ${exported}` : ""]
    .filter(Boolean)
    .map(escapeHtml)
    .join(" · ");

  const names = (label: string, list: string[]) =>
    list.length > 0 ? `<p class="meta">${escapeHtml(label)}: ${list.map(escapeHtml).join(", ")}</p>` : "";

  return [
    "<!doctype html>",
    `<html lang="${escapeHtml(labels.lang)}">`,
    "<head>",
    '<meta charset="utf-8">',
    // No script, no network: the file is its text and this stylesheet.
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">`,
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    // Knowledge looks for exactly this line and does not read the file back
    // in as a document (`is_knowledge_export` in src-tauri/src/knowledge/text.rs):
    // its claims would then cite the export, not the documents.
    EXPORT_GENERATOR,
    '<meta name="referrer" content="no-referrer">',
    `<title>${escapeHtml(page.name)}</title>`,
    `<style>${STYLE}</style>`,
    "</head>",
    "<body>",
    "<header>",
    `<h1>${escapeHtml(page.name)}</h1>`,
    `<p class="meta">${summary}</p>`,
    names(labels.alsoKnownAs, page.merged),
    names(
      labels.related,
      page.related.map((related) => related.name),
    ),
    "</header>",
    "<main>",
    disagreementsHtml(page, labels),
    ...groups.map((group) => sourceHtml(group, options)),
    "</main>",
    `<footer>${escapeHtml(labels.footer)}</footer>`,
    "</body>",
    "</html>",
    "",
  ]
    .filter((line, index, all) => line !== "" || index === all.length - 1)
    .join("\n");
}

/** A file name for the export: the topic's name, minus what a file system or
 *  a mail client would choke on. */
export function exportFileName(topic: string): string {
  const safe = topic
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F<>:"/\\|?*]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[. ]+|[. ]+$/g, "")
    .slice(0, 80)
    .trim();
  return `${safe || "Topic"}.html`;
}
