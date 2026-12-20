//! Where the vectors of search by meaning are kept: one small SQLite file,
//! `~/.notesage/knowledge-vectors.db`.
//!
//! It is separate from `knowledge.db` on purpose. That database is dropped
//! and rebuilt from the records whenever its schema changes, which costs a
//! second; a vector costs a run of the model, and a library's worth of them
//! costs minutes. So a vector is filed under what it was computed from (the
//! model and the claim's text), not under a row of the other database, and
//! outlives every rebuild of it.
//!
//! Everything here is derived: a file that is not a database (any more) is
//! deleted and started again, and the vectors are computed once more.
//!
//! Every vector carries the day its claim was last seen. A claim comes and
//! goes (a document is read again, a project is closed for an afternoon), and
//! its vector should not cost a run of the model each time; but a vector of
//! something that has been gone for a month is deleted (see `mod.rs`).

use rusqlite::{params, Connection};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// What a vector is filed under: SHA-256 of the model's id and the text.
pub(crate) type Key = [u8; 32];

/// The key of `text` as embedded by the model `model_id`.
pub(crate) fn key_of(model_id: &str, text: &str) -> Key {
    let mut hasher = Sha256::new();
    hasher.update(model_id.as_bytes());
    hasher.update([0u8]);
    hasher.update(text.as_bytes());
    hasher.finalize().into()
}

fn sql<T>(result: rusqlite::Result<T>, what: &str) -> Result<T, String> {
    result.map_err(|e| format!("Vector store ({what}): {e}"))
}

fn encode(vector: &[f32]) -> Vec<u8> {
    vector.iter().flat_map(|value| value.to_le_bytes()).collect()
}

/// `None` when the bytes are not `dim` numbers, or one of them is not a
/// number a vector can hold (a damaged file): compared with anything, such a
/// vector would be the best match there is.
fn decode(bytes: &[u8], dim: usize) -> Option<Vec<f32>> {
    if bytes.len() != dim * 4 {
        return None;
    }
    let vector: Vec<f32> =
        bytes.chunks_exact(4).map(|chunk| f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]])).collect();
    vector.iter().all(|value| value.is_finite()).then_some(vector)
}

/// A vector and the day (days since 1970) its claim was last seen.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Stored {
    pub vector: Vec<f32>,
    pub seen: u32,
}

/// Whether the file is not a database SQLite can use: the one case in which
/// starting again is right. Busy, a full disk or a permission error say
/// nothing about the file, and deleting it would take another running copy
/// of the app's vectors with it.
fn is_unusable(error: &rusqlite::Error) -> bool {
    use rusqlite::ErrorCode::{DatabaseCorrupt, NotADatabase};
    matches!(error, rusqlite::Error::SqliteFailure(failure, _) if matches!(failure.code, NotADatabase | DatabaseCorrupt))
}

pub(crate) struct VectorStore {
    conn: Connection,
    path: PathBuf,
}

impl VectorStore {
    /// Open the file at `path`, creating it (and its folder) when it is not
    /// there, and starting it again when it is not a database.
    pub(crate) fn open(path: &Path) -> Result<Self, String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("Vector store: cannot create its folder: {e}"))?;
        }
        match Self::try_open(path) {
            Ok(store) => Ok(store),
            Err(first) if is_unusable(&first) => {
                log::warn!(target: "notesage::knowledge", "Starting the vector store again: {first}");
                remove_files(path);
                sql(Self::try_open(path), "open")
            }
            Err(other) => sql(Err(other), "open"),
        }
    }

    fn try_open(path: &Path) -> rusqlite::Result<Self> {
        let conn = Connection::open(path)?;
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             CREATE TABLE IF NOT EXISTS vectors (
                 key    BLOB PRIMARY KEY,
                 model  TEXT NOT NULL,
                 vector BLOB NOT NULL,
                 seen   INTEGER NOT NULL
             ) WITHOUT ROWID;",
        )?;
        // A file that is not a database only says so when it is read.
        conn.query_row("SELECT COUNT(*) FROM vectors", [], |row| row.get::<_, i64>(0))?;
        Ok(Self { conn, path: path.to_path_buf() })
    }

    /// Every vector of `model_id` that is `dim` long. Vectors of any other
    /// model cannot be compared with them and are deleted here.
    pub(crate) fn load(&self, model_id: &str, dim: usize) -> Result<HashMap<Key, Stored>, String> {
        sql(self.conn.execute("DELETE FROM vectors WHERE model != ?1", [model_id]), "drop other models")?;
        let mut stmt = sql(self.conn.prepare("SELECT key, vector, seen FROM vectors WHERE model = ?1"), "prepare")?;
        let rows = sql(
            stmt.query_map([model_id], |row| {
                Ok((row.get::<_, Vec<u8>>(0)?, row.get::<_, Vec<u8>>(1)?, row.get::<_, u32>(2)?))
            }),
            "query",
        )?;
        let mut vectors = HashMap::new();
        for row in rows {
            let (key, bytes, seen) = sql(row, "row")?;
            let (Ok(key), Some(vector)) = (Key::try_from(key.as_slice()), decode(&bytes, dim)) else {
                continue;
            };
            vectors.insert(key, Stored { vector, seen });
        }
        Ok(vectors)
    }

    /// Keep `vectors`, all computed with `model_id` for claims seen on `day`,
    /// in one transaction.
    pub(crate) fn put(&mut self, model_id: &str, vectors: &[(Key, Vec<f32>)], day: u32) -> Result<(), String> {
        if vectors.is_empty() {
            return Ok(());
        }
        let tx = sql(self.conn.transaction(), "begin")?;
        {
            let mut stmt = sql(
                tx.prepare_cached("INSERT OR REPLACE INTO vectors (key, model, vector, seen) VALUES (?1, ?2, ?3, ?4)"),
                "prepare",
            )?;
            for (key, vector) in vectors {
                sql(stmt.execute(params![key.as_slice(), model_id, encode(vector), day]), "insert")?;
            }
        }
        sql(tx.commit(), "commit")
    }

    /// Note that the claims of `keys` were seen on `day`.
    pub(crate) fn touch(&mut self, keys: &[Key], day: u32) -> Result<(), String> {
        if keys.is_empty() {
            return Ok(());
        }
        let tx = sql(self.conn.transaction(), "begin")?;
        {
            let mut stmt = sql(tx.prepare_cached("UPDATE vectors SET seen = ?1 WHERE key = ?2"), "prepare")?;
            for key in keys {
                sql(stmt.execute(params![day, key.as_slice()]), "touch")?;
            }
        }
        sql(tx.commit(), "commit")
    }

    /// Delete the vectors filed under `keys`. Returns how many went.
    pub(crate) fn remove(&mut self, keys: &[Key]) -> Result<usize, String> {
        if keys.is_empty() {
            return Ok(0);
        }
        let tx = sql(self.conn.transaction(), "begin")?;
        let mut removed = 0;
        {
            let mut stmt = sql(tx.prepare_cached("DELETE FROM vectors WHERE key = ?1"), "prepare")?;
            for key in keys {
                removed += sql(stmt.execute([key.as_slice()]), "delete")?;
            }
        }
        sql(tx.commit(), "commit")?;
        Ok(removed)
    }

    /// Close the store and delete its file.
    pub(crate) fn delete(self) {
        let path = self.path.clone();
        drop(self);
        remove_files(&path);
    }
}

/// Delete the store's file (and SQLite's companions) without opening it.
pub(crate) fn remove_files(path: &Path) {
    for suffix in ["", "-wal", "-shm"] {
        let mut name = path.as_os_str().to_os_string();
        name.push(suffix);
        let _ = std::fs::remove_file(PathBuf::from(name));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store_in(dir: &tempfile::TempDir) -> VectorStore {
        VectorStore::open(&dir.path().join("sub").join("vectors.db")).unwrap()
    }

    #[test]
    fn a_key_depends_on_the_model_and_on_the_text() {
        assert_eq!(key_of("m", "tea is warm"), key_of("m", "tea is warm"));
        assert_ne!(key_of("m", "tea is warm"), key_of("m", "tea is warm."));
        assert_ne!(key_of("m", "tea is warm"), key_of("n", "tea is warm"));
        // The separator keeps "ab" + "c" apart from "a" + "bc".
        assert_ne!(key_of("ab", "c"), key_of("a", "bc"));
    }

    #[test]
    fn vectors_survive_closing_the_store() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = store_in(&dir);
        let (a, b) = (key_of("m", "a"), key_of("m", "b"));
        store.put("m", &[(a, vec![0.25, -1.5, 3.0]), (b, vec![1.0, 0.0, f32::MIN_POSITIVE])], 7).unwrap();
        drop(store);

        let loaded = store_in(&dir).load("m", 3).unwrap();
        assert_eq!(loaded.len(), 2);
        assert_eq!(loaded[&a], Stored { vector: vec![0.25, -1.5, 3.0], seen: 7 });
        assert_eq!(loaded[&b], Stored { vector: vec![1.0, 0.0, f32::MIN_POSITIVE], seen: 7 });
    }

    #[test]
    fn loading_for_a_model_drops_every_other_models_vectors() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = store_in(&dir);
        store.put("old", &[(key_of("old", "a"), vec![1.0, 2.0])], 1).unwrap();
        store.put("new", &[(key_of("new", "a"), vec![3.0, 4.0])], 1).unwrap();

        let loaded = store.load("new", 2).unwrap();
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[&key_of("new", "a")].vector, vec![3.0, 4.0]);
        // Gone for good, not just left out.
        assert!(store.load("old", 2).unwrap().is_empty());
    }

    #[test]
    fn a_vector_of_the_wrong_length_is_not_loaded() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = store_in(&dir);
        store.put("m", &[(key_of("m", "short"), vec![1.0]), (key_of("m", "right"), vec![1.0, 2.0])], 1).unwrap();
        let loaded = store.load("m", 2).unwrap();
        assert_eq!(loaded.keys().copied().collect::<Vec<_>>(), vec![key_of("m", "right")]);
    }

    #[test]
    fn a_vector_with_a_number_that_is_not_one_is_not_loaded() {
        // A damaged blob of the right length. Compared with anything it
        // would come out as the best match there is.
        let dir = tempfile::tempdir().unwrap();
        let mut store = store_in(&dir);
        let rows = [
            (key_of("m", "inf"), vec![f32::INFINITY, 0.0]),
            (key_of("m", "nan"), vec![0.0, f32::NAN]),
            (key_of("m", "fine"), vec![0.6, 0.8]),
        ];
        store.put("m", &rows, 1).unwrap();
        let loaded = store.load("m", 2).unwrap();
        assert_eq!(loaded.keys().copied().collect::<Vec<_>>(), vec![key_of("m", "fine")]);
    }

    #[test]
    fn removing_takes_the_named_vectors_and_touching_moves_their_day() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = store_in(&dir);
        let keys: Vec<Key> = ["a", "b", "c"].iter().map(|text| key_of("m", text)).collect();
        store.put("m", &keys.iter().map(|key| (*key, vec![1.0])).collect::<Vec<_>>(), 3).unwrap();

        store.touch(&[keys[1]], 9).unwrap();
        assert_eq!(store.remove(&[keys[0], keys[2]]).unwrap(), 2);
        let loaded = store.load("m", 1).unwrap();
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[&keys[1]].seen, 9);
        // Not there: nothing to remove, and no error.
        assert_eq!(store.remove(&[keys[0]]).unwrap(), 0);
        assert_eq!(store.remove(&[]).unwrap(), 0);
        store.touch(&[], 10).unwrap();
    }

    #[test]
    fn a_file_that_is_not_a_database_is_started_again() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("vectors.db");
        std::fs::write(&path, b"this is not a database, and it is long enough to have a header").unwrap();
        let mut store = VectorStore::open(&path).unwrap();
        assert!(store.load("m", 1).unwrap().is_empty());
        store.put("m", &[(key_of("m", "a"), vec![1.0])], 1).unwrap();
        assert_eq!(store.load("m", 1).unwrap().len(), 1);
    }

    #[test]
    fn a_store_that_cannot_be_opened_for_another_reason_is_left_alone() {
        // A folder where the file should be: that is not "not a database",
        // and whatever is there is not this function's to delete.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("vectors.db");
        std::fs::create_dir(&path).unwrap();
        std::fs::write(path.join("kept.txt"), b"not ours").unwrap();
        assert!(VectorStore::open(&path).is_err());
        assert!(path.join("kept.txt").exists());
    }

    #[test]
    fn deleting_the_store_leaves_no_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("vectors.db");
        let mut store = VectorStore::open(&path).unwrap();
        store.put("m", &[(key_of("m", "a"), vec![1.0])], 1).unwrap();
        store.delete();
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
    }
}
