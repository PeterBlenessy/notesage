//! The knowledge database (`~/.notesage/knowledge.db`).
//!
//! Derived, per device, rebuildable: everything in it comes from the record
//! files (`records.rs`), which are the durable truth and travel with the
//! library. Deleting the database loses nothing; the next reconcile
//! ([`sync_records`]) fills it again. It is plain SQLite on purpose: topics,
//! claims and the tables that join them, plus an FTS5 table over the claims.
//!
//! Everything here is a plain function over a `&Connection`, so it is tested
//! without a Tauri app. Nothing here touches the document index: resolving a
//! source to the file it currently lives in happens in `mod.rs`, after the
//! knowledge connection has been released.

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Duration;

use super::aliases::{self, AliasError, MAX_ALIAS_HOPS};
use super::records::{
    self, clean_topic_name, coerce_topic_kind, topic_key, ClaimRecord, RecordError, SourceRecord,
    TopicEntry,
};
use crate::index::fs_access::FileAccess;

/// Bump when a table or column changes. The database is derived, so there are
/// no migrations: on a mismatch every table is dropped and the next reconcile
/// rebuilds them from the records.
const SCHEMA_VERSION: i32 = 4;

/// A record file that was read and is a digest: its rows are in `sources`.
const STATE_SOURCE: &str = "source";
/// A record that only marks its source as "do not offer again".
const STATE_SKIPPED: &str = "skipped";
/// A record file that was read in full and is not a record. Remembered with
/// its mtime so it is not read (and warned about) again until it changes.
pub(crate) const STATE_REJECTED: &str = "rejected";
/// A record written by a newer build. Never overwritten by this one.
pub(crate) const STATE_NEWER: &str = "newer";
/// A record that is in the library but whose content iCloud has not
/// downloaded to this Mac, and that was never read here. Its source counts as
/// done; what the record says is not known yet.
pub(crate) const STATE_NOT_DOWNLOADED: &str = "not-downloaded";
/// A record file that could not be read when it was last tried, and that was
/// never read here before. Its source counts as done.
pub(crate) const STATE_UNREADABLE: &str = "unreadable";

/// The modification time stored for a record whose file has not been read
/// successfully: no file has it, so every reconcile looks at the record again.
const UNREAD_MTIME: i64 = i64::MIN;

/// Open or create the knowledge database at `db_path`: WAL, a busy timeout,
/// foreign keys, and the schema (rebuilt when its version differs).
pub(crate) fn open_or_create(db_path: &Path) -> Result<Connection, String> {
    if let Some(parent) = db_path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create directory for knowledge DB: {}", e))?;
    }

    let conn = Connection::open(db_path)
        .map_err(|e| format!("Failed to open knowledge DB at {}: {}", db_path.display(), e))?;

    conn.busy_timeout(Duration::from_millis(5000))
        .map_err(|e| format!("Failed to set busy timeout: {}", e))?;
    conn.pragma_update(None, "journal_mode", "WAL")
        .map_err(|e| format!("Failed to set WAL mode: {}", e))?;
    conn.pragma_update(None, "foreign_keys", "ON")
        .map_err(|e| format!("Failed to enable foreign keys: {}", e))?;

    let version: i32 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(|e| format!("Failed to read knowledge schema version: {}", e))?;
    if version != SCHEMA_VERSION {
        if version != 0 {
            log::info!(target: "notesage::knowledge",
                "Knowledge schema changed ({} → {}), rebuilding from records", version, SCHEMA_VERSION);
        }
        conn.execute_batch(DROP_SQL)
            .map_err(|e| format!("Failed to drop the old knowledge schema: {}", e))?;
        conn.execute_batch(SCHEMA_SQL)
            .map_err(|e| format!("Failed to create knowledge schema: {}", e))?;
        conn.pragma_update(None, "user_version", SCHEMA_VERSION)
            .map_err(|e| format!("Failed to set knowledge schema version: {}", e))?;
    }
    // Not part of the versioned schema: a database made before files were
    // looked up by their hash gets it too, without being rebuilt.
    conn.execute_batch("CREATE INDEX IF NOT EXISTS idx_file_hashes_id ON file_hashes(id)")
        .map_err(|e| format!("Failed to index the remembered file hashes: {}", e))?;

    // Derived and rebuildable per device, like the index databases.
    crate::index::icloud::exclude_from_icloud(db_path);

    Ok(conn)
}

// ---- Row types ----

/// A digested source as the database holds it: where its record says it is,
/// not where the file is now (that is resolved in `mod.rs`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SourceRow {
    pub id: String,
    /// The library root the record was found under.
    pub root: String,
    /// The recorded path made absolute against `root`. `None` when the
    /// record has no path this build follows (see `records::confined_path`).
    pub abs_path: Option<String>,
    pub title: String,
    pub url: Option<String>,
    pub kind: String,
    pub digested_at: String,
    pub model: String,
    pub summary: String,
    pub dropped: u32,
    /// The text was recognised in pictures of the pages.
    pub recognized: bool,
}

/// A claim with the source it comes from.
#[derive(Debug, Clone)]
pub(crate) struct ClaimRow {
    pub text: String,
    pub quote: String,
    pub start: u64,
    /// The page the quote is on (1-based), when it was noted.
    pub page: Option<u32>,
    pub topics: Vec<String>,
    pub source: SourceRow,
}

/// Everything a topic's page shows, sources unresolved.
#[derive(Debug, Clone)]
pub(crate) struct TopicPageRows {
    pub name: String,
    pub kind: String,
    pub claims: Vec<ClaimRow>,
    pub sources: Vec<SourceRow>,
    pub related: Vec<RelatedTopic>,
    /// Names that were merged into this topic.
    pub merged: Vec<String>,
}

/// One source's digest, source unresolved.
#[derive(Debug, Clone)]
pub(crate) struct SourceDigestRows {
    pub source: SourceRow,
    pub topics: Vec<TopicEntry>,
    pub claims: Vec<ClaimRecord>,
}

/// Counts for the whole knowledge base. Skipped sources are not counted.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeOverview {
    pub sources: u32,
    pub topics: u32,
    pub claims: u32,
}

/// One row of the topic list.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TopicSummary {
    pub name: String,
    pub kind: String,
    pub claim_count: u32,
    pub source_count: u32,
    /// The newest `digestedAt` among the topic's sources.
    pub last_seen: String,
}

/// A topic that shares sources with another.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RelatedTopic {
    pub name: String,
    pub kind: String,
    /// How many sources the two topics have in common.
    pub shared: u32,
}

/// Two topics that share sources.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TopicLink {
    pub a: String,
    pub b: String,
    /// How many sources the two topics have in common.
    pub shared: u32,
}

/// What the map of topics is drawn from.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TopicMap {
    /// Most used first.
    pub topics: Vec<TopicSummary>,
    /// Links among `topics`, most shared first.
    pub links: Vec<TopicLink>,
    /// How many topics there are, listed or not.
    pub total_topics: u32,
    /// How many links there are among `topics`, listed or not.
    pub total_links: u32,
}

/// What a list row shows for a digested document.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceBrief {
    pub summary: String,
    pub topics: Vec<String>,
    pub claim_count: u32,
}

/// What a reconcile changed.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub(crate) struct SyncOutcome {
    /// Records that were not in the database.
    pub added: usize,
    /// Records whose file changed since it was last read.
    pub updated: usize,
    /// Records whose file is gone.
    pub removed: usize,
    /// Record files read during this pass (0 when nothing changed).
    pub read: usize,
    /// Records that are not downloaded and have never been read on this Mac:
    /// their sources count as done, but what they say is unknown until iCloud
    /// delivers them. Alias files that are not downloaded are listed too.
    pub not_downloaded: Vec<PathBuf>,
    /// The set of topic merges changed (an alias file arrived, changed or
    /// went away), so which topic a claim is under may have changed.
    pub aliases_changed: bool,
}

impl SyncOutcome {
    pub(crate) fn changed(&self) -> bool {
        self.aliases_changed || self.added + self.updated + self.removed > 0
    }
}

// ---- Paths ----

/// The recorded path joined onto the root it was recorded under, or `None`
/// when it is not a path that stays inside that root (absolute, `..`, empty).
pub(crate) fn abs_path_of(root: &str, recorded: &str) -> Option<String> {
    let recorded = records::confined_path(recorded)?;
    Some(Path::new(root).join(recorded).to_string_lossy().to_string())
}

/// `path` relative to `root` with forward slashes, or `None` when it is not
/// inside it.
pub(crate) fn relative_path(root: &Path, path: &Path) -> Option<String> {
    let rest = path.strip_prefix(root).ok()?;
    let parts: Vec<String> = rest
        .components()
        .map(|c| c.as_os_str().to_string_lossy().to_string())
        .collect();
    (!parts.is_empty()).then(|| parts.join("/"))
}

// ---- Writes ----

fn sql<T>(result: rusqlite::Result<T>, what: &str) -> Result<T, String> {
    result.map_err(|e| format!("Knowledge DB: {}: {}", what, e))
}

/// Run `work` in a transaction of its own, or inside the one already open.
pub(crate) fn in_transaction<T>(
    conn: &Connection,
    work: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    if !conn.is_autocommit() {
        return work();
    }
    sql(conn.execute_batch("BEGIN IMMEDIATE"), "begin")?;
    match work() {
        Ok(value) => match conn.execute_batch("COMMIT") {
            Ok(()) => Ok(value),
            Err(e) => {
                let _ = conn.execute_batch("ROLLBACK");
                Err(format!("Knowledge DB: commit: {}", e))
            }
        },
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK");
            Err(e)
        }
    }
}

/// Remove a source's rows (its claims, their topic links and full-text rows)
/// while leaving its bookkeeping row and the topics in place.
fn remove_source_rows(conn: &Connection, id: &str) -> Result<(), String> {
    sql(
        conn.execute(
            "DELETE FROM claims_fts WHERE rowid IN (SELECT id FROM claims WHERE source_id = ?1)",
            [id],
        ),
        "delete full-text rows",
    )?;
    // Claims, claim_topics and source_topics go with it (ON DELETE CASCADE).
    sql(conn.execute("DELETE FROM sources WHERE id = ?1", [id]), "delete source")?;
    sql(conn.execute("DELETE FROM skipped WHERE id = ?1", [id]), "delete skip note")?;
    Ok(())
}

/// Forget everything the database holds about a record. Topics it leaves
/// without a source are removed by [`remove_orphan_topics`].
pub(crate) fn remove_record(conn: &Connection, id: &str) -> Result<(), String> {
    remove_source_rows(conn, id)?;
    sql(conn.execute("DELETE FROM records WHERE id = ?1", [id]), "delete record")?;
    Ok(())
}

/// Delete topics no source refers to any more.
pub(crate) fn remove_orphan_topics(conn: &Connection) -> Result<usize, String> {
    sql(
        conn.execute(
            "DELETE FROM topics WHERE id NOT IN (SELECT topic_id FROM source_topics)",
            [],
        ),
        "delete orphan topics",
    )
}

/// Where the alias with `key` points: the key and the display name of the
/// topic it was merged into.
fn alias_target(conn: &Connection, key: &str) -> Result<Option<(String, String)>, String> {
    sql(
        // A row whose two keys are the same is a spelling, not a merge.
        conn.prepare_cached("SELECT into_key, into_name FROM topic_aliases WHERE key = ?1 AND into_key != key")
            .and_then(|mut stmt| stmt.query_row([key], |row| Ok((row.get(0)?, row.get(1)?))).optional()),
        "read topic alias",
    )
}

/// The spelling the user chose for the topic with `key`, when they chose one
/// (a rename that changes nothing but case or spacing).
fn spelling(conn: &Connection, key: &str) -> Result<Option<String>, String> {
    sql(
        conn.prepare_cached("SELECT into_name FROM topic_aliases WHERE key = ?1 AND into_key = key")
            .and_then(|mut stmt| stmt.query_row([key], |row| row.get(0)).optional()),
        "read topic spelling",
    )
}

/// The topic `name` stands for once merges are followed: its key and the name
/// it is shown under. A name nothing was merged away from is its own topic,
/// in the spelling given.
///
/// Merges chain (A into B, B into C) and are followed up to
/// [`MAX_ALIAS_HOPS`]. Two devices can each merge one name into the other,
/// and iCloud delivers both files: such a ring has no end to follow to, so
/// every name in it resolves to the one whose key sorts first. That is the
/// same answer whichever name the walk started from.
///
/// The topic it ends at is named the way the user spelled it, when they
/// renamed it ([`spelling`]).
pub(crate) fn canonical_topic(conn: &Connection, name: &str) -> Result<(String, String), String> {
    let (key, name) = merge_target(conn, name)?;
    match spelling(conn, &key)? {
        Some(chosen) => Ok((key, chosen)),
        None => Ok((key, name)),
    }
}

/// [`canonical_topic`] before the user's spelling is applied.
fn merge_target(conn: &Connection, name: &str) -> Result<(String, String), String> {
    let name = clean_topic_name(name);
    let key = topic_key(&name);
    let mut walked: Vec<(String, String)> = vec![(key, name)];
    for _ in 0..MAX_ALIAS_HOPS {
        let Some(last) = walked.last() else { break };
        let Some((next_key, next_name)) = alias_target(conn, &last.0)? else { break };
        if let Some(start) = walked.iter().position(|(key, _)| *key == next_key) {
            let ring = &walked[start..];
            let first = ring.iter().min_by(|a, b| a.0.cmp(&b.0)).cloned();
            return Ok(first.unwrap_or_else(|| walked[0].clone()));
        }
        walked.push((next_key, next_name));
    }
    Ok(walked.pop().unwrap_or_default())
}

/// The row of the topic with exactly this key, created if it does not exist.
/// The spelling it was first seen with is kept. So is its kind, with one
/// exception: `other` is what a topic gets when nothing said what it is (a
/// claim naming it, an unknown kind), so the first specific kind replaces it.
/// Without that, which kind a topic has would depend on the order its sources
/// were read in.
fn topic_row(conn: &Connection, key: &str, name: &str, kind: &str) -> Result<i64, String> {
    sql(
        conn.execute(
            "INSERT INTO topics (key, name, kind) VALUES (?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET kind = excluded.kind
             WHERE topics.kind = 'other' AND excluded.kind != 'other'",
            params![key, name, coerce_topic_kind(kind)],
        ),
        "insert topic",
    )?;
    sql(
        conn.query_row("SELECT id FROM topics WHERE key = ?1", [key], |row| row.get(0)),
        "read topic id",
    )
}

/// The topic `name` stands for, created if it does not exist. A topic's
/// identity is its name without regard to case or spacing, after the merges
/// the user made ([`canonical_topic`]) are followed.
fn topic_id(conn: &Connection, name: &str, kind: &str) -> Result<Option<i64>, String> {
    if clean_topic_name(name).is_empty() {
        return Ok(None);
    }
    let (key, name) = canonical_topic(conn, name)?;
    Ok(Some(topic_row(conn, &key, &name, kind)?))
}

/// The spelling the topic with `key` is stored under, when there is one.
pub(crate) fn topic_name(conn: &Connection, key: &str) -> Result<Option<String>, String> {
    sql(
        conn.query_row("SELECT name FROM topics WHERE key = ?1", [key], |row| row.get(0))
            .optional(),
        "read topic name",
    )
}

// ---- Merges ----

/// Move what is filed under a topic that has been merged away to the topic it
/// is part of now, and drop the merged one. Returns how many topics that was.
///
/// This is what makes a merge take effect at once, and for records that
/// cannot be read again right now (not downloaded). Undoing a merge is the
/// other direction and cannot be done from the rows: it takes reading the
/// records again, which [`sync_aliases`] arranges.
fn apply_aliases(conn: &Connection) -> Result<usize, String> {
    let merged: Vec<(i64, String, String, String)> = {
        let mut stmt = sql(
            conn.prepare(
                "SELECT t.id, t.key, t.name, t.kind FROM topics t
                 WHERE t.key IN (SELECT key FROM topic_aliases WHERE into_key != key) ORDER BY t.id",
            ),
            "prepare",
        )?;
        let rows = sql(
            stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))),
            "query merged topics",
        )?;
        sql(rows.collect(), "read merged topics")?
    };
    let mut moved = 0;
    for (id, key, name, kind) in merged {
        let (target_key, target_name) = canonical_topic(conn, &name)?;
        if target_key == key {
            continue; // The end of a ring: this is the name the others resolve to.
        }
        let target = topic_row(conn, &target_key, &target_name, &kind)?;
        sql(
            conn.execute(
                "INSERT OR IGNORE INTO claim_topics (claim_id, topic_id)
                 SELECT claim_id, ?2 FROM claim_topics WHERE topic_id = ?1",
                params![id, target],
            ),
            "move claims to the merged topic",
        )?;
        sql(
            conn.execute(
                "INSERT OR IGNORE INTO source_topics (source_id, topic_id)
                 SELECT source_id, ?2 FROM source_topics WHERE topic_id = ?1",
                params![id, target],
            ),
            "move sources to the merged topic",
        )?;
        // Its links go with it (ON DELETE CASCADE).
        sql(conn.execute("DELETE FROM topics WHERE id = ?1", [id]), "delete merged topic")?;
        moved += 1;
    }
    // A topic the user renamed is shown the way they spelled it.
    sql(
        conn.execute(
            "UPDATE topics SET name = (
                SELECT a.into_name FROM topic_aliases a WHERE a.key = topics.key AND a.into_key = a.key
             )
             WHERE key IN (SELECT key FROM topic_aliases WHERE into_key = key)",
            [],
        ),
        "apply topic spellings",
    )?;
    Ok(moved)
}

/// What [`sync_aliases`] found.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct AliasSync {
    /// The set of merges in the database changed.
    pub changed: bool,
    /// Alias files that are not downloaded and have never been read here.
    pub not_downloaded: Vec<PathBuf>,
}

/// Bring the merges the database knows in line with the alias files under
/// `roots`, the way [`sync_records`] does for records: one `stat` per file
/// when nothing changed, and never a read of a file that is not downloaded.
///
/// - A new alias is taken in and applied to the rows at once.
/// - An alias that is gone, or now says something else, is an undone merge.
///   The rows cannot be taken apart again, so every digest is marked to be
///   read again; the record pass that follows does that. A record that is
///   not downloaded then keeps its topics as they were until it arrives.
/// - An alias that is not downloaded keeps the merge it had here; one that
///   was never read here is asked for and applied when it arrives.
/// - A file that is not an alias, or was written by a newer build, is no
///   merge.
pub(crate) fn sync_aliases(conn: &Connection, roots: &[PathBuf], fs: &dyn FileAccess) -> Result<AliasSync, String> {
    let known: HashMap<String, (String, i64)> = {
        let mut stmt = sql(conn.prepare("SELECT id, root, file_mtime FROM topic_aliases"), "prepare")?;
        let rows = sql(
            stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, (row.get(1)?, row.get(2)?)))),
            "query topic aliases",
        )?;
        sql(rows.collect(), "read topic aliases")?
    };

    let listing = aliases::list(roots, fs);
    let mut outcome = AliasSync::default();
    let mut seen: HashSet<&str> = HashSet::new();
    let mut taken: Vec<(&aliases::ListedAlias, aliases::AliasRecord)> = Vec::new();
    let mut dropped: Vec<String> = Vec::new();
    for item in &listing.files {
        seen.insert(item.id.as_str());
        let row = known.get(&item.id);
        if item.dataless {
            if row.is_none() {
                outcome.not_downloaded.push(item.file.clone());
            }
            continue;
        }
        if row.is_some_and(|(root, mtime)| *root == item.root && *mtime == item.mtime_ns) {
            continue;
        }
        match aliases::read_alias(&item.file, fs) {
            Ok(alias) => taken.push((item, alias)),
            // Says nothing about the alias: what is known of it stays.
            Err(AliasError::Unreadable(error)) => {
                log::debug!(target: "notesage::knowledge",
                    "Topic alias {} could not be read: {}", item.file.display(), error);
            }
            Err(error) => {
                if row.is_some() {
                    log::warn!(target: "notesage::knowledge",
                        "Topic alias {} is no longer one: {}", item.file.display(), error);
                    dropped.push(item.id.clone());
                } else {
                    log::debug!(target: "notesage::knowledge",
                        "Ignoring {}: {}", item.file.display(), error);
                }
            }
        }
    }
    for (id, (root, _)) in &known {
        if !seen.contains(id.as_str()) && !listing.unlisted_roots.contains(root) {
            dropped.push(id.clone());
        }
    }
    if taken.is_empty() && dropped.is_empty() {
        return Ok(outcome);
    }

    in_transaction(conn, || {
        let mut undone = !dropped.is_empty();
        for id in &dropped {
            sql(conn.execute("DELETE FROM topic_aliases WHERE id = ?1", [id]), "delete topic alias")?;
        }
        for (item, alias) in &taken {
            let key = topic_key(&alias.name);
            let into_key = topic_key(&alias.into);
            let before: Option<String> = sql(
                conn.query_row("SELECT into_key FROM topic_aliases WHERE id = ?1", [&item.id], |row| row.get(0))
                    .optional(),
                "read topic alias",
            )?;
            // The same merge under a new modification time changes nothing.
            if before.as_ref().is_some_and(|before| *before != into_key) {
                undone = true;
            }
            sql(
                conn.execute(
                    "INSERT INTO topic_aliases (id, root, file_mtime, key, name, into_key, into_name, merged_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                     ON CONFLICT(id) DO UPDATE SET
                        root = excluded.root,
                        file_mtime = excluded.file_mtime,
                        key = excluded.key,
                        name = excluded.name,
                        into_key = excluded.into_key,
                        into_name = excluded.into_name,
                        merged_at = excluded.merged_at",
                    params![item.id, item.root, item.mtime_ns, key, alias.name, into_key, alias.into, alias.merged_at],
                ),
                "upsert topic alias",
            )?;
        }
        if undone {
            sql(
                conn.execute(
                    "UPDATE records SET record_mtime = ?1 WHERE state = ?2",
                    params![UNREAD_MTIME, STATE_SOURCE],
                ),
                "mark records to be read again",
            )?;
        }
        apply_aliases(conn)?;
        remove_orphan_topics(conn)?;
        Ok(())
    })?;
    log::info!(target: "notesage::knowledge",
        "Topic merges reconciled: {} read, {} gone", taken.len(), dropped.len());
    outcome.changed = true;
    Ok(outcome)
}

/// The names merged into the topic with `key`, directly or through another
/// merged name, in alphabetical order.
pub(crate) fn merged_names(conn: &Connection, key: &str) -> Result<Vec<String>, String> {
    let all: Vec<String> = {
        let mut stmt = sql(conn.prepare("SELECT name FROM topic_aliases ORDER BY key"), "prepare")?;
        let rows = sql(stmt.query_map([], |row| row.get::<_, String>(0)), "query topic aliases")?;
        sql(rows.collect(), "read topic aliases")?
    };
    let mut names = Vec::new();
    for name in all {
        if topic_key(&name) != key && canonical_topic(conn, &name)?.0 == key {
            names.push(name);
        }
    }
    Ok(names)
}

fn set_record_state(
    conn: &Connection,
    id: &str,
    root: &str,
    path: &str,
    mtime: i64,
    state: &str,
) -> Result<(), String> {
    // A path this build does not follow is stored as no path at all.
    let path = records::confined_path(path).unwrap_or_default();
    let abs_path = abs_path_of(root, path).unwrap_or_default();
    sql(
        conn.execute(
            "INSERT INTO records (id, root, path, abs_path, record_mtime, state)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(id) DO UPDATE SET
                root = excluded.root,
                path = excluded.path,
                abs_path = excluded.abs_path,
                record_mtime = excluded.record_mtime,
                state = excluded.state",
            params![id, root, path, abs_path, mtime, state],
        ),
        "upsert record",
    )?;
    Ok(())
}

/// Replace everything the database holds for one record with what `record`
/// says. `root` is the library root its file is under and `mtime` that file's
/// modification time (ns), which is what the next reconcile compares.
///
/// A skipped record gets a bookkeeping row only: it is in no query result.
/// Call inside [`in_transaction`]; orphaned topics are left for
/// [`remove_orphan_topics`].
///
/// This is the one way a record's content reaches the database, so it is
/// where a record is held to the limits of a digest ([`records::clamped`])
/// and where its path is confined to its root ([`abs_path_of`]).
pub(crate) fn upsert_record(
    conn: &Connection,
    root: &str,
    record: &SourceRecord,
    mtime: i64,
) -> Result<(), String> {
    let record = &records::clamped(record);
    remove_source_rows(conn, &record.id)?;

    if let Some(reason) = &record.skipped {
        set_record_state(conn, &record.id, root, &record.path, mtime, STATE_SKIPPED)?;
        sql(
            conn.execute(
                "INSERT OR REPLACE INTO skipped (id, title, reason, skipped_at) VALUES (?1, ?2, ?3, ?4)",
                params![record.id, record.title, reason, record.digested_at],
            ),
            "insert skip note",
        )?;
        return Ok(());
    }
    set_record_state(conn, &record.id, root, &record.path, mtime, STATE_SOURCE)?;

    sql(
        conn.execute(
            "INSERT INTO sources (id, root, abs_path, title, url, kind, digested_at, model, summary, dropped, recognized)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            params![
                record.id,
                root,
                abs_path_of(root, &record.path).unwrap_or_default(),
                record.title,
                record.url,
                record.kind,
                record.digested_at,
                record.model,
                record.summary,
                record.dropped,
                record.recognized,
            ],
        ),
        "insert source",
    )?;

    let link_source = |topic: i64| -> Result<(), String> {
        sql(
            conn.execute(
                "INSERT OR IGNORE INTO source_topics (source_id, topic_id) VALUES (?1, ?2)",
                params![record.id, topic],
            ),
            "link source to topic",
        )?;
        Ok(())
    };

    // The source's own list first, so its spelling of a topic is the one kept.
    for topic in &record.topics {
        if let Some(topic) = topic_id(conn, &topic.name, &topic.kind)? {
            link_source(topic)?;
        }
    }

    for (ordinal, claim) in record.claims.iter().enumerate() {
        sql(
            conn.execute(
                "INSERT INTO claims (source_id, ordinal, text, quote, start, page) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![record.id, ordinal as i64, claim.text, claim.quote, claim.start as i64, claim.page],
            ),
            "insert claim",
        )?;
        let claim_id = conn.last_insert_rowid();
        sql(
            conn.execute(
                "INSERT INTO claims_fts (rowid, text, quote, title) VALUES (?1, ?2, ?3, ?4)",
                params![claim_id, claim.text, claim.quote, record.title],
            ),
            "insert full-text row",
        )?;
        for name in &claim.topics {
            // A claim may name a topic the source did not list.
            if let Some(topic) = topic_id(conn, name, "other")? {
                sql(
                    conn.execute(
                        "INSERT OR IGNORE INTO claim_topics (claim_id, topic_id) VALUES (?1, ?2)",
                        params![claim_id, topic],
                    ),
                    "link claim to topic",
                )?;
                link_source(topic)?;
            }
        }
    }
    Ok(())
}

// ---- Bookkeeping reads ----

/// Ids of every source that has a record file, digest or not: a source whose
/// id is here is not offered for digesting again.
pub(crate) fn known_ids(conn: &Connection) -> Result<HashSet<String>, String> {
    let mut stmt = sql(conn.prepare("SELECT id FROM records"), "prepare")?;
    let rows = sql(stmt.query_map([], |row| row.get::<_, String>(0)), "query record ids")?;
    sql(rows.collect(), "read record ids")
}

/// Make sure `id` has a bookkeeping row, so its source counts as done. Used
/// for a record that is on disk but could not be taken in (`state` says why).
/// A row that is already there is left as it is. The record is looked at
/// again by the next reconcile.
pub(crate) fn ensure_known(conn: &Connection, id: &str, root: &str, state: &str) -> Result<(), String> {
    sql(
        conn.execute(
            "INSERT OR IGNORE INTO records (id, root, path, abs_path, record_mtime, state)
             VALUES (?1, ?2, '', '', ?3, ?4)",
            params![id, root, UNREAD_MTIME, state],
        ),
        "insert record placeholder",
    )?;
    Ok(())
}

/// The keys of the topics the source `id` is filed under.
pub(crate) fn source_topic_keys(conn: &Connection, id: &str) -> Result<Vec<String>, String> {
    let mut stmt = sql(
        conn.prepare("SELECT t.key FROM source_topics st JOIN topics t ON t.id = st.topic_id WHERE st.source_id = ?1"),
        "prepare",
    )?;
    let rows = sql(stmt.query_map([id], |row| row.get::<_, String>(0)), "query source topics")?;
    sql(rows.collect(), "read source topics")
}

/// True when `id` has a digest (not merely a skip marker).
pub(crate) fn has_digest(conn: &Connection, id: &str) -> Result<bool, String> {
    sql(
        conn.query_row("SELECT EXISTS(SELECT 1 FROM sources WHERE id = ?1)", [id], |row| row.get(0)),
        "check digest",
    )
}

/// Ids of the other records under `root` that were made for the same path.
/// They may be earlier versions of a document that has since been edited, or
/// another document that used to be at that path and has been moved: the
/// database cannot tell which, so nothing is concluded from this list alone.
pub(crate) fn other_records_for_path(
    conn: &Connection,
    root: &str,
    path: &str,
    except_id: &str,
) -> Result<Vec<String>, String> {
    let Some(path) = records::confined_path(path) else { return Ok(Vec::new()) };
    let mut stmt = sql(
        conn.prepare(
            "SELECT id FROM records
             WHERE root = ?1 AND path = ?2 AND id != ?3 AND state IN ('source', 'skipped')",
        ),
        "prepare",
    )?;
    let rows = sql(
        stmt.query_map(params![root, path, except_id], |row| row.get::<_, String>(0)),
        "query records for path",
    )?;
    sql(rows.collect(), "read records for path")
}

// ---- Reconcile ----

/// The id a pre-Sonoma iCloud stub (`.<id>.json.icloud`) stands for.
fn stub_id(file_name: &str) -> Option<&str> {
    file_name.strip_prefix('.')?.strip_suffix(".json.icloud")
}

/// Bring the database in line with the record files under `roots`.
///
/// For every root, `.notesage/knowledge/sources/*.json` is listed and each
/// file statted. A record whose modification time differs from the one it was
/// last read with (or that is new) is read and its rows replaced; rows whose
/// record file is gone are deleted. When nothing changed that is one `stat`
/// per record and one query, and nothing is written.
///
/// Never deletes or rewrites a record file, and never reads one that iCloud
/// has not downloaded (that would download it). What happens to a record that
/// cannot be taken in:
///
/// - **Not downloaded** (a dataless file or a `.<id>.json.icloud` stub): rows
///   it already has are kept. One that was never read here gets a bookkeeping
///   row, so its source counts as done, and is listed in
///   [`SyncOutcome::not_downloaded`]. It is looked at again by every pass.
/// - **Could not be read** (the read itself failed): the same, and it is
///   read again by every pass. A failed read says nothing about the record.
/// - **Not a record** (read in full, but invalid JSON or a wrong id) or
///   **written by a newer build**: skipped with a warning and remembered with
///   its modification time, so it is not read again until it changes. Rows an
///   earlier, readable version of it produced are kept.
///
/// When the same id has a record under two roots, the first root's wins.
pub(crate) fn sync_records(conn: &Connection, roots: &[PathBuf]) -> Result<SyncOutcome, String> {
    sync_records_with(conn, roots, &crate::index::fs_access::RealFs)
}

/// [`sync_records`] over the given file access (tests simulate evicted and
/// unreadable records with it).
pub(crate) fn sync_records_with(
    conn: &Connection,
    roots: &[PathBuf],
    fs: &dyn FileAccess,
) -> Result<SyncOutcome, String> {
    // The merges first: an undone one marks every digest to be read again,
    // which the listing below then finds changed.
    let alias_sync = sync_aliases(conn, roots, fs)?;

    struct Known {
        root: String,
        mtime: i64,
        state: String,
    }
    // What each record's bookkeeping row says, as of the last pass.
    let mut known: HashMap<String, Known> = HashMap::new();
    {
        let mut stmt = sql(conn.prepare("SELECT id, root, record_mtime, state FROM records"), "prepare")?;
        let rows = sql(
            stmt.query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    Known { root: row.get(1)?, mtime: row.get(2)?, state: row.get(3)? },
                ))
            }),
            "query records",
        )?;
        for row in rows {
            let (id, row) = sql(row, "read record")?;
            known.insert(id, row);
        }
    }

    struct Listed {
        id: String,
        root: String,
        file: PathBuf,
        mtime: i64,
    }
    let mut seen: HashSet<String> = HashSet::new();
    // Changed or new, and readable: to be read.
    let mut pending: Vec<Listed> = Vec::new();
    // Present but not downloaded: not to be read.
    let mut evicted: Vec<Listed> = Vec::new();
    // Roots whose record folder exists but could not be listed: nothing is
    // concluded about their records.
    let mut unlisted_roots: HashSet<String> = HashSet::new();

    for root in roots {
        let root_str = root.to_string_lossy().to_string();
        let dir = records::records_dir(root);
        let entries = match std::fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => {
                log::warn!(target: "notesage::knowledge", "Cannot list {}: {}", dir.display(), e);
                unlisted_roots.insert(root_str);
                continue;
            }
        };
        // Sorted, so a rebuild processes records in the same order each time.
        let mut names: Vec<String> = entries
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().to_string())
            .collect();
        names.sort();

        // The record files first, then the stubs of evicted ones: a record
        // that somehow has both is the file.
        for name in &names {
            let Some(id) = name.strip_suffix(".json") else { continue };
            if name.starts_with('.') {
                continue;
            }
            if !records::is_valid_id(id) {
                log::debug!(target: "notesage::knowledge", "Ignoring {} in {}: not a record name", name, dir.display());
                continue;
            }
            if !seen.insert(id.to_string()) {
                continue; // An earlier root already has this record.
            }
            let file = dir.join(name);
            let stat = match fs.stat(&file) {
                Ok(stat) => stat,
                Err(_) => continue, // Vanished between the listing and the stat.
            };
            let listed = Listed { id: id.to_string(), root: root_str.clone(), file, mtime: stat.mtime_ns };
            if stat.dataless {
                evicted.push(listed);
                continue;
            }
            let unchanged = known
                .get(id)
                .is_some_and(|row| row.root == root_str && row.mtime == stat.mtime_ns);
            if !unchanged {
                pending.push(listed);
            }
        }
        for name in &names {
            let Some(id) = stub_id(name) else { continue };
            if records::is_valid_id(id) && seen.insert(id.to_string()) {
                evicted.push(Listed {
                    id: id.to_string(),
                    root: root_str.clone(),
                    file: records::record_path(root, id),
                    mtime: UNREAD_MTIME,
                });
            }
        }
    }

    let gone: Vec<&String> = known
        .iter()
        .filter(|(id, row)| !seen.contains(*id) && !unlisted_roots.contains(&row.root))
        .map(|(id, _)| id)
        .collect();

    // Evicted records nothing is known about: they need a row to count as
    // done. One that has been read here before keeps the rows it has.
    let unknown_evicted: Vec<&Listed> = evicted.iter().filter(|item| !known.contains_key(&item.id)).collect();

    let mut outcome = SyncOutcome {
        not_downloaded: evicted
            .iter()
            .filter(|item| known.get(&item.id).is_none_or(|row| row.state == STATE_NOT_DOWNLOADED))
            .map(|item| item.file.clone())
            .chain(alias_sync.not_downloaded)
            .collect(),
        aliases_changed: alias_sync.changed,
        ..SyncOutcome::default()
    };
    if pending.is_empty() && gone.is_empty() && unknown_evicted.is_empty() {
        return Ok(outcome);
    }

    in_transaction(conn, || {
        for item in &unknown_evicted {
            log::debug!(target: "notesage::knowledge",
                "Record {} is not downloaded; its source counts as done", item.file.display());
            ensure_known(conn, &item.id, &item.root, STATE_NOT_DOWNLOADED)?;
        }
        for item in &pending {
            outcome.read += 1;
            let prior = known.get(&item.id);
            match records::read_record_with(&item.file, fs) {
                Ok(record) => {
                    crate::index::db::with_savepoint(conn, || {
                        upsert_record(conn, &item.root, &record, item.mtime)
                    })?;
                    if prior.is_some() {
                        outcome.updated += 1;
                    } else {
                        outcome.added += 1;
                    }
                }
                Err(RecordError::Unreadable(error)) => {
                    // Says nothing about the record: keep whatever is known
                    // of it (its rows, its state), and forget its mtime so
                    // the next pass tries again.
                    let waiting = prior.is_some_and(|row| row.root == item.root && row.mtime == UNREAD_MTIME);
                    if waiting {
                        log::debug!(target: "notesage::knowledge",
                            "Knowledge record {} is still unreadable: {}", item.file.display(), error);
                        continue;
                    }
                    log::warn!(target: "notesage::knowledge",
                        "Knowledge record {} could not be read, will try again: {}", item.file.display(), error);
                    let state = prior.map(|row| row.state.as_str()).unwrap_or(STATE_UNREADABLE);
                    let path = recorded_path(conn, &item.id)?;
                    set_record_state(conn, &item.id, &item.root, &path, UNREAD_MTIME, state)?;
                }
                Err(error) => {
                    log::warn!(target: "notesage::knowledge",
                        "Skipping knowledge record {}: {}", item.file.display(), error);
                    let state = match error {
                        RecordError::UnknownVersion(_) => STATE_NEWER,
                        _ => STATE_REJECTED,
                    };
                    // Only the bookkeeping row: rows from an earlier,
                    // readable version of the record stay.
                    let path = recorded_path(conn, &item.id)?;
                    set_record_state(conn, &item.id, &item.root, &path, item.mtime, state)?;
                }
            }
        }
        for id in &gone {
            remove_record(conn, id)?;
            outcome.removed += 1;
        }
        remove_orphan_topics(conn)?;
        Ok(())
    })?;

    if outcome.added + outcome.updated + outcome.removed > 0 {
        log::info!(target: "notesage::knowledge",
            "Knowledge records reconciled: {} added, {} updated, {} removed ({} read)",
            outcome.added, outcome.updated, outcome.removed, outcome.read);
    }
    Ok(outcome)
}

/// The path the bookkeeping row of `id` holds ('' when it has none).
fn recorded_path(conn: &Connection, id: &str) -> Result<String, String> {
    Ok(sql(
        conn.query_row("SELECT path FROM records WHERE id = ?1", [id], |row| row.get(0))
            .optional(),
        "read record path",
    )?
    .unwrap_or_default())
}

// ---- Queries ----

const SOURCE_COLUMNS: &str =
    "s.id, s.root, s.abs_path, s.title, s.url, s.kind, s.digested_at, s.model, s.summary, s.dropped, s.recognized";

/// Read a [`SourceRow`] from a row whose columns `offset..offset + 11` are
/// [`SOURCE_COLUMNS`].
fn source_from_row(row: &rusqlite::Row<'_>, offset: usize) -> rusqlite::Result<SourceRow> {
    Ok(SourceRow {
        id: row.get(offset)?,
        root: row.get(offset + 1)?,
        abs_path: Some(row.get::<_, String>(offset + 2)?).filter(|path| !path.is_empty()),
        title: row.get(offset + 3)?,
        url: row.get(offset + 4)?,
        kind: row.get(offset + 5)?,
        digested_at: row.get(offset + 6)?,
        model: row.get(offset + 7)?,
        summary: row.get(offset + 8)?,
        dropped: row.get(offset + 9)?,
        recognized: row.get(offset + 10)?,
    })
}

pub(crate) fn overview(conn: &Connection) -> Result<KnowledgeOverview, String> {
    let count = |table: &str| -> Result<u32, String> {
        sql(
            conn.query_row(&format!("SELECT COUNT(*) FROM {}", table), [], |row| row.get(0)),
            "count",
        )
    };
    Ok(KnowledgeOverview {
        sources: count("sources")?,
        topics: count("topics")?,
        claims: count("claims")?,
    })
}

/// Topics, most used first: by number of sources, then number of claims, then
/// name. `query` filters on the name: a case-insensitive substring.
pub(crate) fn topics(
    conn: &Connection,
    query: Option<&str>,
    limit: u32,
) -> Result<Vec<TopicSummary>, String> {
    let needle = query.map(topic_key).filter(|q| !q.is_empty());
    let mut stmt = sql(
        conn.prepare(
            "SELECT t.name, t.kind,
                    (SELECT COUNT(*) FROM claim_topics ct WHERE ct.topic_id = t.id) AS claim_count,
                    COUNT(s.id) AS source_count,
                    MAX(s.digested_at) AS last_seen
             FROM topics t
             JOIN source_topics st ON st.topic_id = t.id
             JOIN sources s ON s.id = st.source_id
             WHERE ?1 IS NULL OR instr(t.key, ?1) > 0
             GROUP BY t.id
             ORDER BY source_count DESC, claim_count DESC, t.key ASC
             LIMIT ?2",
        ),
        "prepare",
    )?;
    let rows = sql(
        stmt.query_map(params![needle, limit], |row| {
            Ok(TopicSummary {
                name: row.get(0)?,
                kind: row.get(1)?,
                claim_count: row.get(2)?,
                source_count: row.get(3)?,
                last_seen: row.get(4)?,
            })
        }),
        "query topics",
    )?;
    sql(rows.collect(), "read topics")
}

/// Topic names, most used first (the order of [`topics`]).
pub(crate) fn topic_names(conn: &Connection, limit: u32) -> Result<Vec<String>, String> {
    Ok(topics(conn, None, limit)?.into_iter().map(|t| t.name).collect())
}

/// [`topic_names`], without the topics that only the sources in `withheld`
/// speak of.
pub(crate) fn topic_names_without(
    conn: &Connection,
    limit: u32,
    withheld: &HashSet<String>,
) -> Result<Vec<String>, String> {
    let mut stmt = sql(
        conn.prepare("SELECT t.name, st.source_id FROM source_topics st JOIN topics t ON t.id = st.topic_id"),
        "prepare",
    )?;
    let rows = sql(
        stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))),
        "query topic sources",
    )?;
    let mut open: HashSet<String> = HashSet::new();
    for row in rows {
        let (name, source_id) = sql(row, "read topic sources")?;
        if !withheld.contains(&source_id) {
            open.insert(name);
        }
    }
    // Every topic, so that the limit counts the ones that are left.
    let names = topic_names(conn, u32::MAX)?;
    Ok(names.into_iter().filter(|name| open.contains(name)).take(limit as usize).collect())
}

/// The topics a map draws and the links between them.
///
/// The `max_topics` most used topics (the order of [`topics`]), and among
/// those every pair that shares at least one source, most shared first, at
/// most `max_links`. `total_topics` and `total_links` say how many there are
/// when not all are returned, so the picture can say what it leaves out
/// rather than pass for the whole.
pub(crate) fn topic_map(conn: &Connection, max_topics: u32, max_links: u32) -> Result<TopicMap, String> {
    let listed = topics(conn, None, max_topics)?;
    let total_topics: u32 = sql(conn.query_row("SELECT COUNT(*) FROM topics", [], |row| row.get(0)), "count topics")?;

    // Which listed topic a row id is.
    let mut position: HashMap<i64, usize> = HashMap::new();
    {
        let by_name: HashMap<&str, usize> =
            listed.iter().enumerate().map(|(index, topic)| (topic.name.as_str(), index)).collect();
        let mut stmt = sql(conn.prepare("SELECT id, name FROM topics"), "prepare")?;
        let rows = sql(
            stmt.query_map([], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))),
            "query topic ids",
        )?;
        for row in rows {
            let (id, name) = sql(row, "read topic ids")?;
            if let Some(index) = by_name.get(name.as_str()) {
                position.insert(id, *index);
            }
        }
    }

    let mut pairs: Vec<(usize, usize, u32)> = Vec::new();
    {
        let mut stmt = sql(
            conn.prepare(
                "SELECT a.topic_id, b.topic_id, COUNT(*)
                 FROM source_topics a
                 JOIN source_topics b ON b.source_id = a.source_id AND a.topic_id < b.topic_id
                 GROUP BY a.topic_id, b.topic_id",
            ),
            "prepare",
        )?;
        let rows = sql(
            stmt.query_map([], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?, row.get::<_, u32>(2)?))),
            "query topic links",
        )?;
        for row in rows {
            let (a, b, shared) = sql(row, "read topic links")?;
            if let (Some(a), Some(b)) = (position.get(&a), position.get(&b)) {
                // The more used topic first, so a link reads the same way
                // whichever row id happens to be lower.
                pairs.push((*a.min(b), *a.max(b), shared));
            }
        }
    }
    pairs.sort_by(|x, y| y.2.cmp(&x.2).then_with(|| x.0.cmp(&y.0)).then_with(|| x.1.cmp(&y.1)));
    let total_links = pairs.len() as u32;
    let links = pairs
        .into_iter()
        .take(max_links as usize)
        .map(|(a, b, shared)| TopicLink { a: listed[a].name.clone(), b: listed[b].name.clone(), shared })
        .collect();
    Ok(TopicMap { topics: listed, links, total_topics, total_links })
}

fn claim_topic_names(conn: &Connection, claim_id: i64) -> Result<Vec<String>, String> {
    let mut stmt = sql(
        conn.prepare_cached(
            "SELECT t.name FROM claim_topics ct JOIN topics t ON t.id = ct.topic_id
             WHERE ct.claim_id = ?1 ORDER BY t.key",
        ),
        "prepare",
    )?;
    let rows = sql(stmt.query_map([claim_id], |row| row.get::<_, String>(0)), "query claim topics")?;
    sql(rows.collect(), "read claim topics")
}

/// How many related topics a topic page lists.
const RELATED_TOPICS: u32 = 20;

/// A claim's page from its row: a positive number, or nothing.
fn page_from_row(row: &rusqlite::Row<'_>, index: usize) -> rusqlite::Result<Option<u32>> {
    Ok(row.get::<_, Option<i64>>(index)?.and_then(|page| u32::try_from(page).ok()).filter(|page| *page > 0))
}

/// A topic's page: its claims (newest source first, then in the order the
/// source's digest lists them), its sources (newest first) and the topics it
/// shares sources with (most shared first). `None` when there is no such
/// topic. The name is matched like a topic's identity: without regard to case
/// or spacing, and after merges are followed.
pub(crate) fn topic_page(conn: &Connection, name: &str) -> Result<Option<TopicPageRows>, String> {
    // A name that was merged away opens the topic it is part of.
    let (key, _) = canonical_topic(conn, name)?;
    let found: Option<(i64, String, String)> = sql(
        conn.query_row(
            "SELECT id, name, kind FROM topics WHERE key = ?1",
            [&key],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional(),
        "read topic",
    )?;
    let Some((topic, name, kind)) = found else { return Ok(None) };
    let merged = merged_names(conn, &key)?;

    let mut claims: Vec<ClaimRow> = Vec::new();
    {
        let mut stmt = sql(
            conn.prepare(&format!(
                "SELECT c.id, c.text, c.quote, c.start, c.page, {SOURCE_COLUMNS}
                 FROM claim_topics ct
                 JOIN claims c ON c.id = ct.claim_id
                 JOIN sources s ON s.id = c.source_id
                 WHERE ct.topic_id = ?1
                 ORDER BY s.digested_at DESC, s.id ASC, c.ordinal ASC"
            )),
            "prepare",
        )?;
        let rows = sql(
            stmt.query_map([topic], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    ClaimRow {
                        text: row.get(1)?,
                        quote: row.get(2)?,
                        start: row.get::<_, i64>(3)?.max(0) as u64,
                        page: page_from_row(row, 4)?,
                        topics: Vec::new(),
                        source: source_from_row(row, 5)?,
                    },
                ))
            }),
            "query topic claims",
        )?;
        for row in rows {
            let (claim_id, mut claim) = sql(row, "read topic claim")?;
            claim.topics = claim_topic_names(conn, claim_id)?;
            claims.push(claim);
        }
    }

    let sources: Vec<SourceRow> = {
        let mut stmt = sql(
            conn.prepare(&format!(
                "SELECT {SOURCE_COLUMNS}
                 FROM source_topics st JOIN sources s ON s.id = st.source_id
                 WHERE st.topic_id = ?1
                 ORDER BY s.digested_at DESC, s.id ASC"
            )),
            "prepare",
        )?;
        let rows = sql(stmt.query_map([topic], |row| source_from_row(row, 0)), "query topic sources")?;
        sql(rows.collect(), "read topic sources")?
    };

    let related: Vec<RelatedTopic> = {
        let mut stmt = sql(
            conn.prepare(
                "SELECT t.name, t.kind, COUNT(*) AS shared
                 FROM source_topics mine
                 JOIN source_topics theirs
                   ON theirs.source_id = mine.source_id AND theirs.topic_id != mine.topic_id
                 JOIN topics t ON t.id = theirs.topic_id
                 WHERE mine.topic_id = ?1
                 GROUP BY t.id
                 ORDER BY shared DESC, t.key ASC
                 LIMIT ?2",
            ),
            "prepare",
        )?;
        let rows = sql(
            stmt.query_map(params![topic, RELATED_TOPICS], |row| {
                Ok(RelatedTopic { name: row.get(0)?, kind: row.get(1)?, shared: row.get(2)? })
            }),
            "query related topics",
        )?;
        sql(rows.collect(), "read related topics")?
    };

    Ok(Some(TopicPageRows { name, kind, claims, sources, related, merged }))
}

/// The digested source with this id.
pub(crate) fn source_by_id(conn: &Connection, id: &str) -> Result<Option<SourceRow>, String> {
    sql(
        conn.query_row(
            &format!("SELECT {SOURCE_COLUMNS} FROM sources s WHERE s.id = ?1"),
            [id],
            |row| source_from_row(row, 0),
        )
        .optional(),
        "read source",
    )
}

/// The digested source recorded at this absolute path; the newest digest
/// when several versions of the document have one.
pub(crate) fn source_by_abs_path(conn: &Connection, abs_path: &str) -> Result<Option<SourceRow>, String> {
    if abs_path.is_empty() {
        return Ok(None); // '' is "no recorded path", not a path to match.
    }
    sql(
        conn.query_row(
            &format!(
                "SELECT {SOURCE_COLUMNS} FROM sources s WHERE s.abs_path = ?1
                 ORDER BY s.digested_at DESC, s.id ASC LIMIT 1"
            ),
            [abs_path],
            |row| source_from_row(row, 0),
        )
        .optional(),
        "read source by path",
    )
}

fn source_topic_entries(conn: &Connection, source_id: &str) -> Result<Vec<TopicEntry>, String> {
    let mut stmt = sql(
        conn.prepare_cached(
            "SELECT t.name, t.kind FROM source_topics st JOIN topics t ON t.id = st.topic_id
             WHERE st.source_id = ?1 ORDER BY t.key",
        ),
        "prepare",
    )?;
    let rows = sql(
        stmt.query_map([source_id], |row| Ok(TopicEntry { name: row.get(0)?, kind: row.get(1)? })),
        "query source topics",
    )?;
    sql(rows.collect(), "read source topics")
}

/// A source's whole digest: its topics (its own list and those its claims
/// name) and its claims in order.
pub(crate) fn source_digest(conn: &Connection, source: SourceRow) -> Result<SourceDigestRows, String> {
    let topics = source_topic_entries(conn, &source.id)?;
    let mut claims: Vec<ClaimRecord> = Vec::new();
    let mut stmt = sql(
        conn.prepare("SELECT id, text, quote, start, page FROM claims WHERE source_id = ?1 ORDER BY ordinal"),
        "prepare",
    )?;
    let rows = sql(
        stmt.query_map([&source.id], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                ClaimRecord {
                    text: row.get(1)?,
                    quote: row.get(2)?,
                    start: row.get::<_, i64>(3)?.max(0) as u64,
                    topics: Vec::new(),
                    page: page_from_row(row, 4)?,
                },
            ))
        }),
        "query claims",
    )?;
    for row in rows {
        let (claim_id, mut claim) = sql(row, "read claim")?;
        claim.topics = claim_topic_names(conn, claim_id)?;
        claims.push(claim);
    }
    drop(stmt);
    Ok(SourceDigestRows { source, topics, claims })
}

/// What a list row shows for one digested source.
pub(crate) fn source_brief(conn: &Connection, source: &SourceRow) -> Result<SourceBrief, String> {
    let claim_count: u32 = sql(
        conn.prepare_cached("SELECT COUNT(*) FROM claims WHERE source_id = ?1")
            .and_then(|mut stmt| stmt.query_row([&source.id], |row| row.get(0))),
        "count claims",
    )?;
    Ok(SourceBrief {
        summary: source.summary.clone(),
        topics: source_topic_entries(conn, &source.id)?.into_iter().map(|t| t.name).collect(),
        claim_count,
    })
}

/// An FTS5 query that matches a claim containing any of the words of
/// `input`. Words are what is left when everything that is not a letter or a
/// digit is taken as a separator, so nothing of the input reaches FTS5 as
/// syntax. One-character words are left out, as are repeats. Empty when no
/// word is left.
fn any_word_query(input: &str) -> String {
    let mut seen: HashSet<String> = HashSet::new();
    let mut parts: Vec<String> = Vec::new();
    for word in input.split(|c: char| !c.is_alphanumeric()) {
        if word.chars().count() < 2 || !seen.insert(word.to_lowercase()) {
            continue;
        }
        parts.push(format!("\"{}\"", word));
        if parts.len() == MAX_ANY_WORDS {
            break;
        }
    }
    parts.join(" OR ")
}

/// A question asked in a sentence has many words; past this many the rest
/// add cost and no precision.
const MAX_ANY_WORDS: usize = 24;

/// Full-text search over claims (their text, their quote and their source's
/// title), best match first.
///
/// Normally the query is built by the index's `build_fts_query`: every word
/// must match, the last one as a prefix, which is what a search box wants.
/// With `match_any` a claim matches when it has any of the words, and the
/// ranking puts those with more (and rarer) of them first: that is for a
/// question asked in a sentence, where demanding every word finds nothing.
///
/// An empty query, or one FTS5 cannot make sense of, finds nothing.
pub(crate) fn search(conn: &Connection, query: &str, limit: u32, match_any: bool) -> Result<Vec<ClaimRow>, String> {
    search_from(conn, query, limit, 0, match_any)
}

/// [`search`], leaving out the `offset` best matches: the next page of the
/// same list, for a caller that could not use all of the page before.
pub(crate) fn search_from(
    conn: &Connection,
    query: &str,
    limit: u32,
    offset: u32,
    match_any: bool,
) -> Result<Vec<ClaimRow>, String> {
    if query.trim().is_empty() {
        return Ok(Vec::new());
    }
    let fts_query = if match_any {
        any_word_query(query)
    } else {
        crate::index::queries::build_fts_query(query)
    };
    if fts_query.is_empty() {
        return Ok(Vec::new());
    }

    let mut stmt = sql(
        conn.prepare(&format!(
            "SELECT c.id, c.text, c.quote, c.start, c.page, {SOURCE_COLUMNS}
             FROM claims_fts
             JOIN claims c ON c.id = claims_fts.rowid
             JOIN sources s ON s.id = c.source_id
             WHERE claims_fts MATCH ?1
             -- A match in the claim itself outweighs one in the quote, and
             -- both outweigh the title, which every claim of a source shares.
             ORDER BY bm25(claims_fts, 4.0, 2.0, 1.0), c.id
             LIMIT ?2 OFFSET ?3"
        )),
        "prepare",
    )?;
    let rows = stmt.query_map(params![fts_query, limit, offset], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            ClaimRow {
                text: row.get(1)?,
                quote: row.get(2)?,
                start: row.get::<_, i64>(3)?.max(0) as u64,
                page: page_from_row(row, 4)?,
                topics: Vec::new(),
                source: source_from_row(row, 5)?,
            },
        ))
    });
    let collected: rusqlite::Result<Vec<(i64, ClaimRow)>> = rows.and_then(|rows| rows.collect());
    let found = match collected {
        Ok(found) => found,
        Err(e) => {
            // A query of punctuation only has no terms; FTS5 reports that as
            // an error, and a search box should just show no results.
            log::debug!(target: "notesage::knowledge", "Knowledge search {:?} failed: {}", query, e);
            return Ok(Vec::new());
        }
    };
    let mut hits = Vec::with_capacity(found.len());
    for (claim_id, mut claim) in found {
        claim.topics = claim_topic_names(conn, claim_id)?;
        hits.push(claim);
    }
    Ok(hits)
}

/// Every claim: its row id and its text. Row ids last until the claim's
/// source is written again, so they are only good inside one use of the
/// database.
pub(crate) fn claim_texts(conn: &Connection) -> Result<Vec<(i64, String)>, String> {
    let mut stmt = sql(conn.prepare_cached("SELECT id, text FROM claims ORDER BY id"), "prepare")?;
    let rows = sql(stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?))), "query")?;
    sql(rows.collect(), "rows")
}

/// Which source each claim is from, by the claim's row id.
pub(crate) fn claim_sources(conn: &Connection) -> Result<HashMap<i64, String>, String> {
    let mut stmt = sql(conn.prepare_cached("SELECT id, source_id FROM claims"), "prepare")?;
    let rows = sql(stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?))), "query")?;
    sql(rows.collect(), "rows")
}

/// The claims with these row ids, each with its id, in the order asked for.
/// An id that is not a claim (any more) is left out.
pub(crate) fn claims_by_ids(conn: &Connection, ids: &[i64]) -> Result<Vec<(i64, ClaimRow)>, String> {
    let mut stmt = sql(
        conn.prepare_cached(&format!(
            "SELECT c.text, c.quote, c.start, c.page, {SOURCE_COLUMNS}
             FROM claims c
             JOIN sources s ON s.id = c.source_id
             WHERE c.id = ?1"
        )),
        "prepare",
    )?;
    let mut claims = Vec::with_capacity(ids.len());
    for id in ids {
        let found = stmt.query_row([id], |row| {
            Ok(ClaimRow {
                text: row.get(0)?,
                quote: row.get(1)?,
                start: row.get::<_, i64>(2)?.max(0) as u64,
                page: page_from_row(row, 3)?,
                topics: Vec::new(),
                source: source_from_row(row, 4)?,
            })
        });
        match found {
            Ok(mut claim) => {
                claim.topics = claim_topic_names(conn, *id)?;
                claims.push((*id, claim));
            }
            Err(rusqlite::Error::QueryReturnedNoRows) => {}
            Err(e) => return Err(format!("Knowledge database (claim): {e}")),
        }
    }
    Ok(claims)
}

// ---- Remembered file hashes ----

/// A file's content hash and the stat it was computed at.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct FileHash {
    pub path: String,
    pub mtime_ns: i64,
    pub size: i64,
    pub id: String,
    pub title: Option<String>,
}

/// More remembered hashes than this and the table is emptied: it is a cache,
/// and nothing removes the rows of files that are gone.
const MAX_FILE_HASHES: i64 = 20_000;

/// The remembered hashes, at most `limit`.
pub(crate) fn file_hashes(conn: &Connection, limit: usize) -> Result<Vec<FileHash>, String> {
    let count: i64 = sql(conn.query_row("SELECT COUNT(*) FROM file_hashes", [], |row| row.get(0)), "count")?;
    if count > MAX_FILE_HASHES {
        sql(conn.execute("DELETE FROM file_hashes", []), "empty file hashes")?;
        return Ok(Vec::new());
    }
    let mut stmt = sql(conn.prepare("SELECT path, mtime, size, id, title FROM file_hashes LIMIT ?1"), "prepare")?;
    let rows = sql(
        stmt.query_map([limit as i64], |row| {
            Ok(FileHash {
                path: row.get(0)?,
                mtime_ns: row.get(1)?,
                size: row.get(2)?,
                id: row.get(3)?,
                title: row.get(4)?,
            })
        }),
        "query file hashes",
    )?;
    sql(rows.collect(), "read file hashes")
}

/// The hash remembered for the file at `path`, if any.
pub(crate) fn file_hash_at(conn: &Connection, path: &str) -> Result<Option<FileHash>, String> {
    sql(
        conn.query_row("SELECT path, mtime, size, id, title FROM file_hashes WHERE path = ?1", [path], |row| {
            Ok(FileHash {
                path: row.get(0)?,
                mtime_ns: row.get(1)?,
                size: row.get(2)?,
                id: row.get(3)?,
                title: row.get(4)?,
            })
        })
        .optional(),
        "read file hash",
    )
}

/// The paths a file with one of the hashes `ids` was last seen at, by hash,
/// each list in path order. What is there now is for the caller to check.
pub(crate) fn paths_with_hashes(conn: &Connection, ids: &[String]) -> Result<HashMap<String, Vec<String>>, String> {
    let mut stmt = sql(conn.prepare_cached("SELECT path FROM file_hashes WHERE id = ?1 ORDER BY path"), "prepare")?;
    let mut found: HashMap<String, Vec<String>> = HashMap::new();
    for id in ids {
        let rows = sql(stmt.query_map([id], |row| row.get::<_, String>(0)), "query file hashes")?;
        let paths: Vec<String> = sql(rows.collect(), "read file hashes")?;
        if !paths.is_empty() {
            found.insert(id.clone(), paths);
        }
    }
    Ok(found)
}

/// Remember a file's hash. A title that is known is not replaced by none.
pub(crate) fn put_file_hash(conn: &Connection, hash: &FileHash) -> Result<(), String> {
    sql(
        conn.execute(
            "INSERT INTO file_hashes (path, mtime, size, id, title) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(path) DO UPDATE SET
                title = CASE
                    WHEN excluded.title IS NULL AND file_hashes.id = excluded.id THEN file_hashes.title
                    ELSE excluded.title
                END,
                mtime = excluded.mtime,
                size = excluded.size,
                id = excluded.id",
            params![hash.path, hash.mtime_ns, hash.size, hash.id, hash.title],
        ),
        "remember file hash",
    )?;
    Ok(())
}

// ---- Health ----

/// Every digested source with how many claims it has, newest first.
pub(crate) fn all_sources(conn: &Connection) -> Result<Vec<(SourceRow, u32)>, String> {
    let mut stmt = sql(
        conn.prepare(&format!(
            "SELECT {SOURCE_COLUMNS}, (SELECT COUNT(*) FROM claims c WHERE c.source_id = s.id)
             FROM sources s ORDER BY s.digested_at DESC, s.id ASC"
        )),
        "prepare",
    )?;
    let rows = sql(
        stmt.query_map([], |row| Ok((source_from_row(row, 0)?, row.get::<_, u32>(11)?))),
        "query sources",
    )?;
    sql(rows.collect(), "read sources")
}

/// A source that was set aside instead of digested.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SkippedRow {
    pub id: String,
    /// Where its document was when it was set aside; `None` when the record
    /// has no path this build follows.
    pub abs_path: Option<String>,
    pub title: String,
    pub reason: String,
    pub skipped_at: String,
}

/// The sources that were set aside, newest first.
pub(crate) fn skipped_sources(conn: &Connection) -> Result<Vec<SkippedRow>, String> {
    let mut stmt = sql(
        conn.prepare(
            "SELECT r.id, r.abs_path, COALESCE(k.title, ''), COALESCE(k.reason, ''), COALESCE(k.skipped_at, '')
             FROM records r LEFT JOIN skipped k ON k.id = r.id
             WHERE r.state = ?1
             ORDER BY COALESCE(k.skipped_at, '') DESC, r.id ASC",
        ),
        "prepare",
    )?;
    let rows = sql(
        stmt.query_map([STATE_SKIPPED], |row| {
            Ok(SkippedRow {
                id: row.get(0)?,
                abs_path: Some(row.get::<_, String>(1)?).filter(|path| !path.is_empty()),
                title: row.get(2)?,
                reason: row.get(3)?,
                skipped_at: row.get(4)?,
            })
        }),
        "query skipped sources",
    )?;
    sql(rows.collect(), "read skipped sources")
}

/// How many record files are in each state (`source`, `skipped`, `rejected`,
/// `newer`, `not-downloaded`, `unreadable`).
pub(crate) fn record_states(conn: &Connection) -> Result<HashMap<String, u32>, String> {
    let mut stmt = sql(conn.prepare("SELECT state, COUNT(*) FROM records GROUP BY state"), "prepare")?;
    let rows = sql(
        stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, u32>(1)?))),
        "query record states",
    )?;
    sql(rows.collect(), "read record states")
}

/// Every merge the database knows: the merged name and the topic it is part
/// of now (after following further merges), by merged name.
pub(crate) fn merges(conn: &Connection) -> Result<Vec<(String, String)>, String> {
    let names: Vec<String> = {
        let mut stmt = sql(conn.prepare("SELECT name FROM topic_aliases ORDER BY key"), "prepare")?;
        let rows = sql(stmt.query_map([], |row| row.get::<_, String>(0)), "query topic aliases")?;
        sql(rows.collect(), "read topic aliases")?
    };
    let mut merges = Vec::new();
    for name in names {
        let (key, into) = canonical_topic(conn, &name)?;
        if key != topic_key(&name) {
            merges.push((name, into));
        }
    }
    Ok(merges)
}

const DROP_SQL: &str = "
DROP TABLE IF EXISTS file_hashes;
DROP TABLE IF EXISTS claims_fts;
DROP TABLE IF EXISTS topic_aliases;
DROP TABLE IF EXISTS skipped;
DROP TABLE IF EXISTS claim_topics;
DROP TABLE IF EXISTS source_topics;
DROP TABLE IF EXISTS claims;
DROP TABLE IF EXISTS topics;
DROP TABLE IF EXISTS sources;
DROP TABLE IF EXISTS records;
";

const SCHEMA_SQL: &str = "
-- Content hashes of files the index does not keep one for (PDFs, files it
-- has not reached), with the stat they were computed at, so a file is read
-- for its hash once per version and not once per launch.
CREATE TABLE IF NOT EXISTS file_hashes (
    path TEXT PRIMARY KEY,
    mtime INTEGER NOT NULL,
    size INTEGER NOT NULL,
    id TEXT NOT NULL,
    title TEXT
);

-- One row per record file that has been looked at: what the reconcile
-- compares against (root + modification time) and what makes a source 'done'.
-- state: source (a digest, its rows are in `sources`), skipped (a 'do not
-- offer again' marker), rejected (read, and not a record), newer (written by a
-- newer build), not-downloaded and unreadable (never read on this device;
-- record_mtime is then a value no file has, so every reconcile looks again).
-- path and abs_path are '' when the record has no path this build follows.
CREATE TABLE records (
    id TEXT PRIMARY KEY,
    root TEXT NOT NULL,
    path TEXT NOT NULL DEFAULT '',
    abs_path TEXT NOT NULL DEFAULT '',
    record_mtime INTEGER NOT NULL,
    state TEXT NOT NULL
);
CREATE INDEX idx_records_path ON records(root, path);

-- Digested sources. id = SHA-256 of the source file's content.
CREATE TABLE sources (
    id TEXT PRIMARY KEY,
    root TEXT NOT NULL,
    -- '' when the record has no path this build follows.
    abs_path TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    url TEXT,
    kind TEXT NOT NULL DEFAULT '',
    digested_at TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    summary TEXT NOT NULL DEFAULT '',
    dropped INTEGER NOT NULL DEFAULT 0,
    -- 1 when the text was recognised in pictures of the pages (a scan).
    recognized INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_sources_abs_path ON sources(abs_path);
CREATE INDEX idx_sources_digested ON sources(digested_at);

-- A topic's identity is `key`: its name trimmed, inner whitespace collapsed,
-- lowercased in Rust (SQLite's NOCASE only folds ASCII, which would keep
-- 'Östersund' and 'östersund' apart). `name` is the first spelling seen;
-- `kind` the first one seen that is not 'other'.
CREATE TABLE topics (
    id INTEGER PRIMARY KEY,
    key TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'other'
);

CREATE TABLE claims (
    id INTEGER PRIMARY KEY,
    source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL,
    text TEXT NOT NULL,
    quote TEXT NOT NULL,
    -- Character offset (Unicode scalar index) of the quote in the source text.
    start INTEGER NOT NULL DEFAULT 0,
    -- The page the quote is on (1-based); NULL when the source has no pages
    -- or its record does not say.
    page INTEGER
);
CREATE INDEX idx_claims_source ON claims(source_id, ordinal);

CREATE TABLE claim_topics (
    claim_id INTEGER NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
    topic_id INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
    PRIMARY KEY (claim_id, topic_id)
) WITHOUT ROWID;
CREATE INDEX idx_claim_topics_topic ON claim_topics(topic_id);

-- A source's topics: those it lists and those its claims name.
CREATE TABLE source_topics (
    source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
    topic_id INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
    PRIMARY KEY (source_id, topic_id)
) WITHOUT ROWID;
CREATE INDEX idx_source_topics_topic ON source_topics(topic_id);

-- Why a skipped source was skipped, for the health check. One row per record
-- whose state is 'skipped'; where its document was is in `records`.
CREATE TABLE skipped (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '',
    reason TEXT NOT NULL DEFAULT '',
    skipped_at TEXT NOT NULL DEFAULT ''
);

-- The merges the user made: the topic with `key` is part of the one with
-- `into_key`. One row per alias file (aliases.rs); id is the file's name,
-- root and file_mtime are what the reconcile compares. Followed
-- transitively when a topic is resolved.
CREATE TABLE topic_aliases (
    id TEXT PRIMARY KEY,
    root TEXT NOT NULL,
    file_mtime INTEGER NOT NULL,
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    into_key TEXT NOT NULL,
    into_name TEXT NOT NULL,
    merged_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX idx_topic_aliases_key ON topic_aliases(key);

-- Full text over the claims, keyed by claims.id. Not contentless: it keeps
-- its own copy of the three columns, so it can be joined and deleted from
-- like a table. Same tokenizer as the document index.
CREATE VIRTUAL TABLE claims_fts USING fts5(
    text, quote, title,
    tokenize='porter unicode61'
);
";

#[cfg(test)]
pub(crate) mod tests {
    use super::super::records::tests::{id_of, sample_record, FakeFs};
    use super::super::records::{write_record, RECORD_VERSION};
    use super::*;

    pub(crate) fn open_temp() -> (tempfile::TempDir, Connection) {
        let dir = tempfile::tempdir().unwrap();
        let conn = open_or_create(&dir.path().join("knowledge.db")).unwrap();
        (dir, conn)
    }

    /// A digest record with the given topics and one claim per `claims`
    /// entry: `(text, topics named)`.
    pub(crate) fn record_with(
        id: &str,
        path: &str,
        digested_at: &str,
        topics: &[(&str, &str)],
        claims: &[(&str, &[&str])],
    ) -> SourceRecord {
        SourceRecord {
            version: RECORD_VERSION,
            id: id.to_string(),
            path: path.to_string(),
            title: format!("Title of {}", path),
            url: None,
            kind: "markdown".to_string(),
            digested_at: digested_at.to_string(),
            model: "test / model".to_string(),
            summary: format!("Summary of {}", path),
            topics: topics
                .iter()
                .map(|(name, kind)| TopicEntry { name: name.to_string(), kind: kind.to_string() })
                .collect(),
            claims: claims
                .iter()
                .enumerate()
                .map(|(i, (text, topics))| ClaimRecord {
                    text: text.to_string(),
                    quote: format!("quote for {}", text),
                    start: i as u64 * 10,
                    topics: topics.iter().map(|t| t.to_string()).collect(),
                    page: None,
                })
                .collect(),
            dropped: 0,
            skipped: None,
            recognized: false,
        }
    }

    fn put(conn: &Connection, record: &SourceRecord) {
        in_transaction(conn, || upsert_record(conn, "/lib", record, 1)).unwrap();
    }

    fn count(conn: &Connection, table: &str) -> i64 {
        conn.query_row(&format!("SELECT COUNT(*) FROM {}", table), [], |r| r.get(0)).unwrap()
    }

    /// The state of a record's bookkeeping row, if it has one.
    pub(crate) fn state_of(conn: &Connection, id: &str) -> Option<String> {
        conn.query_row("SELECT state FROM records WHERE id = ?1", [id], |r| r.get(0)).optional().unwrap()
    }

    #[test]
    fn open_or_create_sets_wal_schema_and_version() {
        let (_dir, conn) = open_temp();
        let mode: String = conn.query_row("PRAGMA journal_mode", [], |r| r.get(0)).unwrap();
        assert_eq!(mode.to_lowercase(), "wal");
        let version: i32 = conn.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
        assert_eq!(version, SCHEMA_VERSION);
        let fk: i32 = conn.query_row("PRAGMA foreign_keys", [], |r| r.get(0)).unwrap();
        assert_eq!(fk, 1);
        for table in ["records", "sources", "topics", "claims", "claim_topics", "source_topics", "claims_fts"] {
            assert_eq!(count(&conn, table), 0, "{}", table);
        }
    }

    #[test]
    fn a_schema_version_mismatch_drops_everything_and_reopening_keeps_data() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("knowledge.db");
        {
            let conn = open_or_create(&db_path).unwrap();
            put(&conn, &record_with(&id_of(1), "a.md", "2026-01-01T00:00:00Z", &[("X", "concept")], &[("c", &["X"])]));
        }
        {
            // Same version: the data is still there.
            let conn = open_or_create(&db_path).unwrap();
            assert_eq!(overview(&conn).unwrap(), KnowledgeOverview { sources: 1, topics: 1, claims: 1 });
            conn.pragma_update(None, "user_version", SCHEMA_VERSION + 1).unwrap();
        }
        let conn = open_or_create(&db_path).unwrap();
        assert_eq!(overview(&conn).unwrap(), KnowledgeOverview::default());
        assert_eq!(count(&conn, "records"), 0);
        assert_eq!(count(&conn, "claims_fts"), 0);
        let version: i32 = conn.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
        assert_eq!(version, SCHEMA_VERSION);
    }

    #[test]
    fn upserting_a_record_fills_every_table_and_replacing_it_leaves_no_leftovers() {
        let (_dir, conn) = open_temp();
        let id = id_of(1);
        put(&conn, &record_with(
            &id,
            "Inbox/a.md",
            "2026-01-01T00:00:00Z",
            &[("Riksbanken", "organization"), ("Inflation", "concept")],
            &[("Rates were held.", &["Riksbanken"]), ("Prices rose.", &["Inflation", "Sweden"])],
        ));
        assert_eq!(overview(&conn).unwrap(), KnowledgeOverview { sources: 1, topics: 3, claims: 2 });
        assert_eq!(count(&conn, "claims_fts"), 2);
        assert_eq!(count(&conn, "claim_topics"), 3);
        assert_eq!(count(&conn, "source_topics"), 3);
        // A topic only a claim names exists, with kind `other`.
        let kind: String = conn.query_row("SELECT kind FROM topics WHERE key = 'sweden'", [], |r| r.get(0)).unwrap();
        assert_eq!(kind, "other");
        let source = source_by_id(&conn, &id).unwrap().unwrap();
        assert_eq!(source.abs_path.as_deref(), Some("/lib/Inbox/a.md"));

        // The same record again with less in it.
        put(&conn, &record_with(&id, "Inbox/a.md", "2026-01-02T00:00:00Z", &[("Riksbanken", "organization")], &[("Rates were held.", &[])]));
        in_transaction(&conn, || remove_orphan_topics(&conn).map(|_| ())).unwrap();
        assert_eq!(overview(&conn).unwrap(), KnowledgeOverview { sources: 1, topics: 1, claims: 1 });
        assert_eq!(count(&conn, "claims_fts"), 1);
        assert_eq!(count(&conn, "claim_topics"), 0);
        assert_eq!(count(&conn, "source_topics"), 1);
        assert_eq!(count(&conn, "records"), 1);
    }

    #[test]
    fn topics_merge_without_regard_to_case_and_the_first_spelling_and_kind_win() {
        let (_dir, conn) = open_temp();
        put(&conn, &record_with(&id_of(1), "a.md", "2026-01-01T00:00:00Z", &[("Riksbanken", "organization"), ("Östersund", "place")], &[("c1", &["riksbanken"])]));
        put(&conn, &record_with(&id_of(2), "b.md", "2026-01-02T00:00:00Z", &[("  RIKSBANKEN ", "person"), ("ÖSTERSUND", "concept")], &[("c2", &["RiksBanken", "östersund"])]));

        let all = topics(&conn, None, 10).unwrap();
        assert_eq!(all.len(), 2, "{:?}", all);
        let riksbanken = all.iter().find(|t| t.name == "Riksbanken").expect("first spelling kept");
        assert_eq!(riksbanken.kind, "organization");
        assert_eq!(riksbanken.source_count, 2);
        assert_eq!(riksbanken.claim_count, 2);
        assert_eq!(riksbanken.last_seen, "2026-01-02T00:00:00Z");
        // Non-ASCII case, which SQLite's own NOCASE would not merge.
        let ostersund = all.iter().find(|t| t.name == "Östersund").expect("first spelling kept");
        assert_eq!(ostersund.kind, "place");
        assert_eq!(ostersund.source_count, 2);
        assert_eq!(ostersund.claim_count, 1);
    }

    #[test]
    fn a_specific_kind_replaces_other_whatever_order_the_sources_are_read_in() {
        // One source only names the topic in a claim (so it is `other`), one
        // lists it with an unknown kind (`other` too), one says what it is.
        let named = record_with(&id_of(1), "a.md", "2026-01-01T00:00:00Z", &[], &[("c1", &["Ada Lovelace"])]);
        let vague = record_with(&id_of(2), "b.md", "2026-01-02T00:00:00Z", &[("ada lovelace", "mathematician")], &[]);
        let listed = record_with(&id_of(3), "c.md", "2026-01-03T00:00:00Z", &[("ADA LOVELACE", "person")], &[]);
        let later = record_with(&id_of(4), "d.md", "2026-01-04T00:00:00Z", &[("Ada Lovelace", "concept")], &[]);

        let kind_after = |order: &[&SourceRecord]| -> (String, String) {
            let (_dir, conn) = open_temp();
            for record in order {
                put(&conn, record);
            }
            conn.query_row("SELECT name, kind FROM topics WHERE key = 'ada lovelace'", [], |r| Ok((r.get(0)?, r.get(1)?)))
                .unwrap()
        };
        // Claim first: the topic starts as `other` and is upgraded.
        assert_eq!(kind_after(&[&named, &vague, &listed]), ("Ada Lovelace".to_string(), "person".to_string()));
        // Listed first: the same kind (the spelling is the first one seen).
        assert_eq!(kind_after(&[&listed, &vague, &named]).1, "person");
        // Only `other` is ever replaced: a specific kind is not overruled by
        // another specific kind, nor taken back by a later `other`.
        assert_eq!(kind_after(&[&named, &listed, &later, &vague]).1, "person");
        assert_eq!(kind_after(&[&named, &vague]).1, "other");
    }

    #[test]
    fn a_record_is_held_to_the_limits_of_a_digest_when_it_is_taken_in() {
        let (_dir, conn) = open_temp();
        let id = id_of(1);
        // As a record from elsewhere might look: edited by hand, or written
        // by something that does not clamp.
        let mut record = record_with(&id, "a.md", "2026-01-01T00:00:00Z", &[], &[]);
        record.title = "t".repeat(records::MAX_TITLE_CHARS + 50);
        record.model = "m".repeat(records::MAX_LABEL_CHARS + 50);
        record.summary = "word ".repeat(records::MAX_SUMMARY_CHARS);
        record.topics = (0..records::MAX_TOPICS + 8)
            .map(|i| TopicEntry { name: format!("Topic {:02}", i), kind: "concept".to_string() })
            .collect();
        record.topics.insert(0, TopicEntry { name: "n".repeat(records::MAX_TOPIC_NAME_CHARS + 1), kind: "concept".to_string() });
        record.topics.insert(2, TopicEntry { name: "  TOPIC   00 ".to_string(), kind: "person".to_string() });
        let claim = |text: String, quote: String| ClaimRecord {
            text,
            quote,
            start: 0,
            topics: (0..records::MAX_CLAIM_TOPICS + 4).map(|t| format!("Claim topic {}", t)).collect(),
            page: None,
        };
        record.claims = vec![
            claim("x".repeat(records::MAX_CLAIM_TEXT_CHARS + 1), "a quote that is fine".to_string()),
            claim("A fine claim.".to_string(), "q".repeat(records::MAX_STORED_QUOTE_CHARS + 1)),
            claim("   ".to_string(), "a quote that is fine".to_string()),
            claim("Another fine claim.".to_string(), String::new()),
        ];
        record.claims.extend((0..records::MAX_CLAIMS + 5).map(|i| claim(format!("  Claim {}  ", i), format!("quote number {}", i))));
        put(&conn, &record);

        let source = source_by_id(&conn, &id).unwrap().unwrap();
        assert_eq!(source.title.chars().count(), records::MAX_TITLE_CHARS);
        assert_eq!(source.model.chars().count(), records::MAX_LABEL_CHARS);
        assert!(source.summary.chars().count() <= records::MAX_SUMMARY_CHARS);
        assert!(source.summary.ends_with("word"));

        let digest = source_digest(&conn, source).unwrap();
        // The four unusable claims are dropped, then the count is capped.
        assert_eq!(digest.claims.len(), records::MAX_CLAIMS);
        assert_eq!(digest.claims[0].text, "Claim 0");
        assert_eq!(digest.claims[records::MAX_CLAIMS - 1].text, format!("Claim {}", records::MAX_CLAIMS - 1));
        assert!(digest.claims.iter().all(|c| c.topics.len() == records::MAX_CLAIM_TOPICS));
        // The source's own list: the overlong name and the repeat are dropped
        // and the rest capped; the claims' topics come on top of that.
        let own: Vec<&TopicEntry> = digest.topics.iter().filter(|t| t.name.starts_with("Topic ")).collect();
        assert_eq!(own.len(), records::MAX_TOPICS);
        assert_eq!((own[0].name.as_str(), own[0].kind.as_str()), ("Topic 00", "concept"));
        assert_eq!(digest.topics.len(), records::MAX_TOPICS + records::MAX_CLAIM_TOPICS);
        assert_eq!(count(&conn, "claims_fts"), records::MAX_CLAIMS as i64);
    }

    #[test]
    fn a_recorded_path_that_does_not_stay_in_its_root_is_no_path() {
        let (_dir, conn) = open_temp();
        for (seed, path) in [(1u8, "/etc/passwd"), (2, "../outside.md"), (3, "Inbox/../../outside.md"), (4, ""), (5, "  "), (6, "\\\\server\\share\\a.md")] {
            put(&conn, &record_with(&id_of(seed), path, "2026-01-01T00:00:00Z", &[("T", "concept")], &[]));
            let source = source_by_id(&conn, &id_of(seed)).unwrap().expect("still a source");
            assert_eq!(source.abs_path, None, "{:?}", path);
            let stored: (String, String) = conn
                .query_row("SELECT path, abs_path FROM records WHERE id = ?1", [id_of(seed)], |r| Ok((r.get(0)?, r.get(1)?)))
                .unwrap();
            assert_eq!(stored, (String::new(), String::new()), "{:?}", path);
        }
        // Still sources in every other respect.
        assert_eq!(overview(&conn).unwrap().sources, 6);
        // And "no path" is not a path a lookup can match.
        assert!(source_by_abs_path(&conn, "").unwrap().is_none());
        assert!(source_by_abs_path(&conn, "/etc/passwd").unwrap().is_none());
        assert!(other_records_for_path(&conn, "/lib", "", &id_of(9)).unwrap().is_empty());
        assert!(other_records_for_path(&conn, "/lib", "/etc/passwd", &id_of(9)).unwrap().is_empty());

        // A path inside the root is followed, also with a harmless `./`.
        put(&conn, &record_with(&id_of(7), "./Inbox/a.md", "2026-01-01T00:00:00Z", &[], &[]));
        assert!(source_by_id(&conn, &id_of(7)).unwrap().unwrap().abs_path.is_some());
    }

    #[test]
    fn unknown_kinds_are_stored_as_other_and_blank_names_are_ignored() {
        let (_dir, conn) = open_temp();
        put(&conn, &record_with(&id_of(1), "a.md", "2026-01-01T00:00:00Z", &[("Acme", "company"), ("   ", "person")], &[("c", &["", "Acme"])]));
        let all = topics(&conn, None, 10).unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!((all[0].name.as_str(), all[0].kind.as_str()), ("Acme", "other"));
    }

    #[test]
    fn topics_are_ordered_by_sources_then_claims_then_name_and_filtered_by_substring() {
        let (_dir, conn) = open_temp();
        // Alpha: 2 sources. Beta: 1 source, 2 claims. Gamma/Delta: 1 source, 1 claim each.
        put(&conn, &record_with(&id_of(1), "a.md", "2026-01-01T00:00:00Z", &[("Alpha", "concept"), ("Beta", "concept"), ("Gamma", "concept"), ("Delta", "concept")],
            &[("c1", &["Beta", "Gamma"]), ("c2", &["Beta", "Delta"])]));
        put(&conn, &record_with(&id_of(2), "b.md", "2026-01-05T00:00:00Z", &[("Alpha", "concept")], &[]));

        let names: Vec<String> = topics(&conn, None, 10).unwrap().into_iter().map(|t| t.name).collect();
        assert_eq!(names, vec!["Alpha", "Beta", "Delta", "Gamma"]);
        assert_eq!(topic_names(&conn, 2).unwrap(), vec!["Alpha", "Beta"]);
        assert_eq!(topics(&conn, None, 10).unwrap()[0].last_seen, "2026-01-05T00:00:00Z");

        let filtered: Vec<String> = topics(&conn, Some("  ET "), 10).unwrap().into_iter().map(|t| t.name).collect();
        assert_eq!(filtered, vec!["Beta"]);
        assert_eq!(topics(&conn, Some("AMM"), 10).unwrap().len(), 1);
        assert!(topics(&conn, Some("zzz"), 10).unwrap().is_empty());
        // A blank filter is no filter; LIKE wildcards are literal.
        assert_eq!(topics(&conn, Some("  "), 10).unwrap().len(), 4);
        assert!(topics(&conn, Some("%"), 10).unwrap().is_empty());
    }

    #[test]
    fn a_topic_page_lists_claims_newest_source_first_and_related_by_shared_sources() {
        let (_dir, conn) = open_temp();
        let (old, mid, new) = (id_of(1), id_of(2), id_of(3));
        put(&conn, &record_with(&old, "old.md", "2026-01-01T00:00:00Z", &[("Main", "concept"), ("Often", "person"), ("Rare", "place")],
            &[("old first", &["Main"]), ("old second", &["Main", "Often"]), ("not about main", &["Rare"])]));
        put(&conn, &record_with(&mid, "mid.md", "2026-02-01T00:00:00Z", &[("Main", "concept"), ("Often", "person"), ("Also", "event")],
            &[("mid only", &["main"])]));
        put(&conn, &record_with(&new, "new.md", "2026-03-01T00:00:00Z", &[("Main", "concept"), ("Often", "person"), ("Also", "event")],
            &[("new first", &["Main"]), ("new second", &["Main"])]));
        // A source that does not mention Main at all.
        put(&conn, &record_with(&id_of(4), "other.md", "2026-04-01T00:00:00Z", &[("Rare", "place"), ("Elsewhere", "place")], &[("elsewhere", &["Rare"])]));

        // Looked up without regard to case.
        let page = topic_page(&conn, "  MAIN ").unwrap().expect("topic exists");
        assert_eq!((page.name.as_str(), page.kind.as_str()), ("Main", "concept"));

        let texts: Vec<&str> = page.claims.iter().map(|c| c.text.as_str()).collect();
        assert_eq!(texts, vec!["new first", "new second", "mid only", "old first", "old second"]);
        assert_eq!(page.claims[4].topics, vec!["Main", "Often"]);
        assert_eq!(page.claims[0].source.id, new);
        assert_eq!(page.claims[4].start, 10);

        let sources: Vec<&str> = page.sources.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(sources, vec![new.as_str(), mid.as_str(), old.as_str()]);

        let related: Vec<(&str, u32)> = page.related.iter().map(|r| (r.name.as_str(), r.shared)).collect();
        assert_eq!(related, vec![("Often", 3), ("Also", 2), ("Rare", 1)]);
        assert_eq!(page.related[0].kind, "person");

        assert!(topic_page(&conn, "No such topic").unwrap().is_none());
    }

    #[test]
    fn related_topics_are_capped_at_twenty() {
        let (_dir, conn) = open_temp();
        // Thirty topics share a source with Hub, across three sources (one
        // source lists at most `MAX_TOPICS`).
        let names: Vec<String> = (0..30).map(|i| format!("Topic {:02}", i)).collect();
        for (seed, group) in names.chunks(10).enumerate() {
            let mut topics: Vec<(&str, &str)> = group.iter().map(|n| (n.as_str(), "concept")).collect();
            topics.push(("Hub", "concept"));
            put(&conn, &record_with(&id_of(seed as u8 + 1), &format!("{}.md", seed), "2026-01-01T00:00:00Z", &topics, &[]));
        }
        let page = topic_page(&conn, "Hub").unwrap().unwrap();
        assert_eq!(page.sources.len(), 3);
        assert_eq!(page.related.len(), 20);
        assert_eq!(page.related[0].name, "Topic 00");
        assert!(page.claims.is_empty());
    }

    #[test]
    fn search_finds_claims_by_text_quote_and_title_and_ranks_the_claim_text_first() {
        let (_dir, conn) = open_temp();
        let mut a = record_with(&id_of(1), "a.md", "2026-01-01T00:00:00Z", &[("Riksbanken", "organization")],
            &[("The policy rate was left unchanged.", &["Riksbanken"]), ("Inflation is falling slowly.", &[])]);
        a.title = "Monetary report".to_string();
        a.claims[1].quote = "inflationen faller långsamt mot målet".to_string();
        put(&conn, &a);
        let mut b = record_with(&id_of(2), "b.md", "2026-01-02T00:00:00Z", &[], &[("Housing starts fell.", &[])]);
        b.title = "Policy notes on housing".to_string();
        put(&conn, &b);

        let hits = search(&conn, "policy", 10, false).unwrap();
        assert_eq!(hits.len(), 2);
        // Matched in the claim text: ahead of the claim matched by its source's title.
        assert_eq!(hits[0].text, "The policy rate was left unchanged.");
        assert_eq!(hits[0].topics, vec!["Riksbanken"]);
        assert_eq!(hits[0].source.id, id_of(1));
        assert_eq!(hits[1].text, "Housing starts fell.");

        // By quote, with a non-ASCII word; by prefix of the last word; stemmed.
        assert_eq!(search(&conn, "långsamt", 10, false).unwrap()[0].text, "Inflation is falling slowly.");
        assert_eq!(search(&conn, "unchang", 10, false).unwrap().len(), 1);
        assert_eq!(search(&conn, "rates", 10, false).unwrap().len(), 1);
        // Every word must match.
        assert_eq!(search(&conn, "policy unchanged", 10, false).unwrap().len(), 1);
        assert!(search(&conn, "policy zebra", 10, false).unwrap().is_empty());
        // By title: every claim of that source.
        assert_eq!(search(&conn, "monetary", 10, false).unwrap().len(), 2);
        assert_eq!(search(&conn, "monetary", 1, false).unwrap().len(), 1);
    }

    #[test]
    fn an_empty_or_unusable_query_finds_nothing() {
        let (_dir, conn) = open_temp();
        put(&conn, &record_with(&id_of(1), "a.md", "2026-01-01T00:00:00Z", &[], &[("A claim about something.", &[])]));
        assert!(search(&conn, "", 10, false).unwrap().is_empty());
        assert!(search(&conn, "   \n\t", 10, false).unwrap().is_empty());
        for odd in ["\"", "*", "()", "AND", "a\"b", "-", "NEAR(", "claim OR"] {
            // Must not be an error, whatever it finds.
            search(&conn, odd, 10, false).unwrap_or_else(|e| panic!("{:?}: {}", odd, e));
        }
    }

    #[test]
    fn removing_a_record_removes_its_rows_and_orphaned_topics_only() {
        let (_dir, conn) = open_temp();
        put(&conn, &record_with(&id_of(1), "a.md", "2026-01-01T00:00:00Z", &[("Shared", "concept"), ("Only A", "concept")], &[("claim a", &["Only A", "Claim Only"])]));
        put(&conn, &record_with(&id_of(2), "b.md", "2026-01-02T00:00:00Z", &[("shared", "concept")], &[("claim b", &["Shared"])]));

        in_transaction(&conn, || {
            remove_record(&conn, &id_of(1))?;
            remove_orphan_topics(&conn).map(|_| ())
        })
        .unwrap();

        assert_eq!(overview(&conn).unwrap(), KnowledgeOverview { sources: 1, topics: 1, claims: 1 });
        assert_eq!(topic_names(&conn, 10).unwrap(), vec!["Shared"]);
        assert_eq!(count(&conn, "claims_fts"), 1);
        assert_eq!(count(&conn, "records"), 1);
        assert!(search(&conn, "claim a", 10, false).unwrap().iter().all(|h| h.text != "claim a"));
        assert!(!known_ids(&conn).unwrap().contains(&id_of(1)));
    }

    #[test]
    fn a_skipped_record_is_known_but_in_no_table_or_query() {
        let (_dir, conn) = open_temp();
        let mut skipped = record_with(&id_of(1), "Inbox/short.md", "2026-01-01T00:00:00Z", &[], &[]);
        skipped.summary.clear();
        skipped.skipped = Some("too-short".to_string());
        put(&conn, &skipped);

        assert!(known_ids(&conn).unwrap().contains(&id_of(1)));
        assert_eq!(overview(&conn).unwrap(), KnowledgeOverview::default());
        assert!(source_by_id(&conn, &id_of(1)).unwrap().is_none());
        assert!(source_by_abs_path(&conn, "/lib/Inbox/short.md").unwrap().is_none());
        assert!(!has_digest(&conn, &id_of(1)).unwrap());

        // A digest replaced by a skip marker loses its rows.
        put(&conn, &record_with(&id_of(2), "b.md", "2026-01-01T00:00:00Z", &[("T", "concept")], &[("c", &["T"])]));
        let mut now_skipped = record_with(&id_of(2), "b.md", "2026-01-01T00:00:00Z", &[], &[]);
        now_skipped.skipped = Some("unusable".to_string());
        put(&conn, &now_skipped);
        assert_eq!(overview(&conn).unwrap().sources, 0);
        assert_eq!(count(&conn, "claims_fts"), 0);
        assert_eq!(count(&conn, "records"), 2);
    }

    #[test]
    fn a_source_digest_and_brief_include_the_topics_its_claims_name() {
        let (_dir, conn) = open_temp();
        let id = id_of(1);
        put(&conn, &record_with(&id, "a.md", "2026-01-01T00:00:00Z", &[("Listed", "person")], &[("first", &["Listed"]), ("second", &["Named"])]));
        let source = source_by_id(&conn, &id).unwrap().unwrap();

        let brief = source_brief(&conn, &source).unwrap();
        assert_eq!(brief.summary, "Summary of a.md");
        assert_eq!(brief.topics, vec!["Listed", "Named"]);
        assert_eq!(brief.claim_count, 2);

        let digest = source_digest(&conn, source).unwrap();
        assert_eq!(digest.topics, vec![
            TopicEntry { name: "Listed".to_string(), kind: "person".to_string() },
            TopicEntry { name: "Named".to_string(), kind: "other".to_string() },
        ]);
        let claims: Vec<(&str, u64, &[String])> =
            digest.claims.iter().map(|c| (c.text.as_str(), c.start, c.topics.as_slice())).collect();
        assert_eq!(claims.len(), 2);
        assert_eq!(claims[0], ("first", 0, &["Listed".to_string()][..]));
        assert_eq!(claims[1], ("second", 10, &["Named".to_string()][..]));
        assert_eq!(digest.claims[0].quote, "quote for first");
    }

    #[test]
    fn the_newest_digest_wins_for_a_path_with_several() {
        let (_dir, conn) = open_temp();
        put(&conn, &record_with(&id_of(1), "a.md", "2026-01-01T00:00:00Z", &[], &[]));
        put(&conn, &record_with(&id_of(2), "a.md", "2026-03-01T00:00:00Z", &[], &[]));
        assert_eq!(source_by_abs_path(&conn, "/lib/a.md").unwrap().unwrap().id, id_of(2));
        let others = other_records_for_path(&conn, "/lib", "a.md", &id_of(2)).unwrap();
        assert_eq!(others, vec![id_of(1)]);
        assert!(other_records_for_path(&conn, "/elsewhere", "a.md", &id_of(2)).unwrap().is_empty());
    }

    #[test]
    fn paths_are_made_absolute_and_relative() {
        assert_eq!(abs_path_of("/lib", "Inbox/a.md").as_deref(), Some("/lib/Inbox/a.md"));
        // Only a path that stays inside the root is followed.
        assert_eq!(abs_path_of("/lib", "/elsewhere/a.md"), None);
        assert_eq!(abs_path_of("/lib", "Inbox/../../elsewhere/a.md"), None);
        assert_eq!(abs_path_of("/lib", ""), None);
        assert_eq!(relative_path(Path::new("/lib"), Path::new("/lib/Inbox/Sub/a b.md")).as_deref(), Some("Inbox/Sub/a b.md"));
        assert_eq!(relative_path(Path::new("/lib"), Path::new("/library/a.md")), None);
        assert_eq!(relative_path(Path::new("/lib"), Path::new("/lib")), None);
    }

    // ---- Reconcile ----

    fn write(root: &Path, record: &SourceRecord) -> PathBuf {
        write_record(root, record).unwrap()
    }

    /// Move a file's modification time, so a rewrite within the filesystem's
    /// timestamp granularity still counts as a change.
    fn bump_mtime(path: &Path, seconds: u64) {
        let file = std::fs::File::options().write(true).open(path).unwrap();
        file.set_modified(std::time::SystemTime::now() + Duration::from_secs(seconds)).unwrap();
    }

    #[test]
    fn reconcile_adds_new_records_and_is_idempotent() {
        let (_db, conn) = open_temp();
        let lib = tempfile::tempdir().unwrap();
        let roots = vec![lib.path().to_path_buf()];

        // No records folder at all.
        assert_eq!(sync_records(&conn, &roots).unwrap(), SyncOutcome::default());

        write(lib.path(), &record_with(&id_of(1), "Inbox/a.md", "2026-01-01T00:00:00Z", &[("T", "concept")], &[("claim one", &["T"])]));
        write(lib.path(), &record_with(&id_of(2), "Inbox/b.md", "2026-01-02T00:00:00Z", &[("T", "concept")], &[]));

        let first = sync_records(&conn, &roots).unwrap();
        assert_eq!((first.added, first.updated, first.removed, first.read), (2, 0, 0, 2));
        assert!(first.changed());
        assert_eq!(overview(&conn).unwrap(), KnowledgeOverview { sources: 2, topics: 1, claims: 1 });
        let source = source_by_id(&conn, &id_of(1)).unwrap().unwrap();
        assert_eq!(source.root, lib.path().to_string_lossy());
        assert_eq!(source.abs_path.as_deref(), Some(&*lib.path().join("Inbox/a.md").to_string_lossy()));

        // Nothing changed: nothing is read, nothing is written.
        let second = sync_records(&conn, &roots).unwrap();
        assert_eq!(second, SyncOutcome::default());
        assert!(!second.changed());
        assert_eq!(overview(&conn).unwrap(), KnowledgeOverview { sources: 2, topics: 1, claims: 1 });
    }

    #[test]
    fn reconcile_rereads_a_changed_record_and_deletes_rows_of_a_removed_one() {
        let (_db, conn) = open_temp();
        let lib = tempfile::tempdir().unwrap();
        let roots = vec![lib.path().to_path_buf()];
        let a = write(lib.path(), &record_with(&id_of(1), "a.md", "2026-01-01T00:00:00Z", &[("Old Topic", "concept")], &[("old claim", &[])]));
        let b = write(lib.path(), &record_with(&id_of(2), "b.md", "2026-01-02T00:00:00Z", &[("B Topic", "concept")], &[]));
        sync_records(&conn, &roots).unwrap();

        // Another Mac digested `a` again: the record arrives rewritten.
        write(lib.path(), &record_with(&id_of(1), "a.md", "2026-02-01T00:00:00Z", &[("New Topic", "concept")], &[("new claim", &[]), ("second new claim", &[])]));
        bump_mtime(&a, 10);
        // And `b` was forgotten there.
        std::fs::remove_file(&b).unwrap();

        let outcome = sync_records(&conn, &roots).unwrap();
        assert_eq!((outcome.added, outcome.updated, outcome.removed, outcome.read), (0, 1, 1, 1));
        assert_eq!(overview(&conn).unwrap(), KnowledgeOverview { sources: 1, topics: 1, claims: 2 });
        assert_eq!(topic_names(&conn, 10).unwrap(), vec!["New Topic"]);
        assert!(source_by_id(&conn, &id_of(2)).unwrap().is_none());
        assert!(!known_ids(&conn).unwrap().contains(&id_of(2)));
        assert_eq!(search(&conn, "claim", 10, false).unwrap().len(), 2);
        assert_eq!(sync_records(&conn, &roots).unwrap(), SyncOutcome::default());
    }

    #[test]
    fn reconcile_skips_malformed_and_newer_records_without_touching_the_files() {
        let (_db, conn) = open_temp();
        let lib = tempfile::tempdir().unwrap();
        let roots = vec![lib.path().to_path_buf()];
        let dir = records::records_dir(lib.path());
        write(lib.path(), &record_with(&id_of(1), "good.md", "2026-01-01T00:00:00Z", &[], &[("good claim", &[])]));

        let malformed = dir.join(format!("{}.json", id_of(2)));
        std::fs::write(&malformed, "{ this is not json").unwrap();
        let newer = dir.join(format!("{}.json", id_of(3)));
        let newer_json = format!(r#"{{ "version": 2, "id": "{}", "sources": {{ "shape": "changed" }} }}"#, id_of(3));
        std::fs::write(&newer, &newer_json).unwrap();
        // The id inside is not the file's name.
        let mislabeled = dir.join(format!("{}.json", id_of(4)));
        std::fs::write(&mislabeled, serde_json::to_string(&sample_record(&id_of(5), "x.md")).unwrap()).unwrap();
        // Things that are not records at all.
        std::fs::write(dir.join("notes.json"), "{}").unwrap();
        std::fs::write(dir.join(format!(".{}.123-4.tmp", id_of(6))), "partial").unwrap();
        std::fs::write(dir.join("README.txt"), "hello").unwrap();
        std::fs::create_dir(dir.join(format!("{}.json.d", id_of(7)))).unwrap();

        let outcome = sync_records(&conn, &roots).unwrap();
        assert_eq!((outcome.added, outcome.updated, outcome.removed), (1, 0, 0));
        assert_eq!(outcome.read, 4);
        assert_eq!(overview(&conn).unwrap(), KnowledgeOverview { sources: 1, topics: 0, claims: 1 });

        // Never deleted, never rewritten.
        assert_eq!(std::fs::read_to_string(&malformed).unwrap(), "{ this is not json");
        assert_eq!(std::fs::read_to_string(&newer).unwrap(), newer_json);
        assert!(mislabeled.exists());

        // A source with a record file is not offered again, readable or not;
        // and only the newer one is protected from being overwritten.
        let known = known_ids(&conn).unwrap();
        for seed in [1, 2, 3, 4] {
            assert!(known.contains(&id_of(seed)), "{}", seed);
        }
        assert_eq!(state_of(&conn, &id_of(3)).as_deref(), Some(STATE_NEWER));
        assert_eq!(state_of(&conn, &id_of(2)).as_deref(), Some(STATE_REJECTED));
        assert_eq!(state_of(&conn, &id_of(1)).as_deref(), Some(STATE_SOURCE));

        // Records that were read and are not records are remembered: the
        // next pass reads nothing.
        assert_eq!(sync_records(&conn, &roots).unwrap(), SyncOutcome::default());

        // Once the malformed one is repaired (the rest of it synced), it loads.
        write(lib.path(), &record_with(&id_of(2), "repaired.md", "2026-01-03T00:00:00Z", &[], &[("repaired claim", &[])]));
        bump_mtime(&malformed, 10);
        let outcome = sync_records(&conn, &roots).unwrap();
        assert_eq!((outcome.added, outcome.updated, outcome.read), (0, 1, 1));
        assert_eq!(overview(&conn).unwrap().sources, 2);
    }

    #[test]
    fn a_record_that_becomes_unreadable_keeps_the_rows_it_had() {
        let (_db, conn) = open_temp();
        let lib = tempfile::tempdir().unwrap();
        let roots = vec![lib.path().to_path_buf()];
        let file = write(lib.path(), &record_with(&id_of(1), "a.md", "2026-01-01T00:00:00Z", &[("T", "concept")], &[("kept claim", &["T"])]));
        sync_records(&conn, &roots).unwrap();

        std::fs::write(&file, "{ half a rec").unwrap();
        bump_mtime(&file, 10);
        let outcome = sync_records(&conn, &roots).unwrap();
        assert_eq!((outcome.added, outcome.updated, outcome.removed, outcome.read), (0, 0, 0, 1));
        assert_eq!(overview(&conn).unwrap(), KnowledgeOverview { sources: 1, topics: 1, claims: 1 });
        // Its path is still known, so a later digest of that document finds it.
        assert_eq!(source_by_abs_path(&conn, &lib.path().join("a.md").to_string_lossy()).unwrap().unwrap().id, id_of(1));
    }

    #[test]
    fn reconcile_covers_every_root_and_drops_the_rows_of_a_root_that_is_gone() {
        let (_db, conn) = open_temp();
        let one = tempfile::tempdir().unwrap();
        let two = tempfile::tempdir().unwrap();
        write(one.path(), &record_with(&id_of(1), "a.md", "2026-01-01T00:00:00Z", &[("One", "concept")], &[]));
        write(two.path(), &record_with(&id_of(2), "b.md", "2026-01-02T00:00:00Z", &[("Two", "concept")], &[]));
        // The same record under both roots: the first root's is the one used.
        write(one.path(), &record_with(&id_of(3), "c.md", "2026-01-03T00:00:00Z", &[], &[]));
        write(two.path(), &record_with(&id_of(3), "c.md", "2026-01-03T00:00:00Z", &[], &[]));

        let both = vec![one.path().to_path_buf(), two.path().to_path_buf()];
        let outcome = sync_records(&conn, &both).unwrap();
        assert_eq!(outcome.added, 3);
        assert_eq!(source_by_id(&conn, &id_of(3)).unwrap().unwrap().root, one.path().to_string_lossy());
        assert_eq!(sync_records(&conn, &both).unwrap(), SyncOutcome::default());

        // The library moved: only the second root is left.
        let outcome = sync_records(&conn, &[two.path().to_path_buf()]).unwrap();
        assert_eq!((outcome.added, outcome.updated, outcome.removed), (0, 1, 1));
        assert_eq!(topic_names(&conn, 10).unwrap(), vec!["Two"]);
        assert_eq!(source_by_id(&conn, &id_of(3)).unwrap().unwrap().root, two.path().to_string_lossy());

        // No roots at all: nothing is known any more.
        let outcome = sync_records(&conn, &[]).unwrap();
        assert_eq!(outcome.removed, 2);
        assert_eq!(overview(&conn).unwrap(), KnowledgeOverview::default());
        assert_eq!(count(&conn, "records"), 0);
    }

    #[test]
    fn an_evicted_record_stub_keeps_its_rows() {
        let (_db, conn) = open_temp();
        let lib = tempfile::tempdir().unwrap();
        let roots = vec![lib.path().to_path_buf()];
        let file = write(lib.path(), &record_with(&id_of(1), "a.md", "2026-01-01T00:00:00Z", &[], &[("claim", &[])]));
        sync_records(&conn, &roots).unwrap();

        // iCloud evicted the record (the pre-Sonoma stub shape).
        std::fs::remove_file(&file).unwrap();
        std::fs::write(file.with_file_name(format!(".{}.json.icloud", id_of(1))), b"plist").unwrap();
        assert_eq!(sync_records(&conn, &roots).unwrap(), SyncOutcome::default());
        assert_eq!(overview(&conn).unwrap().sources, 1);
    }

    #[test]
    fn a_record_that_is_not_downloaded_and_was_never_read_counts_as_done() {
        let (_db, conn) = open_temp();
        let lib = tempfile::tempdir().unwrap();
        let roots = vec![lib.path().to_path_buf()];
        // Two digests made on another Mac. This one has only been told that
        // they exist: one as a dataless file, one as a pre-Sonoma stub.
        let dataless = write(lib.path(), &record_with(&id_of(1), "a.md", "2026-01-01T00:00:00Z", &[("T", "concept")], &[("claim", &["T"])]));
        let stub_target = records::record_path(lib.path(), &id_of(2));
        let stub = records::stub_path(lib.path(), &id_of(2));
        std::fs::write(&stub, b"plist").unwrap();
        // The fake panics if an evicted record is read: that would download it.
        let fs = FakeFs::default();
        fs.evict(&dataless);

        let outcome = sync_records_with(&conn, &roots, &fs).unwrap();
        assert_eq!((outcome.added, outcome.updated, outcome.removed, outcome.read), (0, 0, 0, 0));
        assert!(!outcome.changed());
        let mut waiting = outcome.not_downloaded.clone();
        waiting.sort();
        assert_eq!(waiting, vec![dataless.clone(), stub_target.clone()]);

        // Known, so the source is not offered (and paid for) again; in no
        // query result, because what the records say is not known.
        let ids = known_ids(&conn).unwrap();
        assert!(ids.contains(&id_of(1)) && ids.contains(&id_of(2)));
        assert_eq!(state_of(&conn, &id_of(1)).as_deref(), Some(STATE_NOT_DOWNLOADED));
        assert_eq!(state_of(&conn, &id_of(2)).as_deref(), Some(STATE_NOT_DOWNLOADED));
        assert_eq!(overview(&conn).unwrap(), KnowledgeOverview::default());
        assert!(source_by_id(&conn, &id_of(1)).unwrap().is_none());
        assert!(!has_digest(&conn, &id_of(1)).unwrap());

        // Never remembered as unchanged: every pass looks again, and still
        // reports them as waiting.
        let again = sync_records_with(&conn, &roots, &fs).unwrap();
        assert_eq!(again.not_downloaded.len(), 2);
        assert_eq!(again.read, 0);

        // iCloud delivers both: the next pass reads them.
        fs.deliver(&dataless);
        std::fs::remove_file(&stub).unwrap();
        write(lib.path(), &record_with(&id_of(2), "b.md", "2026-01-02T00:00:00Z", &[], &[]));
        let outcome = sync_records_with(&conn, &roots, &fs).unwrap();
        assert_eq!(outcome.read, 2);
        assert!(outcome.changed());
        assert!(outcome.not_downloaded.is_empty());
        assert_eq!(overview(&conn).unwrap(), KnowledgeOverview { sources: 2, topics: 1, claims: 1 });
        assert_eq!(state_of(&conn, &id_of(1)).as_deref(), Some(STATE_SOURCE));
        assert_eq!(sync_records_with(&conn, &roots, &fs).unwrap(), SyncOutcome::default());

        // Evicted again after it was read: its rows stay, and it is not
        // reported as something this Mac is waiting for.
        fs.evict(&dataless);
        assert_eq!(sync_records_with(&conn, &roots, &fs).unwrap(), SyncOutcome::default());
        assert_eq!(overview(&conn).unwrap().sources, 2);
    }

    #[test]
    fn a_placeholder_row_goes_when_its_record_is_gone() {
        let (_db, conn) = open_temp();
        let lib = tempfile::tempdir().unwrap();
        let roots = vec![lib.path().to_path_buf()];
        std::fs::create_dir_all(records::records_dir(lib.path())).unwrap();
        let stub = records::stub_path(lib.path(), &id_of(1));
        std::fs::write(&stub, b"plist").unwrap();
        sync_records(&conn, &roots).unwrap();
        assert!(known_ids(&conn).unwrap().contains(&id_of(1)));

        // Forgotten on the other Mac before it was ever downloaded here.
        std::fs::remove_file(&stub).unwrap();
        let outcome = sync_records(&conn, &roots).unwrap();
        assert_eq!(outcome.removed, 1);
        assert!(known_ids(&conn).unwrap().is_empty());
    }

    #[test]
    fn an_unreadable_record_stays_known_and_is_tried_again_by_every_reconcile() {
        let (_db, conn) = open_temp();
        let lib = tempfile::tempdir().unwrap();
        let roots = vec![lib.path().to_path_buf()];
        let fresh = write(lib.path(), &record_with(&id_of(1), "a.md", "2026-01-01T00:00:00Z", &[("T", "concept")], &[("fresh claim", &["T"])]));
        let fs = FakeFs::default();
        fs.fail_reads_of(&fresh);

        // The read fails (iCloud is still writing the file, say). The source
        // is known, so it is not digested again, but nothing is concluded.
        let outcome = sync_records_with(&conn, &roots, &fs).unwrap();
        assert_eq!((outcome.added, outcome.updated, outcome.removed, outcome.read), (0, 0, 0, 1));
        assert!(known_ids(&conn).unwrap().contains(&id_of(1)));
        assert_eq!(state_of(&conn, &id_of(1)).as_deref(), Some(STATE_UNREADABLE));
        assert_eq!(overview(&conn).unwrap(), KnowledgeOverview::default());

        // Its modification time has not changed, and it is tried again
        // anyway: a failed read is not remembered as the record's answer.
        let outcome = sync_records_with(&conn, &roots, &fs).unwrap();
        assert_eq!(outcome.read, 1);
        assert_eq!(fs.attempts(&fresh), 2);

        // The read works now, with the file exactly as it was.
        fs.allow_reads_of(&fresh);
        let outcome = sync_records_with(&conn, &roots, &fs).unwrap();
        assert_eq!((outcome.updated, outcome.read), (1, 1));
        assert_eq!(overview(&conn).unwrap(), KnowledgeOverview { sources: 1, topics: 1, claims: 1 });
        assert_eq!(state_of(&conn, &id_of(1)).as_deref(), Some(STATE_SOURCE));
        // Read, so remembered: the pass after that reads nothing.
        assert_eq!(sync_records_with(&conn, &roots, &fs).unwrap(), SyncOutcome::default());

        // A record that was read before and then fails to read keeps its
        // rows, and is tried again until it reads.
        write(lib.path(), &record_with(&id_of(1), "a.md", "2026-02-01T00:00:00Z", &[("T", "concept")], &[("fresh claim", &["T"]), ("second claim", &[])]));
        bump_mtime(&fresh, 10);
        fs.fail_reads_of(&fresh);
        for _ in 0..2 {
            let outcome = sync_records_with(&conn, &roots, &fs).unwrap();
            assert_eq!((outcome.added, outcome.updated, outcome.removed, outcome.read), (0, 0, 0, 1));
            assert_eq!(overview(&conn).unwrap(), KnowledgeOverview { sources: 1, topics: 1, claims: 1 });
            assert_eq!(state_of(&conn, &id_of(1)).as_deref(), Some(STATE_SOURCE));
        }
        fs.allow_reads_of(&fresh);
        assert_eq!(sync_records_with(&conn, &roots, &fs).unwrap().updated, 1);
        assert_eq!(overview(&conn).unwrap().claims, 2);

        // Malformed content, read in full, is a different matter: that IS
        // the record's answer until the file changes.
        std::fs::write(&fresh, "{ half a rec").unwrap();
        bump_mtime(&fresh, 20);
        assert_eq!(sync_records_with(&conn, &roots, &fs).unwrap().read, 1);
        assert_eq!(state_of(&conn, &id_of(1)).as_deref(), Some(STATE_REJECTED));
        assert_eq!(sync_records_with(&conn, &roots, &fs).unwrap(), SyncOutcome::default());
    }

    #[test]
    fn a_rebuilt_database_is_filled_again_from_the_records() {
        let lib = tempfile::tempdir().unwrap();
        let roots = vec![lib.path().to_path_buf()];
        write(lib.path(), &record_with(&id_of(1), "a.md", "2026-01-01T00:00:00Z", &[("T", "concept")], &[("claim", &["T"])]));
        let mut skipped = record_with(&id_of(2), "short.md", "2026-01-01T00:00:00Z", &[], &[]);
        skipped.skipped = Some("too-short".to_string());
        write(lib.path(), &skipped);

        let db_dir = tempfile::tempdir().unwrap();
        let db_path = db_dir.path().join("knowledge.db");
        {
            let conn = open_or_create(&db_path).unwrap();
            sync_records(&conn, &roots).unwrap();
            conn.pragma_update(None, "user_version", 99).unwrap();
        }
        let conn = open_or_create(&db_path).unwrap();
        assert_eq!(overview(&conn).unwrap(), KnowledgeOverview::default());
        let outcome = sync_records(&conn, &roots).unwrap();
        assert_eq!(outcome.added, 2);
        assert_eq!(overview(&conn).unwrap(), KnowledgeOverview { sources: 1, topics: 1, claims: 1 });
        // The skip marker came back too.
        assert_eq!(known_ids(&conn).unwrap().len(), 2);
    }

    #[test]
    fn a_merge_that_is_not_downloaded_is_never_read_and_applies_when_it_arrives() {
        let (_db, conn) = open_temp();
        let lib = tempfile::tempdir().unwrap();
        let roots = vec![lib.path().to_path_buf()];
        write(lib.path(), &record_with(&id_of(1), "a.md", "2026-01-01T00:00:00Z", &[("The Riksbank", "organization")], &[("claim a", &["The Riksbank"])]));
        write(lib.path(), &record_with(&id_of(2), "b.md", "2026-01-02T00:00:00Z", &[("Riksbanken", "organization")], &[("claim b", &["Riksbanken"])]));
        let alias = aliases::write_alias(
            lib.path(),
            &aliases::AliasRecord {
                version: aliases::ALIAS_VERSION,
                name: "The Riksbank".to_string(),
                into: "Riksbanken".to_string(),
                merged_at: "2026-12-19T10:00:00Z".to_string(),
            },
        )
        .unwrap();
        // The fake panics if an evicted file is read: that would download it.
        let fs = FakeFs::default();
        fs.evict(&alias);

        // Made on another Mac and not here yet: asked for, and no merge so far.
        let outcome = sync_records_with(&conn, &roots, &fs).unwrap();
        assert_eq!(outcome.not_downloaded, vec![alias.clone()]);
        assert!(!outcome.aliases_changed);
        assert_eq!(overview(&conn).unwrap().topics, 2);
        assert_eq!(canonical_topic(&conn, "the riksbank").unwrap().1, "the riksbank");
        assert_eq!(sync_records_with(&conn, &roots, &fs).unwrap().not_downloaded.len(), 1);

        // It arrives: applied to the rows without reading a record again.
        fs.deliver(&alias);
        let outcome = sync_records_with(&conn, &roots, &fs).unwrap();
        assert!(outcome.aliases_changed && outcome.changed());
        assert_eq!((outcome.read, outcome.not_downloaded.len()), (0, 0));
        assert_eq!(overview(&conn).unwrap().topics, 1);
        let page = topic_page(&conn, "The Riksbank").unwrap().unwrap();
        assert_eq!((page.name.as_str(), page.claims.len(), page.sources.len()), ("Riksbanken", 2, 2));
        assert_eq!(page.merged, vec!["The Riksbank"]);
        assert_eq!(merges(&conn).unwrap(), vec![("The Riksbank".to_string(), "Riksbanken".to_string())]);
        assert_eq!(sync_records_with(&conn, &roots, &fs).unwrap(), SyncOutcome::default());

        // Evicted after it was read: the merge it made here stands, and it
        // is not something this Mac is waiting for.
        fs.evict(&alias);
        assert_eq!(sync_records_with(&conn, &roots, &fs).unwrap(), SyncOutcome::default());
        assert_eq!(overview(&conn).unwrap().topics, 1);

        // Gone: undone, by reading the digests again.
        fs.deliver(&alias);
        std::fs::remove_file(&alias).unwrap();
        let outcome = sync_records_with(&conn, &roots, &fs).unwrap();
        assert!(outcome.aliases_changed);
        assert_eq!(outcome.read, 2);
        assert_eq!(overview(&conn).unwrap().topics, 2);
        assert!(merges(&conn).unwrap().is_empty());
        assert_eq!(sync_records_with(&conn, &roots, &fs).unwrap(), SyncOutcome::default());
    }

    #[test]
    fn a_merge_is_undone_for_the_records_that_can_be_read_and_later_for_the_rest() {
        let (_db, conn) = open_temp();
        let lib = tempfile::tempdir().unwrap();
        let roots = vec![lib.path().to_path_buf()];
        let a = write(lib.path(), &record_with(&id_of(1), "a.md", "2026-01-01T00:00:00Z", &[("The Riksbank", "organization")], &[("claim a", &["The Riksbank"])]));
        write(lib.path(), &record_with(&id_of(2), "b.md", "2026-01-02T00:00:00Z", &[("Riksbanken", "organization")], &[("claim b", &["Riksbanken"])]));
        let alias = aliases::write_alias(
            lib.path(),
            &aliases::AliasRecord {
                version: aliases::ALIAS_VERSION,
                name: "The Riksbank".to_string(),
                into: "Riksbanken".to_string(),
                merged_at: String::new(),
            },
        )
        .unwrap();
        let fs = FakeFs::default();
        sync_records_with(&conn, &roots, &fs).unwrap();
        assert_eq!(overview(&conn).unwrap().topics, 1);

        // The merge is taken away while one of the records is not on this Mac.
        fs.evict(&a);
        std::fs::remove_file(&alias).unwrap();
        let outcome = sync_records_with(&conn, &roots, &fs).unwrap();
        assert!(outcome.aliases_changed);
        // Its source keeps the topic it had; nothing of it is lost or read.
        assert_eq!(overview(&conn).unwrap(), KnowledgeOverview { sources: 2, topics: 1, claims: 2 });
        assert_eq!(topic_page(&conn, "Riksbanken").unwrap().unwrap().claims.len(), 2);

        // It arrives: read again, and filed under its own name.
        fs.deliver(&a);
        sync_records_with(&conn, &roots, &fs).unwrap();
        assert_eq!(overview(&conn).unwrap().topics, 2);
        assert_eq!(topic_page(&conn, "The Riksbank").unwrap().unwrap().claims.len(), 1);
        assert_eq!(topic_page(&conn, "Riksbanken").unwrap().unwrap().claims.len(), 1);
    }

    #[test]
    fn any_word_queries_are_built_from_words_only() {
        assert_eq!(any_word_query("What did the Fed do?"), "\"What\" OR \"did\" OR \"the\" OR \"Fed\" OR \"do\"");
        assert_eq!(any_word_query("rate RATE Rate"), "\"rate\"");
        assert_eq!(any_word_query("a \" ) * - I"), "");
        assert_eq!(any_word_query("räntan-höjning"), "\"räntan\" OR \"höjning\"");
        let many: String = (0..100).map(|i| format!("word{} ", i)).collect();
        assert_eq!(any_word_query(&many).matches(" OR ").count(), MAX_ANY_WORDS - 1);
    }
}
