//! Topics that are probably the same thing under two names.
//!
//! A model that reads one document at a time is offered the existing topic
//! names for reuse, and still files "the Riksbank" in one digest and
//! "Riksbanken" or "Riksbank" in another. Nothing here merges anything: this
//! only finds pairs worth showing a person, who decides. So it leans towards
//! being quiet, and every rule is one a reader could state:
//!
//! - **spelling**: the same letters and digits once case, accents, spaces and
//!   punctuation are ignored ("U.S." / "US", "Open AI" / "OpenAI",
//!   "Malmo" / "Malmö"), or one or two letters apart in a long name;
//! - **plural**: the same but for a final "s" or "es";
//! - **word-order**: the same words in another order;
//! - **acronym**: one name is the initials of the other.
//!
//! Plain functions over names, so they are tested without a database.

use serde::Serialize;

use super::db::TopicSummary;

/// At most this many topics (the most used) are compared with each other.
pub(crate) const MAX_TOPICS_COMPARED: usize = 1500;

/// Two topics that are probably one.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DuplicatePair {
    /// The more used of the two: the one to keep.
    pub keep: String,
    /// The one to merge into it.
    pub merge: String,
    /// `spelling`, `plural`, `word-order` or `acronym`.
    pub reason: String,
}

/// Words that say nothing about which thing a name is.
const FILLER: &[&str] = &["the", "of", "and", "for", "a", "an", "in", "on", "de", "la", "och", "för", "av"];

/// One letter without its accent, for comparing spellings. Covers the Latin
/// letters the languages this app is used in write with marks; anything else
/// is returned as it is.
fn unaccent(c: char) -> char {
    match c {
        'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' | 'ā' | 'ă' | 'ą' => 'a',
        'ç' | 'ć' | 'č' | 'ĉ' | 'ċ' => 'c',
        'ď' | 'đ' => 'd',
        'è' | 'é' | 'ê' | 'ë' | 'ē' | 'ė' | 'ę' | 'ě' => 'e',
        'ğ' | 'ģ' => 'g',
        'ì' | 'í' | 'î' | 'ï' | 'ī' | 'į' | 'ı' => 'i',
        'ł' | 'ļ' | 'ľ' => 'l',
        'ñ' | 'ń' | 'ň' | 'ņ' => 'n',
        'ò' | 'ó' | 'ô' | 'õ' | 'ö' | 'ø' | 'ō' | 'ő' => 'o',
        'ř' | 'ŕ' => 'r',
        'ś' | 'š' | 'ş' | 'ș' => 's',
        'ť' | 'ţ' | 'ț' => 't',
        'ù' | 'ú' | 'û' | 'ü' | 'ū' | 'ů' | 'ű' | 'ų' => 'u',
        'ý' | 'ÿ' => 'y',
        'ź' | 'ż' | 'ž' => 'z',
        other => other,
    }
}

/// A topic name reduced to what the rules compare.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Folded {
    /// Lowercase words of letters and digits, accents removed, a leading
    /// "the" dropped.
    words: Vec<String>,
    /// The words run together.
    joined: String,
    /// The joined form as characters (for the letter-distance rule).
    chars: Vec<char>,
    /// The numbers of the name, in order: "GPT-4" and "GPT-5" are not a typo
    /// of each other, and neither are "World War I" and "World War II"
    /// (a Roman numeral after the first word counts as a number).
    digits: String,
    /// How often each letter occurs, for ruling pairs out cheaply.
    bag: [u8; 37],
}

fn bag_slot(c: char) -> usize {
    match c {
        'a'..='z' => c as usize - 'a' as usize,
        '0'..='9' => 26 + (c as usize - '0' as usize),
        _ => 36,
    }
}

/// A word that reads as a Roman numeral up to thirty-nine ("ii", "xiv").
fn is_roman_numeral(word: &str) -> bool {
    const ONES: &[&str] = &["", "i", "ii", "iii", "iv", "v", "vi", "vii", "viii", "ix"];
    const TENS: &[&str] = &["", "x", "xx", "xxx"];
    !word.is_empty() && TENS.iter().any(|tens| word.strip_prefix(tens).is_some_and(|ones| ONES.contains(&ones)))
}

fn fold(name: &str) -> Folded {
    let lowered: String = name.to_lowercase().chars().map(unaccent).collect();
    let mut words: Vec<String> = lowered
        .split(|c: char| !c.is_alphanumeric())
        .filter(|word| !word.is_empty())
        .map(str::to_string)
        .collect();
    if words.len() > 1 && words[0] == "the" {
        words.remove(0);
    }
    let joined: String = words.concat();
    let chars: Vec<char> = joined.chars().collect();
    let mut digits: String = chars.iter().filter(|c| c.is_ascii_digit()).collect();
    for word in words.iter().skip(1).filter(|word| is_roman_numeral(word)) {
        digits.push('/');
        digits.push_str(word);
    }
    let mut bag = [0u8; 37];
    for c in &chars {
        let slot = &mut bag[bag_slot(*c)];
        *slot = slot.saturating_add(1);
    }
    Folded { words, joined, chars, digits, bag }
}

/// How many letters would have to be added to or taken from one name to get
/// the letters of the other, whatever their order. Never more than twice the
/// edit distance, so a pair far apart here is far apart there.
fn bag_distance(a: &Folded, b: &Folded) -> u32 {
    a.bag
        .iter()
        .zip(b.bag.iter())
        .map(|(x, y)| u32::from(x.abs_diff(*y)))
        .sum()
}

/// Edit distance (insert, delete, replace, or swap two neighbours) between
/// two short strings.
fn edit_distance(a: &[char], b: &[char]) -> usize {
    let (n, m) = (a.len(), b.len());
    if n == 0 || m == 0 {
        return n.max(m);
    }
    let mut before: Vec<usize> = vec![0; m + 1];
    let mut previous: Vec<usize> = (0..=m).collect();
    let mut current: Vec<usize> = vec![0; m + 1];
    for i in 1..=n {
        current[0] = i;
        for j in 1..=m {
            let cost = usize::from(a[i - 1] != b[j - 1]);
            let mut best = (previous[j] + 1).min(current[j - 1] + 1).min(previous[j - 1] + cost);
            if i > 1 && j > 1 && a[i - 1] == b[j - 2] && a[i - 2] == b[j - 1] {
                best = best.min(before[j - 2] + 1);
            }
            current[j] = best;
        }
        std::mem::swap(&mut before, &mut previous);
        std::mem::swap(&mut previous, &mut current);
    }
    previous[m]
}

/// The initials of a name's words, leaving out the ones that an acronym
/// leaves out ("Bank of England" is "BoE" and "BE"; both are accepted).
fn initials(words: &[String], with_filler: bool) -> String {
    words
        .iter()
        .filter(|word| with_filler || !FILLER.contains(&word.as_str()))
        .filter_map(|word| word.chars().next())
        .collect()
}

fn is_acronym_of(short: &Folded, long: &Folded) -> bool {
    if short.words.len() != 1 || long.words.len() < 2 {
        return false;
    }
    let letters = short.joined.chars().count();
    if !(2..=6).contains(&letters) || !short.digits.is_empty() {
        return false;
    }
    short.joined == initials(&long.words, false) || short.joined == initials(&long.words, true)
}

fn is_plural_of(a: &Folded, b: &Folded) -> bool {
    let (short, long) = if a.joined.len() <= b.joined.len() { (a, b) } else { (b, a) };
    if short.chars.len() < 4 {
        return false;
    }
    long.joined.strip_prefix(short.joined.as_str()).is_some_and(|rest| rest == "s" || rest == "es")
}

/// Why two names are probably one topic, or `None`.
fn same_topic(a: &Folded, b: &Folded) -> Option<&'static str> {
    if a.joined.is_empty() || b.joined.is_empty() {
        return None;
    }
    if a.joined == b.joined {
        return Some("spelling");
    }
    // A number that differs is a different thing: a year, a version, a
    // model, an edition.
    if a.digits != b.digits {
        return None;
    }
    if is_plural_of(a, b) {
        return Some("plural");
    }
    if a.words.len() > 1 && a.words.len() == b.words.len() {
        let mut left = a.words.clone();
        let mut right = b.words.clone();
        left.sort();
        right.sort();
        if left == right {
            return Some("word-order");
        }
    }
    if is_acronym_of(a, b) || is_acronym_of(b, a) {
        return Some("acronym");
    }
    // A slip of the keyboard, or one transliteration against another. Only
    // in names long enough that one letter is not most of the name.
    let shorter = a.chars.len().min(b.chars.len());
    let allowed = match shorter {
        0..=5 => return None,
        6..=11 => 1,
        _ => 2,
    };
    if a.chars.len().abs_diff(b.chars.len()) > allowed || bag_distance(a, b) > 2 * allowed as u32 {
        return None;
    }
    (edit_distance(&a.chars, &b.chars) <= allowed).then_some("spelling")
}

/// True when the two kinds cannot be the same thing: both were said to be
/// something specific, and not the same something.
fn kinds_disagree(a: &str, b: &str) -> bool {
    a != "other" && b != "other" && a != b
}

/// The likely duplicates among `topics`, which are given most used first:
/// the more used topic of a pair is the one to keep. A topic is proposed for
/// merging at most once, into the most used topic it resembles. At most
/// `limit` pairs.
pub(crate) fn likely_duplicates(topics: &[TopicSummary], limit: usize) -> Vec<DuplicatePair> {
    let topics = &topics[..topics.len().min(MAX_TOPICS_COMPARED)];
    let folded: Vec<Folded> = topics.iter().map(|topic| fold(&topic.name)).collect();
    let mut pairs: Vec<DuplicatePair> = Vec::new();
    let mut merged: Vec<bool> = vec![false; topics.len()];
    for later in 1..topics.len() {
        if pairs.len() >= limit {
            break;
        }
        for earlier in 0..later {
            // A topic that is itself proposed for merging is not what
            // another one should be merged into.
            if merged[earlier] || kinds_disagree(&topics[earlier].kind, &topics[later].kind) {
                continue;
            }
            if let Some(reason) = same_topic(&folded[earlier], &folded[later]) {
                merged[later] = true;
                pairs.push(DuplicatePair {
                    keep: topics[earlier].name.clone(),
                    merge: topics[later].name.clone(),
                    reason: reason.to_string(),
                });
                break;
            }
        }
    }
    pairs
}

#[cfg(test)]
mod tests {
    use super::*;

    fn topic(name: &str, kind: &str) -> TopicSummary {
        TopicSummary {
            name: name.to_string(),
            kind: kind.to_string(),
            claim_count: 1,
            source_count: 1,
            last_seen: String::new(),
        }
    }

    fn reason(a: &str, b: &str) -> Option<&'static str> {
        same_topic(&fold(a), &fold(b))
    }

    #[test]
    fn spellings_that_differ_only_in_case_accents_spacing_or_punctuation_are_one() {
        for (a, b) in [
            ("U.S.", "US"),
            ("Open AI", "OpenAI"),
            ("Malmö", "Malmo"),
            ("The Riksbank", "Riksbank"),
            ("Jean-Claude Trichet", "Jean Claude Trichet"),
            ("São Paulo", "Sao Paulo"),
            ("e-mail", "Email"),
        ] {
            assert_eq!(reason(a, b), Some("spelling"), "{a} / {b}");
            assert_eq!(reason(b, a), Some("spelling"), "{b} / {a}");
        }
    }

    #[test]
    fn a_letter_or_two_apart_is_a_spelling_only_in_a_long_name() {
        assert_eq!(reason("Riksbanken", "Riksbnaken"), Some("spelling")); // swapped letters
        assert_eq!(reason("Volodymyr Zelensky", "Volodymyr Zelenskyy"), Some("spelling"));
        assert_eq!(reason("Muammar Gaddafi", "Muammar Qaddafi"), Some("spelling"));
        assert_eq!(reason("Mohammed bin Salman", "Mohammad bin Salmon"), Some("spelling"));
        // Short names: one letter is a different word.
        assert_eq!(reason("Iran", "Iraq"), None);
        assert_eq!(reason("China", "Chile"), None);
        assert_eq!(reason("Lund", "Land"), None);
        // Long enough for one slip, not for two.
        assert_eq!(reason("Austria", "Australia"), None);
        assert_eq!(reason("Inflation", "Deflation"), None);
    }

    #[test]
    fn a_number_that_differs_is_a_different_thing() {
        for (a, b) in [
            ("GPT-4", "GPT-5"),
            ("Budget 2025", "Budget 2026"),
            ("World War I", "World War II"),
            ("iPhone 15 Pro", "iPhone 16 Pro"),
            ("Apollo 11", "Apollo 13"),
        ] {
            assert_eq!(reason(a, b), None, "{a} / {b}");
        }
        // The same number written two ways is still the same.
        assert_eq!(reason("GPT 4", "GPT-4"), Some("spelling"));
        assert_eq!(reason("World War II", "World war ii"), Some("spelling"));
        assert_eq!(reason("Henry VIII", "Henry VII"), None);
        // A name that only looks like a numeral is a name.
        assert!(!is_roman_numeral("mix"));
        assert!(!is_roman_numeral("civic"));
        assert!(is_roman_numeral("xiv"));
    }

    #[test]
    fn plurals_word_order_and_acronyms_are_recognised() {
        assert_eq!(reason("Interest rate", "Interest rates"), Some("plural"));
        assert_eq!(reason("Processes", "Process"), Some("plural"));
        assert_eq!(reason("Mar", "Mars"), None, "too short to say");
        assert_eq!(reason("Monetary policy Sweden", "Sweden monetary policy"), Some("word-order"));
        assert_eq!(reason("ECB", "European Central Bank"), Some("acronym"));
        assert_eq!(reason("Bank of England", "BoE"), Some("acronym"));
        assert_eq!(reason("Bank of England", "BE"), Some("acronym"));
        assert_eq!(reason("FN", "Förenta nationerna"), Some("acronym"));
        // Not initials of it.
        assert_eq!(reason("ECB", "European Commission"), None);
        assert_eq!(reason("EU", "Europe"), None);
        // Different things that share words.
        assert_eq!(reason("Bank of England", "Bank of Japan"), None);
        assert_eq!(reason("Machine learning", "Machine translation"), None);
    }

    #[test]
    fn nothing_but_punctuation_is_not_a_name_to_compare() {
        assert_eq!(reason("—", "…"), None);
        assert_eq!(reason("", "Riksbanken"), None);
    }

    #[test]
    fn edit_distance_counts_inserts_deletes_replacements_and_swaps() {
        let d = |a: &str, b: &str| edit_distance(&a.chars().collect::<Vec<_>>(), &b.chars().collect::<Vec<_>>());
        assert_eq!(d("", ""), 0);
        assert_eq!(d("abc", ""), 3);
        assert_eq!(d("abc", "abc"), 0);
        assert_eq!(d("abc", "abd"), 1);
        assert_eq!(d("abc", "abcd"), 1);
        assert_eq!(d("abcd", "abdc"), 1);
        assert_eq!(d("kitten", "sitting"), 3);
        assert_eq!(d("östersjön", "östersjon"), 1);
    }

    #[test]
    fn the_more_used_topic_is_kept_and_each_topic_is_proposed_once() {
        let topics = vec![
            topic("Riksbanken", "organization"),
            topic("European Central Bank", "organization"),
            topic("The Riksbanken", "other"),
            topic("ECB", "organization"),
            topic("riksbanken.", "organization"),
            topic("Inflation", "concept"),
        ];
        let pairs = likely_duplicates(&topics, 10);
        assert_eq!(
            pairs,
            vec![
                DuplicatePair { keep: "Riksbanken".into(), merge: "The Riksbanken".into(), reason: "spelling".into() },
                DuplicatePair { keep: "European Central Bank".into(), merge: "ECB".into(), reason: "acronym".into() },
                DuplicatePair { keep: "Riksbanken".into(), merge: "riksbanken.".into(), reason: "spelling".into() },
            ]
        );
        assert_eq!(likely_duplicates(&topics, 1).len(), 1);
        assert!(likely_duplicates(&topics[..1], 10).is_empty());
        assert!(likely_duplicates(&[], 10).is_empty());
    }

    #[test]
    fn topics_said_to_be_different_kinds_of_thing_are_not_paired() {
        let topics = vec![topic("Jordan", "place"), topic("Jordan.", "person"), topic("jordan", "other")];
        let pairs = likely_duplicates(&topics, 10);
        // The person is not the place; the one of unknown kind may be either
        // and goes with the more used.
        assert_eq!(
            pairs,
            vec![DuplicatePair { keep: "Jordan".into(), merge: "jordan".into(), reason: "spelling".into() }]
        );
    }

    #[test]
    fn a_large_list_is_compared_in_reasonable_time() {
        let topics: Vec<TopicSummary> = (0..MAX_TOPICS_COMPARED + 200)
            .map(|i| topic(&format!("Topic number {} about subject {}", i, i * 7919 % 1013), "concept"))
            .collect();
        let started = std::time::Instant::now();
        let pairs = likely_duplicates(&topics, 50);
        assert!(pairs.len() <= 50);
        assert!(started.elapsed() < std::time::Duration::from_secs(20), "{:?}", started.elapsed());
    }
}
