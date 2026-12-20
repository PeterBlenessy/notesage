//! Topic aliases: "this name is that topic".
//!
//! Two names for one thing ("The Riksbank" and "Riksbanken") become one topic
//! when one of them is merged into the other. A merge is a small JSON file at
//! `<library root>/.notesage/knowledge/aliases/<id>.json`, where `<id>` is the
//! SHA-256 of the merged name's key. Like the digest records it is durable,
//! travels with the library, and is what the database is rebuilt from: the
//! records themselves are never rewritten, so undoing a merge is deleting the
//! file.
//!
//! One file per merged name, named after that name, so two devices that merge
//! the same name write the same file instead of two that disagree.

use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

use super::records::{self, clean_topic_name, topic_key, MAX_TOPIC_NAME_CHARS};
use super::text;
use crate::index::fs_access::FileAccess;

/// The alias format this build writes and understands.
pub(crate) const ALIAS_VERSION: u32 = 1;

/// A chain of merges is followed this far (A into B, B into C, …).
pub(crate) const MAX_ALIAS_HOPS: usize = 16;

/// One merge: `name` is no longer a topic of its own, it is part of `into`.
///
/// When the two are the same name apart from case and spacing, the file is a
/// spelling instead: the topic is shown as `into`.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AliasRecord {
    pub version: u32,
    /// The name that was merged away, as it was spelled.
    pub name: String,
    /// The topic it is part of now, as it is to be shown.
    pub into: String,
    /// RFC 3339, UTC, seconds precision.
    #[serde(default)]
    pub merged_at: String,
}

/// Why an alias file was not loaded.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum AliasError {
    /// Could not be read at all; may be fine a moment later.
    Unreadable(String),
    /// Read in full, and not an alias this build accepts.
    Malformed(String),
    /// Written by a newer build.
    UnknownVersion(u64),
}

impl std::fmt::Display for AliasError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            AliasError::Unreadable(e) => write!(f, "unreadable: {}", e),
            AliasError::Malformed(e) => write!(f, "malformed: {}", e),
            AliasError::UnknownVersion(v) => write!(f, "unknown alias version {}", v),
        }
    }
}

/// `<root>/.notesage/knowledge/aliases`.
pub(crate) fn aliases_dir(root: &Path) -> PathBuf {
    root.join(".notesage").join("knowledge").join("aliases")
}

/// The file name (without `.json`) of the alias for the topic with `key`.
pub(crate) fn alias_id(key: &str) -> String {
    text::hash_bytes(key.as_bytes())
}

/// `<root>/.notesage/knowledge/aliases/<id>.json` for the topic with `key`.
pub(crate) fn alias_path(root: &Path, key: &str) -> PathBuf {
    aliases_dir(root).join(format!("{}.json", alias_id(key)))
}

/// True for a name a topic can have: 1 to [`MAX_TOPIC_NAME_CHARS`] characters
/// once cleaned.
pub(crate) fn is_topic_name(name: &str) -> bool {
    let chars = clean_topic_name(name).chars().count();
    (1..=MAX_TOPIC_NAME_CHARS).contains(&chars)
}

/// Parse an alias from its JSON text. `expected_id` is the id the file is
/// named after: an alias that is about another name is rejected.
pub(crate) fn parse_alias(json: &str, expected_id: &str) -> Result<AliasRecord, AliasError> {
    let value: serde_json::Value =
        serde_json::from_str(json).map_err(|e| AliasError::Malformed(e.to_string()))?;
    let version = value
        .get("version")
        .and_then(|v| v.as_u64())
        .ok_or_else(|| AliasError::Malformed("no version".to_string()))?;
    if version > u64::from(ALIAS_VERSION) {
        return Err(AliasError::UnknownVersion(version));
    }
    let mut alias: AliasRecord =
        serde_json::from_value(value).map_err(|e| AliasError::Malformed(e.to_string()))?;
    alias.name = clean_topic_name(&alias.name);
    alias.into = clean_topic_name(&alias.into);
    if !is_topic_name(&alias.name) || !is_topic_name(&alias.into) {
        return Err(AliasError::Malformed("a topic name is empty or too long".to_string()));
    }
    let key = topic_key(&alias.name);
    if alias_id(&key) != expected_id {
        return Err(AliasError::Malformed(format!("{:?} does not match the file name", alias.name)));
    }
    Ok(alias)
}

/// Read and parse the alias file at `path`.
pub(crate) fn read_alias(path: &Path, fs: &dyn FileAccess) -> Result<AliasRecord, AliasError> {
    let expected_id = path
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let json = fs.read(path).map_err(|e| match e.kind() {
        std::io::ErrorKind::InvalidData => AliasError::Malformed(e.to_string()),
        _ => AliasError::Unreadable(e.to_string()),
    })?;
    parse_alias(&json, &expected_id)
}

/// Write `alias` under `root`, atomically, and return the file's path.
pub(crate) fn write_alias(root: &Path, alias: &AliasRecord) -> Result<PathBuf, String> {
    if !is_topic_name(&alias.name) || !is_topic_name(&alias.into) {
        return Err("A topic name is empty or too long".to_string());
    }
    let key = topic_key(&alias.name);
    let mut json = serde_json::to_string_pretty(alias)
        .map_err(|e| format!("Failed to serialize topic alias: {}", e))?;
    json.push('\n');
    records::write_json_atomic(&aliases_dir(root), &format!("{}.json", alias_id(&key)), &json)
}

/// Delete the alias for the topic with `key` under `root`, and the
/// placeholder an older macOS leaves for an evicted one. Returns whether
/// anything was removed.
pub(crate) fn delete_alias(root: &Path, key: &str) -> Result<bool, String> {
    let path = alias_path(root, key);
    let stub = aliases_dir(root).join(format!(".{}.json.icloud", alias_id(key)));
    let stub_removed = std::fs::remove_file(stub).is_ok();
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(stub_removed),
        Err(e) => Err(format!("Failed to delete {}: {}", path.display(), e)),
    }
}

/// An alias file as a listing found it. Nothing has been read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ListedAlias {
    pub id: String,
    pub root: String,
    pub file: PathBuf,
    /// The file's modification time (ns); meaningless when `dataless`.
    pub mtime_ns: i64,
    /// In the library, but its content is not on this Mac. Not to be read.
    pub dataless: bool,
}

/// What [`list`] found.
#[derive(Debug, Default)]
pub(crate) struct AliasListing {
    /// One entry per alias id; the first root that has it wins.
    pub files: Vec<ListedAlias>,
    /// Roots whose alias folder exists but could not be listed: nothing is
    /// concluded about their aliases.
    pub unlisted_roots: HashSet<String>,
}

/// List the alias files under `roots`. Metadata only: never reads a file and
/// never triggers a download.
pub(crate) fn list(roots: &[PathBuf], fs: &dyn FileAccess) -> AliasListing {
    let mut listing = AliasListing::default();
    let mut seen: HashSet<String> = HashSet::new();
    for root in roots {
        let root_str = root.to_string_lossy().to_string();
        let dir = aliases_dir(root);
        let entries = match std::fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => {
                log::warn!(target: "notesage::knowledge", "Cannot list {}: {}", dir.display(), e);
                listing.unlisted_roots.insert(root_str);
                continue;
            }
        };
        let mut names: Vec<String> = entries
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().to_string())
            .collect();
        names.sort();

        for name in &names {
            let Some(id) = name.strip_suffix(".json") else { continue };
            if name.starts_with('.') || !records::is_valid_id(id) || seen.contains(id) {
                continue;
            }
            let file = dir.join(name);
            let Ok(stat) = fs.stat(&file) else { continue };
            seen.insert(id.to_string());
            listing.files.push(ListedAlias {
                id: id.to_string(),
                root: root_str.clone(),
                file,
                mtime_ns: stat.mtime_ns,
                dataless: stat.dataless,
            });
        }
        // The placeholder of an evicted alias on an older macOS.
        for name in &names {
            let Some(id) = name.strip_prefix('.').and_then(|rest| rest.strip_suffix(".json.icloud")) else {
                continue;
            };
            if records::is_valid_id(id) && seen.insert(id.to_string()) {
                listing.files.push(ListedAlias {
                    id: id.to_string(),
                    root: root_str.clone(),
                    file: dir.join(format!("{}.json", id)),
                    mtime_ns: 0,
                    dataless: true,
                });
            }
        }
    }
    listing
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::index::fs_access::RealFs;

    fn alias(name: &str, into: &str) -> AliasRecord {
        AliasRecord {
            version: ALIAS_VERSION,
            name: name.to_string(),
            into: into.to_string(),
            merged_at: "2026-12-19T10:00:00Z".to_string(),
        }
    }

    #[test]
    fn an_alias_round_trips_through_its_file_named_after_the_merged_name() {
        let dir = tempfile::tempdir().unwrap();
        let written = write_alias(dir.path(), &alias("The Riksbank", "Riksbanken")).unwrap();
        assert_eq!(written, alias_path(dir.path(), "the riksbank"));
        assert!(written.starts_with(dir.path().join(".notesage/knowledge/aliases")));
        assert_eq!(read_alias(&written, &RealFs).unwrap(), alias("The Riksbank", "Riksbanken"));

        // camelCase keys, pretty-printed, and no temporary file left behind.
        let json = std::fs::read_to_string(&written).unwrap();
        assert!(json.contains("\"mergedAt\": \"2026-12-19T10:00:00Z\""), "{json}");
        let names: Vec<String> = std::fs::read_dir(aliases_dir(dir.path()))
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(names.len(), 1, "{names:?}");
    }

    #[test]
    fn the_file_name_does_not_depend_on_case_or_spacing() {
        assert_eq!(alias_id(&topic_key("The  Riksbank")), alias_id(&topic_key("the riksbank")));
        assert_ne!(alias_id(&topic_key("Riksbank")), alias_id(&topic_key("the riksbank")));
        assert!(records::is_valid_id(&alias_id("östersjön")));
    }

    #[test]
    fn an_alias_that_cannot_mean_anything_is_not_written() {
        let dir = tempfile::tempdir().unwrap();
        assert!(write_alias(dir.path(), &alias("", "Riksbanken")).is_err());
        assert!(write_alias(dir.path(), &alias("Riksbanken", "   ")).is_err());
        assert!(write_alias(dir.path(), &alias("Riksbanken", &"x".repeat(MAX_TOPIC_NAME_CHARS + 1))).is_err());
        assert!(!aliases_dir(dir.path()).exists());
    }

    #[test]
    fn a_file_that_is_not_the_alias_its_name_says_is_rejected() {
        let id = alias_id("the riksbank");
        let good = serde_json::to_string(&alias("The Riksbank", "Riksbanken")).unwrap();
        assert!(parse_alias(&good, &id).is_ok());

        // About another name than the file is named after.
        let other = serde_json::to_string(&alias("ECB", "Riksbanken")).unwrap();
        assert!(matches!(parse_alias(&other, &id), Err(AliasError::Malformed(_))));
        // The same name in another spelling is a spelling, and is kept.
        let own = r#"{"version":1,"name":"the riksbank","into":"The  Riksbank"}"#;
        assert_eq!(parse_alias(own, &id).map(|a| a.into), Ok("The Riksbank".to_string()));
        // Not JSON, no version, a newer version.
        assert!(matches!(parse_alias("{", &id), Err(AliasError::Malformed(_))));
        assert!(matches!(parse_alias(r#"{"name":"a","into":"b"}"#, &id), Err(AliasError::Malformed(_))));
        assert_eq!(
            parse_alias(r#"{"version":2,"name":"The Riksbank","into":"x","extra":[]}"#, &id),
            Err(AliasError::UnknownVersion(2))
        );
    }

    #[test]
    fn names_are_cleaned_when_an_alias_is_read() {
        let id = alias_id("the riksbank");
        let json = r#"{"version":1,"name":"  The   Riksbank ","into":" Riksbanken  "}"#;
        let parsed = parse_alias(json, &id).unwrap();
        assert_eq!(parsed.name, "The Riksbank");
        assert_eq!(parsed.into, "Riksbanken");
        assert_eq!(parsed.merged_at, "");
    }

    #[test]
    fn deleting_reports_whether_there_was_an_alias() {
        let dir = tempfile::tempdir().unwrap();
        write_alias(dir.path(), &alias("The Riksbank", "Riksbanken")).unwrap();
        assert_eq!(delete_alias(dir.path(), "the riksbank"), Ok(true));
        assert_eq!(delete_alias(dir.path(), "the riksbank"), Ok(false));
        // The placeholder of an evicted alias counts.
        std::fs::write(
            aliases_dir(dir.path()).join(format!(".{}.json.icloud", alias_id("ecb"))),
            "",
        )
        .unwrap();
        assert_eq!(delete_alias(dir.path(), "ecb"), Ok(true));
    }

    #[test]
    fn listing_covers_every_root_once_per_alias_and_reads_nothing() {
        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();
        write_alias(first.path(), &alias("The Riksbank", "Riksbanken")).unwrap();
        write_alias(second.path(), &alias("The Riksbank", "Sveriges Riksbank")).unwrap();
        write_alias(second.path(), &alias("ECB", "European Central Bank")).unwrap();
        // Things that are not aliases.
        std::fs::write(aliases_dir(first.path()).join("notes.json"), "{}").unwrap();
        std::fs::write(aliases_dir(first.path()).join(format!(".{}.1-2.tmp", alias_id("x"))), "{").unwrap();
        // An evicted one, as an older macOS shows it.
        std::fs::write(
            aliases_dir(second.path()).join(format!(".{}.json.icloud", alias_id("fed"))),
            "",
        )
        .unwrap();

        let roots = [first.path().to_path_buf(), second.path().to_path_buf(), PathBuf::from("/no/such/root")];
        let listing = list(&roots, &RealFs);
        assert!(listing.unlisted_roots.is_empty());
        let mut found: Vec<(String, String, bool)> = listing
            .files
            .iter()
            .map(|f| (f.id.clone(), f.root.clone(), f.dataless))
            .collect();
        found.sort();
        let mut expected = vec![
            (alias_id("the riksbank"), first.path().to_string_lossy().to_string(), false),
            (alias_id("ecb"), second.path().to_string_lossy().to_string(), false),
            (alias_id("fed"), second.path().to_string_lossy().to_string(), true),
        ];
        expected.sort();
        assert_eq!(found, expected);
    }
}
