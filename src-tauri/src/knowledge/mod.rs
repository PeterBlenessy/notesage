//! Knowledge: documents digested into topics and claims, every claim backed
//! by a quote that is verified against its source.
//!
//! The model call happens in the frontend. This module owns the rest:
//!
//! - `text.rs`: the text a source is digested from, and a source's identity
//!   (the SHA-256 of its content, the same hash the index stores);
//! - `verify.rs`: quote verification, the trust guarantee of the feature;
//! - `records.rs`: the digests as JSON records in the library's hidden
//!   `.notesage/knowledge/sources/` folder. These are the durable truth and
//!   travel between devices with the library (iCloud);
//! - `db.rs`: `~/.notesage/knowledge.db`, derived from the records on each
//!   device and rebuildable at any time. Plain SQLite with FTS5;
//! - `aliases.rs`: topic merges and renames, as small files beside the
//!   records (durable and synced like them);
//! - `duplicates.rs`: which topics look like two names for one thing;
//! - `checks.rs`: the stored result of asking where a topic's sources
//!   disagree.
//!
//! This file holds the managed state, the command logic as plain methods on
//! [`Ctx`] (tested without a Tauri app), and the thin `#[tauri::command]`
//! wrappers. All commands are desktop only.

mod aliases;
mod checks;
mod db;
mod duplicates;
/// Search by meaning. Not on iOS: it runs a model, and the phone runs none.
#[cfg(not(target_os = "ios"))]
pub(crate) mod meaning;
mod records;
mod text;
mod verify;

use parking_lot::Mutex;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

use crate::index::fs_access::{FileAccess, FileStat, RealFs};
use crate::index::{run_blocking, DbHandle, IndexState};

pub use checks::{CheckedClaim, Contradiction};
pub use db::{KnowledgeOverview, RelatedTopic, SourceBrief, TopicMap, TopicSummary};
pub use duplicates::DuplicatePair;
pub use records::{ClaimRecord, TopicEntry};

use db::SourceRow;
use records::{
    clamp_label, clean_topic_name, clean_topic_names, topic_key, SourceRecord, Target, MAX_CLAIMS,
    MAX_CLAIM_TOPICS, MAX_LABEL_CHARS, MAX_SUMMARY_CHARS, MAX_TITLE_CHARS,
};
use text::{SourceKind, ERR_CHANGED, ERR_LOCKED, ERR_NOT_DOWNLOADED, ERR_NOT_READY, ERR_NO_TEXT};

/// A rename was asked for to a name that is a topic already; the two can be
/// merged instead.
const ERR_TOPIC_EXISTS: &str = "knowledge:topic-exists";
/// The topic that was named does not exist (any more).
const ERR_NO_TOPIC: &str = "knowledge:no-topic";

/// Emitted when what the knowledge queries return may have changed. Payload:
/// `{ sourceId: string | null }` (the source that was saved or forgotten;
/// `null` after a reconcile).
const EVENT_CHANGED: &str = "knowledge-changed";

/// Hashes remembered for files the index has no current row for.
const HASH_CACHE_CAP: usize = 4096;
/// The record files are looked at again by the first command that comes
/// after this long. A record goes when it is forgotten on another device,
/// and nothing tells this one: what it said must not be served for hours
/// because nobody opened the Knowledge screen.
const RECONCILE_AFTER: Duration = Duration::from_secs(60);
/// How long one look through the library for moved documents may spend
/// reading files (see [`Ctx::catch_up`]). What it read is remembered, so the
/// next look goes on where this one stopped.
const CATCH_UP_BUDGET: Duration = Duration::from_millis(1500);
/// A look through the library that got to its end is not repeated for this
/// long on behalf of a document that is still not found: most such documents
/// were deleted, and every query that shows one would walk the library.
const CATCH_UP_AGAIN_AFTER: Duration = Duration::from_secs(30);
/// For a search on behalf of a model: found claims are looked at this many
/// at a time, until enough of them may be given to it…
const AUDIENCE_PAGE: u32 = 200;
/// …and no further than this many.
const AUDIENCE_SCAN_ROWS: u32 = 2000;
/// Folders looked at to see whether anything is locked against an audience
/// (see [`Ctx::any_lock`]). A library with more than this is taken to have
/// a lock somewhere.
const LOCK_SCAN_FOLDERS: usize = 20_000;
/// At most this many evicted records are asked for per `knowledge_sync`.
const MAX_DOWNLOAD_REQUESTS: usize = 200;
/// Each list of a health report holds at most this many rows; its count says
/// how many there are.
const MAX_HEALTH_ROWS: usize = 200;
/// A health report suggests at most this many pairs of topics to merge.
const MAX_DUPLICATE_PAIRS: usize = 50;
/// The map draws at most this many topics: past it the ring is a blur, and
/// the list with its filter is the way in.
const MAX_MAP_TOPICS: u32 = 400;
/// And at most this many links between them.
const MAX_MAP_LINKS: u32 = 4000;

// ---- Managed state ----

/// A file's hash, remembered with the stat it was computed at.
struct CachedHash {
    mtime_ns: i64,
    size: i64,
    id: String,
    title: Option<String>,
}

/// Managed state for the knowledge feature.
///
/// # Locking
///
/// `db` is the connection lock: taken per command for its queries or its one
/// write transaction, like a connection in `IndexState`. Record files are
/// read and written while it is held (they are small), and every decision to
/// write or delete one is made from what is on disk at that moment, inside
/// the same critical section as the write: the database may be behind the
/// records (it is reconciled on first use, on a roots change, on
/// `knowledge_sync` and by the first command after [`RECONCILE_AFTER`]), so
/// it is never what such a decision rests on. Source documents are never
/// read while it is held.
///
/// `synced_roots`, `reconciled_at` and `hashes` are leaves: held for a
/// lookup or an insert, with nothing else taken while they are (the first
/// two are read and set while `db` is held, never the other way round). A
/// hash is read from and written through to the database with the `hashes`
/// lock released, by code that does not hold `db`: hashing happens before or
/// after a command's database work, never inside it.
///
/// `caught_up` is held for the whole of a look through the library, with
/// `hashes`, `db` and an index's lock taken (and released, one at a time)
/// inside it, and is never taken while any of those is held.
///
/// **No index lock and the knowledge lock are ever held together.** Every
/// command first asks the index what it needs (the library roots, hashes for
/// paths), with only index locks, then works on the knowledge database, then,
/// with that released, asks the index where the sources it found live now.
pub struct KnowledgeState {
    /// `~/.notesage/knowledge.db`, opened on first use.
    db: Mutex<Option<Connection>>,
    /// The library roots the database was last reconciled with. `None` until
    /// the first reconcile after launch; a different value means the library
    /// moved and the records have to be looked at again.
    synced_roots: Mutex<Option<Vec<PathBuf>>>,
    /// Hashes of files the index could not vouch for (not indexed yet, not
    /// indexed at all like a PDF, or changed since), by path, so each is read
    /// once per version. Kept in the database too, and loaded from it on
    /// first use: reading every PDF for its hash at each launch would be
    /// megabytes of I/O to learn nothing.
    hashes: Mutex<HashMap<String, CachedHash>>,
    /// Whether `hashes` has been filled from the database.
    hashes_loaded: std::sync::atomic::AtomicBool,
    /// When the record files were last looked at. `None` until the first
    /// reconcile after launch.
    reconciled_at: Mutex<Option<Instant>>,
    /// A reconcile older than this is repeated ([`RECONCILE_AFTER`]; tests
    /// set their own).
    reconcile_after: Duration,
    /// When the library was last looked through to its end for documents of
    /// a kind ([`SourceKind::as_str`]) that the index does not vouch for.
    caught_up: Mutex<HashMap<&'static str, Instant>>,
    /// Such a look is not repeated sooner than this for a document that is
    /// still not found ([`CATCH_UP_AGAIN_AFTER`]; tests set their own).
    catch_up_again_after: Duration,
    /// Where the database is. `None` means `~/.notesage/knowledge.db`.
    db_path: Option<PathBuf>,
}

impl KnowledgeState {
    pub fn new() -> Self {
        Self {
            db: Mutex::new(None),
            synced_roots: Mutex::new(None),
            hashes: Mutex::new(HashMap::new()),
            hashes_loaded: std::sync::atomic::AtomicBool::new(false),
            reconciled_at: Mutex::new(None),
            reconcile_after: RECONCILE_AFTER,
            caught_up: Mutex::new(HashMap::new()),
            catch_up_again_after: CATCH_UP_AGAIN_AFTER,
            db_path: None,
        }
    }

    /// A state whose database lives at `db_path` (tests).
    #[cfg(test)]
    fn at(db_path: PathBuf) -> Self {
        Self { db_path: Some(db_path), ..Self::new() }
    }

    /// Open the database. It is derived, so one that cannot be opened is
    /// deleted and created again; the next reconcile fills it.
    fn open(&self) -> Result<Connection, String> {
        let db_path = match &self.db_path {
            Some(path) => path.clone(),
            None => dirs::home_dir()
                .ok_or("Cannot find home directory")?
                .join(".notesage")
                .join("knowledge.db"),
        };
        let conn = match db::open_or_create(&db_path) {
            Ok(conn) => conn,
            Err(first) => {
                log::warn!(target: "notesage::knowledge", "{}; recreating the knowledge DB", first);
                for suffix in ["", "-wal", "-shm"] {
                    let _ = std::fs::remove_file(format!("{}{}", db_path.display(), suffix));
                }
                db::open_or_create(&db_path)?
            }
        };
        log::info!(target: "notesage::knowledge", "Knowledge DB initialized at {}", db_path.display());
        Ok(conn)
    }

    /// Run `work` on the connection, opening the database first if needed.
    fn with_conn<T>(&self, work: impl FnOnce(&Connection) -> Result<T, String>) -> Result<T, String> {
        let mut guard = self.db.lock();
        if guard.is_none() {
            *guard = Some(self.open()?);
        }
        match guard.as_ref() {
            Some(conn) => work(conn),
            None => Err("Knowledge DB is not open".to_string()),
        }
    }

    /// Reconcile the database with the records under `roots` now.
    fn sync(&self, conn: &Connection, roots: &[PathBuf]) -> Result<db::SyncOutcome, String> {
        let outcome = db::sync_records(conn, roots)?;
        *self.synced_roots.lock() = Some(roots.to_vec());
        *self.reconciled_at.lock() = Some(Instant::now());
        Ok(outcome)
    }

    /// Run `work` on a database that has been reconciled with the records
    /// under `roots`: on first use after launch, again whenever the roots
    /// are not the ones it was last reconciled with, and again when the last
    /// reconcile is older than `reconcile_after`. The last is what makes a
    /// record that was deleted behind the app's back (forgotten on another
    /// Mac, removed by iCloud here) leave every answer within that time,
    /// whichever command is the next to ask. A reconcile that finds nothing
    /// changed is a `stat` per record.
    fn with_db<T>(
        &self,
        roots: &[PathBuf],
        work: impl FnOnce(&Connection) -> Result<T, String>,
    ) -> Result<T, String> {
        self.with_conn(|conn| {
            let reconciled = self.synced_roots.lock().as_deref() == Some(roots)
                && self.reconciled_at.lock().is_some_and(|at| at.elapsed() < self.reconcile_after);
            if !reconciled {
                // A failed reconcile is retried by the next command; what the
                // database already holds is still served.
                if let Err(e) = self.sync(conn, roots) {
                    log::warn!(target: "notesage::knowledge", "Knowledge reconcile failed: {}", e);
                }
            }
            work(conn)
        })
    }
}

// ---- What the index knows ----

/// A file's row in a content index.
#[derive(Debug, Clone)]
struct IndexedFile {
    hash: String,
    mtime: Option<i64>,
    size: Option<i64>,
    title: Option<String>,
}

/// Read access to the content indexes (the global one and every open
/// project's), for content hashes. Each database is locked for one query at
/// a time; a failed query is logged and answers "nothing known", because the
/// index is a shortcut here, never the authority.
pub(crate) struct IndexLookup {
    dbs: Vec<DbHandle>,
}

/// How many values go into one `IN (…)` list.
const LOOKUP_CHUNK: usize = 400;

impl IndexLookup {
    fn from_state(index: &IndexState) -> Self {
        Self { dbs: index.content_dbs() }
    }

    fn placeholders(count: usize) -> String {
        vec!["?"; count].join(", ")
    }

    /// The index rows whose content hash is one of `ids`, by hash.
    fn files_for_hashes(&self, ids: &[String]) -> HashMap<String, Vec<(String, IndexedFile)>> {
        let mut found: HashMap<String, Vec<(String, IndexedFile)>> = HashMap::new();
        for chunk in ids.chunks(LOOKUP_CHUNK) {
            let query = format!(
                "SELECT path, content_hash, mtime, size, title FROM files WHERE content_hash IN ({})",
                Self::placeholders(chunk.len())
            );
            let mut rows: HashMap<String, IndexedFile> = HashMap::new();
            self.collect_files(&query, chunk, &mut rows);
            for (path, file) in rows {
                found.entry(file.hash.clone()).or_default().push((path, file));
            }
        }
        // The same order every time.
        for files in found.values_mut() {
            files.sort_by(|a, b| a.0.cmp(&b.0));
        }
        found
    }

    fn collect_files(&self, query: &str, params: &[String], into: &mut HashMap<String, IndexedFile>) {
        for handle in &self.dbs {
            let conn = handle.lock();
            let rows: rusqlite::Result<Vec<(String, IndexedFile)>> = conn.prepare(query).and_then(|mut stmt| {
                stmt.query_map(rusqlite::params_from_iter(params.iter()), |row| {
                    Ok((
                        row.get(0)?,
                        IndexedFile { hash: row.get(1)?, mtime: row.get(2)?, size: row.get(3)?, title: row.get(4)? },
                    ))
                })?
                .collect()
            });
            match rows {
                Ok(rows) => {
                    for (path, file) in rows {
                        // A project's database is asked before the global one.
                        into.entry(path).or_insert(file);
                    }
                }
                Err(e) => log::debug!(target: "notesage::knowledge", "Index file lookup failed: {}", e),
            }
        }
    }

    /// The index rows for exactly these paths.
    fn files_at(&self, paths: &[String]) -> HashMap<String, IndexedFile> {
        let mut found = HashMap::new();
        for chunk in paths.chunks(LOOKUP_CHUNK) {
            let query = format!(
                "SELECT path, content_hash, mtime, size, title FROM files WHERE path IN ({})",
                Self::placeholders(chunk.len())
            );
            self.collect_files(&query, chunk, &mut found);
        }
        found
    }

    /// The folders of the projects the indexes list files for.
    fn project_roots(&self) -> Vec<PathBuf> {
        let mut roots: Vec<PathBuf> = Vec::new();
        for handle in &self.dbs {
            let conn = handle.lock();
            let rows: rusqlite::Result<Vec<String>> = conn
                .prepare("SELECT DISTINCT project_path FROM files WHERE project_path IS NOT NULL AND project_path != ''")
                .and_then(|mut stmt| stmt.query_map([], |row| row.get(0))?.collect());
            match rows {
                Ok(rows) => roots.extend(rows.into_iter().map(PathBuf::from)),
                Err(e) => log::debug!(target: "notesage::knowledge", "Index project lookup failed: {}", e),
            }
        }
        roots
    }

    /// The index rows for every file below `folder`.
    fn files_under(&self, folder: &str) -> HashMap<String, IndexedFile> {
        let base = folder.trim_end_matches('/');
        // '0' is the character after '/', so [prefix, upper) is every path below it.
        let bounds = [format!("{}/", base), format!("{}0", base)];
        let mut found = HashMap::new();
        self.collect_files(
            "SELECT path, content_hash, mtime, size, title FROM files WHERE path >= ?1 AND path < ?2",
            &bounds,
            &mut found,
        );
        found
    }
}

// ---- IPC types ----

/// A folder to look for documents in, recursively.
#[derive(Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ScopeFolder {
    /// Absolute path.
    pub path: String,
    /// Only the transcripts of the recordings below it, nothing else.
    #[serde(default)]
    pub only_transcripts: bool,
    /// The folder is a library, not an inbox: folders that hold tooling
    /// rather than writing (the ones the index skips) are not entered.
    #[serde(default)]
    pub library: bool,
    /// A document changed within this many seconds is left for later. A
    /// capture is finished when it arrives; a note may be mid-sentence.
    #[serde(default)]
    pub settle_secs: u64,
}

/// What counts as a document when looking for candidates.
#[derive(Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CandidateOptions {
    /// Read the transcripts of recordings. Off: a recording's folder is not
    /// entered at all.
    #[serde(default)]
    pub transcripts: bool,
    /// Read PDFs.
    #[serde(default)]
    pub pdfs: bool,
    /// Folders (absolute paths) that are not entered, whatever else says.
    #[serde(default)]
    pub exclude: Vec<String>,
    /// The AI connection the documents will be sent to. A project locked to
    /// another connection is not entered; `None` matches no lock at all.
    #[serde(default)]
    pub connection: Option<String>,
}

/// The model that is going to read what a command returns.
///
/// What is on screen is the user reading their own library, and nothing is
/// held back from them. What is handed to a model is a document leaving for
/// a provider, and a project locked to one AI connection keeps its documents
/// (and what was learned from them) from every other connection.
#[derive(Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Audience {
    /// The AI connection the answer is for. `None` matches no lock.
    #[serde(default)]
    pub connection: Option<String>,
}

/// A document that could be digested and has not been.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    /// Absolute path.
    pub path: String,
    pub title: String,
    /// `html`, `markdown`, `text` or `pdf`.
    pub kind: String,
    /// The id to pass to `knowledge_save_digest`.
    pub id: String,
    /// Bytes.
    pub size: u64,
    /// Modification time, milliseconds since the unix epoch.
    pub modified_ms: i64,
}

/// A source's identity and the text it is digested from.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceText {
    pub id: String,
    /// The path that was asked for.
    pub path: String,
    pub title: String,
    pub url: Option<String>,
    pub kind: String,
    pub text: String,
    /// True when the source had more text than is returned.
    pub truncated: bool,
    /// The source is a PDF and no text was supplied: `text` is empty. Read
    /// the file's text in the app window and ask again with it.
    pub needs_text: bool,
}

/// A topic as the model lists it.
#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TopicInput {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub kind: String,
}

/// A claim as the model states it. `start` is not part of the input: where
/// the quote is in the source is found here, never taken on trust.
#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ClaimInput {
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub quote: String,
    #[serde(default)]
    pub topics: Vec<String>,
}

/// What the frontend submits for one source.
#[derive(Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct DigestInput {
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub topics: Vec<TopicInput>,
    #[serde(default)]
    pub claims: Vec<ClaimInput>,
    #[serde(default)]
    pub model: String,
}

/// What became of a submitted digest.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SavedDigest {
    pub id: String,
    /// Claims that were verified and stored.
    pub kept: u32,
    /// Submitted claims that were not: an unverifiable quote, a claim outside
    /// the length limits, or more claims than a digest keeps.
    pub dropped: u32,
}

/// A digested source and where its document is now.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceRef {
    pub id: String,
    pub title: String,
    pub url: Option<String>,
    pub kind: String,
    pub digested_at: String,
    /// Absolute path of the document now; `None` when it cannot be found.
    pub path: Option<String>,
    /// The document is where the record says, but its content has changed
    /// since it was digested.
    pub stale: bool,
    /// No file has this content any more and nothing is at the recorded path.
    pub missing: bool,
    /// The text was recognised in pictures of the pages (a scanned PDF), so
    /// a quote is what was recognised and not necessarily letter for letter
    /// what the page says.
    pub recognized: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ClaimView {
    pub text: String,
    pub quote: String,
    /// Character offset (Unicode scalar index) of `quote` in the source text.
    pub start: u64,
    /// The page the quote is on (1-based), when the source has pages and the
    /// page was noted when it was read.
    pub page: Option<u32>,
    pub source: SourceRef,
}

/// Two claims of a topic that cannot both be true as stated.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ContradictionView {
    pub a: ClaimView,
    pub b: ClaimView,
    /// The model's one-sentence reason. Unverified: it is the model's reading
    /// of two verified quotes, and is shown as such.
    pub why: String,
}

/// The stored result of checking a topic for contradictions.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TopicCheck {
    pub checked_at: String,
    pub model: String,
    /// How many claims the topic had when it was checked.
    pub claims: u32,
    /// The topic's claims are no longer the ones that were checked.
    pub outdated: bool,
    /// The pairs that were found, as far as both claims are still there.
    pub contradictions: Vec<ContradictionView>,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TopicPage {
    pub name: String,
    pub kind: String,
    pub claims: Vec<ClaimView>,
    pub sources: Vec<SourceRef>,
    pub related: Vec<RelatedTopic>,
    /// The names that were merged into this topic, alphabetically.
    pub merged: Vec<String>,
    /// Identifies this exact set of claims. Passed back with a contradiction
    /// check, so a check made on other claims is not stored for these.
    pub fingerprint: String,
    /// The stored contradiction check, when there is one.
    pub check: Option<TopicCheck>,
}

/// A pair of claims in a submitted contradiction check, by their position in
/// the topic page's `claims`.
#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CheckPairInput {
    pub a: u32,
    pub b: u32,
    #[serde(default)]
    pub why: String,
}

/// What the frontend submits after checking a topic.
#[derive(Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct CheckInput {
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub pairs: Vec<CheckPairInput>,
}

/// A digested source in a health report.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HealthSource {
    pub source: SourceRef,
    /// How many verified claims its digest has.
    pub claims: u32,
}

/// A document that was set aside instead of digested.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SkippedSource {
    pub id: String,
    pub title: String,
    /// Why, as it was recorded (`too-short`, `failed`, …).
    pub reason: String,
    pub skipped_at: String,
    /// Where the document was when it was set aside, if something is still
    /// there.
    pub path: Option<String>,
}

/// A name that was merged into a topic.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MergedName {
    pub name: String,
    pub into: String,
}

/// A topic whose sources were found to disagree.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TopicDisagreement {
    pub topic: String,
    /// Pairs whose two claims are both still there.
    pub count: u32,
    pub checked_at: String,
    pub outdated: bool,
}

/// How many of each thing a health report found. The lists hold at most
/// `MAX_HEALTH_ROWS` each.
#[derive(Serialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HealthCounts {
    /// Digested sources in all.
    pub sources: u32,
    pub missing: u32,
    pub stale: u32,
    pub without_claims: u32,
    pub skipped: u32,
    /// Record files that cannot be read on this Mac right now.
    pub unreadable: u32,
    /// Record files written by a newer version of Notesage.
    pub newer: u32,
    /// Record files that are in the library but not downloaded.
    pub not_downloaded: u32,
    /// Record files that are not records.
    pub rejected: u32,
}

/// `knowledge_health`: what in the knowledge needs looking at.
#[derive(Serialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HealthReport {
    pub counts: HealthCounts,
    /// Sources whose document cannot be found any more.
    pub missing: Vec<HealthSource>,
    /// Sources whose document has changed since it was read.
    pub stale: Vec<HealthSource>,
    /// Sources no claim could be verified for.
    pub without_claims: Vec<HealthSource>,
    pub skipped: Vec<SkippedSource>,
    /// Topics that look like two names for one thing.
    pub duplicates: Vec<DuplicatePair>,
    /// The merges that were made.
    pub merges: Vec<MergedName>,
    /// Topics with a stored contradiction check that found something, or
    /// that is out of date.
    pub disagreements: Vec<TopicDisagreement>,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceDigest {
    pub source: SourceRef,
    pub summary: String,
    pub topics: Vec<TopicEntry>,
    pub claims: Vec<ClaimRecord>,
    pub dropped: u32,
    pub model: String,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ClaimHit {
    pub text: String,
    pub quote: String,
    pub start: u64,
    /// The page the quote is on (1-based), for a document that has pages.
    pub page: Option<u32>,
    pub topics: Vec<String>,
    pub source: SourceRef,
}

// ---- Helpers ----

/// Where a digested source's document is now.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Resolution {
    path: Option<String>,
    stale: bool,
    missing: bool,
}

fn source_ref(source: &SourceRow, resolution: Resolution) -> SourceRef {
    SourceRef {
        id: source.id.clone(),
        title: source.title.clone(),
        url: source.url.clone(),
        kind: source.kind.clone(),
        digested_at: source.digested_at.clone(),
        path: resolution.path,
        stale: resolution.stale,
        missing: resolution.missing,
        recognized: source.recognized,
    }
}

/// A document found by the candidate walk.
struct FoundFile {
    path: String,
    kind: SourceKind,
    mtime_ns: i64,
    size: i64,
}

/// The manifest a recording's folder is recognised by.
const RECORDING_MANIFEST: &str = "recording.json";
/// The transcript of a recording whose manifest does not name one.
const DEFAULT_TRANSCRIPT: &str = "transcript.md";
/// A manifest larger than this is not read.
const MAX_MANIFEST_BYTES: i64 = 1024 * 1024;

/// The transcript file of the recording in `bundle`: the one its manifest
/// names, else `transcript.md`. The manifest is small and is read, unless it
/// is not downloaded (reading it would download it).
fn transcript_of(bundle: &Path) -> PathBuf {
    let manifest = bundle.join(RECORDING_MANIFEST);
    let named = RealFs
        .stat(&manifest)
        .ok()
        .filter(|stat| !stat.dataless && stat.size <= MAX_MANIFEST_BYTES)
        .and_then(|_| std::fs::read_to_string(&manifest).ok())
        .and_then(|json| serde_json::from_str::<serde_json::Value>(&json).ok())
        .and_then(|value| value.get("transcript")?.get("file")?.as_str().map(str::to_string))
        // A file name, never a path out of the folder.
        .filter(|name| !name.is_empty() && !name.starts_with('.') && !name.contains(['/', '\\']));
    bundle.join(named.unwrap_or_else(|| DEFAULT_TRANSCRIPT.to_string()))
}

/// Where a project keeps its settings, relative to the project's folder.
const PROJECT_SETTINGS: &str = ".notesage/project.json";
/// Project settings larger than this are not read (and so count as locked).
const MAX_PROJECT_SETTINGS_BYTES: i64 = 4 * 1024 * 1024;

/// Whether the project at `dir` may have its documents sent to `connection`.
///
/// A project can be locked to one AI connection ("nothing in here goes
/// anywhere else"). Reading in the background must honour that exactly as a
/// chat does, and must do so for projects the app has never opened in this
/// session, which is why the lock is read from the file here and not taken
/// from what the app window happens to have loaded.
///
/// Fails closed: settings that exist but cannot be read (not downloaded, too
/// large, not JSON, an `aiLock` that is anything but an object naming a
/// connection) count as a lock nobody matches. A folder without settings is
/// not a project and is open.
///
/// `strict` says what a settings file that cannot even be looked at means
/// (permission denied, an I/O error: anything but "not there"). Inside the
/// library it means locked. Above the library it means nothing: the app has
/// no business in those folders, macOS refuses some of them outright, and
/// treating a refusal there as a lock would lock every library kept in
/// iCloud. A lock above the library that *can* be read is honoured.
fn lock_allows(dir: &Path, connection: Option<&str>, strict: bool) -> bool {
    use std::io::ErrorKind;
    let settings = dir.join(PROJECT_SETTINGS);
    let stat = match RealFs.stat(&settings) {
        Ok(stat) => stat,
        // No settings here. An evicted file leaves a `.name.icloud` stub in
        // its place, and settings that are evicted may hold a lock.
        Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {
            return !dir.join(".notesage/.project.json.icloud").exists();
        }
        Err(_) => return !strict,
    };
    if stat.dataless || stat.size > MAX_PROJECT_SETTINGS_BYTES {
        return false;
    }
    let Ok(json) = std::fs::read_to_string(&settings) else { return false };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&json) else { return false };
    match value.get("aiLock") {
        None => true,
        // `null` included: the app writes an object or leaves the key out,
        // and reads anything else as settings it cannot trust.
        Some(lock) => match lock.get("connectionId").and_then(|id| id.as_str()) {
            Some(locked_to) => connection == Some(locked_to),
            None => false,
        },
    }
}

/// Looks for locks from a folder upwards, remembering what each folder said.
///
/// Every folder up to the filesystem root is asked, with no limit on depth:
/// a project is locked however deep in it a document lies, and a library can
/// itself sit inside a locked project.
struct Locks<'a> {
    connection: Option<&'a str>,
    /// The library roots: inside them a settings file that cannot be looked
    /// at is a lock (see [`lock_allows`]).
    roots: &'a [PathBuf],
    /// Where the roots really are, for a folder that is named by where it
    /// really is (a library reached through a link).
    real_roots: Vec<PathBuf>,
    seen: HashMap<PathBuf, bool>,
}

impl<'a> Locks<'a> {
    fn new(connection: Option<&'a str>, roots: &'a [PathBuf]) -> Self {
        let real_roots = roots.iter().filter_map(|root| std::fs::canonicalize(root).ok()).collect();
        Self { connection, roots, real_roots, seen: HashMap::new() }
    }

    fn inside_library(&self, dir: &Path) -> bool {
        self.roots.iter().chain(&self.real_roots).any(|root| dir.starts_with(root))
    }

    /// Whether `dir` itself lets the connection in.
    fn allows(&mut self, dir: &Path) -> bool {
        if let Some(known) = self.seen.get(dir) {
            return *known;
        }
        let allowed = lock_allows(dir, self.connection, self.inside_library(dir));
        self.seen.insert(dir.to_path_buf(), allowed);
        allowed
    }

    /// Whether `dir` and every folder above it let the connection in.
    fn allows_from(&mut self, dir: &Path) -> bool {
        dir.ancestors().all(|folder| self.allows(folder))
    }

    /// Whether the document at `file` may be given to the connection.
    fn allows_file(&mut self, file: &Path) -> bool {
        file.parent().is_some_and(|folder| self.allows_from(folder))
    }
}

/// Where `file` really is, with every link on the way followed. A file that
/// is not there under its own name (an evicted one can be a placeholder
/// beside it) is where its folder really is. `None` when neither can be
/// looked at.
fn real_place(file: &Path) -> Option<PathBuf> {
    std::fs::canonicalize(file).ok().or_else(|| {
        let folder = std::fs::canonicalize(file.parent()?).ok()?;
        Some(folder.join(file.file_name()?))
    })
}

/// What a candidate walk looks for.
struct Walk<'a> {
    options: &'a CandidateOptions,
    folder: &'a ScopeFolder,
    /// A file modified after this (ns since the epoch) has not settled.
    settled_before_ns: i64,
}

/// True for a path that is a symbolic link (or cannot be looked at). A link
/// is never followed: where it leads may be a project the walk was kept out
/// of.
fn is_link(path: &Path) -> bool {
    std::fs::symlink_metadata(path).map(|meta| meta.file_type().is_symlink()).unwrap_or(true)
}

impl Walk<'_> {
    fn excluded(&self, dir: &Path) -> bool {
        self.options.exclude.iter().any(|excluded| {
            let excluded = Path::new(excluded.trim_end_matches('/'));
            !excluded.as_os_str().is_empty() && dir.starts_with(excluded)
        })
    }

    /// The file at `path` as a document to offer, if it is one. Metadata
    /// only: nothing is read.
    fn consider(&self, path: &Path, found: &mut Vec<FoundFile>) {
        let path_str = path.to_string_lossy().to_string();
        let Some(kind) = SourceKind::of_path(&path_str) else { return };
        if kind == SourceKind::Pdf && !self.options.pdfs {
            return;
        }
        // Also for a file the walk did not list itself (a recording's
        // transcript is found by name).
        if is_link(path) {
            return;
        }
        let Ok(stat) = RealFs.stat(path) else { return };
        if stat.dataless || stat.size <= 0 || stat.size as u64 > text::MAX_SOURCE_BYTES {
            return;
        }
        if stat.mtime_ns > self.settled_before_ns {
            return;
        }
        found.push(FoundFile { path: path_str, kind, mtime_ns: stat.mtime_ns, size: stat.size });
    }

    /// List the digestible documents under `dir`, recursively.
    ///
    /// - Hidden entries are not entered or listed: that covers `.notesage/`
    ///   (where the records themselves live) and the `.name.icloud` stubs of
    ///   evicted files.
    /// - A folder with a `recording.json` is a recording. Of everything in
    ///   it (audio, segments, speaker names, an attached transcript from
    ///   another tool) only its transcript is a document, and only when
    ///   transcripts are to be read.
    /// - A file whose content is not on this Mac, an empty one, one too large
    ///   to digest and one that changed too recently are left out.
    /// - A project locked to an AI connection other than the one the
    ///   documents are for is not entered.
    fn walk(&self, dir: &Path, locks: &mut Locks, found: &mut Vec<FoundFile>) {
        if self.excluded(dir) || !locks.allows(dir) {
            return;
        }
        if dir.join(RECORDING_MANIFEST).is_file() {
            if self.options.transcripts {
                let transcript = transcript_of(dir);
                if transcript.is_file() {
                    self.consider(&transcript, found);
                }
            }
            return;
        }
        let Ok(entries) = std::fs::read_dir(dir) else { return };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with('.') {
                continue;
            }
            let Ok(file_type) = entry.file_type() else { continue };
            let path = entry.path();
            if file_type.is_dir() {
                if self.folder.library && crate::index::file_scanner::SKIP_DIRS.contains(&name.as_str()) {
                    continue;
                }
                self.walk(&path, locks, found);
                continue;
            }
            if !file_type.is_file() || self.folder.only_transcripts {
                continue; // Symlinks are not followed.
            }
            self.consider(&path, found);
        }
    }
}

/// The documents under `folders` that could be digested, each once.
fn walk_sources(folders: &[ScopeFolder], options: &CandidateOptions, roots: &[PathBuf]) -> Vec<FoundFile> {
    let now_ns = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos() as i64)
        .unwrap_or(i64::MAX);
    let mut found: Vec<FoundFile> = Vec::new();
    let mut locks = Locks::new(options.connection.as_deref(), roots);
    for folder in folders {
        let settle_ns = (folder.settle_secs as i64).saturating_mul(1_000_000_000);
        let walk = Walk {
            options,
            folder,
            settled_before_ns: if folder.settle_secs == 0 { i64::MAX } else { now_ns.saturating_sub(settle_ns) },
        };
        let root = Path::new(&folder.path);
        // The folder may itself lie inside a locked project (the Recordings
        // folder of a library that is one). And it may be a link into one:
        // listing it follows the link, so where it really is gets asked too.
        // A folder that is not there has nothing to offer.
        let Ok(real) = std::fs::canonicalize(root) else { continue };
        if !root.parent().is_none_or(|above| locks.allows_from(above)) || !locks.allows_from(&real) {
            continue;
        }
        walk.walk(root, &mut locks, &mut found);
    }
    // A folder inside another one that was also asked for (the Inbox inside
    // the library) lists its files a second time. A file is a document when
    // any folder it was asked through takes it, so a capture is offered at
    // once although the library around it waits for notes to settle.
    let mut seen: HashSet<String> = HashSet::new();
    found.retain(|file| seen.insert(file.path.clone()));
    found
}

fn file_stem(path: &str) -> String {
    Path::new(path)
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default()
}

/// Clean a submitted digest's own topic list: names trimmed and collapsed, 1
/// to `MAX_TOPIC_NAME_CHARS` characters, kinds coerced to known ones, each
/// topic once, at most `MAX_TOPICS`.
fn clean_topics(topics: Vec<TopicInput>) -> Vec<TopicEntry> {
    records::clean_topic_entries(topics.into_iter().map(|topic| (topic.name, topic.kind)))
}

/// Verify and clamp the claims of a submitted digest against the text the
/// source was digested from. Returns the claims that are kept, with `start`
/// and `quote` taken from the source, and how many were dropped.
///
/// `page_starts` is where the pages after the first begin in `source_text`,
/// for a source that has pages; each kept claim then says which page its
/// quote is on.
fn verify_claims(
    source_text: &str,
    page_starts: Option<&[u32]>,
    claims: Vec<ClaimInput>,
) -> (Vec<ClaimRecord>, u32) {
    let index = verify::QuoteIndex::new(source_text);
    let submitted = claims.len();
    let mut kept: Vec<ClaimRecord> = Vec::new();
    for claim in claims {
        if kept.len() == MAX_CLAIMS {
            break;
        }
        let text = claim.text.trim();
        let Ok(found) = index.find(&claim.quote) else { continue };
        // The same limits a record is held to when it is read back.
        if !records::claim_fits(text, &found.quote) {
            continue;
        }
        kept.push(ClaimRecord {
            text: text.to_string(),
            quote: found.quote,
            start: found.start as u64,
            topics: clean_topic_names(claim.topics, MAX_CLAIM_TOPICS),
            page: page_starts.map(|starts| text::page_of(starts, found.start as u64)),
        });
    }
    let dropped = (submitted - kept.len()) as u32;
    (kept, dropped)
}

/// [`checks::fingerprint`] of a topic's claims.
fn claims_fingerprint(claims: &[db::ClaimRow]) -> String {
    checks::fingerprint(claims.iter().map(|claim| (claim.source.id.as_str(), claim.start, claim.text.as_str())))
}

/// The pairs of a stored check as positions in `claims`, with the reason.
/// A pair is left out when either of its claims is not among them any more
/// (its source was forgotten or read again), or when both are now the same
/// claim.
fn current_pairs(claims: &[db::ClaimRow], record: &checks::CheckRecord) -> Vec<(usize, usize, String)> {
    let position = |wanted: &CheckedClaim| {
        claims.iter().position(|claim| {
            claim.source.id == wanted.source && claim.start == wanted.start && claim.text == wanted.text
        })
    };
    record
        .contradictions
        .iter()
        .filter_map(|pair| match (position(&pair.a), position(&pair.b)) {
            (Some(a), Some(b)) if a != b => Some((a, b, pair.why.clone())),
            _ => None,
        })
        .collect()
}

// ---- Command logic ----

/// What a command works with: the knowledge state, the library roots and
/// read access to the content indexes. Built per command from the app's
/// managed state, and by hand in tests.
pub(crate) struct Ctx<'a> {
    state: &'a KnowledgeState,
    roots: Vec<PathBuf>,
    index: IndexLookup,
}

/// What [`Ctx::store`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Stored {
    /// The record was written.
    Written,
    /// Nothing was written: the source has a digest, and what was offered
    /// was only a skip marker. `ingested` when that digest was not in the
    /// database yet and has been taken in.
    KeptExisting { ingested: bool },
}

/// What a reconcile on request came to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SyncReport {
    pub overview: KnowledgeOverview,
    /// Whether any query result may have changed.
    pub changed: bool,
    /// Records that are in the library but not downloaded, and that this Mac
    /// has never read.
    pub not_downloaded: Vec<PathBuf>,
}

/// A file's current identity, and what was learned on the way to it.
struct FileIdentity {
    id: String,
    /// The title, when the index or the cache knows it.
    title: Option<String>,
    /// The content, when the file had to be read for its hash.
    content: Option<String>,
}

impl Ctx<'_> {
    /// The hash of the file at `path` as it is now, or `None` for a file that
    /// is not a digestible document, is not downloaded, or cannot be read.
    ///
    /// The index's hash is used when its row was made from this very version
    /// of the file (same mtime and size); so is a hash computed here earlier.
    /// Only otherwise is the file read.
    fn identity(&self, path: &str, indexed: Option<&IndexedFile>) -> Option<FileIdentity> {
        SourceKind::of_path(path)?;
        let stat = RealFs.stat(Path::new(path)).ok()?;
        if let Some(known) = self.known_identity(path, &stat, indexed) {
            return Some(known);
        }
        if stat.dataless || stat.size as u64 > text::MAX_SOURCE_BYTES {
            return None;
        }
        let loaded = text::load_source(path).ok()?;
        self.remember(path, loaded.mtime_ns, loaded.size, &loaded.id, None);
        Some(FileIdentity { id: loaded.id, title: None, content: Some(loaded.content) })
    }

    /// The hash of the file at `path`, whose metadata is `stat`, when it is
    /// known without reading the file: the index's row or a hash computed
    /// here earlier, made from this very version of the file (same mtime and
    /// size). Also for an evicted file: its stat is still the stat of the
    /// content that was read.
    fn known_identity(&self, path: &str, stat: &FileStat, indexed: Option<&IndexedFile>) -> Option<FileIdentity> {
        if let Some(row) = indexed {
            if row.mtime == Some(stat.mtime_ns) && row.size == Some(stat.size) {
                let title = row.title.clone().filter(|t| !t.trim().is_empty()).unwrap_or_else(|| file_stem(path));
                return Some(FileIdentity { id: row.hash.clone(), title: Some(title), content: None });
            }
        }
        self.load_remembered();
        let current = |cached: &CachedHash| {
            (cached.mtime_ns == stat.mtime_ns && cached.size == stat.size)
                .then(|| FileIdentity { id: cached.id.clone(), title: cached.title.clone(), content: None })
        };
        if let Some(cached) = self.state.hashes.lock().get(path) {
            // What is kept in memory is what the database has: no second look.
            return current(cached);
        }
        // Not in memory (only so many are): the one row is asked for before
        // the whole file is read. With the cache lock released.
        let row = match self.state.with_conn(|conn| db::file_hash_at(conn, path)) {
            Ok(row) => row?,
            Err(e) => {
                log::debug!(target: "notesage::knowledge", "Remembered hash of {} not read: {}", path, e);
                return None;
            }
        };
        let cached = CachedHash { mtime_ns: row.mtime_ns, size: row.size, id: row.id, title: row.title };
        let known = current(&cached);
        if known.is_some() {
            self.keep_in_memory(path, cached);
        }
        known
    }

    /// Fill the hash cache from the database, once per launch.
    fn load_remembered(&self) {
        use std::sync::atomic::Ordering;
        if self.state.hashes_loaded.swap(true, Ordering::AcqRel) {
            return;
        }
        match self.state.with_conn(|conn| db::file_hashes(conn, HASH_CACHE_CAP)) {
            Ok(rows) => {
                let mut hashes = self.state.hashes.lock();
                for row in rows {
                    hashes.entry(row.path).or_insert(CachedHash {
                        mtime_ns: row.mtime_ns,
                        size: row.size,
                        id: row.id,
                        title: row.title,
                    });
                }
            }
            Err(e) => log::debug!(target: "notesage::knowledge", "Remembered hashes not loaded: {}", e),
        }
    }

    /// Keep a hash in memory. When there is no room, one that is there makes
    /// way (any one: recency is not tracked, and it is still in the
    /// database, where finding it again costs one row and no file).
    fn keep_in_memory(&self, path: &str, hash: CachedHash) {
        let mut hashes = self.state.hashes.lock();
        if hashes.len() >= HASH_CACHE_CAP && !hashes.contains_key(path) {
            if let Some(evicted) = hashes.keys().next().cloned() {
                hashes.remove(&evicted);
            }
        }
        hashes.insert(path.to_string(), hash);
    }

    fn remember(&self, path: &str, mtime_ns: i64, size: i64, id: &str, title: Option<String>) {
        self.keep_in_memory(path, CachedHash { mtime_ns, size, id: id.to_string(), title: title.clone() });
        // Written through, with the cache lock released. A failure only
        // costs a read after the next launch.
        let row = db::FileHash { path: path.to_string(), mtime_ns, size, id: id.to_string(), title };
        if let Err(e) = self.state.with_conn(|conn| db::put_file_hash(conn, &row)) {
            log::debug!(target: "notesage::knowledge", "Hash of {} not remembered: {}", path, e);
        }
    }

    /// The library root `path` is in (else the first root), and the path as a
    /// record stores it: relative to that root when inside it, else absolute.
    fn locate(&self, path: &str) -> Result<(PathBuf, String), String> {
        for root in &self.roots {
            if let Some(relative) = db::relative_path(root, Path::new(path)) {
                return Ok((root.clone(), relative));
            }
        }
        let first = self.roots.first().ok_or("No library folder to keep knowledge records in")?;
        Ok((first.clone(), path.to_string()))
    }

    /// The folders a document may have been moved to: the library roots and
    /// the projects the indexes know, each once and none inside another.
    fn search_roots(&self) -> Vec<PathBuf> {
        let mut roots: Vec<PathBuf> = self.roots.iter().cloned().chain(self.index.project_roots()).collect();
        roots.sort();
        roots.dedup();
        let all = roots.clone();
        roots.retain(|root| !all.iter().any(|other| other != root && root.starts_with(other)));
        roots
    }

    /// Look through the library (and the projects the indexes know) for
    /// files of `kind` that nothing vouches for, and remember their hashes:
    /// afterwards a document of that kind that was moved is found by its
    /// hash ([`Self::remembered_places`]). The index vouches for a file it
    /// has a current row for; a PDF it never lists, so the first look reads
    /// every PDF once, and later ones only those that are new or changed.
    ///
    /// Returns whether the look got to its end, which is what "no file has
    /// this content" can rest on. It does not when reading took longer than
    /// [`CATCH_UP_BUDGET`] (the rest is left for the next look; the folders
    /// are still listed and what is known is still used), when a folder
    /// could not be listed, or when a file could not be read (one that is
    /// not downloaded, most of all).
    ///
    /// A look that did all it could (it did not run out of time) less than
    /// `fresh_for` ago is not repeated: `true` is then the answer whatever
    /// that look came to, so pass zero when the answer matters.
    /// Hidden folders and the ones that hold tooling rather than writing
    /// (the ones the index skips) are not entered, and links are not
    /// followed. Locks are not asked: nothing here leaves the Mac.
    ///
    /// Call with the knowledge connection released, and off the UI thread:
    /// this lists folders and reads files.
    fn catch_up(&self, kind: SourceKind, fresh_for: Duration) -> bool {
        // One look at a time: a second one waits, and then finds the hashes
        // of the first remembered.
        let mut caught_up = self.state.caught_up.lock();
        if caught_up.get(kind.as_str()).is_some_and(|at| at.elapsed() < fresh_for) {
            return true;
        }
        let deadline = Instant::now() + CATCH_UP_BUDGET;
        let mut complete = true;
        let mut out_of_time = false;
        let mut pending = self.search_roots();
        // The rows of a kind the index does not list would be none.
        let mut indexed: HashMap<String, IndexedFile> = HashMap::new();
        if kind.indexed() {
            for root in &pending {
                indexed.extend(self.index.files_under(&root.to_string_lossy()));
            }
        }
        while let Some(dir) = pending.pop() {
            let entries = match std::fs::read_dir(&dir) {
                Ok(entries) => entries,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(_) => {
                    complete = false;
                    continue;
                }
            };
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                if name.starts_with('.') {
                    continue;
                }
                let Ok(file_type) = entry.file_type() else { continue };
                let path = entry.path();
                if file_type.is_dir() {
                    if !crate::index::file_scanner::SKIP_DIRS.contains(&name.as_str()) {
                        pending.push(path);
                    }
                    continue;
                }
                let path = path.to_string_lossy().to_string();
                if !file_type.is_file() || SourceKind::of_path(&path) != Some(kind) {
                    continue;
                }
                let Ok(stat) = RealFs.stat(Path::new(&path)) else { continue };
                // Too large to have been digested: not a document.
                if stat.size as u64 > text::MAX_SOURCE_BYTES || self.known_identity(&path, &stat, indexed.get(&path)).is_some() {
                    continue;
                }
                if stat.dataless {
                    complete = false;
                    continue;
                }
                if Instant::now() >= deadline {
                    out_of_time = true;
                    continue;
                }
                match text::load_source(&path) {
                    Ok(loaded) => self.remember(&path, loaded.mtime_ns, loaded.size, &loaded.id, None),
                    Err(_) => complete = false,
                }
            }
        }
        if !out_of_time {
            caught_up.insert(kind.as_str(), Instant::now());
        }
        complete && !out_of_time
    }

    /// Of `ids`, where a file with that content was last hashed here and
    /// still has it, by id. `not_at` is a path that is known not to have it.
    ///
    /// Call with the knowledge connection released.
    fn remembered_places(&self, ids: &[String], not_at: &HashMap<&str, &str>) -> HashMap<String, String> {
        let listed = match self.state.with_conn(|conn| db::paths_with_hashes(conn, ids)) {
            Ok(listed) => listed,
            Err(e) => {
                log::debug!(target: "notesage::knowledge", "Remembered hashes not read: {}", e);
                return HashMap::new();
            }
        };
        let mut places: HashMap<String, String> = HashMap::new();
        for (id, paths) in listed {
            let found = paths
                .into_iter()
                .filter(|path| not_at.get(id.as_str()) != Some(&path.as_str()))
                .find(|path| self.identity(path, None).is_some_and(|found| found.id == id));
            if let Some(path) = found {
                places.insert(id, path);
            }
        }
        places
    }

    /// The kind of a source's document, when it is one the index does not
    /// list: such a document is only found again by looking for it.
    fn unlisted_kind(source: &SourceRow) -> Option<SourceKind> {
        let by_path = source.abs_path.as_deref().and_then(SourceKind::of_path);
        let kind = by_path.or((source.kind == SourceKind::Pdf.as_str()).then_some(SourceKind::Pdf))?;
        (!kind.indexed()).then_some(kind)
    }

    /// Where each of `sources` lives now.
    ///
    /// 1. A file the index lists with this content hash, if it still has
    ///    that content (the recorded path when that is one of them): the
    ///    document, possibly moved or renamed since. The index row is
    ///    believed when it is current for the file (same mtime and size);
    ///    when the index is behind, the file's own hash decides.
    /// 2. Else the recorded path, if the file there has this content.
    /// 3. Else a file that was hashed here with this content and still has
    ///    it. That is how a document the index does not list (a PDF) is
    ///    found after it was moved: the library is looked through for such
    ///    files first ([`Self::catch_up`]).
    /// 4. Else the recorded path, if a file is there: `stale`, its content
    ///    is not what was digested.
    /// 5. Else nothing: `missing`.
    ///
    /// Call with the knowledge connection released, and off the UI thread:
    /// this asks the index, and may list the library and read files of it.
    fn resolve<'s>(&self, sources: impl IntoIterator<Item = &'s SourceRow>) -> HashMap<String, Resolution> {
        let mut unique: Vec<&SourceRow> = Vec::new();
        let mut seen: HashSet<&str> = HashSet::new();
        for source in sources {
            if seen.insert(source.id.as_str()) {
                unique.push(source);
            }
        }
        let ids: Vec<String> = unique.iter().map(|s| s.id.clone()).collect();
        let by_hash = self.index.files_for_hashes(&ids);

        let mut resolved: HashMap<String, Resolution> = HashMap::new();
        let mut at_recorded: Vec<(&SourceRow, &str)> = Vec::new();
        // Not where the index or the record says: to be looked for. With
        // the recorded path when a file with other content is there.
        let mut elsewhere: Vec<(&SourceRow, Option<&str>)> = Vec::new();
        for source in unique {
            // `None` for a record whose path this build does not follow (an
            // absolute one, one that climbs out of its root): such a source
            // is found by its content or not at all.
            let recorded = source.abs_path.as_deref();
            let listed = by_hash.get(&source.id).map(Vec::as_slice).unwrap_or_default();
            let by_content = listed
                .iter()
                .filter(|(path, _)| Some(path.as_str()) == recorded)
                .chain(listed.iter().filter(|(path, _)| Some(path.as_str()) != recorded))
                .find(|(path, row)| self.identity(path, Some(row)).is_some_and(|found| found.id == source.id))
                .map(|(path, _)| path.clone());
            match (by_content, recorded) {
                (Some(path), _) => {
                    resolved.insert(source.id.clone(), Resolution { path: Some(path), stale: false, missing: false });
                }
                (None, Some(recorded)) if crate::index::path_is_present(recorded) => at_recorded.push((source, recorded)),
                (None, _) => elsewhere.push((source, None)),
            }
        }

        // Something is at the recorded path, and the index did not say it is
        // this content (not indexed yet, or changed): the file's hash decides.
        let paths: Vec<String> = at_recorded.iter().map(|(_, path)| path.to_string()).collect();
        let rows = self.index.files_at(&paths);
        for (source, recorded) in at_recorded {
            let current = self.identity(recorded, rows.get(recorded));
            // A file that cannot be hashed now (evicted) is taken to be the
            // document: it is not called stale.
            if current.is_some_and(|found| found.id != source.id) {
                elsewhere.push((source, Some(recorded)));
            } else {
                resolved.insert(
                    source.id.clone(),
                    Resolution { path: Some(recorded.to_string()), stale: false, missing: false },
                );
            }
        }
        if elsewhere.is_empty() {
            return resolved;
        }

        // Other content at the recorded path may be an edit, or another
        // document that took the place of one that was moved away: only
        // when the document is found nowhere else is it the first.
        let mut kinds: Vec<SourceKind> = Vec::new();
        for (source, _) in &elsewhere {
            if let Some(kind) = Self::unlisted_kind(source).filter(|kind| !kinds.contains(kind)) {
                kinds.push(kind);
            }
        }
        for kind in kinds {
            self.catch_up(kind, self.state.catch_up_again_after);
        }
        let ids: Vec<String> = elsewhere.iter().map(|(source, _)| source.id.clone()).collect();
        let not_at: HashMap<&str, &str> =
            elsewhere.iter().filter_map(|(source, recorded)| Some((source.id.as_str(), (*recorded)?))).collect();
        let mut places = self.remembered_places(&ids, &not_at);
        for (source, recorded) in elsewhere {
            let resolution = match (places.remove(&source.id), recorded) {
                (Some(path), _) => Resolution { path: Some(path), stale: false, missing: false },
                (None, Some(recorded)) => Resolution { path: Some(recorded.to_string()), stale: true, missing: false },
                (None, None) => Resolution { path: None, stale: false, missing: true },
            };
            resolved.insert(source.id.clone(), resolution);
        }
        resolved
    }

    fn resolved_ref(resolved: &HashMap<String, Resolution>, source: &SourceRow) -> SourceRef {
        let resolution = resolved
            .get(&source.id)
            .cloned()
            .unwrap_or(Resolution { path: None, stale: false, missing: true });
        source_ref(source, resolution)
    }

    /// True when a record file for `id` is in the library right now, under
    /// any root, downloaded or not. Metadata only.
    ///
    /// The database says which sources have a record as of the last
    /// reconcile; a record that another Mac made since then is on disk and
    /// not in it. Offering such a source would be a second model call for
    /// something that is already digested.
    fn has_record_file(&self, id: &str) -> bool {
        self.roots
            .iter()
            .any(|root| crate::index::path_is_present(&records::record_path(root, id).to_string_lossy()))
    }

    /// `knowledge_candidates`.
    pub(crate) fn candidates(
        &self,
        folders: &[ScopeFolder],
        options: &CandidateOptions,
        limit: u32,
    ) -> Result<Vec<Candidate>, String> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        // The walk is the authority on what exists: a capture that has just
        // arrived may not be in the index yet.
        let mut files = walk_sources(folders, options, &self.roots);
        files.sort_by(|a, b| b.mtime_ns.cmp(&a.mtime_ns).then_with(|| a.path.cmp(&b.path)));

        let mut indexed: HashMap<String, IndexedFile> = HashMap::new();
        for folder in folders {
            for (path, file) in self.index.files_under(&folder.path) {
                indexed.entry(path).or_insert(file);
            }
        }
        let done = self.state.with_db(&self.roots, db::known_ids)?;

        let mut offered: HashSet<String> = HashSet::new();
        let mut candidates: Vec<Candidate> = Vec::new();
        // Newest first, and no further than needed: a file is only hashed
        // (when the index cannot say) until `limit` candidates are found.
        for file in files {
            let Some(identity) = self.identity(&file.path, indexed.get(&file.path)) else { continue };
            if done.contains(&identity.id) || offered.contains(&identity.id) || self.has_record_file(&identity.id) {
                continue;
            }
            offered.insert(identity.id.clone());
            let title = match (identity.title, identity.content) {
                (Some(title), _) if !title.trim().is_empty() => title,
                (_, Some(content)) => {
                    let title = text::describe(&file.path, file.kind, &content).0;
                    self.remember(&file.path, file.mtime_ns, file.size, &identity.id, Some(title.clone()));
                    title
                }
                // Hashed earlier (and remembered) without its title.
                _ => match text::load_source(&file.path) {
                    Ok(loaded) => {
                        let title = text::describe(&file.path, loaded.kind, &loaded.content).0;
                        self.remember(&file.path, loaded.mtime_ns, loaded.size, &loaded.id, Some(title.clone()));
                        title
                    }
                    Err(_) => file_stem(&file.path),
                },
            };
            candidates.push(Candidate {
                path: file.path,
                title,
                kind: file.kind.as_str().to_string(),
                id: identity.id,
                size: file.size as u64,
                modified_ms: file.mtime_ns.div_euclid(1_000_000),
            });
            if candidates.len() >= limit as usize {
                break;
            }
        }
        Ok(candidates)
    }

    /// `knowledge_source_text`. `supplied` is the text of a source whose
    /// text is read in the app window (a PDF); it is ignored for the kinds
    /// that are read here.
    ///
    /// With an `audience` (the text is about to be sent to a model) a
    /// document in a project locked to another AI connection is refused with
    /// `knowledge:locked`, before it is read. The candidate walk leaves such
    /// documents out already; this is asked again per document because a
    /// pass lists many and reads them over minutes, and a project can be
    /// locked in between.
    pub(crate) fn source_text(
        &self,
        path: &str,
        supplied: Option<&str>,
        audience: Option<&Audience>,
    ) -> Result<SourceText, String> {
        if let Some(audience) = audience {
            let file = Path::new(path);
            let mut locks = Locks::new(audience.connection.as_deref(), &self.roots);
            // Where it is, and where it really is when a link leads there.
            // A file that cannot be resolved cannot be read either: what is
            // wrong with it (not there, not downloaded) is said below.
            let real = std::fs::canonicalize(file).ok();
            if !locks.allows_file(file) || real.is_some_and(|real| !locks.allows_file(&real)) {
                return Err(ERR_LOCKED.to_string());
            }
        }
        let loaded = text::load_source(path)?;
        // A topic exported from here is a list of claims that are already
        // here. Read back in, every claim would cite the export instead of
        // the document it came from.
        if loaded.kind == SourceKind::Html && text::is_knowledge_export(&loaded.content) {
            return Err(text::ERR_UNSUPPORTED.to_string());
        }
        let extracted = text::extract(path, loaded.kind, &loaded.content, supplied);
        self.remember(path, loaded.mtime_ns, loaded.size, &loaded.id, Some(extracted.title.clone()));
        Ok(SourceText {
            needs_text: loaded.kind.needs_text() && supplied.is_none(),
            id: loaded.id,
            path: path.to_string(),
            title: extracted.title,
            url: extracted.url,
            kind: extracted.kind.as_str().to_string(),
            text: extracted.text,
            truncated: extracted.truncated,
        })
    }

    /// Of `ids`, those that are the content of a file that exists now, as
    /// far as can be said without looking for it: the index lists a file
    /// with that hash, or one was hashed here with it, and the file is still
    /// there with that content. A listed file that cannot be checked (evicted
    /// since the index read it) counts: in doubt, the content is taken to
    /// exist.
    ///
    /// Call with the knowledge connection released: this asks the index.
    fn ids_with_a_file(&self, ids: &[String]) -> HashSet<String> {
        let by_hash = self.index.files_for_hashes(ids);
        let mut alive: HashSet<String> = ids
            .iter()
            .filter(|id| {
                by_hash.get(*id).is_some_and(|files| {
                    files.iter().any(|(path, row)| {
                        crate::index::path_is_present(path)
                            && self.identity(path, Some(row)).is_none_or(|found| found.id == **id)
                    })
                })
            })
            .cloned()
            .collect();
        let unlisted: Vec<String> = ids.iter().filter(|id| !alive.contains(*id)).cloned().collect();
        alive.extend(self.remembered_places(&unlisted, &HashMap::new()).into_keys());
        alive
    }

    /// Write `record` for the document at `path` and bring the database in
    /// line. Returns whether the record was written.
    ///
    /// Whether to write is decided from the record file that is on disk at
    /// that moment, under the knowledge lock and in the same critical section
    /// as the write. The database is not asked: it is only as fresh as the
    /// last reconcile, and a record another Mac made since then is on disk
    /// without being in it.
    ///
    /// - A record that is there but not downloaded, or cannot be read or
    ///   parsed just now: `knowledge:not-downloaded`, and nothing is written.
    ///   Writing would replace a file whose content is unknown.
    /// - A record written by a newer build: refused, nothing is written.
    /// - A skip marker for a source that has a digest (under any root): the
    ///   digest stays, nothing is written, and that is a success.
    ///
    /// With `replace_older`, records for earlier versions of the same
    /// document are then removed (see [`Self::remove_superseded`]).
    fn store(&self, path: &str, mut record: SourceRecord, replace_older: bool) -> Result<Stored, String> {
        let (root, recorded_path) = self.locate(path)?;
        record.path = recorded_path;
        let root_str = root.to_string_lossy().to_string();
        let id = record.id.clone();

        let others = self.state.with_db(&self.roots, |conn| {
            let target = records::inspect(&root, &id, &RealFs);
            let refused = match &target {
                Target::NotDownloaded => Some((db::STATE_NOT_DOWNLOADED, ERR_NOT_DOWNLOADED.to_string())),
                Target::Unreadable(e) | Target::Malformed(e) => {
                    log::warn!(target: "notesage::knowledge",
                        "Not writing over the record for {}: it cannot be read ({})", path, e);
                    Some((db::STATE_UNREADABLE, ERR_NOT_DOWNLOADED.to_string()))
                }
                Target::Newer(version) => {
                    log::info!(target: "notesage::knowledge",
                        "Not writing over the record for {}: it has record version {}", path, version);
                    Some((
                        db::STATE_NEWER,
                        "This source was digested by a newer version of Notesage".to_string(),
                    ))
                }
                Target::Absent | Target::Record { .. } => None,
            };
            if let Some((state, error)) = refused {
                // It has a record: stop offering the source. The next
                // reconcile looks at the record again.
                db::ensure_known(conn, &id, &root_str, state)?;
                return Err(error);
            }

            if record.skipped.is_some() {
                // A skip marker never takes a digest's place, wherever in the
                // library that digest is.
                let digest = std::iter::once((root.clone(), target))
                    .chain(
                        self.roots
                            .iter()
                            .filter(|other| **other != root)
                            .map(|other| (other.clone(), records::inspect(other, &id, &RealFs))),
                    )
                    .find_map(|(digest_root, found)| match found {
                        Target::Record { record: existing, mtime_ns } if existing.skipped.is_none() => {
                            Some((digest_root, existing, mtime_ns))
                        }
                        _ => None,
                    });
                if let Some((digest_root, existing, mtime_ns)) = digest {
                    log::debug!(target: "notesage::knowledge", "Not marking {} as skipped: it has a digest", path);
                    let ingested = !db::has_digest(conn, &id)?;
                    if ingested {
                        // It arrived since the last reconcile: take it in.
                        let digest_root = digest_root.to_string_lossy().to_string();
                        db::in_transaction(conn, || db::upsert_record(conn, &digest_root, &existing, mtime_ns))?;
                    }
                    return Ok(Err(Stored::KeptExisting { ingested }));
                }
            }

            let file = records::write_record(&root, &record)?;
            let mtime = RealFs.stat(&file).map(|stat| stat.mtime_ns).unwrap_or(0);
            db::in_transaction(conn, || {
                db::upsert_record(conn, &root_str, &record, mtime)?;
                db::remove_orphan_topics(conn)?;
                Ok(())
            })?;
            let others = if replace_older {
                db::other_records_for_path(conn, &root_str, &record.path, &id)?
            } else {
                Vec::new()
            };
            Ok(Ok(others))
        })?;

        let others = match others {
            Ok(others) => others,
            Err(kept) => return Ok(kept),
        };
        if !others.is_empty() {
            // The digest is saved; failing to tidy up after it is not a
            // failure of the save.
            if let Err(e) = self.remove_superseded(&root, &record, others) {
                log::warn!(target: "notesage::knowledge", "Could not remove earlier records for {}: {}", path, e);
            }
        }
        Ok(Stored::Written)
    }

    /// Remove the records that `record`, just written under `root`, takes the
    /// place of: other records made for the same path. `candidates` are their
    /// ids as the database listed them.
    ///
    /// Sharing a path is not enough. A capture that was digested in the Inbox
    /// and then filed keeps the Inbox path in its record, and a later capture
    /// with the same title lands on that path: two documents, one recorded
    /// path. So a record is removed only when all of this holds, and kept
    /// whenever one of them cannot be established:
    ///
    /// - no file has its content any more (asked first, with the knowledge
    ///   lock released). The index not listing one is not enough: it lists
    ///   no PDF at all, and it may not have caught up with a move. So the
    ///   library is looked through for files the index does not vouch for
    ///   ([`Self::catch_up`]), and when that look could not get to its end,
    ///   nothing is removed;
    /// - then, under the lock and read from disk: the record just written is
    ///   still the one in place, the other record still names the same path,
    ///   and its `digestedAt` is older (so a save that finishes late cannot
    ///   remove the record of a newer one).
    fn remove_superseded(&self, root: &Path, record: &SourceRecord, candidates: Vec<String>) -> Result<(), String> {
        let alive = self.ids_with_a_file(&candidates);
        let candidates: Vec<String> = candidates.into_iter().filter(|id| !alive.contains(id)).collect();
        if candidates.is_empty() {
            return Ok(());
        }
        // The same path, so the same kind of file. The look comes before
        // the question it makes answerable: a file is then either vouched
        // for by the index, or hashed and remembered here.
        let looked_everywhere = SourceKind::of_path(&record.path).is_some_and(|kind| self.catch_up(kind, Duration::ZERO));
        if !looked_everywhere {
            log::debug!(target: "notesage::knowledge",
                "Keeping {} earlier record(s) for {}: the library could not be looked through", candidates.len(), record.path);
            return Ok(());
        }
        let alive = self.ids_with_a_file(&candidates);
        let candidates: Vec<String> = candidates.into_iter().filter(|id| !alive.contains(id)).collect();
        if candidates.is_empty() {
            return Ok(());
        }

        self.state.with_db(&self.roots, |conn| {
            match records::inspect(root, &record.id, &RealFs) {
                Target::Record { record: ours, .. }
                    if ours.digested_at == record.digested_at && ours.path == record.path => {}
                _ => return Ok(()), // Replaced or forgotten meanwhile: not ours to tidy up after.
            }
            let mut removed: Vec<&String> = Vec::new();
            for id in &candidates {
                let Target::Record { record: other, .. } = records::inspect(root, id, &RealFs) else { continue };
                if other.path != record.path || !records::is_older(&other.digested_at, &record.digested_at) {
                    continue;
                }
                match records::delete_record(root, id) {
                    Ok(_) => removed.push(id),
                    Err(e) => log::warn!(target: "notesage::knowledge", "{}", e),
                }
            }
            if removed.is_empty() {
                return Ok(());
            }
            let mut topics: Vec<String> = Vec::new();
            for id in &removed {
                topics.extend(db::source_topic_keys(conn, id)?);
            }
            db::in_transaction(conn, || {
                for id in &removed {
                    db::remove_record(conn, id)?;
                }
                db::remove_orphan_topics(conn)?;
                Ok(())
            })?;
            // What an earlier version said is not kept in a check either.
            let removed: Vec<&str> = removed.iter().map(|id| id.as_str()).collect();
            self.forget_checks(conn, &removed, &topics)
        })
    }

    /// `knowledge_save_digest`.
    ///
    /// `supplied` is the text of a source whose text is read in the app
    /// window (a PDF): the text the digest was made from, which is what its
    /// quotes are verified against. The file is still hashed here, so the
    /// digest is stored for the content it was made from or not at all.
    #[cfg(test)]
    pub(crate) fn save_digest(
        &self,
        path: &str,
        id: &str,
        digest: DigestInput,
        supplied: Option<&str>,
    ) -> Result<SavedDigest, String> {
        self.save_digest_as(path, id, digest, supplied, false)
    }

    /// [`Self::save_digest`], saying whether the supplied text was recognised
    /// in pictures of the pages (a scan) rather than read from the file.
    pub(crate) fn save_digest_as(
        &self,
        path: &str,
        id: &str,
        digest: DigestInput,
        supplied: Option<&str>,
        recognized: bool,
    ) -> Result<SavedDigest, String> {
        // The text is extracted again here: quotes are verified against what
        // the file says now, not against what the frontend was given.
        let loaded = text::load_source(path)?;
        if loaded.id != id {
            return Err(ERR_CHANGED.to_string());
        }
        if loaded.kind.needs_text() && supplied.is_none() {
            return Err(ERR_NO_TEXT.to_string());
        }
        let extracted = text::extract(path, loaded.kind, &loaded.content, supplied);

        let (claims, dropped) =
            verify_claims(&extracted.text, extracted.page_starts.as_deref(), digest.claims);
        let topics = clean_topics(digest.topics);
        let kept = claims.len() as u32;

        let record = SourceRecord {
            version: records::RECORD_VERSION,
            id: loaded.id.clone(),
            path: String::new(), // Set by `store`, relative to the root it picks.
            title: clamp_label(&extracted.title, MAX_TITLE_CHARS),
            url: extracted.url,
            kind: extracted.kind.as_str().to_string(),
            digested_at: notesage_capture::timestamps().0,
            model: clamp_label(&digest.model, MAX_LABEL_CHARS),
            summary: text::cap_chars(digest.summary.trim(), MAX_SUMMARY_CHARS).0,
            topics,
            claims,
            dropped,
            skipped: None,
            recognized: recognized && loaded.kind.needs_text(),
        };
        self.store(path, record, true)?;
        Ok(SavedDigest { id: loaded.id, kept, dropped })
    }

    /// `knowledge_mark_skipped`. A source that already has a digest keeps it:
    /// [`Self::store`] decides that from the record on disk, in the same
    /// critical section as the write.
    ///
    /// Returns whether any query result changed. A skip marker changes none;
    /// finding a digest the database did not have yet does.
    pub(crate) fn mark_skipped(&self, path: &str, id: &str, reason: &str) -> Result<bool, String> {
        let loaded = text::load_source(path)?;
        if loaded.id != id {
            return Err(ERR_CHANGED.to_string());
        }
        let (title, url) = text::describe(path, loaded.kind, &loaded.content);
        let reason = clamp_label(reason, MAX_LABEL_CHARS);
        let record = SourceRecord {
            version: records::RECORD_VERSION,
            id: loaded.id,
            path: String::new(),
            title: clamp_label(&title, MAX_TITLE_CHARS),
            url,
            kind: loaded.kind.as_str().to_string(),
            digested_at: notesage_capture::timestamps().0,
            model: String::new(),
            summary: String::new(),
            topics: Vec::new(),
            claims: Vec::new(),
            dropped: 0,
            skipped: Some(if reason.is_empty() { "skipped".to_string() } else { reason }),
            recognized: false,
        };
        // A digest of an earlier version of the document is left in place.
        Ok(self.store(path, record, false)? == Stored::KeptExisting { ingested: true })
    }

    /// `knowledge_sync`: reconcile now, and say what came of it.
    pub(crate) fn sync(&self) -> Result<SyncReport, String> {
        self.state.with_conn(|conn| {
            let outcome = self.state.sync(conn, &self.roots)?;
            Ok(SyncReport {
                overview: db::overview(conn)?,
                changed: outcome.changed(),
                not_downloaded: outcome.not_downloaded,
            })
        })
    }

    /// `knowledge_overview`.
    pub(crate) fn overview(&self) -> Result<KnowledgeOverview, String> {
        self.state.with_db(&self.roots, db::overview)
    }

    /// `knowledge_topics`.
    pub(crate) fn topics(&self, query: Option<&str>, limit: u32) -> Result<Vec<TopicSummary>, String> {
        self.state.with_db(&self.roots, |conn| db::topics(conn, query, limit))
    }

    /// `knowledge_topic_map`: the most used topics and the links between
    /// them, for the picture on the screen. For the user's own eyes, so
    /// nothing is held back.
    pub(crate) fn topic_map(&self, max_topics: u32, max_links: u32) -> Result<TopicMap, String> {
        let topics = max_topics.clamp(1, MAX_MAP_TOPICS);
        let links = max_links.min(MAX_MAP_LINKS);
        self.state.with_db(&self.roots, |conn| db::topic_map(conn, topics, links))
    }

    /// `knowledge_topic_names`: topic names, most used first.
    ///
    /// The names are put in the prompt of every document that is read, so
    /// that a model reuses them. A topic's name is something a document
    /// said: with an `audience`, a topic is only named when at least one of
    /// its documents may be given to that connection.
    pub(crate) fn topic_names(&self, limit: u32, audience: Option<&Audience>) -> Result<Vec<String>, String> {
        let Some(audience) = audience else {
            return self.state.with_db(&self.roots, |conn| db::topic_names(conn, limit));
        };
        let sources: Vec<SourceRow> =
            self.state.with_db(&self.roots, db::all_sources)?.into_iter().map(|(source, _)| source).collect();
        // With the knowledge lock released: this asks the index and reads
        // project settings.
        let resolved = self.resolve(sources.iter());
        let withheld = self.withheld(sources.iter(), &resolved, audience);
        self.state.with_db(&self.roots, |conn| {
            if withheld.is_empty() {
                db::topic_names(conn, limit)
            } else {
                db::topic_names_without(conn, limit, &withheld)
            }
        })
    }

    /// `knowledge_topic`.
    pub(crate) fn topic(&self, name: &str, audience: Option<&Audience>) -> Result<Option<TopicPage>, String> {
        let Some(mut page) = self.state.with_db(&self.roots, |conn| db::topic_page(conn, name))? else {
            return Ok(None);
        };
        let resolved = self.resolve(page.sources.iter().chain(page.claims.iter().map(|c| &c.source)));
        if let Some(audience) = audience {
            // For a model: without what a locked project keeps to itself.
            let all = page.sources.iter().chain(page.claims.iter().map(|claim| &claim.source));
            let withheld = self.withheld(all, &resolved, audience);
            page.claims.retain(|claim| !withheld.contains(&claim.source.id));
            page.sources.retain(|source| !withheld.contains(&source.id));
            // "Related" is every topic sharing a document with this one,
            // the withheld documents included, and a topic's name is itself
            // something a document said. Not worth a second query to tell
            // them apart: a model is given the claims, not the neighbours.
            page.related.clear();
            // The other names of this topic are names too.
            page.merged.clear();
        }
        let claims: Vec<ClaimView> = page
            .claims
            .iter()
            .map(|claim| ClaimView {
                text: claim.text.clone(),
                quote: claim.quote.clone(),
                start: claim.start,
                page: claim.page,
                source: Self::resolved_ref(&resolved, &claim.source),
            })
            .collect();
        let fingerprint = claims_fingerprint(&page.claims);
        // Read with the knowledge lock released: a check is written by an
        // atomic rename, so this sees the old one or the new one.
        // A stored check counts and compares all of the topic's claims: it
        // is for the screen.
        let stored = match audience {
            Some(_) => None,
            None => checks::read_check(&self.roots, &topic_key(&page.name), &RealFs),
        };
        let check = stored.map(|record| TopicCheck {
            outdated: record.fingerprint != fingerprint,
            contradictions: current_pairs(&page.claims, &record)
                .into_iter()
                .map(|(a, b, why)| ContradictionView { a: claims[a].clone(), b: claims[b].clone(), why })
                .collect(),
            checked_at: record.checked_at,
            model: record.model,
            claims: record.claims,
        });
        Ok(Some(TopicPage {
            name: page.name,
            kind: page.kind,
            claims,
            sources: page.sources.iter().map(|s| Self::resolved_ref(&resolved, s)).collect(),
            related: page.related,
            merged: page.merged,
            fingerprint,
            check,
        }))
    }

    // ---- Projects locked to an AI connection ----

    /// The sources among `sources` that `audience` may not be given.
    ///
    /// - Those whose document lies in a project locked to another AI
    ///   connection. Where the document is now decides (a note moved into a
    ///   locked project is locked; one moved out of it is as free as any
    ///   document there), and where that really is when a link leads there:
    ///   a library, an Inbox or a project folder can itself be a link into
    ///   a locked project.
    /// - Those whose document cannot be found, when something is locked
    ///   against the audience anywhere it could have been moved to
    ///   ([`Self::any_lock`]). It is then not judged by the folder it used
    ///   to be in: a document that was moved into a locked project and has
    ///   not been found again would be given away by the open folder it
    ///   left. Where nothing is locked it cannot be in a locked project
    ///   (most such documents were read and then deleted), and it is judged
    ///   by where it was when it was read, if that place is still there to
    ///   ask: when one of the folders it was in is gone, the lock it was
    ///   under cannot be known and it is withheld. So is a source with no
    ///   place at all, and one whose last known place is outside the
    ///   library.
    /// - Those whose document is of a kind the index does not list (a PDF)
    ///   and has other content at its recorded place, again when something
    ///   is locked against the audience: that may be another document where
    ///   this one was, with this one moved to a place that has not been
    ///   looked at yet. Where nothing is locked it is judged where it lies,
    ///   like a note that changed.
    /// - Those whose record file is gone (forgotten on another device, or
    ///   deleted by hand) while the database still has their rows.
    ///
    /// In doubt, withheld.
    ///
    /// Call with the knowledge connection released, and off the UI thread:
    /// this reads project settings from the library, and lists its folders
    /// when a document's place is not known.
    fn withheld<'s>(
        &self,
        sources: impl IntoIterator<Item = &'s SourceRow>,
        resolved: &HashMap<String, Resolution>,
        audience: &Audience,
    ) -> HashSet<String> {
        // One look per folder, however many documents share it.
        let mut locks = Locks::new(audience.connection.as_deref(), &self.roots);
        let mut withheld: HashSet<String> = HashSet::new();
        let mut asked: HashSet<&str> = HashSet::new();
        // Asked at most once, and only when a document's place is not known.
        let mut lock_somewhere: Option<bool> = None;
        let mut any_lock = |locks: &mut Locks| *lock_somewhere.get_or_insert_with(|| self.any_lock(locks));
        // A place is open when it is by its name and by where that leads.
        let open_at = |locks: &mut Locks, file: &Path| {
            locks.allows_file(file) && real_place(file).is_some_and(|real| locks.allows_file(&real))
        };
        for source in sources {
            if !asked.insert(source.id.as_str()) {
                continue;
            }
            let placed = match resolved.get(&source.id) {
                Some(Resolution { path: Some(path), stale, .. }) => {
                    // Other content where a PDF was: this one may be anywhere.
                    let may_be_elsewhere = *stale && Self::unlisted_kind(source).is_some();
                    !(may_be_elsewhere && any_lock(&mut locks)) && open_at(&mut locks, Path::new(path))
                }
                _ => source.abs_path.as_deref().is_some_and(|was| {
                    let was = Path::new(was);
                    let still_there = was.parent().is_some_and(|folder| {
                        locks.inside_library(folder)
                            && folder.ancestors().take_while(|dir| locks.inside_library(dir)).all(Path::is_dir)
                    });
                    still_there && !any_lock(&mut locks) && open_at(&mut locks, was)
                }),
            };
            let allowed = placed && self.has_record_file(&source.id);
            if !allowed {
                withheld.insert(source.id.clone());
            }
        }
        withheld
    }

    /// Whether anything is locked against the connection `locks` asks for,
    /// anywhere a document could have been moved to and still be looked
    /// for: the library roots and the projects the indexes know
    /// ([`Self::search_roots`]), the folders above them, and every folder
    /// below them that [`Self::catch_up`] would enter (hidden folders and
    /// the ones that hold tooling are not; a document in one of those is not
    /// found again either).
    ///
    /// A folder that is a link is not entered, and where it leads is asked.
    /// In doubt, yes: project settings that cannot be read or are not
    /// downloaded (see [`lock_allows`]), a folder that cannot be listed, a
    /// link that cannot be followed, and a library with more than
    /// [`LOCK_SCAN_FOLDERS`] folders.
    ///
    /// What each folder says is kept in `locks`, so asking about a document
    /// afterwards costs nothing more. Call with the knowledge connection
    /// released: this lists the library's folders.
    fn any_lock(&self, locks: &mut Locks) -> bool {
        use std::io::ErrorKind;
        let mut pending = self.search_roots();
        for root in &pending {
            // By its name, and by where that leads: a library can be
            // reached through a link.
            let real = match std::fs::canonicalize(root) {
                Ok(real) => real,
                Err(e) if e.kind() == ErrorKind::NotFound => continue,
                Err(_) => return true,
            };
            if !locks.allows_from(root) || !locks.allows_from(&real) {
                return true;
            }
        }
        let mut visited = 0usize;
        while let Some(dir) = pending.pop() {
            visited += 1;
            if visited > LOCK_SCAN_FOLDERS || !locks.allows(&dir) {
                return true;
            }
            let entries = match std::fs::read_dir(&dir) {
                Ok(entries) => entries,
                Err(e) if e.kind() == ErrorKind::NotFound => continue,
                Err(_) => return true,
            };
            for entry in entries {
                let Ok(entry) = entry else { return true };
                let name = entry.file_name().to_string_lossy().to_string();
                if name.starts_with('.') {
                    continue;
                }
                let Ok(file_type) = entry.file_type() else { return true };
                if file_type.is_dir() {
                    if !crate::index::file_scanner::SKIP_DIRS.contains(&name.as_str()) {
                        pending.push(entry.path());
                    }
                } else if file_type.is_symlink() {
                    match std::fs::canonicalize(entry.path()) {
                        Ok(real) if real.is_dir() => {
                            if !locks.allows_from(&real) {
                                return true;
                            }
                        }
                        // A link to a file is not a place to move a document to.
                        Ok(_) => {}
                        // It leads nowhere.
                        Err(e) if e.kind() == ErrorKind::NotFound => {}
                        Err(_) => return true,
                    }
                }
            }
        }
        false
    }

    /// `knowledge_topic_withheld`: how many of the topic's documents may not
    /// be given to `audience`. Asked before a topic's statements are sent to
    /// a model.
    pub(crate) fn topic_withheld(&self, name: &str, audience: &Audience) -> Result<u32, String> {
        let Some(page) = self.state.with_db(&self.roots, |conn| db::topic_page(conn, name))? else {
            return Err(ERR_NO_TOPIC.to_string());
        };
        let sources = || page.sources.iter().chain(page.claims.iter().map(|claim| &claim.source));
        let resolved = self.resolve(sources());
        Ok(self.withheld(sources(), &resolved, audience).len() as u32)
    }

    // ---- Merging and renaming topics ----

    /// The library root new alias and check files are written under.
    fn writing_root(&self) -> Result<&PathBuf, String> {
        self.roots.first().ok_or_else(|| "No library folder to keep knowledge records in".to_string())
    }

    /// Write the alias `name` → `into` and take it in.
    ///
    /// One file per name: copies of it under other roots are removed first,
    /// so the listing (first root wins) cannot keep serving an older one.
    fn put_alias(&self, conn: &Connection, name: &str, into: &str) -> Result<(), String> {
        let root = self.writing_root()?;
        let key = topic_key(name);
        for other in self.roots.iter().filter(|other| *other != root) {
            aliases::delete_alias(other, &key)?;
        }
        aliases::write_alias(
            root,
            &aliases::AliasRecord {
                version: aliases::ALIAS_VERSION,
                name: name.to_string(),
                into: into.to_string(),
                merged_at: notesage_capture::timestamps().0,
            },
        )?;
        self.state.sync(conn, &self.roots)?;
        Ok(())
    }

    /// `knowledge_merge_topics`: make the topic `from` part of the topic
    /// `into`. Returns the name of the topic it is part of afterwards.
    ///
    /// The merge is a file (see `aliases.rs`), so it reaches the other
    /// devices, survives a rebuild of the database and is undone by deleting
    /// it; no record is rewritten. `into` does not have to exist yet: merging
    /// into a new name is how a topic is renamed.
    ///
    /// The database is reconciled first: what is merged into what is decided
    /// from the alias files that are in the library now, not from what this
    /// Mac last saw of them.
    pub(crate) fn merge_topics(&self, from: &str, into: &str) -> Result<String, String> {
        let from = clean_topic_name(from);
        let into = clean_topic_name(into);
        if !aliases::is_topic_name(&from) || !aliases::is_topic_name(&into) {
            return Err("A topic name is empty or too long".to_string());
        }
        let from_key = topic_key(&from);
        let into_key = topic_key(&into);
        if from_key == into_key {
            return Err("A topic cannot be merged into itself".to_string());
        }
        self.state.with_conn(|conn| {
            self.state.sync(conn, &self.roots)?;
            // Only a topic that is one now can be merged away. A name that
            // was merged before is part of another topic already.
            let Some(from_name) = db::topic_name(conn, &from_key)? else {
                return Err(ERR_NO_TOPIC.to_string());
            };
            let (target_key, target_name) = db::canonical_topic(conn, &into)?;
            let target_name = if target_key == from_key {
                // `into` was merged into `from` earlier and the user now wants
                // it the other way round: that merge is undone, and `into`
                // is a topic of its own again for `from` to become part of.
                for root in &self.roots {
                    aliases::delete_alias(root, &into_key)?;
                }
                into.clone()
            } else {
                db::topic_name(conn, &target_key)?.unwrap_or(target_name)
            };
            // What was found about `from` on its own says nothing about the
            // topic it is part of now.
            for root in &self.roots {
                checks::delete_check(root, &from_key)?;
            }
            self.put_alias(conn, &from_name, &target_name)?;
            Ok(db::canonical_topic(conn, &target_name)?.1)
        })
    }

    /// `knowledge_unmerge_topic`: make `name`, which was merged into another
    /// topic, a topic of its own again. Returns whether there was a merge.
    ///
    /// Taking a merge apart needs the records read again (the database only
    /// has the merged rows), which the reconcile that follows does.
    pub(crate) fn unmerge_topic(&self, name: &str) -> Result<bool, String> {
        let key = topic_key(&clean_topic_name(name));
        if key.is_empty() {
            return Ok(false);
        }
        self.state.with_conn(|conn| {
            let mut removed = false;
            for root in &self.roots {
                removed |= aliases::delete_alias(root, &key)?;
            }
            self.state.sync(conn, &self.roots)?;
            Ok(removed)
        })
    }

    /// `knowledge_rename_topic`: show the topic `name` as `new_name`.
    /// Returns the name it has afterwards.
    ///
    /// - A new name that differs only in case or spacing is a spelling of
    ///   the same topic, and is stored as one.
    /// - A new name that is another topic already is refused with
    ///   `knowledge:topic-exists`: that is a merge, and the user is asked.
    /// - Otherwise the topic is merged into the new name, which becomes the
    ///   topic. The old name keeps leading to it.
    pub(crate) fn rename_topic(&self, name: &str, new_name: &str) -> Result<String, String> {
        let name = clean_topic_name(name);
        let new_name = clean_topic_name(new_name);
        if !aliases::is_topic_name(&name) || !aliases::is_topic_name(&new_name) {
            return Err("A topic name is empty or too long".to_string());
        }
        let renamed = self.state.with_conn(|conn| {
            self.state.sync(conn, &self.roots)?;
            let (key, _) = db::canonical_topic(conn, &name)?;
            let Some(current) = db::topic_name(conn, &key)? else {
                return Err(ERR_NO_TOPIC.to_string());
            };
            let (new_key, _) = db::canonical_topic(conn, &new_name)?;
            if new_key == key {
                if topic_key(&new_name) != key {
                    // A name that already leads here cannot be its spelling.
                    return Err(ERR_TOPIC_EXISTS.to_string());
                }
                if current != new_name {
                    self.put_alias(conn, &current, &new_name)?;
                }
                return Ok(Some(new_name.clone()));
            }
            if db::topic_name(conn, &new_key)?.is_some() || topic_key(&new_name) != new_key {
                return Err(ERR_TOPIC_EXISTS.to_string());
            }
            Ok(None)
        })?;
        match renamed {
            Some(name) => Ok(name),
            None => {
                // The topic is known by its canonical name; merge that one.
                let (_, canonical) = self.state.with_conn(|conn| db::canonical_topic(conn, &name))?;
                self.merge_topics(&canonical, &new_name)
            }
        }
    }

    // ---- Contradiction checks ----

    /// `knowledge_save_topic_check`: store what a contradiction check of the
    /// topic `name` found. `fingerprint` is the one the topic page had when
    /// the claims were sent to the model; when the topic's claims are not
    /// those any more the result is about something else and is refused with
    /// `knowledge:changed`.
    ///
    /// Pairs name claims by position in that page. They are stored by what
    /// the claims are, so they keep pointing at the same two statements.
    /// Returns how many pairs were kept.
    pub(crate) fn save_topic_check(&self, name: &str, fingerprint: &str, input: CheckInput) -> Result<u32, String> {
        let root = self.writing_root()?;
        self.state.with_db(&self.roots, |conn| {
            let Some(page) = db::topic_page(conn, name)? else {
                return Err(ERR_NO_TOPIC.to_string());
            };
            if claims_fingerprint(&page.claims) != fingerprint {
                return Err(ERR_CHANGED.to_string());
            }
            let checked = |index: u32| {
                page.claims.get(index as usize).map(|claim| CheckedClaim {
                    source: claim.source.id.clone(),
                    start: claim.start,
                    text: claim.text.clone(),
                })
            };
            let mut seen: HashSet<(u32, u32)> = HashSet::new();
            let mut contradictions: Vec<Contradiction> = Vec::new();
            for pair in input.pairs {
                let (Some(a), Some(b)) = (checked(pair.a), checked(pair.b)) else { continue };
                // A claim does not contradict itself, and each pair counts once.
                if a == b || !seen.insert((pair.a.min(pair.b), pair.a.max(pair.b))) {
                    continue;
                }
                contradictions.push(Contradiction { a, b, why: clamp_label(&pair.why, checks::MAX_WHY_CHARS) });
                if contradictions.len() == checks::MAX_CONTRADICTIONS {
                    break;
                }
            }
            let kept = contradictions.len() as u32;
            let key = topic_key(&page.name);
            for other in self.roots.iter().filter(|other| *other != root) {
                checks::delete_check(other, &key)?;
            }
            checks::write_check(
                root,
                &checks::CheckRecord {
                    version: checks::CHECK_VERSION,
                    topic: page.name.clone(),
                    checked_at: notesage_capture::timestamps().0,
                    model: clamp_label(&input.model, MAX_LABEL_CHARS),
                    claims: page.claims.len() as u32,
                    fingerprint: fingerprint.to_string(),
                    contradictions,
                },
            )?;
            Ok(kept)
        })
    }

    /// `knowledge_clear_topic_check`: forget the stored check of the topic
    /// `name`. Returns whether there was one.
    pub(crate) fn clear_topic_check(&self, name: &str) -> Result<bool, String> {
        let key = self.state.with_db(&self.roots, |conn| Ok(db::canonical_topic(conn, name)?.0))?;
        let mut removed = false;
        for root in &self.roots {
            removed |= checks::delete_check(root, &key)?;
        }
        Ok(removed)
    }

    // ---- Health ----

    /// `knowledge_health`: what in the knowledge needs looking at. Reads no
    /// document: where a source is now is asked of the index and the files'
    /// metadata, like every listing here.
    pub(crate) fn health(&self) -> Result<HealthReport, String> {
        // Small files, read before the knowledge lock is taken.
        let stored_checks = checks::list_checks(&self.roots, &RealFs);

        struct Rows {
            sources: Vec<(SourceRow, u32)>,
            skipped: Vec<db::SkippedRow>,
            states: HashMap<String, u32>,
            duplicates: Vec<DuplicatePair>,
            merges: Vec<(String, String)>,
            disagreements: Vec<TopicDisagreement>,
        }
        let rows = self.state.with_db(&self.roots, |conn| {
            let topics = db::topics(conn, None, duplicates::MAX_TOPICS_COMPARED as u32)?;
            let mut disagreements = Vec::new();
            for record in &stored_checks {
                let Some(page) = db::topic_page(conn, &record.topic)? else { continue };
                // A check of a name that has since been merged away is not
                // the check of the topic it is part of now.
                if topic_key(&page.name) != topic_key(&record.topic) {
                    continue;
                }
                let count = current_pairs(&page.claims, record).len() as u32;
                let outdated = record.fingerprint != claims_fingerprint(&page.claims);
                if count > 0 || outdated {
                    disagreements.push(TopicDisagreement {
                        topic: page.name,
                        count,
                        checked_at: record.checked_at.clone(),
                        outdated,
                    });
                }
            }
            disagreements.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.topic.cmp(&b.topic)));
            Ok(Rows {
                sources: db::all_sources(conn)?,
                skipped: db::skipped_sources(conn)?,
                states: db::record_states(conn)?,
                duplicates: duplicates::likely_duplicates(&topics, MAX_DUPLICATE_PAIRS),
                merges: db::merges(conn)?,
                disagreements,
            })
        })?;

        let resolved = self.resolve(rows.sources.iter().map(|(source, _)| source));
        let state = |name: &str| rows.states.get(name).copied().unwrap_or(0);
        let mut report = HealthReport {
            counts: HealthCounts {
                sources: rows.sources.len() as u32,
                skipped: rows.skipped.len() as u32,
                unreadable: state(db::STATE_UNREADABLE),
                newer: state(db::STATE_NEWER),
                not_downloaded: state(db::STATE_NOT_DOWNLOADED),
                rejected: state(db::STATE_REJECTED),
                ..HealthCounts::default()
            },
            duplicates: rows.duplicates,
            merges: rows.merges.into_iter().map(|(name, into)| MergedName { name, into }).collect(),
            disagreements: rows.disagreements,
            ..HealthReport::default()
        };
        fn keep(list: &mut Vec<HealthSource>, count: &mut u32, row: HealthSource) {
            *count += 1;
            if list.len() < MAX_HEALTH_ROWS {
                list.push(row);
            }
        }
        for (source, claims) in &rows.sources {
            let row = HealthSource { source: Self::resolved_ref(&resolved, source), claims: *claims };
            // One list per source: a missing document is not also "no claims".
            if row.source.missing {
                keep(&mut report.missing, &mut report.counts.missing, row);
            } else if row.source.stale {
                keep(&mut report.stale, &mut report.counts.stale, row);
            } else if *claims == 0 {
                keep(&mut report.without_claims, &mut report.counts.without_claims, row);
            }
        }
        report.skipped = rows
            .skipped
            .into_iter()
            .take(MAX_HEALTH_ROWS)
            .map(|row| SkippedSource {
                path: row.abs_path.filter(|path| crate::index::path_is_present(path)),
                id: row.id,
                title: row.title,
                reason: row.reason,
                skipped_at: row.skipped_at,
            })
            .collect();
        Ok(report)
    }

    /// `knowledge_for_source`: the digest of the document at `path`.
    ///
    /// Looked up by what the file contains now (its hash from the index when
    /// the index is current for it, else computed), so a moved or renamed
    /// document is found; then by the path a record was made for, which finds
    /// the digest of an earlier version of an edited document (`stale`).
    pub(crate) fn for_source(&self, path: &str) -> Result<Option<SourceDigest>, String> {
        let wanted = [path.to_string()];
        let indexed = self.index.files_at(&wanted);
        let current = self.identity(path, indexed.get(path)).map(|identity| identity.id);

        let found = self.state.with_db(&self.roots, |conn| {
            if let Some(id) = &current {
                if let Some(source) = db::source_by_id(conn, id)? {
                    return Ok(Some((db::source_digest(conn, source)?, false)));
                }
            }
            match db::source_by_abs_path(conn, path)? {
                // Another version of this document was digested. Without a
                // current hash (an evicted file) there is nothing to compare.
                Some(source) => Ok(Some((db::source_digest(conn, source)?, current.is_some()))),
                None => Ok(None),
            }
        })?;
        Ok(found.map(|(digest, stale)| {
            let resolution = Resolution {
                path: Some(path.to_string()),
                stale,
                missing: !crate::index::path_is_present(path),
            };
            SourceDigest {
                source: source_ref(&digest.source, resolution),
                summary: digest.source.summary.clone(),
                topics: digest.topics,
                claims: digest.claims,
                dropped: digest.source.dropped,
                model: digest.source.model.clone(),
            }
        }))
    }

    /// `knowledge_for_sources`: what list rows show, for many paths at once.
    /// Uses the index's hashes and the recorded paths only: no file is read
    /// or even statted, so a document the index has not caught up with is
    /// matched by its path.
    pub(crate) fn for_sources(&self, paths: &[String]) -> Result<HashMap<String, SourceBrief>, String> {
        let indexed = self.index.files_at(paths);
        self.state.with_db(&self.roots, |conn| {
            let mut briefs: HashMap<String, SourceBrief> = HashMap::new();
            for path in paths {
                let by_hash = match indexed.get(path) {
                    Some(file) => db::source_by_id(conn, &file.hash)?,
                    None => None,
                };
                let source = match by_hash {
                    Some(source) => Some(source),
                    None => db::source_by_abs_path(conn, path)?,
                };
                if let Some(source) = source {
                    briefs.insert(path.clone(), db::source_brief(conn, &source)?);
                }
            }
            Ok(briefs)
        })
    }

    /// `knowledge_search`.
    pub(crate) fn search(
        &self,
        query: &str,
        limit: u32,
        match_any: bool,
        audience: Option<&Audience>,
    ) -> Result<Vec<ClaimHit>, String> {
        if query.trim().is_empty() {
            return Ok(Vec::new());
        }
        let Some(audience) = audience else {
            let hits = self.state.with_db(&self.roots, |conn| db::search(conn, query, limit, match_any))?;
            return Ok(self.claim_hits(hits, None));
        };
        // For a model: what it may not be given must not use up the places
        // of what it may. The best matches are gone through a page at a
        // time, the withheld ones left out, until there are `limit`.
        let mut open: Vec<ClaimHit> = Vec::new();
        let mut seen: HashSet<(String, u64, String)> = HashSet::new();
        let mut offset = 0;
        while open.len() < limit as usize && offset < AUDIENCE_SCAN_ROWS {
            let page =
                self.state.with_db(&self.roots, |conn| db::search_from(conn, query, AUDIENCE_PAGE, offset, match_any))?;
            let fetched = page.len() as u32;
            for hit in self.claim_hits(page, Some(audience)) {
                // The database is let go of between pages; a claim that
                // moved from one page to the next meanwhile counts once.
                if seen.insert((hit.source.id.clone(), hit.start, hit.text.clone())) {
                    open.push(hit);
                }
            }
            if fetched < AUDIENCE_PAGE {
                break;
            }
            offset += fetched;
        }
        open.truncate(limit as usize);
        Ok(open)
    }

    /// Found claims as a search returns them: each with where its document
    /// is now, and without those `audience` must not be given.
    fn claim_hits(&self, hits: Vec<db::ClaimRow>, audience: Option<&Audience>) -> Vec<ClaimHit> {
        let resolved = self.resolve(hits.iter().map(|hit| &hit.source));
        let withheld = match audience {
            Some(audience) => self.withheld(hits.iter().map(|hit| &hit.source), &resolved, audience),
            None => HashSet::new(),
        };
        hits.into_iter()
            .filter(|hit| !withheld.contains(&hit.source.id))
            .map(|hit| ClaimHit {
                source: Self::resolved_ref(&resolved, &hit.source),
                text: hit.text,
                quote: hit.quote,
                start: hit.start,
                page: hit.page,
                topics: hit.topics,
            })
            .collect()
    }

    /// The digested sources whose document is inside `folder`: where it is
    /// now (a moved document counts for the folder it was moved to), or,
    /// for a document that cannot be found, where it was when it was read.
    fn sources_in(&self, folder: &str) -> Result<Vec<String>, String> {
        let folder = Path::new(folder.trim_end_matches('/'));
        if !folder.is_absolute() || folder.parent().is_none() {
            return Err(format!("Not a folder to look in: {}", folder.display()));
        }
        let sources: Vec<SourceRow> =
            self.state.with_db(&self.roots, db::all_sources)?.into_iter().map(|(source, _)| source).collect();
        let resolved = self.resolve(sources.iter());
        Ok(sources
            .into_iter()
            .filter(|source| {
                let now = resolved.get(&source.id).and_then(|resolution| resolution.path.as_deref());
                now.or(source.abs_path.as_deref()).is_some_and(|path| Path::new(path).starts_with(folder))
            })
            .map(|source| source.id)
            .collect())
    }

    /// `knowledge_folder_sources`: how many documents in `folder` have been
    /// read. Asked when a folder is taken out of the reading, to offer to
    /// forget them.
    pub(crate) fn folder_sources(&self, folder: &str) -> Result<u32, String> {
        Ok(self.sources_in(folder)?.len() as u32)
    }

    /// `knowledge_forget_folder`: forget what was learned from every
    /// document in `folder`. Returns how many were forgotten.
    ///
    /// Returns how many were forgotten and, when one could not be, why (the
    /// first reason). Both, because the ones that were forgotten are gone
    /// whatever happened to the others, and the caller has to say so.
    pub(crate) fn forget_folder(&self, folder: &str) -> Result<(u32, Option<String>), String> {
        let mut forgotten = 0;
        let mut failed: Option<String> = None;
        for id in self.sources_in(folder)? {
            match self.forget_source(&id) {
                Ok(()) => forgotten += 1,
                Err(e) => {
                    failed.get_or_insert(e);
                }
            }
        }
        Ok((forgotten, failed))
    }

    /// `knowledge_forget_source`: delete the record with this id under every
    /// root, its rows, and the stored contradiction checks that quote it.
    /// The source is a candidate again afterwards.
    pub(crate) fn forget_source(&self, id: &str) -> Result<(), String> {
        if !records::is_valid_id(id) {
            return Err(format!("Invalid knowledge source id: {}", id));
        }
        self.state.with_db(&self.roots, |conn| {
            // Asked before its rows go: the topics whose checks may quote it.
            let topics = db::source_topic_keys(conn, id)?;
            let mut failed: Option<String> = None;
            for root in &self.roots {
                if let Err(e) = records::delete_record(root, id) {
                    failed = Some(e);
                }
                // An evicted record on an older macOS is a stub beside it.
                let _ = std::fs::remove_file(records::stub_path(root, id));
            }
            // A record that could not be deleted would only come back with
            // the next reconcile: report it and leave its rows.
            if let Some(e) = failed {
                return Err(e);
            }
            db::in_transaction(conn, || {
                db::remove_record(conn, id)?;
                db::remove_orphan_topics(conn)?;
                Ok(())
            })?;
            self.forget_checks(conn, &[id], &topics)
        })
    }

    /// Delete the stored contradiction checks that keep something of the
    /// sources `gone`, whose records and rows have just been removed: a
    /// check holds the text of the claims it found to disagree and the
    /// model's sentence about them. `topics` are the keys of the topics
    /// those sources were filed under.
    ///
    /// - A check that names one of the sources goes, whatever topic it is
    ///   of. The whole of it: the topic's claims are no longer the ones that
    ///   were checked.
    /// - The check of a topic that no source is left for goes: nothing
    ///   would ever show it or replace it again.
    /// - So does the check of one of `topics` that cannot be read to see
    ///   which of the two it is.
    fn forget_checks(&self, conn: &Connection, gone: &[&str], topics: &[String]) -> Result<(), String> {
        let mut failed: Option<String> = None;
        for key in topics {
            if db::topic_name(conn, key)?.is_some() {
                continue;
            }
            for root in &self.roots {
                if let Err(e) = checks::delete_check(root, key) {
                    failed.get_or_insert(e);
                }
            }
        }
        let gone: HashSet<&str> = gone.iter().copied().collect();
        if let Err(e) = checks::delete_citing(&self.roots, &gone, topics, &RealFs) {
            failed.get_or_insert(e);
        }
        match failed {
            Some(e) => Err(e),
            None => Ok(()),
        }
    }
}

// ---- Tauri commands ----

/// The command context over the app's managed state, or `knowledge:not-ready`
/// while the frontend has not reported the library roots.
///
/// Until it has, `IndexState::library_roots` answers with the `~/Notesage`
/// fallback, which for an iCloud or custom library is the wrong folder: a
/// reconcile against it would drop every row as "its record is gone", and a
/// save would put its record where nothing syncs it. So before the roots are
/// known no command does anything: no reconcile, no database write, no record.
///
/// The index is only asked for the roots and for handles here; no index lock
/// outlives this function.
fn ctx_from<'a>(knowledge: &'a KnowledgeState, index: &IndexState) -> Result<Ctx<'a>, String> {
    if !index.library_roots_reported() {
        return Err(ERR_NOT_READY.to_string());
    }
    Ok(Ctx {
        state: knowledge,
        roots: index.library_roots(),
        index: IndexLookup::from_state(index),
    })
}

/// Run `work` with the command context built from the app's managed state.
fn with_ctx<T>(app: &AppHandle, work: impl FnOnce(&Ctx<'_>) -> Result<T, String>) -> Result<T, String> {
    let knowledge = app.state::<KnowledgeState>();
    let index = app.state::<IndexState>();
    work(&ctx_from(knowledge.inner(), index.inner())?)
}

/// Ask iCloud for records that are in the library but not on this Mac, so a
/// later reconcile can read them. Only asks: it returns once the requests are
/// made, and nothing here waits for or reads a record.
fn request_record_downloads(files: &[PathBuf]) {
    for file in files.iter().take(MAX_DOWNLOAD_REQUESTS) {
        if let Err(e) = crate::commands::sync::request_icloud_download(file) {
            log::debug!(target: "notesage::knowledge",
                "Could not ask iCloud for {}: {}", file.display(), e);
        }
    }
}

fn emit_changed(app: &AppHandle, source_id: Option<&str>) {
    let _ = app.emit(EVENT_CHANGED, serde_json::json!({ "sourceId": source_id }));
    // New claims have to be made findable by meaning (when that is in use).
    #[cfg(not(target_os = "ios"))]
    meaning::kick(app);
}

/// Documents under `folders` (recursively) that can be digested and have no
/// record for their current content, newest first, at most `limit`.
#[tauri::command]
pub async fn knowledge_candidates(
    app: AppHandle,
    folders: Vec<ScopeFolder>,
    options: Option<CandidateOptions>,
    limit: u32,
) -> Result<Vec<Candidate>, String> {
    // Off the async workers, like every command here: file I/O and SQLite.
    run_blocking(move || with_ctx(&app, |ctx| ctx.candidates(&folders, &options.unwrap_or_default(), limit))).await
}

/// The text the document at `path` is digested from, with its id. For a PDF
/// the text is read in the app window: without `text` the answer has
/// `needsText` set and no text; with it, the text as it will be verified
/// against. Errors: `knowledge:unsupported`, `knowledge:not-downloaded`.
#[tauri::command]
pub async fn knowledge_source_text(
    app: AppHandle,
    path: String,
    text: Option<String>,
    audience: Audience,
) -> Result<SourceText, String> {
    run_blocking(move || with_ctx(&app, |ctx| ctx.source_text(&path, text.as_deref(), Some(&audience)))).await
}

/// Verify and store a digest for the document at `path`, whose content must
/// still be the content `id` was computed from (else `knowledge:changed`).
/// `text` is required for a PDF (else `knowledge:no-text`): the text the
/// digest was made from, as given to `knowledge_source_text`.
/// `knowledge:not-downloaded` when the source already has a record that is
/// not on this Mac or cannot be read now: nothing is written, try later.
#[tauri::command]
pub async fn knowledge_save_digest(
    app: AppHandle,
    path: String,
    id: String,
    digest: DigestInput,
    text: Option<String>,
    recognized: Option<bool>,
) -> Result<SavedDigest, String> {
    let emitter = app.clone();
    let recognized = recognized.unwrap_or(false);
    let saved = run_blocking(move || {
        with_ctx(&app, |ctx| ctx.save_digest_as(&path, &id, digest, text.as_deref(), recognized))
    })
    .await?;
    emit_changed(&emitter, Some(&saved.id));
    Ok(saved)
}

/// Record that the document at `path` should not be offered for digesting
/// again (until it changes, or the record is forgotten). Errors:
/// `knowledge:changed`, `knowledge:not-downloaded` (its record is there but
/// cannot be read now).
#[tauri::command]
pub async fn knowledge_mark_skipped(app: AppHandle, path: String, id: String, reason: String) -> Result<(), String> {
    let emitter = app.clone();
    let source = id.clone();
    let found_digest = run_blocking(move || with_ctx(&app, |ctx| ctx.mark_skipped(&path, &id, &reason))).await?;
    if found_digest {
        // The source turned out to have a digest this Mac had not read yet.
        emit_changed(&emitter, Some(&source));
    }
    Ok(())
}

/// Reconcile the database with the record files now (records arrive from
/// other devices through iCloud) and return the counts.
#[tauri::command]
pub async fn knowledge_sync(app: AppHandle) -> Result<KnowledgeOverview, String> {
    let emitter = app.clone();
    let report = run_blocking(move || {
        let report = with_ctx(&app, |ctx| ctx.sync())?;
        // After the knowledge lock is released: this calls into Foundation.
        request_record_downloads(&report.not_downloaded);
        Ok(report)
    })
    .await?;
    if report.changed {
        emit_changed(&emitter, None);
    }
    Ok(report.overview)
}

#[tauri::command]
pub async fn knowledge_overview(app: AppHandle) -> Result<KnowledgeOverview, String> {
    run_blocking(move || with_ctx(&app, |ctx| ctx.overview())).await
}

#[tauri::command]
pub async fn knowledge_topics(app: AppHandle, query: Option<String>, limit: u32) -> Result<Vec<TopicSummary>, String> {
    run_blocking(move || with_ctx(&app, |ctx| ctx.topics(query.as_deref(), limit))).await
}

#[tauri::command]
pub async fn knowledge_topic_names(app: AppHandle, limit: u32, audience: Audience) -> Result<Vec<String>, String> {
    run_blocking(move || with_ctx(&app, |ctx| ctx.topic_names(limit, Some(&audience)))).await
}

/// One topic's page. With an `audience` (the page is for a model, not for
/// the screen) it comes without the statements and documents of projects
/// locked to another AI connection, and without related topics.
#[tauri::command]
pub async fn knowledge_topic(
    app: AppHandle,
    name: String,
    audience: Option<Audience>,
) -> Result<Option<TopicPage>, String> {
    run_blocking(move || with_ctx(&app, |ctx| ctx.topic(&name, audience.as_ref()))).await
}

#[tauri::command]
pub async fn knowledge_for_source(app: AppHandle, path: String) -> Result<Option<SourceDigest>, String> {
    run_blocking(move || with_ctx(&app, |ctx| ctx.for_source(&path))).await
}

#[tauri::command]
pub async fn knowledge_for_sources(app: AppHandle, paths: Vec<String>) -> Result<HashMap<String, SourceBrief>, String> {
    run_blocking(move || with_ctx(&app, |ctx| ctx.for_sources(&paths))).await
}

/// Full-text search over claims. Normally every word has to match (the last
/// one as a prefix); with `match_any` one word is enough and claims with
/// more of them come first, which is what a question asked in a sentence
/// needs.
///
/// With an `audience` (the results are for a model, not for the screen),
/// claims from documents in a project locked to another AI connection are
/// left out.
#[tauri::command]
pub async fn knowledge_search(
    app: AppHandle,
    query: String,
    limit: u32,
    match_any: Option<bool>,
    audience: Option<Audience>,
) -> Result<Vec<ClaimHit>, String> {
    run_blocking(move || {
        with_ctx(&app, |ctx| ctx.search(&query, limit, match_any.unwrap_or(false), audience.as_ref()))
    })
    .await
}

/// How many of the topic's documents lie in a project locked to an AI
/// connection other than `audience`'s. Not zero: the topic's statements must
/// not be sent to that connection. Errors: `knowledge:no-topic`.
#[tauri::command]
pub async fn knowledge_topic_withheld(app: AppHandle, name: String, audience: Audience) -> Result<u32, String> {
    run_blocking(move || with_ctx(&app, |ctx| ctx.topic_withheld(&name, &audience))).await
}

/// Make the topic `from` part of the topic `into` (which may be a new name).
/// Returns the name of the topic it is part of afterwards. Errors:
/// `knowledge:no-topic` when `from` is not a topic.
#[tauri::command]
pub async fn knowledge_merge_topics(app: AppHandle, from: String, into: String) -> Result<String, String> {
    let emitter = app.clone();
    let name = run_blocking(move || with_ctx(&app, |ctx| ctx.merge_topics(&from, &into))).await?;
    emit_changed(&emitter, None);
    Ok(name)
}

/// Make a name that was merged into another topic a topic of its own again.
#[tauri::command]
pub async fn knowledge_unmerge_topic(app: AppHandle, name: String) -> Result<bool, String> {
    let emitter = app.clone();
    let removed = run_blocking(move || with_ctx(&app, |ctx| ctx.unmerge_topic(&name))).await?;
    if removed {
        emit_changed(&emitter, None);
    }
    Ok(removed)
}

/// Show the topic `name` as `new_name`. Returns the name it has afterwards.
/// Errors: `knowledge:no-topic`, and `knowledge:topic-exists` when the new
/// name is another topic already (merge them instead).
#[tauri::command]
pub async fn knowledge_rename_topic(app: AppHandle, name: String, new_name: String) -> Result<String, String> {
    let emitter = app.clone();
    let renamed = run_blocking(move || with_ctx(&app, |ctx| ctx.rename_topic(&name, &new_name))).await?;
    emit_changed(&emitter, None);
    Ok(renamed)
}

/// Store the result of checking the topic `name` for contradictions.
/// `fingerprint` is the one its page had when it was checked; a topic whose
/// claims have changed since refuses with `knowledge:changed`.
#[tauri::command]
pub async fn knowledge_save_topic_check(
    app: AppHandle,
    name: String,
    fingerprint: String,
    check: CheckInput,
) -> Result<u32, String> {
    let emitter = app.clone();
    let kept = run_blocking(move || with_ctx(&app, |ctx| ctx.save_topic_check(&name, &fingerprint, check))).await?;
    emit_changed(&emitter, None);
    Ok(kept)
}

/// Forget the stored contradiction check of the topic `name`.
#[tauri::command]
pub async fn knowledge_clear_topic_check(app: AppHandle, name: String) -> Result<bool, String> {
    let emitter = app.clone();
    let removed = run_blocking(move || with_ctx(&app, |ctx| ctx.clear_topic_check(&name))).await?;
    if removed {
        emit_changed(&emitter, None);
    }
    Ok(removed)
}

/// What in the knowledge needs looking at: sources whose document is gone or
/// has changed, documents that were set aside, topics that look like
/// duplicates, the merges that were made and the topics whose sources
/// disagree.
#[tauri::command]
pub async fn knowledge_health(app: AppHandle) -> Result<HealthReport, String> {
    run_blocking(move || with_ctx(&app, |ctx| ctx.health())).await
}

#[tauri::command]
pub async fn knowledge_forget_source(app: AppHandle, id: String) -> Result<(), String> {
    let emitter = app.clone();
    let forgotten = id.clone();
    run_blocking(move || with_ctx(&app, |ctx| forgetting_vectors(ctx, || ctx.forget_source(&id)))).await?;
    emit_changed(&emitter, Some(&forgotten));
    Ok(())
}

/// Run `action`, which forgets documents, and delete what search by meaning
/// kept of their claims (see `meaning::forgetting`).
fn forgetting_vectors<T>(ctx: &Ctx<'_>, action: impl FnOnce() -> T) -> T {
    #[cfg(not(target_os = "ios"))]
    {
        meaning::forgetting(meaning::global(), ctx, action)
    }
    #[cfg(target_os = "ios")]
    {
        let _ = ctx;
        action()
    }
}

/// The most used topics and which of them share documents: what the map on
/// the Knowledge screen is drawn from. At most `max_topics` topics (400 at
/// the very most) and `max_links` links (4000); the totals say what was left
/// out.
#[tauri::command]
pub async fn knowledge_topic_map(app: AppHandle, max_topics: u32, max_links: u32) -> Result<TopicMap, String> {
    run_blocking(move || with_ctx(&app, |ctx| ctx.topic_map(max_topics, max_links))).await
}

/// How many documents inside `folder` (an absolute path) have been read.
#[tauri::command]
pub async fn knowledge_folder_sources(app: AppHandle, folder: String) -> Result<u32, String> {
    run_blocking(move || with_ctx(&app, |ctx| ctx.folder_sources(&folder))).await
}

/// Forget what was learned from every document inside `folder` (an absolute
/// path). Returns how many documents were forgotten. They are candidates
/// again afterwards, unless the folder is left out of the reading.
#[tauri::command]
pub async fn knowledge_forget_folder(app: AppHandle, folder: String) -> Result<u32, String> {
    let emitter = app.clone();
    let (forgotten, failed) =
        run_blocking(move || with_ctx(&app, |ctx| forgetting_vectors(ctx, || ctx.forget_folder(&folder)))).await?;
    // Also when one could not be forgotten: the others are gone, and the
    // screen has to stop showing them.
    if forgotten > 0 {
        emit_changed(&emitter, None);
    }
    match failed {
        Some(e) => Err(e),
        None => Ok(forgotten),
    }
}

#[cfg(test)]
mod tests;
