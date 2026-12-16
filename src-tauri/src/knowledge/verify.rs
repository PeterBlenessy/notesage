//! Quote verification: the trust guarantee of the knowledge feature.
//!
//! A claim is kept only if its quote occurs in the text the source was
//! digested from. A model rarely reproduces a passage byte for byte: it
//! straightens typographic quotes, turns a line break into a space, swaps an
//! en dash for a hyphen, changes the case of a first letter. Those differences
//! are tolerated; anything else (a paraphrase, an elision in the middle, a
//! passage that is not there) is rejected.
//!
//! Both sides are normalised the same way before they are compared:
//!
//! - every run of whitespace becomes one space. Besides what
//!   `char::is_whitespace` covers (NBSP U+00A0 and narrow NBSP U+202F among
//!   them) that includes the zero-width characters U+200B–U+200D, the word
//!   joiner U+2060 and the BOM U+FEFF;
//! - typographic quotes and primes become `'` or `"`;
//! - hyphen and dash variants (U+2010–U+2015, U+2212) become `-`;
//! - the ellipsis character becomes `...`;
//! - letters are lowercased (`char::to_lowercase`).
//!
//! No Unicode normalisation (NFC) is applied: a quote whose accents are
//! composed differently from the source's does not match.
//!
//! Offsets are **character offsets** (Unicode scalar values), not bytes and
//! not UTF-16 units. Everything here is pure.

/// A quote shorter than this (after normalisation and stripping) is rejected,
/// so a claim cannot be "verified" by a common word.
pub(crate) const MIN_QUOTE_CHARS: usize = 12;

/// A quote longer than this (after normalisation and stripping) is rejected.
pub(crate) const MAX_QUOTE_CHARS: usize = 600;

/// Where a quote was found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct QuoteMatch {
    /// Character offset (Unicode scalar index) in the ORIGINAL text of the
    /// first character of the match.
    pub start: usize,
    /// The substring of the ORIGINAL text the match covers, verbatim.
    pub quote: String,
}

/// Why a quote was not accepted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum QuoteRejection {
    TooShort,
    TooLong,
    NotFound,
}

/// One character of the normalised text and the original characters it
/// stands for.
#[derive(Debug, Clone, Copy)]
struct NormChar {
    /// Byte offset of this character in the normalised string.
    norm_byte: u32,
    /// Character offset in the original text where its source begins.
    orig_start: u32,
    /// Character offset in the original text just after its source. A
    /// collapsed whitespace run spans several original characters; the three
    /// dots of an expanded ellipsis all span the same single one.
    orig_end: u32,
}

/// A text prepared for quote lookups. Normalising is the expensive part, so
/// one source text is prepared once and every claim's quote is looked up in
/// it.
pub(crate) struct QuoteIndex<'a> {
    original: &'a str,
    norm: String,
    chars: Vec<NormChar>,
    /// Byte offset of each original character, plus the text's length.
    orig_bytes: Vec<u32>,
}

impl<'a> QuoteIndex<'a> {
    pub(crate) fn new(text: &'a str) -> Self {
        let mut norm = String::with_capacity(text.len());
        let mut chars: Vec<NormChar> = Vec::with_capacity(text.len());
        let mut orig_bytes: Vec<u32> = Vec::with_capacity(text.len() + 1);
        // Whether the last normalised character is a collapsed space.
        let mut in_space = false;

        for (index, (byte, ch)) in text.char_indices().enumerate() {
            orig_bytes.push(byte as u32);
            let index = index as u32;
            if is_space_like(ch) {
                if in_space {
                    // Extend the run the previous space already stands for.
                    if let Some(last) = chars.last_mut() {
                        last.orig_end = index + 1;
                    }
                } else {
                    chars.push(NormChar {
                        norm_byte: norm.len() as u32,
                        orig_start: index,
                        orig_end: index + 1,
                    });
                    norm.push(' ');
                    in_space = true;
                }
                continue;
            }
            in_space = false;
            push_folded(ch, &mut |folded| {
                chars.push(NormChar {
                    norm_byte: norm.len() as u32,
                    orig_start: index,
                    orig_end: index + 1,
                });
                norm.push(folded);
            });
        }
        orig_bytes.push(text.len() as u32);

        Self { original: text, norm, chars, orig_bytes }
    }

    /// Look a quote up. The FIRST occurrence wins.
    ///
    /// The quote is trimmed, and one pair of wrapping quotation marks and a
    /// leading or trailing ellipsis are disregarded: models add both around a
    /// passage they lift out of a sentence. The quote is first tried with its
    /// own marks (so a passage that is quoted speech in the source keeps
    /// them), then without.
    pub(crate) fn find(&self, quote: &str) -> Result<QuoteMatch, QuoteRejection> {
        let full = normalize(quote);
        let full = full.trim();
        let bare = strip_decoration(full);

        // The length rule applies to the passage itself, without decoration.
        let bare_chars = bare.chars().count();
        if bare_chars < MIN_QUOTE_CHARS {
            return Err(QuoteRejection::TooShort);
        }
        if bare_chars > MAX_QUOTE_CHARS {
            return Err(QuoteRejection::TooLong);
        }

        let mut needles: Vec<&str> = vec![full];
        if bare != full {
            needles.push(bare);
        }
        for needle in needles {
            if let Some(found) = self.find_normalized(needle) {
                return Ok(found);
            }
        }
        Err(QuoteRejection::NotFound)
    }

    fn find_normalized(&self, needle: &str) -> Option<QuoteMatch> {
        if needle.is_empty() {
            return None;
        }
        let at = self.norm.find(needle)? as u32;
        // `at` is the byte offset of a normalised character: a match of a
        // `&str` always begins on a character boundary.
        let first = self.chars.binary_search_by_key(&at, |c| c.norm_byte).ok()?;
        let last = first + needle.chars().count() - 1;
        let start = self.chars[first].orig_start as usize;
        let end = self.chars.get(last)?.orig_end as usize;
        let from = self.orig_bytes[start] as usize;
        let to = self.orig_bytes[end] as usize;
        Some(QuoteMatch {
            start,
            quote: self.original[from..to].to_string(),
        })
    }
}

/// Look `quote` up in `text` once. Use a [`QuoteIndex`] for several quotes
/// against the same text.
#[cfg(test)]
pub(crate) fn find_quote(text: &str, quote: &str) -> Result<QuoteMatch, QuoteRejection> {
    QuoteIndex::new(text).find(quote)
}

/// Normalise a string by the module's rules (whitespace runs collapsed,
/// punctuation folded, lowercased). Leading and trailing spaces are kept as a
/// single space; callers trim.
pub(crate) fn normalize(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_space = false;
    for ch in text.chars() {
        if is_space_like(ch) {
            if !in_space {
                out.push(' ');
                in_space = true;
            }
            continue;
        }
        in_space = false;
        push_folded(ch, &mut |folded| out.push(folded));
    }
    out
}

/// Whitespace, and the invisible characters that stand where a space or
/// nothing is rendered.
fn is_space_like(ch: char) -> bool {
    ch.is_whitespace() || matches!(ch, '\u{200B}'..='\u{200D}' | '\u{2060}' | '\u{FEFF}')
}

/// Emit the normalised form of one non-space character: punctuation folded
/// to its plain ASCII form, everything lowercased. One character can become
/// several (`…` → `...`, `İ` → `i̇`).
fn push_folded(ch: char, emit: &mut impl FnMut(char)) {
    match ch {
        // Single quotes, apostrophes, primes, single guillemets.
        '\u{2018}' | '\u{2019}' | '\u{201A}' | '\u{201B}' | '\u{2032}' | '\u{2039}'
        | '\u{203A}' => emit('\''),
        // Double quotes, double primes, guillemets.
        '\u{201C}' | '\u{201D}' | '\u{201E}' | '\u{201F}' | '\u{2033}' | '\u{00AB}'
        | '\u{00BB}' => emit('"'),
        // Hyphen, non-breaking hyphen, figure/en/em dash, horizontal bar, minus.
        '\u{2010}'..='\u{2015}' | '\u{2212}' => emit('-'),
        // Ellipsis.
        '\u{2026}' => {
            emit('.');
            emit('.');
            emit('.');
        }
        _ => {
            for lower in ch.to_lowercase() {
                emit(lower);
            }
        }
    }
}

/// A normalised, trimmed quote without one pair of wrapping quotation marks
/// and without a leading or trailing ellipsis.
fn strip_decoration(quote: &str) -> &str {
    let mut out = strip_ellipsis(quote);
    out = strip_wrapping_quotes(out);
    // `"… and so it ended …"`: the ellipsis sits inside the marks.
    strip_ellipsis(out)
}

fn strip_ellipsis(quote: &str) -> &str {
    let mut out = quote.trim();
    // An ellipsis is three dots or more after normalisation; a single full
    // stop at the end of a sentence is part of the quote.
    if out.ends_with("...") {
        out = out.trim_end_matches('.').trim_end();
    }
    if out.starts_with("...") {
        out = out.trim_start_matches('.').trim_start();
    }
    out
}

fn strip_wrapping_quotes(quote: &str) -> &str {
    for mark in ['"', '\''] {
        if quote.len() >= 2 && quote.starts_with(mark) && quote.ends_with(mark) {
            return quote[1..quote.len() - 1].trim();
        }
    }
    quote
}

#[cfg(test)]
mod tests {
    use super::*;

    fn found(text: &str, quote: &str) -> QuoteMatch {
        find_quote(text, quote).unwrap_or_else(|e| panic!("{:?} for quote {:?}", e, quote))
    }

    /// The substring of `text` that `m` claims to cover, by character offset.
    fn slice_at(text: &str, m: &QuoteMatch) -> String {
        text.chars().skip(m.start).take(m.quote.chars().count()).collect()
    }

    #[test]
    fn an_exact_quote_is_found_with_its_offset() {
        let text = "The board met on Tuesday. The policy rate was left unchanged at 4 percent.";
        let m = found(text, "The policy rate was left unchanged");
        assert_eq!(m.start, 26);
        assert_eq!(m.quote, "The policy rate was left unchanged");
        assert_eq!(slice_at(text, &m), m.quote);
    }

    #[test]
    fn whitespace_and_newline_differences_are_tolerated() {
        let text = "Intro.\nThe  policy\trate was\nleft\u{a0}unchanged today.";
        let m = found(text, "the policy rate was left unchanged");
        assert_eq!(m.start, 7);
        // The stored quote is the source's own text, line breaks and all.
        assert_eq!(m.quote, "The  policy\trate was\nleft\u{a0}unchanged");
        assert_eq!(slice_at(text, &m), m.quote);

        // The other way round: the model wrapped a line the source did not.
        let m = found("one two three four five six", "two three\n   four five");
        assert_eq!(m.quote, "two three four five");
    }

    #[test]
    fn a_quote_can_span_a_paragraph_break() {
        let text = "First paragraph ends here.\n\nSecond paragraph starts now.";
        let m = found(text, "ends here. Second paragraph starts");
        assert_eq!(m.start, 16);
        assert_eq!(m.quote, "ends here.\n\nSecond paragraph starts");
    }

    #[test]
    fn curly_and_straight_quotes_match_each_other() {
        let text = "She said \u{201C}it\u{2019}s not a recession\u{201D} and left.";
        let m = found(text, "\"it's not a recession\"");
        assert_eq!(m.quote, "\u{201C}it\u{2019}s not a recession\u{201D}");
        assert_eq!(m.start, 9);

        // Straight in the source, typographic from the model; guillemets too.
        let text = "He called it \"a very long winter\" indeed.";
        assert_eq!(found(text, "\u{00AB}a very long winter\u{00BB}").quote, "\"a very long winter\"");
        assert_eq!(found(text, "\u{201E}a very long winter\u{201D} indeed").start, 13);
    }

    #[test]
    fn dash_variants_match_each_other() {
        let text = "The 2020\u{2013}2024 period \u{2014} a long one \u{2212} ended.";
        let m = found(text, "the 2020-2024 period - a long one - ended");
        assert_eq!(m.start, 0);
        assert_eq!(m.quote, "The 2020\u{2013}2024 period \u{2014} a long one \u{2212} ended");

        let text = "A well-known state-of-the-art method.";
        assert_eq!(found(text, "well\u{2011}known state\u{2014}of\u{2013}the-art").start, 2);
    }

    #[test]
    fn case_differences_are_tolerated() {
        let text = "It was reported that THE RIKSBANK held rates.";
        let m = found(text, "the riksbank held rates");
        assert_eq!(m.quote, "THE RIKSBANK held rates");
        // Unicode case, not just ASCII.
        let m = found("Vi bor i ÖSTERSUND och ÅRE numera.", "östersund och åre");
        assert_eq!(m.quote, "ÖSTERSUND och ÅRE");
    }

    #[test]
    fn a_short_quote_is_rejected_even_when_present() {
        let text = "The policy rate was left unchanged.";
        assert_eq!(find_quote(text, "policy rate"), Err(QuoteRejection::TooShort));
        assert_eq!(find_quote(text, ""), Err(QuoteRejection::TooShort));
        assert_eq!(find_quote(text, "   \n "), Err(QuoteRejection::TooShort));
        // Decoration does not count towards the length.
        assert_eq!(find_quote(text, "\"policy rate\"..."), Err(QuoteRejection::TooShort));
        // One character short of the minimum, and exactly the minimum.
        assert_eq!("policy rate".chars().count(), MIN_QUOTE_CHARS - 1);
        assert_eq!(found(text, "olicy rate w").quote.chars().count(), MIN_QUOTE_CHARS);
    }

    #[test]
    fn an_overlong_quote_is_rejected() {
        let text = "word ".repeat(200);
        let long: String = text.chars().take(MAX_QUOTE_CHARS + 1).collect();
        assert_eq!(find_quote(&text, &long), Err(QuoteRejection::TooLong));
        let just_fits: String = text.chars().take(MAX_QUOTE_CHARS - 1).collect();
        assert!(find_quote(&text, &just_fits).is_ok());
    }

    #[test]
    fn a_quote_that_is_not_in_the_text_is_rejected() {
        let text = "The policy rate was left unchanged at 4 percent.";
        assert_eq!(
            find_quote(text, "The policy rate was raised to 5 percent"),
            Err(QuoteRejection::NotFound)
        );
        // An elision in the middle is a paraphrase, not a quote.
        assert_eq!(
            find_quote(text, "The policy rate ... at 4 percent"),
            Err(QuoteRejection::NotFound)
        );
        // Words run together are not the source's words.
        assert_eq!(find_quote(text, "Thepolicyratewasleft"), Err(QuoteRejection::NotFound));
    }

    #[test]
    fn swedish_text_reports_character_offsets_not_byte_offsets() {
        let text = "Riksbanken lämnar räntan oförändrad på 4 procent, enligt beslutet.";
        let m = found(text, "lämnar räntan oförändrad");
        assert_eq!(m.start, 11);
        assert_eq!(m.quote, "lämnar räntan oförändrad");
        assert_eq!(slice_at(text, &m), m.quote);

        // After several multi-byte characters the byte offset is far ahead.
        let text = "Åäö åäö ÅÄÖ. Beslutet fattades i går kväll.";
        let m = found(text, "beslutet fattades i går");
        assert_eq!(m.start, 13);
        assert_ne!(text.find("Beslutet"), Some(13));
        assert_eq!(slice_at(text, &m), "Beslutet fattades i går");
    }

    #[test]
    fn emoji_and_cjk_report_character_offsets() {
        let text = "🎉🎉 Launch day! 日本語のテキストがここにあります。 The end.";
        let m = found(text, "日本語のテキストがここにあります");
        assert_eq!(m.start, 15);
        assert_eq!(slice_at(text, &m), "日本語のテキストがここにあります");

        let m = found(text, "launch day! 日本語のテキスト");
        assert_eq!(m.start, 3);
        assert_eq!(m.quote, "Launch day! 日本語のテキスト");

        // An emoji inside the quote (a surrogate pair in UTF-16, one scalar here).
        let text = "Before. We shipped it 🚀 on a Friday night. After.";
        let m = found(text, "we shipped it 🚀 on a friday");
        assert_eq!(m.start, 8);
        assert_eq!(slice_at(text, &m), "We shipped it 🚀 on a Friday");
    }

    #[test]
    fn the_first_occurrence_wins() {
        let text = "Rates were left unchanged. Later: rates were left unchanged again.";
        let m = found(text, "rates were left unchanged");
        assert_eq!(m.start, 0);
        assert_eq!(m.quote, "Rates were left unchanged");
    }

    #[test]
    fn wrapping_quotes_and_a_trailing_ellipsis_are_disregarded() {
        let text = "The committee decided to keep the policy rate where it is for now.";
        for quote in [
            "\"decided to keep the policy rate\"",
            "\u{201C}decided to keep the policy rate\u{201D}",
            "'decided to keep the policy rate'",
            "decided to keep the policy rate...",
            "decided to keep the policy rate\u{2026}",
            "\"decided to keep the policy rate...\"",
            "\"decided to keep the policy rate\"...",
            "...decided to keep the policy rate",
            "  \u{201C}\u{2026} decided to keep the policy rate \u{2026}\u{201D}  ",
        ] {
            let m = found(text, quote);
            assert_eq!(m.start, 14, "{:?}", quote);
            assert_eq!(m.quote, "decided to keep the policy rate", "{:?}", quote);
        }
        // A sentence's own full stop is part of the quote, not decoration.
        assert_eq!(found(text, "where it is for now.").quote, "where it is for now.");
    }

    #[test]
    fn an_ellipsis_character_in_the_source_matches_three_dots() {
        let text = "He paused\u{2026} then answered the question slowly.";
        let m = found(text, "he paused... then answered");
        assert_eq!(m.start, 0);
        assert_eq!(m.quote, "He paused\u{2026} then answered");
        // And three dots in the source match the character from the model.
        let m = found("He paused... then answered.", "paused\u{2026} then answered");
        assert_eq!(m.quote, "paused... then answered");
    }

    #[test]
    fn invisible_characters_count_as_whitespace() {
        let text = "\u{feff}Zero\u{200b}width and\u{202f}narrow spaces are\u{2009}here.";
        let m = found(text, "zero width and narrow spaces are here");
        assert_eq!(m.start, 1);
        assert_eq!(slice_at(text, &m), m.quote);
    }

    #[test]
    fn a_lowercase_form_longer_than_its_source_keeps_offsets_right() {
        // 'İ' lowercases to two characters ("i" + combining dot above).
        let text = "İstanbul is large. The second sentence follows it.";
        let m = found(text, "the second sentence follows");
        assert_eq!(m.start, 19);
        assert_eq!(slice_at(text, &m), "The second sentence follows");
        let m = found(text, "İSTANBUL IS LARGE");
        assert_eq!(m.start, 0);
        assert_eq!(m.quote, "İstanbul is large");
    }

    #[test]
    fn a_quote_at_the_very_end_of_the_text_is_covered_in_full() {
        let text = "Nothing else. The final words of it";
        let m = found(text, "the final words of it");
        assert_eq!(m.quote, "The final words of it");
        assert_eq!(m.start + m.quote.chars().count(), text.chars().count());
    }

    #[test]
    fn normalize_collapses_and_folds() {
        assert_eq!(normalize("A\u{a0}\n B"), "a b");
        assert_eq!(normalize("\u{2018}x\u{2019} \u{201C}y\u{201D}"), "'x' \"y\"");
        assert_eq!(normalize("a\u{2014}b\u{2026}"), "a-b...");
    }
}
