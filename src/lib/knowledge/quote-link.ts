/**
 * A link to the passage a quote came from, on the page it was captured from.
 *
 * Browsers scroll to and highlight the text named after `#:~:text=` (a "text
 * fragment"; Chrome, Edge, Safari and Firefox all honour it). So a quote can
 * lead not only to the captured copy in the library but to the same sentence
 * on the live page — and it does so from an exported file on someone else's
 * computer, where the library does not exist.
 *
 * The capture is a cleaned-up copy, so the live page may word or space a
 * passage differently. Then the browser simply opens the page at the top:
 * a miss costs nothing.
 */

/** Words taken from each end of a long quote. Short ends match more
 *  reliably than a whole sentence, which a page may break with markup the
 *  capture flattened. */
const EDGE_WORDS = 5;
/** A quote this short is used whole. */
const WHOLE_QUOTE_WORDS = 10;

/** Only pages on the web can be linked to. */
export function webUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : null;
  } catch {
    return null;
  }
}

/** `-`, `,` and `&` are syntax inside a text fragment and must be escaped,
 *  which `encodeURIComponent` does not do for `-`. */
function encodeFragmentText(text: string): string {
  return encodeURIComponent(text).replace(/-/g, "%2D");
}

/**
 * `url` pointing at `quote` on the page, or `url` itself when the quote is
 * empty. `null` when `url` is not a web address.
 */
export function quoteLink(url: string | null | undefined, quote: string): string | null {
  const page = webUrl(url);
  if (!page) return null;
  const words = quote.replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  if (words.length === 0) return page;

  const directive =
    words.length <= WHOLE_QUOTE_WORDS
      ? encodeFragmentText(words.join(" "))
      : `${encodeFragmentText(words.slice(0, EDGE_WORDS).join(" "))},${encodeFragmentText(words.slice(-EDGE_WORDS).join(" "))}`;

  // A page's own `#section` stays; the directive goes after it.
  const hash = page.indexOf("#");
  if (hash === -1) return `${page}#:~:text=${directive}`;
  const existing = page.slice(hash + 1).split(":~:")[0];
  return `${page.slice(0, hash)}#${existing}:~:text=${directive}`;
}

/** The host a page is on, without `www.` — what a person calls the site. */
export function siteName(url: string | null | undefined): string | null {
  const page = webUrl(url);
  if (!page) return null;
  return new URL(page).hostname.replace(/^www\./, "");
}
