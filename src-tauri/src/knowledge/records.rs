//! Digest records: the durable truth of the knowledge feature.
//!
//! One JSON file per digested source, at
//! `<library root>/.notesage/knowledge/sources/<id>.json`. The library is
//! synced by iCloud, so the records travel between the user's devices; the
//! SQLite database (`db.rs`) is derived from them on each device and can be
//! deleted at any time.
//!
//! A record is never modified in place: it is written to a temporary file in
//! the same directory and renamed over the target, so a reader (this app, or
//! iCloud's uploader) never sees half a record.

use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::io::Write;
use std::path::{Component, Path, PathBuf};

use super::{text, verify};
use crate::index::fs_access::FileAccess;

/// The record format this build writes and understands. A record with a
/// higher version was written by a newer build: it is left alone.
pub(crate) const RECORD_VERSION: u32 = 1;

/// A digest's summary is cut to this many characters.
pub(crate) const MAX_SUMMARY_CHARS: usize = 1200;
/// At most this many topics are kept from a digest's own list.
pub(crate) const MAX_TOPICS: usize = 12;
/// At most this many claims are kept per digest.
pub(crate) const MAX_CLAIMS: usize = 40;
/// A topic name longer than this is dropped.
pub(crate) const MAX_TOPIC_NAME_CHARS: usize = 80;
/// A claim whose text is longer than this is dropped.
pub(crate) const MAX_CLAIM_TEXT_CHARS: usize = 400;
/// At most this many topics are kept per claim.
pub(crate) const MAX_CLAIM_TOPICS: usize = 6;
/// The model label and a skip reason are cut to this many characters.
pub(crate) const MAX_LABEL_CHARS: usize = 200;
/// A source's title is cut to this many characters.
pub(crate) const MAX_TITLE_CHARS: usize = 300;
/// A claim whose stored quote is longer than this is dropped. Verification
/// limits a quote to [`verify::MAX_QUOTE_CHARS`] after normalisation; what is
/// stored is the passage as the source has it, which can be longer (runs of
/// whitespace count once when comparing), but not without bound.
pub(crate) const MAX_STORED_QUOTE_CHARS: usize = 4 * verify::MAX_QUOTE_CHARS;

/// The kinds a topic can have. Anything else is stored as `other`.
pub(crate) const TOPIC_KINDS: &[&str] =
    &["person", "organization", "place", "concept", "event", "work", "other"];

/// A topic as a source lists it.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TopicEntry {
    pub name: String,
    #[serde(default = "default_topic_kind")]
    pub kind: String,
}

fn default_topic_kind() -> String {
    "other".to_string()
}

/// One verified claim.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ClaimRecord {
    pub text: String,
    /// The passage of the source that supports the claim, exactly as it
    /// appears in the text the source was digested from.
    pub quote: String,
    /// Character offset (Unicode scalar index, not bytes and not UTF-16
    /// units) of `quote` in that text.
    #[serde(default)]
    pub start: u64,
    #[serde(default)]
    pub topics: Vec<String>,
    /// The page the quote is on (1-based), for a source that has pages: a
    /// PDF. Absent for everything else, and on a record written before pages
    /// were noted. A build that does not know the field ignores it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page: Option<u32>,
}

/// The record of one digested source.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceRecord {
    pub version: u32,
    /// Lowercase hex SHA-256 of the source file's content.
    pub id: String,
    /// Relative to the library root (forward slashes) when the source is
    /// inside it, else absolute.
    pub path: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub url: Option<String>,
    /// `html`, `markdown` or `text`.
    #[serde(default)]
    pub kind: String,
    /// RFC 3339, UTC, seconds precision (`2026-12-16T10:00:00Z`).
    #[serde(default)]
    pub digested_at: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub topics: Vec<TopicEntry>,
    #[serde(default)]
    pub claims: Vec<ClaimRecord>,
    /// How many submitted claims verification rejected.
    #[serde(default)]
    pub dropped: u32,
    /// Set on a record that only says "do not offer this source again", with
    /// the reason. Such a record has no summary, topics or claims and is not
    /// part of what the knowledge queries return. Absent on a digest.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skipped: Option<String>,
    /// The text was not the file's own: it was recognised in pictures of a
    /// scanned PDF's pages. Quotes are word for word what was recognised,
    /// which can differ from the page by a misread letter. Absent when not.
    #[serde(default, skip_serializing_if = "is_false")]
    pub recognized: bool,
}

fn is_false(value: &bool) -> bool {
    !*value
}

/// Why a record file was not loaded.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum RecordError {
    /// Could not be read at all.
    Unreadable(String),
    /// Not a record: invalid JSON, a missing field, or an id that does not
    /// match the file's name.
    Malformed(String),
    /// Written by a newer build.
    UnknownVersion(u64),
}

impl std::fmt::Display for RecordError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            RecordError::Unreadable(e) => write!(f, "unreadable: {}", e),
            RecordError::Malformed(e) => write!(f, "malformed: {}", e),
            RecordError::UnknownVersion(v) => write!(f, "unknown record version {}", v),
        }
    }
}

/// True for a source id: 64 lowercase hex digits. Ids become file names, so
/// everything that takes one from outside checks it with this first.
pub(crate) fn is_valid_id(id: &str) -> bool {
    id.len() == 64 && id.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// `<root>/.notesage/knowledge/sources`.
pub(crate) fn records_dir(root: &Path) -> PathBuf {
    root.join(".notesage").join("knowledge").join("sources")
}

/// `<root>/.notesage/knowledge/sources/<id>.json`.
pub(crate) fn record_path(root: &Path, id: &str) -> PathBuf {
    records_dir(root).join(format!("{}.json", id))
}

/// Parse a record from its JSON text. `expected_id` is the id the file is
/// named after; a record that claims another one is rejected.
pub(crate) fn parse_record(json: &str, expected_id: &str) -> Result<SourceRecord, RecordError> {
    let value: serde_json::Value =
        serde_json::from_str(json).map_err(|e| RecordError::Malformed(e.to_string()))?;
    // The version is looked at before the shape: a newer record may not
    // deserialize as this build's struct at all.
    let version = value
        .get("version")
        .and_then(|v| v.as_u64())
        .ok_or_else(|| RecordError::Malformed("no version".to_string()))?;
    if version > u64::from(RECORD_VERSION) {
        return Err(RecordError::UnknownVersion(version));
    }
    let record: SourceRecord =
        serde_json::from_value(value).map_err(|e| RecordError::Malformed(e.to_string()))?;
    if record.id != expected_id {
        return Err(RecordError::Malformed(format!(
            "id {} does not match the file name",
            record.id
        )));
    }
    Ok(record)
}

/// Read and parse the record file at `path`.
///
/// A read that fails is [`RecordError::Unreadable`]: the file may be fine a
/// moment later (iCloud still writing it, a volume that is busy). Content that
/// was read in full and is not a record is [`RecordError::Malformed`]; that
/// includes bytes that are not UTF-8.
pub(crate) fn read_record_with(path: &Path, fs: &dyn FileAccess) -> Result<SourceRecord, RecordError> {
    let expected_id = path
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let json = fs.read(path).map_err(|e| match e.kind() {
        std::io::ErrorKind::InvalidData => RecordError::Malformed(e.to_string()),
        _ => RecordError::Unreadable(e.to_string()),
    })?;
    parse_record(&json, &expected_id)
}

/// [`read_record_with`] on the real filesystem.
#[cfg(test)]
pub(crate) fn read_record(path: &Path) -> Result<SourceRecord, RecordError> {
    read_record_with(path, &crate::index::fs_access::RealFs)
}

/// Where the placeholder of an evicted record is on macOS versions that swap
/// the file for one (`.<id>.json.icloud`).
pub(crate) fn stub_path(root: &Path, id: &str) -> PathBuf {
    records_dir(root).join(format!(".{}.json.icloud", id))
}

/// What is at a record's place on disk right now.
#[derive(Debug)]
pub(crate) enum Target {
    /// No record file and no placeholder for one.
    Absent,
    /// A record that iCloud has not downloaded to this Mac (a dataless file
    /// or a placeholder). It is not read: that would download it.
    NotDownloaded,
    /// Present, but it could not be read just now.
    Unreadable(String),
    /// Present and read, but not a record.
    Malformed(String),
    /// Written by a newer build.
    Newer(u64),
    /// A record this build understands, with its file's modification time
    /// (ns) from before it was read.
    Record { record: SourceRecord, mtime_ns: i64 },
}

/// Look at the record for `id` under `root` as it is on disk now. Never
/// triggers a download.
pub(crate) fn inspect(root: &Path, id: &str, fs: &dyn FileAccess) -> Target {
    if !is_valid_id(id) {
        return Target::Absent;
    }
    let file = record_path(root, id);
    let stat = match fs.stat(&file) {
        Ok(stat) => stat,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return if stub_path(root, id).exists() { Target::NotDownloaded } else { Target::Absent };
        }
        Err(e) => return Target::Unreadable(e.to_string()),
    };
    if stat.dataless {
        return Target::NotDownloaded;
    }
    match read_record_with(&file, fs) {
        Ok(record) => Target::Record { record, mtime_ns: stat.mtime_ns },
        Err(RecordError::Unreadable(e)) => Target::Unreadable(e),
        Err(RecordError::Malformed(e)) => Target::Malformed(e),
        Err(RecordError::UnknownVersion(version)) => Target::Newer(version),
    }
}

/// Write `json` to `dir/file_name`, atomically, and return the file's path.
///
/// The text is written to a temporary file beside the target and renamed over
/// it. The temporary name starts with a dot and does not end in `.json`, so a
/// listing of the directory never takes it for a record. Every durable file
/// of the knowledge feature (records, aliases, checks) is written this way.
pub(crate) fn write_json_atomic(dir: &Path, file_name: &str, json: &str) -> Result<PathBuf, String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("Failed to create {}: {}", dir.display(), e))?;
    let target = dir.join(file_name);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    let stem = file_name.strip_suffix(".json").unwrap_or(file_name);
    let temp = dir.join(format!(".{}.{}-{}.tmp", stem, std::process::id(), nanos));

    let written = (|| -> std::io::Result<()> {
        let mut file = std::fs::File::create(&temp)?;
        file.write_all(json.as_bytes())?;
        file.sync_all()?;
        std::fs::rename(&temp, &target)
    })();
    if let Err(e) = written {
        let _ = std::fs::remove_file(&temp);
        return Err(format!("Failed to write {}: {}", target.display(), e));
    }
    Ok(target)
}

/// Write `record` under `root`, atomically ([`write_json_atomic`]), and
/// return the file's path.
pub(crate) fn write_record(root: &Path, record: &SourceRecord) -> Result<PathBuf, String> {
    if !is_valid_id(&record.id) {
        return Err(format!("Invalid knowledge source id: {}", record.id));
    }
    let mut json = serde_json::to_string_pretty(record)
        .map_err(|e| format!("Failed to serialize knowledge record: {}", e))?;
    json.push('\n');
    write_json_atomic(&records_dir(root), &format!("{}.json", record.id), &json)
}

/// Delete the record for `id` under `root`. Returns whether a file was
/// removed; a record that is not there is not an error.
pub(crate) fn delete_record(root: &Path, id: &str) -> Result<bool, String> {
    if !is_valid_id(id) {
        return Err(format!("Invalid knowledge source id: {}", id));
    }
    let path = record_path(root, id);
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(format!("Failed to delete {}: {}", path.display(), e)),
    }
}

/// The recorded `path` of a source, if it is one this build will follow: a
/// relative path that stays inside the library root it is joined onto.
///
/// Records sync between devices and can be edited by hand, so the path in
/// one is not trusted to point where a document may be looked for. An
/// absolute path, one with a `..` component and an empty one are all "no
/// recorded path": such a source is found by its content hash, or not at all.
pub(crate) fn confined_path(recorded: &str) -> Option<&str> {
    if recorded.trim().is_empty() || recorded.starts_with(['/', '\\']) {
        return None;
    }
    let confined = Path::new(recorded)
        .components()
        .all(|component| matches!(component, Component::Normal(_) | Component::CurDir));
    confined.then_some(recorded)
}

/// True when `earlier` and `later` are both timestamps as this build writes
/// them (`2026-12-16T10:00:00Z`) and `earlier` is strictly before `later`.
/// Anything else, including two equal timestamps, is "cannot tell": false.
pub(crate) fn is_older(earlier: &str, later: &str) -> bool {
    fn well_formed(stamp: &str) -> bool {
        let bytes = stamp.as_bytes();
        bytes.len() == 20
            && bytes.iter().enumerate().all(|(i, b)| match i {
                4 | 7 => *b == b'-',
                10 => *b == b'T',
                13 | 16 => *b == b':',
                19 => *b == b'Z',
                _ => b.is_ascii_digit(),
            })
    }
    // Fixed width, UTC, most significant field first: text order is time order.
    well_formed(earlier) && well_formed(later) && earlier < later
}

/// `text` trimmed and cut to `max` characters.
pub(crate) fn clamp_label(text: &str, max: usize) -> String {
    text.trim().chars().take(max).collect::<String>().trim_end().to_string()
}

/// Clean a list of topic names: trimmed and collapsed, 1 to
/// [`MAX_TOPIC_NAME_CHARS`] characters, each topic once (by identity), at
/// most `max` of them.
pub(crate) fn clean_topic_names(names: impl IntoIterator<Item = String>, max: usize) -> Vec<String> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    for name in names {
        if out.len() == max {
            break;
        }
        let name = clean_topic_name(&name);
        let chars = name.chars().count();
        if chars == 0 || chars > MAX_TOPIC_NAME_CHARS || !seen.insert(topic_key(&name)) {
            continue;
        }
        out.push(name);
    }
    out
}

/// Clean a digest's own topic list (`(name, kind)` pairs) the same way,
/// coercing each kind to a known one: at most [`MAX_TOPICS`], the first
/// mention of a topic winning.
pub(crate) fn clean_topic_entries(topics: impl IntoIterator<Item = (String, String)>) -> Vec<TopicEntry> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    for (name, kind) in topics {
        if out.len() == MAX_TOPICS {
            break;
        }
        let name = clean_topic_name(&name);
        let chars = name.chars().count();
        if chars == 0 || chars > MAX_TOPIC_NAME_CHARS || !seen.insert(topic_key(&name)) {
            continue;
        }
        out.push(TopicEntry { name, kind: coerce_topic_kind(&kind).to_string() });
    }
    out
}

/// True for a claim a digest may hold: a text of 1 to
/// [`MAX_CLAIM_TEXT_CHARS`] characters and a quote of 1 to
/// [`MAX_STORED_QUOTE_CHARS`].
pub(crate) fn claim_fits(text: &str, quote: &str) -> bool {
    let text_chars = text.chars().count();
    let quote_chars = quote.chars().count();
    (1..=MAX_CLAIM_TEXT_CHARS).contains(&text_chars) && (1..=MAX_STORED_QUOTE_CHARS).contains(&quote_chars)
}

/// `record` held to the limits a digest saved by this build already meets.
///
/// A record that arrived from another device, or was edited by hand, is not
/// trusted to: this is applied to every record before its rows are written,
/// so nothing oversized reaches the database or the UI. What is over a count
/// is dropped from the end, a topic name or a claim over its length is
/// dropped, and the summary and the labels are cut. Quotes are not verified
/// again. The record file itself is never rewritten.
pub(crate) fn clamped(record: &SourceRecord) -> SourceRecord {
    SourceRecord {
        version: record.version,
        id: record.id.clone(),
        path: record.path.clone(),
        title: clamp_label(&record.title, MAX_TITLE_CHARS),
        url: record.url.clone(),
        kind: record.kind.clone(),
        digested_at: record.digested_at.clone(),
        model: clamp_label(&record.model, MAX_LABEL_CHARS),
        summary: text::cap_chars(record.summary.trim(), MAX_SUMMARY_CHARS).0,
        topics: clean_topic_entries(record.topics.iter().map(|topic| (topic.name.clone(), topic.kind.clone()))),
        claims: record
            .claims
            .iter()
            .filter_map(|claim| {
                let text = claim.text.trim();
                claim_fits(text, &claim.quote).then(|| ClaimRecord {
                    text: text.to_string(),
                    quote: claim.quote.clone(),
                    start: claim.start,
                    topics: clean_topic_names(claim.topics.iter().cloned(), MAX_CLAIM_TOPICS),
                    // Page 0 is not a page.
                    page: claim.page.filter(|page| *page > 0),
                })
            })
            .take(MAX_CLAIMS)
            .collect(),
        dropped: record.dropped,
        skipped: record.skipped.as_deref().map(|reason| clamp_label(reason, MAX_LABEL_CHARS)),
        recognized: record.recognized,
    }
}

/// A topic's display name: trimmed, inner whitespace collapsed to one space.
pub(crate) fn clean_topic_name(name: &str) -> String {
    name.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// A topic's identity: its cleaned name, lowercased (Unicode). Two spellings
/// with the same key are the same topic.
pub(crate) fn topic_key(name: &str) -> String {
    clean_topic_name(name).to_lowercase()
}

/// One of [`TOPIC_KINDS`]; anything else is `other`.
pub(crate) fn coerce_topic_kind(kind: &str) -> &'static str {
    let wanted = kind.trim().to_lowercase();
    TOPIC_KINDS
        .iter()
        .copied()
        .find(|known| *known == wanted)
        .unwrap_or("other")
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) fn id_of(seed: u8) -> String {
        format!("{:02x}", seed).repeat(32)
    }

    /// The real filesystem, with records that can be made to look evicted
    /// (dataless) or to fail when read.
    #[derive(Default)]
    pub(crate) struct FakeFs {
        evicted: parking_lot::Mutex<HashSet<PathBuf>>,
        failing: parking_lot::Mutex<HashSet<PathBuf>>,
        attempts: parking_lot::Mutex<Vec<PathBuf>>,
    }

    impl FakeFs {
        pub(crate) fn evict(&self, path: &Path) {
            self.evicted.lock().insert(path.to_path_buf());
        }
        pub(crate) fn deliver(&self, path: &Path) {
            self.evicted.lock().remove(path);
        }
        pub(crate) fn fail_reads_of(&self, path: &Path) {
            self.failing.lock().insert(path.to_path_buf());
        }
        pub(crate) fn allow_reads_of(&self, path: &Path) {
            self.failing.lock().remove(path);
        }
        /// How many times a read of `path` was attempted.
        pub(crate) fn attempts(&self, path: &Path) -> usize {
            self.attempts.lock().iter().filter(|read| *read == path).count()
        }
    }

    impl FileAccess for FakeFs {
        fn stat(&self, path: &Path) -> std::io::Result<crate::index::fs_access::FileStat> {
            let mut stat = crate::index::fs_access::RealFs.stat(path)?;
            stat.dataless = self.evicted.lock().contains(path);
            Ok(stat)
        }

        fn read(&self, path: &Path) -> std::io::Result<String> {
            // Reading an evicted file is what downloads it.
            assert!(!self.evicted.lock().contains(path), "read of an evicted record: {}", path.display());
            self.attempts.lock().push(path.to_path_buf());
            if self.failing.lock().contains(path) {
                return Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "simulated read failure"));
            }
            crate::index::fs_access::RealFs.read(path)
        }
    }

    pub(crate) fn sample_record(id: &str, path: &str) -> SourceRecord {
        SourceRecord {
            version: RECORD_VERSION,
            id: id.to_string(),
            path: path.to_string(),
            title: "Some title".to_string(),
            url: Some("https://example.com/a".to_string()),
            kind: "html".to_string(),
            digested_at: "2026-12-16T10:00:00Z".to_string(),
            model: "anthropic / claude".to_string(),
            summary: "Two to four sentences.".to_string(),
            topics: vec![TopicEntry { name: "Riksbanken".to_string(), kind: "organization".to_string() }],
            claims: vec![ClaimRecord {
                text: "The policy rate was left unchanged.".to_string(),
                quote: "lämnar räntan oförändrad".to_string(),
                start: 1234,
                topics: vec!["Riksbanken".to_string()],
                page: None,
            }],
            dropped: 1,
            skipped: None,
            recognized: false,
        }
    }

    #[test]
    fn a_record_round_trips_through_its_file() {
        let dir = tempfile::tempdir().unwrap();
        let record = sample_record(&id_of(1), "Inbox/Some title.html");
        let path = write_record(dir.path(), &record).unwrap();

        assert_eq!(
            path,
            dir.path().join(".notesage/knowledge/sources").join(format!("{}.json", id_of(1)))
        );
        assert_eq!(read_record(&path).unwrap(), record);
    }

    #[test]
    fn the_file_is_pretty_printed_with_camel_case_keys() {
        let dir = tempfile::tempdir().unwrap();
        let record = sample_record(&id_of(2), "Inbox/a.html");
        let path = write_record(dir.path(), &record).unwrap();
        let json = std::fs::read_to_string(&path).unwrap();

        assert!(json.contains("\n  \"digestedAt\": \"2026-12-16T10:00:00Z\""), "{}", json);
        assert!(json.contains("\"version\": 1"));
        assert!(json.contains("\"dropped\": 1"));
        assert!(json.contains("\"start\": 1234"));
        assert!(!json.contains("digested_at"));
        // A digest carries no `skipped` key at all.
        assert!(!json.contains("skipped"));
        assert!(json.ends_with("}\n"));
    }

    #[test]
    fn writing_is_atomic_and_leaves_no_temporary_file() {
        let dir = tempfile::tempdir().unwrap();
        let mut record = sample_record(&id_of(3), "Inbox/a.html");
        write_record(dir.path(), &record).unwrap();
        // Overwriting replaces the whole file.
        record.summary = "Rewritten.".to_string();
        let path = write_record(dir.path(), &record).unwrap();
        assert_eq!(read_record(&path).unwrap().summary, "Rewritten.");

        let names: Vec<String> = std::fs::read_dir(records_dir(dir.path()))
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(names, vec![format!("{}.json", id_of(3))]);
    }

    #[test]
    fn a_record_with_a_bad_id_is_not_written() {
        let dir = tempfile::tempdir().unwrap();
        for bad in ["", "abc", "../../etc/passwd", &id_of(0xab).to_uppercase(), &format!("{}/x", id_of(4)), &id_of(4)[1..]] {
            let record = sample_record(bad, "Inbox/a.html");
            assert!(write_record(dir.path(), &record).is_err(), "{:?}", bad);
            assert!(delete_record(dir.path(), bad).is_err(), "{:?}", bad);
        }
        assert!(!records_dir(dir.path()).exists());
    }

    #[test]
    fn a_newer_version_is_reported_not_parsed() {
        let id = id_of(5);
        let json = format!(r#"{{ "version": 2, "id": "{}", "path": 17, "shape": "different" }}"#, id);
        assert_eq!(parse_record(&json, &id), Err(RecordError::UnknownVersion(2)));
    }

    #[test]
    fn malformed_records_are_reported() {
        let id = id_of(6);
        assert!(matches!(parse_record("{ not json", &id), Err(RecordError::Malformed(_))));
        assert!(matches!(parse_record("[]", &id), Err(RecordError::Malformed(_))));
        assert!(matches!(
            parse_record(&format!(r#"{{ "id": "{}", "path": "a" }}"#, id), &id),
            Err(RecordError::Malformed(_))
        ));
        // Right shape, but the id is not the one the file is named after.
        let other = serde_json::to_string(&sample_record(&id_of(7), "a.md")).unwrap();
        assert!(matches!(parse_record(&other, &id), Err(RecordError::Malformed(_))));
    }

    #[test]
    fn a_minimal_record_fills_in_defaults_and_is_not_skipped() {
        let id = id_of(8);
        let json = format!(r#"{{ "version": 1, "id": "{}", "path": "Inbox/a.md" }}"#, id);
        let record = parse_record(&json, &id).unwrap();
        assert_eq!(record.skipped, None);
        assert!(record.claims.is_empty());
        assert_eq!(record.dropped, 0);
        assert_eq!(record.url, None);
    }

    #[test]
    fn a_skipped_record_round_trips() {
        let dir = tempfile::tempdir().unwrap();
        let mut record = sample_record(&id_of(9), "Inbox/short.md");
        record.summary.clear();
        record.topics.clear();
        record.claims.clear();
        record.skipped = Some("too-short".to_string());
        let path = write_record(dir.path(), &record).unwrap();
        assert!(std::fs::read_to_string(&path).unwrap().contains("\"skipped\": \"too-short\""));
        assert_eq!(read_record(&path).unwrap().skipped.as_deref(), Some("too-short"));
    }

    #[test]
    fn inspecting_a_record_says_what_is_on_disk_without_downloading_it() {
        let dir = tempfile::tempdir().unwrap();
        let fs = FakeFs::default();
        let id = id_of(11);
        assert!(matches!(inspect(dir.path(), &id, &fs), Target::Absent));
        assert!(matches!(inspect(dir.path(), "not an id", &fs), Target::Absent));

        let record = sample_record(&id, "Inbox/a.html");
        let file = write_record(dir.path(), &record).unwrap();
        match inspect(dir.path(), &id, &fs) {
            Target::Record { record: found, mtime_ns } => {
                assert_eq!(found, record);
                assert_eq!(mtime_ns, fs.stat(&file).unwrap().mtime_ns);
            }
            other => panic!("{:?}", other),
        }

        // Dataless: not read (the fake panics on a read of an evicted file).
        fs.evict(&file);
        assert!(matches!(inspect(dir.path(), &id, &fs), Target::NotDownloaded));
        fs.deliver(&file);

        fs.fail_reads_of(&file);
        assert!(matches!(inspect(dir.path(), &id, &fs), Target::Unreadable(_)));
        fs.allow_reads_of(&file);

        std::fs::write(&file, "{ half a rec").unwrap();
        assert!(matches!(inspect(dir.path(), &id, &fs), Target::Malformed(_)));
        // Bytes that are not text were read in full too: not a record.
        std::fs::write(&file, [0xff, 0xfe, 0x00, 0x80]).unwrap();
        assert!(matches!(inspect(dir.path(), &id, &fs), Target::Malformed(_)));
        std::fs::write(&file, format!(r#"{{ "version": 7, "id": "{}" }}"#, id)).unwrap();
        assert!(matches!(inspect(dir.path(), &id, &fs), Target::Newer(7)));

        // The pre-Sonoma shape of an evicted record: a stub and no file.
        std::fs::remove_file(&file).unwrap();
        std::fs::write(stub_path(dir.path(), &id), b"plist").unwrap();
        assert!(matches!(inspect(dir.path(), &id, &fs), Target::NotDownloaded));

        // Something at the record's name that is not a file at all.
        let other = id_of(12);
        std::fs::create_dir(record_path(dir.path(), &other)).unwrap();
        assert!(matches!(inspect(dir.path(), &other, &fs), Target::Unreadable(_)));
    }

    #[test]
    fn only_a_path_that_stays_inside_its_root_is_followed() {
        for good in ["Inbox/a.md", "a.md", "./Inbox/a.md", "Inbox/Sub folder/å ä ö.html", "Inbox/..hidden/a.md", "a..b.md"] {
            assert_eq!(confined_path(good), Some(good), "{:?}", good);
        }
        for bad in ["", "   ", "/etc/passwd", "/lib/Inbox/a.md", "../a.md", "Inbox/../../a.md", "Inbox/..", "..", "\\\\server\\share\\a.md", "\\a.md"] {
            assert_eq!(confined_path(bad), None, "{:?}", bad);
        }
    }

    #[test]
    fn older_means_strictly_before_and_only_between_well_formed_timestamps() {
        assert!(is_older("2026-12-16T10:00:00Z", "2026-12-16T10:00:01Z"));
        assert!(is_older("2025-12-31T23:59:59Z", "2026-01-01T00:00:00Z"));
        // Equal, later, or not a timestamp this build writes: cannot tell.
        assert!(!is_older("2026-12-16T10:00:00Z", "2026-12-16T10:00:00Z"));
        assert!(!is_older("2026-12-16T10:00:01Z", "2026-12-16T10:00:00Z"));
        assert!(!is_older("", "2026-12-16T10:00:00Z"));
        assert!(!is_older("2026-12-16T10:00:00Z", ""));
        assert!(!is_older("2026-12-16", "2026-12-16T10:00:00Z"));
        assert!(!is_older("2026-12-16T10:00:00+01:00", "2026-12-16T10:00:00Z"));
        assert!(!is_older("0000-00-00T00:00:0", "2026-12-16T10:00:00Z"));
        assert!(!is_older("yesterday", "tomorrow"));
    }

    #[test]
    fn clamping_leaves_a_record_within_the_limits_alone() {
        let record = sample_record(&id_of(13), "Inbox/a.html");
        assert_eq!(clamped(&record), record);
        let mut skipped = sample_record(&id_of(14), "Inbox/short.md");
        skipped.summary.clear();
        skipped.topics.clear();
        skipped.claims.clear();
        skipped.skipped = Some("r".repeat(MAX_LABEL_CHARS + 1));
        assert_eq!(clamped(&skipped).skipped.unwrap().chars().count(), MAX_LABEL_CHARS);
    }

    #[test]
    fn deleting_a_record_reports_whether_it_existed() {
        let dir = tempfile::tempdir().unwrap();
        let record = sample_record(&id_of(10), "Inbox/a.html");
        write_record(dir.path(), &record).unwrap();
        assert_eq!(delete_record(dir.path(), &record.id), Ok(true));
        assert_eq!(delete_record(dir.path(), &record.id), Ok(false));
    }

    #[test]
    fn topic_names_are_cleaned_and_keyed_without_regard_to_case() {
        assert_eq!(clean_topic_name("  Sveriges \n  Riksbank "), "Sveriges Riksbank");
        assert_eq!(topic_key("  Sveriges   RIKSBANK"), "sveriges riksbank");
        // Unicode case folding, which SQLite's NOCASE does not do.
        assert_eq!(topic_key("ÖSTERSUND"), topic_key("östersund"));
    }

    #[test]
    fn unknown_topic_kinds_become_other() {
        assert_eq!(coerce_topic_kind("person"), "person");
        assert_eq!(coerce_topic_kind(" Organization "), "organization");
        assert_eq!(coerce_topic_kind("company"), "other");
        assert_eq!(coerce_topic_kind(""), "other");
    }
}
