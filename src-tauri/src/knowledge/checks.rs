//! Topic checks: where the sources of one topic disagree.
//!
//! A check is one model call over the claims of one topic, asked for by the
//! user. Its result is kept so it does not have to be paid for again: one
//! JSON file per topic at `<library root>/.notesage/knowledge/checks/<id>.json`
//! (`<id>` is the SHA-256 of the topic's key), durable and synced like the
//! records.
//!
//! A check names claims by what they are (their source, where their quote
//! starts, their text), never by position: the topic's claims change as
//! documents are read, and a stored pair must keep pointing at the two
//! statements it was about, or at nothing. The `fingerprint` says which set
//! of claims was looked at, so the page can say "checked before these were
//! added".

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

use super::records::{self, clamp_label, topic_key, MAX_CLAIM_TEXT_CHARS, MAX_LABEL_CHARS};
use super::{aliases, text};
use crate::index::fs_access::FileAccess;

/// The check format this build writes and understands.
pub(crate) const CHECK_VERSION: u32 = 1;
/// At most this many disagreements are kept per topic.
pub(crate) const MAX_CONTRADICTIONS: usize = 20;
/// The explanation of a disagreement is cut to this many characters.
pub(crate) const MAX_WHY_CHARS: usize = 400;

/// A claim as a check refers to it.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CheckedClaim {
    /// The id of the source the claim is from.
    pub source: String,
    /// Where its quote starts in that source's text.
    #[serde(default)]
    pub start: u64,
    #[serde(default)]
    pub text: String,
}

/// Two claims that cannot both be true as stated, and why.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Contradiction {
    pub a: CheckedClaim,
    pub b: CheckedClaim,
    #[serde(default)]
    pub why: String,
}

/// The stored result of checking one topic.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CheckRecord {
    pub version: u32,
    /// The topic's name when it was checked.
    pub topic: String,
    /// RFC 3339, UTC, seconds precision.
    #[serde(default)]
    pub checked_at: String,
    #[serde(default)]
    pub model: String,
    /// How many claims the topic had.
    #[serde(default)]
    pub claims: u32,
    /// [`fingerprint`] of those claims.
    #[serde(default)]
    pub fingerprint: String,
    #[serde(default)]
    pub contradictions: Vec<Contradiction>,
}

/// `<root>/.notesage/knowledge/checks`.
pub(crate) fn checks_dir(root: &Path) -> PathBuf {
    root.join(".notesage").join("knowledge").join("checks")
}

/// `<root>/.notesage/knowledge/checks/<id>.json` for the topic with `key`.
pub(crate) fn check_path(root: &Path, key: &str) -> PathBuf {
    checks_dir(root).join(format!("{}.json", aliases::alias_id(key)))
}

/// What identifies a set of claims: lowercase hex SHA-256 over one line per
/// claim (`source:start:text`), sorted, so the order claims are listed in
/// does not matter and any claim added, removed or reworded does.
pub(crate) fn fingerprint<'a>(claims: impl IntoIterator<Item = (&'a str, u64, &'a str)>) -> String {
    let mut lines: Vec<String> = claims
        .into_iter()
        .map(|(source, start, text)| format!("{}:{}:{}", source, start, text))
        .collect();
    lines.sort();
    text::hash_bytes(lines.join("\n").as_bytes())
}

/// `record` held to the limits of a check: a record that arrived from
/// another device is not trusted to meet them.
fn clamped(mut record: CheckRecord) -> CheckRecord {
    record.model = clamp_label(&record.model, MAX_LABEL_CHARS);
    record.contradictions.retain(|pair| {
        let fits = |claim: &CheckedClaim| {
            records::is_valid_id(&claim.source) && (1..=MAX_CLAIM_TEXT_CHARS).contains(&claim.text.chars().count())
        };
        fits(&pair.a) && fits(&pair.b) && pair.a != pair.b
    });
    record.contradictions.truncate(MAX_CONTRADICTIONS);
    for pair in &mut record.contradictions {
        pair.why = clamp_label(&pair.why, MAX_WHY_CHARS);
    }
    record
}

/// Parse a check from its JSON text; `None` for anything that is not a check
/// this build understands, or that is about another topic than `key`.
fn parse_check(json: &str, key: &str) -> Option<CheckRecord> {
    let value: serde_json::Value = serde_json::from_str(json).ok()?;
    let version = value.get("version")?.as_u64()?;
    if version > u64::from(CHECK_VERSION) {
        return None;
    }
    let record: CheckRecord = serde_json::from_value(value).ok()?;
    (topic_key(&record.topic) == key).then(|| clamped(record))
}

/// The stored check of the topic with `key`: the first root that has one
/// this build can read. A check that is not downloaded is not read (that
/// would download it) and is, for now, no check.
pub(crate) fn read_check(roots: &[PathBuf], key: &str, fs: &dyn FileAccess) -> Option<CheckRecord> {
    roots.iter().find_map(|root| {
        let file = check_path(root, key);
        let stat = fs.stat(&file).ok()?;
        if stat.dataless {
            return None;
        }
        parse_check(&fs.read(&file).ok()?, key)
    })
}

/// Write `record` under `root`, atomically, and return the file's path.
pub(crate) fn write_check(root: &Path, record: &CheckRecord) -> Result<PathBuf, String> {
    let key = topic_key(&record.topic);
    if key.is_empty() {
        return Err("A check needs a topic".to_string());
    }
    let mut json = serde_json::to_string_pretty(&clamped(record.clone()))
        .map_err(|e| format!("Failed to serialize topic check: {}", e))?;
    json.push('\n');
    records::write_json_atomic(&checks_dir(root), &format!("{}.json", aliases::alias_id(&key)), &json)
}

/// Delete the check of the topic with `key` under `root`. Returns whether a
/// file was removed.
pub(crate) fn delete_check(root: &Path, key: &str) -> Result<bool, String> {
    let path = check_path(root, key);
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(format!("Failed to delete {}: {}", path.display(), e)),
    }
}

/// Every stored check under `roots` that can be read now, one per topic (the
/// first root wins), in file-name order.
pub(crate) fn list_checks(roots: &[PathBuf], fs: &dyn FileAccess) -> Vec<CheckRecord> {
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut checks = Vec::new();
    for root in roots {
        let dir = checks_dir(root);
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        let mut names: Vec<String> = entries
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().to_string())
            .collect();
        names.sort();
        for name in names {
            let Some(id) = name.strip_suffix(".json") else { continue };
            if name.starts_with('.') || !records::is_valid_id(id) || seen.contains(id) {
                continue;
            }
            let file = dir.join(&name);
            let Ok(stat) = fs.stat(&file) else { continue };
            if stat.dataless {
                continue;
            }
            let Ok(json) = fs.read(&file) else { continue };
            // The file is named after its topic's key; one that is not is
            // not a check.
            let Some(record) = serde_json::from_str::<serde_json::Value>(&json)
                .ok()
                .and_then(|value| value.get("topic").and_then(|t| t.as_str()).map(topic_key))
                .filter(|key| aliases::alias_id(key) == id)
                .and_then(|key| parse_check(&json, &key))
            else {
                continue;
            };
            seen.insert(id.to_string());
            checks.push(record);
        }
    }
    checks
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::index::fs_access::RealFs;

    fn id_of(seed: u8) -> String {
        format!("{:02x}", seed).repeat(32)
    }

    fn claim(seed: u8, start: u64, text: &str) -> CheckedClaim {
        CheckedClaim { source: id_of(seed), start, text: text.to_string() }
    }

    fn check(topic: &str) -> CheckRecord {
        CheckRecord {
            version: CHECK_VERSION,
            topic: topic.to_string(),
            checked_at: "2026-12-19T10:00:00Z".to_string(),
            model: "Claude / sonnet".to_string(),
            claims: 2,
            fingerprint: "f".repeat(64),
            contradictions: vec![Contradiction {
                a: claim(1, 10, "The rate was raised."),
                b: claim(2, 40, "The rate was left unchanged."),
                why: "One says raised, the other unchanged, for the same meeting.".to_string(),
            }],
        }
    }

    #[test]
    fn a_check_round_trips_through_the_file_named_after_its_topic() {
        let dir = tempfile::tempdir().unwrap();
        let roots = [dir.path().to_path_buf()];
        let file = write_check(dir.path(), &check("Riksbanken")).unwrap();
        assert_eq!(file, check_path(dir.path(), "riksbanken"));
        assert!(file.starts_with(dir.path().join(".notesage/knowledge/checks")));
        assert_eq!(read_check(&roots, "riksbanken", &RealFs), Some(check("Riksbanken")));
        assert_eq!(read_check(&roots, "ecb", &RealFs), None);

        let json = std::fs::read_to_string(&file).unwrap();
        assert!(json.contains("\"checkedAt\""), "{json}");
        assert_eq!(delete_check(dir.path(), "riksbanken"), Ok(true));
        assert_eq!(delete_check(dir.path(), "riksbanken"), Ok(false));
        assert_eq!(read_check(&roots, "riksbanken", &RealFs), None);
    }

    #[test]
    fn the_fingerprint_ignores_order_and_notices_any_change() {
        let a = id_of(1);
        let b = id_of(2);
        let one = fingerprint([(a.as_str(), 10, "x"), (b.as_str(), 20, "y")]);
        let other_order = fingerprint([(b.as_str(), 20, "y"), (a.as_str(), 10, "x")]);
        assert_eq!(one, other_order);
        assert!(records::is_valid_id(&one));
        assert_ne!(one, fingerprint([(a.as_str(), 10, "x")]));
        assert_ne!(one, fingerprint([(a.as_str(), 10, "x"), (b.as_str(), 21, "y")]));
        assert_ne!(one, fingerprint([(a.as_str(), 10, "x"), (b.as_str(), 20, "Y")]));
        assert_eq!(fingerprint([]), fingerprint(Vec::new()));
    }

    #[test]
    fn a_check_is_held_to_its_limits_when_written_and_when_read() {
        let dir = tempfile::tempdir().unwrap();
        let roots = [dir.path().to_path_buf()];
        let mut big = check("Riksbanken");
        big.model = "m".repeat(MAX_LABEL_CHARS + 50);
        big.contradictions = (0..MAX_CONTRADICTIONS as u64 + 5)
            .map(|n| Contradiction {
                a: claim(1, n, "a"),
                b: claim(2, n, "b"),
                why: "w".repeat(MAX_WHY_CHARS + 100),
            })
            .collect();
        // Pairs that are not pairs of claims.
        big.contradictions.insert(0, Contradiction { a: claim(1, 0, "a"), b: claim(1, 0, "a"), why: String::new() });
        big.contradictions.insert(
            0,
            Contradiction {
                a: CheckedClaim { source: "../../etc".to_string(), start: 0, text: "a".to_string() },
                b: claim(2, 0, "b"),
                why: String::new(),
            },
        );
        big.contradictions.insert(0, Contradiction { a: claim(1, 0, ""), b: claim(2, 0, "b"), why: String::new() });
        write_check(dir.path(), &big).unwrap();

        let read = read_check(&roots, "riksbanken", &RealFs).unwrap();
        assert_eq!(read.contradictions.len(), MAX_CONTRADICTIONS);
        assert_eq!(read.model.chars().count(), MAX_LABEL_CHARS);
        assert!(read.contradictions.iter().all(|pair| pair.why.chars().count() == MAX_WHY_CHARS));
        assert!(read.contradictions.iter().all(|pair| records::is_valid_id(&pair.a.source)));

        // The same holds for a file that was not written by this build.
        let mut raw = serde_json::to_value(&big).unwrap();
        raw["model"] = serde_json::Value::String("x".repeat(1000));
        std::fs::write(check_path(dir.path(), "riksbanken"), raw.to_string()).unwrap();
        assert_eq!(read_check(&roots, "riksbanken", &RealFs).unwrap().model.chars().count(), MAX_LABEL_CHARS);
    }

    #[test]
    fn a_file_that_is_not_this_topics_check_is_no_check() {
        let dir = tempfile::tempdir().unwrap();
        let roots = [dir.path().to_path_buf()];
        std::fs::create_dir_all(checks_dir(dir.path())).unwrap();
        let file = check_path(dir.path(), "riksbanken");

        for content in [
            "{",
            r#"{"topic":"Riksbanken"}"#,
            r#"{"version":2,"topic":"Riksbanken"}"#,
            r#"{"version":1,"topic":"ECB"}"#,
        ] {
            std::fs::write(&file, content).unwrap();
            assert_eq!(read_check(&roots, "riksbanken", &RealFs), None, "{content}");
            assert!(list_checks(&roots, &RealFs).is_empty(), "{content}");
        }
        assert!(write_check(dir.path(), &check("   ")).is_err());
    }

    #[test]
    fn listing_returns_each_topics_check_once_across_roots() {
        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();
        write_check(first.path(), &check("Riksbanken")).unwrap();
        let mut other = check("Riksbanken");
        other.model = "from the second root".to_string();
        write_check(second.path(), &other).unwrap();
        write_check(second.path(), &check("ECB")).unwrap();
        std::fs::write(checks_dir(first.path()).join("notes.json"), "{}").unwrap();

        let roots = [first.path().to_path_buf(), second.path().to_path_buf(), PathBuf::from("/no/such/root")];
        let mut found: Vec<(String, String)> = list_checks(&roots, &RealFs)
            .into_iter()
            .map(|c| (c.topic, c.model))
            .collect();
        found.sort();
        assert_eq!(
            found,
            vec![
                ("ECB".to_string(), "Claude / sonnet".to_string()),
                ("Riksbanken".to_string(), "Claude / sonnet".to_string()),
            ]
        );
        assert_eq!(read_check(&roots, "riksbanken", &RealFs).unwrap().model, "Claude / sonnet");
    }
}
