//! The text a source is digested from.
//!
//! The model reads this text, and every quote is verified against exactly
//! this text, so there is one function that produces it ([`extract`]) and
//! both `knowledge_source_text` and `knowledge_save_digest` go through it.

use sha2::{Digest, Sha256};
use std::path::Path;

use crate::index::fs_access::{FileAccess, RealFs};
use crate::index::{html_text, parser};

/// Upper bound on the characters of text handed to the model per source.
/// Separate from the index's own cap on HTML text
/// (`html_text::MAX_HTML_TEXT_CHARS`), which is sized for search.
pub(crate) const MAX_SOURCE_TEXT_CHARS: usize = 60_000;

/// A file larger than this is not a knowledge source. A saved page with its
/// images inlined runs to a few megabytes; this is far above that, and it
/// keeps a stray multi-gigabyte `.txt` from being read into memory.
pub(crate) const MAX_SOURCE_BYTES: u64 = 64 * 1024 * 1024;

/// The file is not of a kind that can be digested (image, audio, office
/// document, EPUB, …) or is too large to be one.
pub(crate) const ERR_UNSUPPORTED: &str = "knowledge:unsupported";
/// A digest was submitted for a source whose text this module cannot extract
/// (a PDF), without the text it was made from.
pub(crate) const ERR_NO_TEXT: &str = "knowledge:no-text";
/// The file's content is not on this Mac (an evicted iCloud file). It is not
/// read, because reading it would download it.
pub(crate) const ERR_NOT_DOWNLOADED: &str = "knowledge:not-downloaded";
/// The file's content is not the content the given id was computed from.
pub(crate) const ERR_CHANGED: &str = "knowledge:changed";
/// The frontend has not reported the library roots yet, so there is no
/// library to keep knowledge in. Every command fails with this until it has.
pub(crate) const ERR_NOT_READY: &str = "knowledge:not-ready";
/// The document is in a project locked to another AI connection.
pub(crate) const ERR_LOCKED: &str = "knowledge:locked";

/// What a topic exported from Knowledge says it was made by (the `generator`
/// of the page). Written by `src/lib/knowledge/topic-export.ts`.
const EXPORT_GENERATOR: &str = "<meta name=\"generator\" content=\"Notesage Knowledge export\">";
/// How far into a page the generator is looked for: it is in the `<head>`.
const EXPORT_GENERATOR_WITHIN: usize = 4096;

/// True for an HTML page that is a topic exported from Knowledge.
pub(crate) fn is_knowledge_export(html: &str) -> bool {
    let mut end = html.len().min(EXPORT_GENERATOR_WITHIN);
    while !html.is_char_boundary(end) {
        end -= 1;
    }
    html[..end].contains(EXPORT_GENERATOR)
}

/// What kind of text a source is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SourceKind {
    Html,
    Markdown,
    Text,
    /// A PDF. Its text is not extracted here: the app window's PDF engine
    /// (the one the viewer shows it with) does that and supplies the text,
    /// so a quote is found in the viewer by the same reading of the file it
    /// was verified against, and a malformed PDF fails in a sandboxed worker
    /// instead of in this process.
    Pdf,
}

impl SourceKind {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            SourceKind::Html => "html",
            SourceKind::Markdown => "markdown",
            SourceKind::Text => "text",
            SourceKind::Pdf => "pdf",
        }
    }

    /// True for a kind whose text has to be supplied (see [`SourceKind::Pdf`]).
    pub(crate) fn needs_text(self) -> bool {
        matches!(self, SourceKind::Pdf)
    }

    /// True for a kind the content index lists, with a hash of each file.
    /// A PDF is not text, and the index has no row for one: where a PDF is
    /// can only be learned by reading it.
    pub(crate) fn indexed(self) -> bool {
        !matches!(self, SourceKind::Pdf)
    }

    /// The kind of the file at `path`, by extension (any letter case), or
    /// `None` for a file that cannot be digested.
    pub(crate) fn of_path(path: &str) -> Option<Self> {
        let ext = Path::new(path).extension()?.to_string_lossy().to_lowercase();
        match ext.as_str() {
            "html" | "htm" => Some(SourceKind::Html),
            "md" | "markdown" | "mdx" => Some(SourceKind::Markdown),
            "txt" => Some(SourceKind::Text),
            "pdf" => Some(SourceKind::Pdf),
            _ => None,
        }
    }
}

/// A source's identity and the text it is digested from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Extracted {
    pub title: String,
    pub url: Option<String>,
    pub kind: SourceKind,
    pub text: String,
    /// True when the source had more text than [`MAX_SOURCE_TEXT_CHARS`].
    pub truncated: bool,
    /// For a source that has pages (a PDF): the character offsets in `text`
    /// at which page 2, page 3, … begin, in order. `None` for every other
    /// kind. See [`page_of`].
    pub page_starts: Option<Vec<u32>>,
}

/// Marks the end of a page in the text supplied for a PDF: a form feed, as
/// text extracted from paged documents has always had it. It is not part of
/// the text — [`tidy_supplied`] takes it out and notes where it was.
pub(crate) const PAGE_BREAK: char = '\u{c}';

/// The 1-based page that the character at `offset` is on, given where the
/// later pages begin ([`Extracted::page_starts`]).
pub(crate) fn page_of(page_starts: &[u32], offset: u64) -> u32 {
    1 + page_starts.iter().filter(|start| u64::from(**start) <= offset).count() as u32
}

/// Lowercase hex SHA-256 of a file's bytes: a source's id.
///
/// The index computes `files.content_hash` over the string it read
/// (`index::content_hash`). A file it can read is valid UTF-8, whose string
/// bytes are the file's bytes, so the two agree (there is a test for it).
pub(crate) fn hash_bytes(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

/// A source file read from disk.
pub(crate) struct LoadedSource {
    pub id: String,
    pub kind: SourceKind,
    /// The file's content. Bytes that are not valid UTF-8 are replaced, which
    /// does not affect `id` (computed over the raw bytes). Empty for a kind
    /// whose text is supplied (a PDF's bytes are not text).
    pub content: String,
    pub mtime_ns: i64,
    pub size: i64,
}

/// Read a source file and compute its id.
///
/// Fails with [`ERR_UNSUPPORTED`] for a file that is not a digestible kind or
/// is too large, and with [`ERR_NOT_DOWNLOADED`] for an evicted iCloud file,
/// which is recognised from its metadata and never read.
pub(crate) fn load_source(path: &str) -> Result<LoadedSource, String> {
    let kind = SourceKind::of_path(path).ok_or_else(|| ERR_UNSUPPORTED.to_string())?;
    let file = Path::new(path);
    let stat = match RealFs.stat(file) {
        Ok(stat) => stat,
        Err(e) => {
            // An evicted file on an older macOS is a `.name.icloud` stub
            // beside the missing path.
            if has_icloud_stub(file) {
                return Err(ERR_NOT_DOWNLOADED.to_string());
            }
            return Err(format!("Failed to read {}: {}", path, e));
        }
    };
    if stat.dataless {
        return Err(ERR_NOT_DOWNLOADED.to_string());
    }
    if stat.size as u64 > MAX_SOURCE_BYTES {
        log::debug!(target: "notesage::knowledge", "{} is too large to digest ({} bytes)", path, stat.size);
        return Err(ERR_UNSUPPORTED.to_string());
    }
    let bytes = std::fs::read(file).map_err(|e| format!("Failed to read {}: {}", path, e))?;
    let id = hash_bytes(&bytes);
    let content = if kind.needs_text() {
        String::new()
    } else {
        match String::from_utf8(bytes) {
            Ok(content) => content,
            Err(e) => String::from_utf8_lossy(e.as_bytes()).into_owned(),
        }
    };
    Ok(LoadedSource { id, kind, content, mtime_ns: stat.mtime_ns, size: stat.size })
}

/// True when `.name.icloud` exists beside `path`.
fn has_icloud_stub(path: &Path) -> bool {
    match (path.parent(), path.file_name()) {
        (Some(parent), Some(name)) => parent
            .join(format!(".{}.icloud", name.to_string_lossy()))
            .exists(),
        _ => false,
    }
}

/// A source's title and original URL, from its content.
///
/// - **HTML**: the URL is the one a capture records in its "Clipped from"
///   footer (`notesage_capture::article_source_url`, through the card
///   reader); the title is the capture's own `<title>`, else the page's
///   `og:title` / `<title>`.
/// - **Markdown**: the title is resolved the way the index does (frontmatter
///   `title`, first H1, file name without its extension); the URL is
///   frontmatter `source_url`.
/// - **Text**, **PDF**: neither is taken from the content. (A PDF's own
///   title field is more often the name of the program that made it than
///   the document's.)
///
/// In every case the title falls back to the file name without extension.
pub(crate) fn describe(path: &str, kind: SourceKind, content: &str) -> (String, Option<String>) {
    let stem = Path::new(path)
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let content = content.strip_prefix('\u{feff}').unwrap_or(content);

    match kind {
        SourceKind::Html => {
            // A capture is read back through the crate that wrote it; any
            // other saved page through the same title scanner captures use.
            let card = notesage_capture::article_card_meta(content);
            let url = card.as_ref().and_then(|c| c.source_url.clone());
            let title = card
                .and_then(|c| c.title)
                .or_else(|| notesage_capture::extract_meta_title(content))
                .map(|t| t.split_whitespace().collect::<Vec<_>>().join(" "))
                .filter(|t| !t.is_empty())
                .unwrap_or(stem);
            (title, url)
        }
        SourceKind::Markdown => {
            let file_name = Path::new(path)
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_default();
            let parsed = parser::parse_file(content, &file_name, false);
            let url = parsed
                .frontmatter
                .as_ref()
                .and_then(|fm| fm.source_url.clone())
                .map(|u| u.trim().to_string())
                .filter(|u| !u.is_empty());
            let title = parsed
                .title
                .map(|t| t.trim().to_string())
                .filter(|t| !t.is_empty())
                .unwrap_or(stem);
            (title, url)
        }
        SourceKind::Text | SourceKind::Pdf => (stem, None),
    }
}

/// Extract the title, the original URL (see [`describe`]) and the text of a
/// source, at most [`MAX_SOURCE_TEXT_CHARS`] characters of it:
///
/// - **HTML**: the visible text (`html_text::visible_text`), whitespace
///   collapsed, cut at a word.
/// - **Markdown**: the raw markdown below the YAML frontmatter block.
/// - **Text**: the content as it is.
/// - **PDF**: `supplied`, the text the app window's PDF engine read from the
///   file, with its line ends normalised ([`tidy_supplied`]); empty without
///   it. `supplied` is ignored for every other kind: what those say is read
///   here, from the file.
pub(crate) fn extract(path: &str, kind: SourceKind, content: &str, supplied: Option<&str>) -> Extracted {
    let (title, url) = describe(path, kind, content);
    let content = content.strip_prefix('\u{feff}').unwrap_or(content);
    let mut page_starts = None;
    let (text, truncated) = match kind {
        SourceKind::Pdf => {
            let (tidy, starts) = tidy_supplied(supplied.unwrap_or_default());
            let (text, truncated) = cap_chars(&tidy, MAX_SOURCE_TEXT_CHARS);
            // A page that begins after the cut has nothing of it in `text`.
            let kept = text.chars().count() as u32;
            page_starts = Some(starts.into_iter().filter(|start| *start < kept).collect());
            (text, truncated)
        }
        SourceKind::Html => {
            // One pass at the index's (larger) cap, then cut to this module's
            // cap the way `visible_text` itself would have: it is the only
            // way to learn whether anything was cut.
            let full = html_text::visible_text(content, html_text::MAX_HTML_TEXT_CHARS);
            cap_words(&full, MAX_SOURCE_TEXT_CHARS)
        }
        SourceKind::Markdown => cap_chars(strip_frontmatter(content), MAX_SOURCE_TEXT_CHARS),
        SourceKind::Text => cap_chars(content, MAX_SOURCE_TEXT_CHARS),
    };
    Extracted { title, url, kind, text, truncated, page_starts }
}

/// Supplied text with `\r\n` and `\r` as `\n`, NUL and other control
/// characters (but not tab or newline) removed, and no more than one blank
/// line in a row. The same function runs when the text is shown to the model
/// and when quotes are verified, so both see the same characters.
///
/// Page breaks ([`PAGE_BREAK`]) are taken out like any control character;
/// the second value is where each one was, as a character offset in the
/// tidied text — where the page after it begins.
fn tidy_supplied(text: &str) -> (String, Vec<u32>) {
    let mut tidy = String::with_capacity(text.len());
    let mut page_starts: Vec<u32> = Vec::new();
    // Characters in `tidy` so far.
    let mut count: u32 = 0;
    let mut newlines = 0;
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == PAGE_BREAK {
            page_starts.push(count);
            continue;
        }
        let c = match c {
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    continue;
                }
                '\n'
            }
            c => c,
        };
        if c == '\n' {
            newlines += 1;
            // Nothing before the first character that is not whitespace: the
            // text is trimmed, and offsets are counted in the trimmed text.
            if newlines <= 2 && count > 0 {
                tidy.push('\n');
                count += 1;
            }
            continue;
        }
        if c.is_control() && c != '\t' {
            continue;
        }
        if count == 0 && c.is_whitespace() {
            continue;
        }
        newlines = 0;
        tidy.push(c);
        count += 1;
    }
    let trimmed = tidy.trim_end().len();
    tidy.truncate(trimmed);
    let kept = tidy.chars().count() as u32;
    for start in &mut page_starts {
        *start = (*start).min(kept);
    }
    (tidy, page_starts)
}

/// Cut a single-space-separated text (what `html_text::visible_text`
/// returns) to at most `max` characters, keeping whole words only. The result
/// equals `visible_text(html, max)`: the longest run of whole words that
/// fits. Also returns whether anything was cut.
fn cap_words(text: &str, max: usize) -> (String, bool) {
    let Some((cut, at_cut)) = text.char_indices().nth(max) else {
        return (text.to_string(), false);
    };
    let keep = if at_cut == ' ' {
        cut
    } else {
        text[..cut].rfind(' ').unwrap_or(0)
    };
    (text[..keep].to_string(), true)
}

/// The markdown below a leading YAML frontmatter block, or all of it when
/// there is none. The block is `---` on the first line up to the next line
/// that is `---` (what the index's parser treats as frontmatter). Blank lines
/// directly after the block are dropped.
pub(crate) fn strip_frontmatter(content: &str) -> &str {
    let content = content.strip_prefix('\u{feff}').unwrap_or(content);
    let mut lines = content.split_inclusive('\n');
    match lines.next() {
        Some(first) if first.trim_end() == "---" => {}
        _ => return content,
    }
    let mut offset = content.split_inclusive('\n').next().map_or(0, str::len);
    for line in lines {
        offset += line.len();
        if line.trim_end() == "---" {
            return content[offset..].trim_start_matches(['\n', '\r']);
        }
    }
    // An opening `---` that is never closed is a thematic break, not
    // frontmatter.
    content
}

/// At most `max` characters of `text`, cut at the last whitespace before the
/// cap when there is one reasonably near it, and whether anything was cut.
pub(crate) fn cap_chars(text: &str, max: usize) -> (String, bool) {
    let Some((cut, _)) = text.char_indices().nth(max) else {
        return (text.to_string(), false);
    };
    let head = &text[..cut];
    // Do not end in the middle of a word, unless that would give up a lot of
    // text (one very long unbroken run).
    let keep = match head.rfind(char::is_whitespace) {
        Some(space) if head.len() - space <= 400 => space,
        _ => cut,
    };
    (text[..keep].trim_end().to_string(), true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn supplied_text_is_tidied_and_its_page_breaks_become_offsets() {
        // As before pages were marked: line ends, control characters, blank
        // lines and the ends are tidied.
        assert_eq!(tidy_supplied(" \r\n\n\nOne\r\n\r\n\r\n\r\nTwo\u{0}\u{7} \tend \n\n"), ("One\n\nTwo \tend".to_string(), vec![]));
        assert_eq!(tidy_supplied("\u{c}\u{c}"), (String::new(), vec![0, 0]));

        // A page break is where the next page begins, counted in characters
        // of the tidied text (not bytes: "å" is one).
        let (text, starts) = tidy_supplied("  Påge one.\u{c}\n\nPage two.\u{c}\u{c}\n\nPage four.\u{c}");
        assert_eq!(text, "Påge one.\n\nPage two.\n\nPage four.");
        assert_eq!(starts, vec![9, 20, 20, 32]);
        let at = |needle: &str| text.chars().count() as u64 - text[text.find(needle).unwrap()..].chars().count() as u64;
        assert_eq!(page_of(&starts, at("Påge one")), 1);
        assert_eq!(page_of(&starts, at("one.")), 1);
        assert_eq!(page_of(&starts, at("Page two")), 2);
        assert_eq!(page_of(&starts, at("Page four")), 4);
        // No marks at all: everything is on page 1.
        assert_eq!(page_of(&[], 1234), 1);
    }

    #[test]
    fn pages_that_begin_after_the_text_was_cut_are_not_listed() {
        let long = format!("{}\u{c}\n\nsecond page\u{c}\n\n{}\u{c}\n\nlast", "a".repeat(10), "word ".repeat(MAX_SOURCE_TEXT_CHARS / 5 + 10));
        let got = extract("/x/doc.pdf", SourceKind::Pdf, "", Some(&long));
        assert!(got.truncated);
        assert_eq!(got.page_starts, Some(vec![10, 23]));
        // Other kinds have no pages, whatever their text holds.
        assert_eq!(extract("/x/doc.txt", SourceKind::Text, "one\u{c}two", None).page_starts, None);
    }

    #[test]
    fn the_id_is_the_hash_the_index_stores() {
        for content in ["", "hello", "Riksbanken lämnar räntan oförändrad 🎉\n", "\u{feff}bom first"] {
            assert_eq!(hash_bytes(content.as_bytes()), crate::index::content_hash(content));
        }
        // Lowercase hex, 64 digits.
        assert_eq!(
            hash_bytes(b"hello"),
            "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
        );
        assert!(super::super::records::is_valid_id(&hash_bytes(b"x")));
    }

    #[test]
    fn kinds_come_from_the_extension() {
        assert_eq!(SourceKind::of_path("/l/Inbox/a.html"), Some(SourceKind::Html));
        assert_eq!(SourceKind::of_path("/l/Inbox/a.HTM"), Some(SourceKind::Html));
        assert_eq!(SourceKind::of_path("/l/a.md"), Some(SourceKind::Markdown));
        assert_eq!(SourceKind::of_path("/l/a.Markdown"), Some(SourceKind::Markdown));
        assert_eq!(SourceKind::of_path("/l/a.mdx"), Some(SourceKind::Markdown));
        assert_eq!(SourceKind::of_path("/l/a.txt"), Some(SourceKind::Text));
        assert_eq!(SourceKind::of_path("/l/Inbox/Report.PDF"), Some(SourceKind::Pdf));
        assert!(SourceKind::Pdf.needs_text() && !SourceKind::Markdown.needs_text());
        for other in ["/l/a.pdfx", "/l/a.png", "/l/a.m4a", "/l/a.docx", "/l/a.epub", "/l/a.json", "/l/noext"] {
            assert_eq!(SourceKind::of_path(other), None, "{}", other);
        }
    }

    #[test]
    fn markdown_frontmatter_is_stripped_and_its_url_and_title_returned() {
        let content = "---\ntitle: \"The Quiet Rise\"\nsource_url: \"https://example.com/a?b=1\"\ntags: [capture]\n---\n\n# A heading\n\nBody text here.\n";
        let got = extract("/l/Inbox/The Quiet Rise.md", SourceKind::Markdown, content, None);
        assert_eq!(got.text, "# A heading\n\nBody text here.\n");
        assert_eq!(got.title, "The Quiet Rise");
        assert_eq!(got.url.as_deref(), Some("https://example.com/a?b=1"));
        assert_eq!(got.kind, SourceKind::Markdown);
        assert!(!got.truncated);
        assert!(!got.text.contains("source_url"));
    }

    #[test]
    fn markdown_titles_fall_back_to_the_first_heading_then_the_file_name() {
        let got = extract("/l/note.md", SourceKind::Markdown, "Intro.\n\n# The Heading\n\nText.", None);
        assert_eq!(got.title, "The Heading");
        assert_eq!(got.url, None);
        // Raw markdown, not rendered.
        assert_eq!(got.text, "Intro.\n\n# The Heading\n\nText.");

        let got = extract("/l/Loose Note.MD", SourceKind::Markdown, "Just text, **bold**.", None);
        assert_eq!(got.title, "Loose Note");
        assert_eq!(got.text, "Just text, **bold**.");
    }

    #[test]
    fn only_a_closed_leading_block_is_frontmatter() {
        assert_eq!(strip_frontmatter("---\na: 1\n---\nbody"), "body");
        assert_eq!(strip_frontmatter("---\r\na: 1\r\n---\r\n\r\nbody\r\n"), "body\r\n");
        assert_eq!(strip_frontmatter("\u{feff}---\na: 1\n---\nbody"), "body");
        // Never closed: nothing is stripped.
        assert_eq!(strip_frontmatter("---\nnot closed\nbody"), "---\nnot closed\nbody");
        // A rule further down is not frontmatter.
        assert_eq!(strip_frontmatter("text\n---\na: 1\n---\n"), "text\n---\na: 1\n---\n");
        assert_eq!(strip_frontmatter("---\n---\n"), "");
        assert_eq!(strip_frontmatter(""), "");
    }

    #[test]
    fn a_capture_gives_its_source_url_title_and_visible_text() {
        let html = "<!doctype html>\n<html><head><meta charset=\"utf-8\"><title>Rates &amp; You</title>\
<style>p{color:red}</style></head><body><h1>Rates &amp; You</h1>\
<p class=\"byline\">By A · 3 min read · example.com</p>\
<p>Riksbanken lämnar räntan   oförändrad.</p><script>var x = 1;</script>\
<hr><p class=\"source\">Clipped from <a href=\"https://example.com/a?x=1&amp;y=2\">https://example.com/a?x=1&amp;y=2</a></p>\
</body></html>\n";
        let got = extract("/l/Inbox/Rates & You.html", SourceKind::Html, html, None);
        assert_eq!(got.title, "Rates & You");
        assert_eq!(got.url.as_deref(), Some("https://example.com/a?x=1&y=2"));
        assert_eq!(got.kind, SourceKind::Html);
        assert!(got.text.contains("Riksbanken lämnar räntan oförändrad."), "{}", got.text);
        assert!(!got.text.contains("color:red"));
        assert!(!got.text.contains("var x"));
        assert!(!got.truncated);
    }

    #[test]
    fn a_page_that_is_not_a_capture_has_no_url_and_falls_back_for_its_title() {
        let got = extract("/l/Inbox/page.html", SourceKind::Html, "<html><head><title> Plain  Page </title></head><body><p>Hi there.</p></body></html>", None);
        assert_eq!(got.title, "Plain Page");
        assert_eq!(got.url, None);

        let got = extract("/l/Inbox/Untitled Page.htm", SourceKind::Html, "<p>No head at all.</p>", None);
        assert_eq!(got.title, "Untitled Page");
        assert_eq!(got.text, "No head at all.");
    }

    #[test]
    fn html_text_is_capped_and_says_so() {
        let body = "word ".repeat(MAX_SOURCE_TEXT_CHARS / 5 + 500);
        let html = format!("<html><body><p>{}</p></body></html>", body);
        let got = extract("/l/big.html", SourceKind::Html, &html, None);
        assert!(got.truncated);
        assert!(got.text.chars().count() <= MAX_SOURCE_TEXT_CHARS);
        assert!(got.text.ends_with("word"));

        // Identical to asking `visible_text` for this module's cap directly.
        assert_eq!(got.text, html_text::visible_text(&html, MAX_SOURCE_TEXT_CHARS));
        let uneven = format!("<p>{}</p>", "a bb ccc dddd eeeee ".repeat(4_000));
        let got = extract("/l/uneven.html", SourceKind::Html, &uneven, None);
        assert!(got.truncated);
        assert_eq!(got.text, html_text::visible_text(&uneven, MAX_SOURCE_TEXT_CHARS));

        // Just under the cap: nothing was cut.
        let body = "word ".repeat(MAX_SOURCE_TEXT_CHARS / 5 - 10);
        let html = format!("<html><body><p>{}</p></body></html>", body);
        let got = extract("/l/fits.html", SourceKind::Html, &html, None);
        assert!(!got.truncated);
    }

    #[test]
    fn plain_text_is_returned_raw_and_capped_at_a_word() {
        let got = extract("/l/Inbox/notes.txt", SourceKind::Text, "Line one.\n\n  Line two.\n", None);
        assert_eq!(got.text, "Line one.\n\n  Line two.\n");
        assert_eq!(got.title, "notes");
        assert_eq!(got.url, None);
        assert!(!got.truncated);

        let long = "åäö ".repeat(MAX_SOURCE_TEXT_CHARS);
        let got = extract("/l/long.txt", SourceKind::Text, &long, None);
        assert!(got.truncated);
        assert!(got.text.chars().count() <= MAX_SOURCE_TEXT_CHARS);
        assert!(got.text.ends_with("åäö"));
    }

    #[test]
    fn a_pdfs_text_is_the_text_it_is_given() {
        // Nothing is read from the content; the title is the file's name.
        let got = extract("/l/Inbox/Annual Report 2026.pdf", SourceKind::Pdf, "", None);
        assert_eq!((got.title.as_str(), got.url, got.text.as_str(), got.truncated), ("Annual Report 2026", None, "", false));

        let supplied = "Page one.\r\nStill page one.\r\r\n\n\n\nPage two\u{0} has a NUL\tand a tab.\u{c}\n";
        let got = extract("/l/a.pdf", SourceKind::Pdf, "", Some(supplied));
        assert_eq!(got.text, "Page one.\nStill page one.\n\nPage two has a NUL\tand a tab.");
        assert_eq!(got.kind, SourceKind::Pdf);

        let long = "ord ".repeat(MAX_SOURCE_TEXT_CHARS);
        let got = extract("/l/a.pdf", SourceKind::Pdf, "", Some(&long));
        assert!(got.truncated && got.text.chars().count() <= MAX_SOURCE_TEXT_CHARS);

        // Text supplied for a kind that is read here is not used.
        let got = extract("/l/a.txt", SourceKind::Text, "From the file.", Some("From the caller."));
        assert_eq!(got.text, "From the file.");
    }

    #[test]
    fn cap_chars_counts_characters_and_keeps_short_texts_whole() {
        assert_eq!(cap_chars("åäö", 3), ("åäö".to_string(), false));
        assert_eq!(cap_chars("åäö åäö", 5), ("åäö".to_string(), true));
        // No whitespace to cut at: a hard cut on a character boundary.
        assert_eq!(cap_chars("ååååå", 2), ("åå".to_string(), true));
        assert_eq!(cap_chars("", 0), (String::new(), false));
    }

    #[test]
    fn loading_checks_the_kind_and_hashes_the_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let note = dir.path().join("a.md");
        std::fs::write(&note, "# Hello\n").unwrap();
        let loaded = load_source(&note.to_string_lossy()).unwrap();
        assert_eq!(loaded.id, hash_bytes(b"# Hello\n"));
        assert_eq!(loaded.content, "# Hello\n");
        assert_eq!(loaded.kind, SourceKind::Markdown);
        assert_eq!(loaded.size, 8);

        // A PDF is identified by its bytes; they are not handed on as text.
        let pdf = dir.path().join("a.pdf");
        std::fs::write(&pdf, b"%PDF-1.7\n\xff\xfe binary").unwrap();
        let loaded = load_source(&pdf.to_string_lossy()).unwrap();
        assert_eq!(loaded.id, hash_bytes(b"%PDF-1.7\n\xff\xfe binary"));
        assert_eq!((loaded.kind, loaded.content.as_str()), (SourceKind::Pdf, ""));

        let image = dir.path().join("a.png");
        std::fs::write(&image, b"png").unwrap();
        assert_eq!(load_source(&image.to_string_lossy()).err().as_deref(), Some(ERR_UNSUPPORTED));

        let missing = dir.path().join("missing.md");
        let err = load_source(&missing.to_string_lossy()).err().unwrap();
        assert!(!err.starts_with("knowledge:"), "{}", err);
    }

    #[test]
    fn an_evicted_file_is_reported_not_read() {
        let dir = tempfile::tempdir().unwrap();
        // The pre-Sonoma shape: a stub beside the missing file.
        std::fs::write(dir.path().join(".gone.html.icloud"), b"plist").unwrap();
        let gone = dir.path().join("gone.html");
        assert_eq!(load_source(&gone.to_string_lossy()).err().as_deref(), Some(ERR_NOT_DOWNLOADED));
    }

    #[test]
    fn bytes_that_are_not_utf8_still_load() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("latin1.txt");
        let bytes = b"r\xe4ntan l\xe4mnas of\xf6r\xe4ndrad";
        std::fs::write(&file, bytes).unwrap();
        let loaded = load_source(&file.to_string_lossy()).unwrap();
        assert_eq!(loaded.id, hash_bytes(bytes));
        assert!(loaded.content.starts_with("r\u{fffd}ntan"));
    }
}
