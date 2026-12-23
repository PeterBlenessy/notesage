//! Search by meaning: finding a claim by what it says, not by which words it
//! uses. "Does caffeine keep you awake" finds "coffee late in the day delays
//! sleep", and a question in Swedish finds a claim in English.
//!
//! Every claim's text is turned into a vector once, by a small model that
//! runs on this Mac ([`embedder`]); a question is turned into one when it is
//! asked, and the claims whose vectors point the same way are the results.
//! Nothing is sent anywhere: the model is a file ([`models`]), the vectors
//! are a file ([`store`]).
//!
//! It is an addition to the search by words, never a replacement: without
//! the model (which the user downloads, or does not) every command here
//! answers "nothing", and the rest of Knowledge works as it did.
//!
//! Not on iOS: the phone reads the records and runs no model.

mod embedder;
mod models;
mod store;

#[cfg(test)]
pub(crate) mod tests;

use super::{db, with_ctx, Audience, ClaimHit, Ctx};
use crate::commands::transcribe::model_download::{
    discard_partial, download_with_resume, DownloadSpec, Tuning, CANCELLED as DOWNLOAD_CANCELLED,
};
use crate::index::run_blocking;
use embedder::{best_matches, similarity, Embedder, TextKind, TractEmbedder};
use models::MeaningModel;
use parking_lot::Mutex;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock, Weak};
use std::time::{Duration, Instant};
use store::{key_of, Key, Stored, VectorStore};
use tauri::{AppHandle, Emitter};

/// Emitted while claims are being prepared and when that ends:
/// `{ preparing, prepared, total }`.
const EVENT_PROGRESS: &str = "knowledge-meaning-progress";
/// Emitted while the model is downloaded: `{ downloaded, total }`, in bytes.
const EVENT_DOWNLOAD: &str = "knowledge-meaning-download-progress";

pub const DOWNLOAD_RUNNING: &str = "The model is already being downloaded";
pub const BUSY: &str = "The model is in use. Try again in a moment.";

/// Vectors are written (and progress is reported) this many claims at a time.
const BATCH: usize = 16;
/// The model is let go when nothing has used it for this long: it holds
/// hundreds of megabytes that a notes app has no business keeping.
const IDLE_UNLOAD: Duration = Duration::from_secs(5 * 60);
const IDLE_CHECK: Duration = Duration::from_secs(30);
/// How long removing the model waits for a preparation in progress to stop.
const STOP_WAIT: Duration = Duration::from_secs(20);
/// A vector is deleted when its claim has not been seen for this many days.
/// Not sooner: a project that is closed for an afternoon takes its claims
/// with it, and they should not cost minutes of the model when it is opened
/// again. (What the user has forgotten on purpose goes at once: see
/// [`MeaningState::forget`].)
const KEEP_DAYS: u32 = 30;
/// A search returns at most this many claims, whatever it is asked for.
const MAX_RESULTS: usize = 50;

/// Today, in days since 1970.
fn today() -> u32 {
    let seconds = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    (seconds / 86_400) as u32
}

type Loader = Box<dyn Fn() -> Result<Arc<dyn Embedder>, String> + Send + Sync>;

struct Engine {
    embedder: Option<Arc<dyn Embedder>>,
    last_used: Instant,
    /// Whether a thread is watching for the model to go unused.
    watched: bool,
}

struct Vectors {
    store: VectorStore,
    by_key: HashMap<Key, Stored>,
    /// While a preparation is running: the keys that were forgotten since
    /// it listed its claims. Its list is from before, and what it has not
    /// written yet of these must not be written, nor kept as "wanted".
    /// `None` when no preparation is running.
    forgotten: Option<HashSet<Key>>,
}

#[derive(Default)]
struct Work {
    running: bool,
    /// Claims changed while a pass was running: run one more.
    again: bool,
}

struct Inner {
    model: &'static MeaningModel,
    models_dir: PathBuf,
    store_path: PathBuf,
    loader: Loader,
    engine: Mutex<Engine>,
    vectors: Mutex<Option<Vectors>>,
    work: Mutex<Work>,
    /// Asks a preparation in progress to end after the claim it is on.
    stop: AtomicBool,
    /// The cancel flag of the download in progress, if any.
    download: Mutex<Option<Arc<AtomicBool>>>,
    /// The model is being removed: nothing loads it, prepares with it or
    /// downloads it until that is over.
    removing: AtomicBool,
}

/// How far the claims are from all having a vector.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub preparing: bool,
    /// Claims (by their text) that have a vector.
    pub prepared: u32,
    /// Claims (by their text).
    pub total: u32,
}

/// What one pass of preparation did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Prepared {
    pub prepared: u32,
    pub total: u32,
    /// Claims the model could not take. They are tried again by the next pass.
    pub failed: u32,
    /// Ended early because it was asked to.
    pub stopped: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeaningModelInfo {
    pub id: String,
    pub name: String,
    /// What a download fetches, in bytes.
    pub size_bytes: u64,
    pub licence: String,
    pub source: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeaningStatus {
    pub model: MeaningModelInfo,
    pub installed: bool,
    pub downloading: bool,
    pub preparing: bool,
    pub prepared: u32,
    pub total: u32,
}

/// Search by meaning as a whole: the model when it is loaded, the vectors,
/// and the one preparation that may be running. Cheap to clone.
#[derive(Clone)]
pub struct MeaningState {
    inner: Arc<Inner>,
}

/// The app's one instance.
pub(crate) fn global() -> &'static MeaningState {
    static GLOBAL: OnceLock<MeaningState> = OnceLock::new();
    GLOBAL.get_or_init(MeaningState::new)
}

impl MeaningState {
    fn new() -> Self {
        let model = models::catalogue();
        let dir = models::default_models_dir();
        let load_from = dir.clone();
        Self::with(
            model,
            dir,
            models::default_store_path(),
            Box::new(move || {
                let embedder = TractEmbedder::load(&models::model_dir(&load_from, model), model)?;
                Ok(Arc::new(embedder) as Arc<dyn Embedder>)
            }),
        )
    }

    fn with(model: &'static MeaningModel, models_dir: PathBuf, store_path: PathBuf, loader: Loader) -> Self {
        Self {
            inner: Arc::new(Inner {
                model,
                models_dir,
                store_path,
                loader,
                engine: Mutex::new(Engine { embedder: None, last_used: Instant::now(), watched: false }),
                vectors: Mutex::new(None),
                work: Mutex::new(Work::default()),
                stop: AtomicBool::new(false),
                download: Mutex::new(None),
                removing: AtomicBool::new(false),
            }),
        }
    }

    /// Whether the model has been downloaded. Without it nothing here does
    /// anything.
    pub(crate) fn installed(&self) -> bool {
        models::is_installed(&self.inner.models_dir, self.inner.model)
    }

    /// The model, loaded on first use (which takes a moment) and kept until
    /// it has gone unused for [`IDLE_UNLOAD`]. `None` when it is not
    /// downloaded.
    fn embedder(&self) -> Result<Option<Arc<dyn Embedder>>, String> {
        if self.removing() {
            return Ok(None);
        }
        let mut engine = self.inner.engine.lock();
        engine.last_used = Instant::now();
        if engine.embedder.is_none() {
            if !self.installed() {
                return Ok(None);
            }
            let started = Instant::now();
            let embedder = (self.inner.loader)()?;
            // Vectors of another length cannot be compared with the stored ones.
            if embedder.dim() != self.inner.model.dim {
                return Err(format!(
                    "{} gives vectors of length {}, expected {}",
                    self.inner.model.name,
                    embedder.dim(),
                    self.inner.model.dim
                ));
            }
            log::info!(
                target: "notesage::knowledge",
                "Loaded the model for search by meaning ({}) in {} ms",
                self.inner.model.id,
                started.elapsed().as_millis()
            );
            engine.embedder = Some(embedder);
            engine.last_used = Instant::now();
        }
        // One watcher, from the first use on, for as long as this lives. If
        // it could not be started, the next use tries again.
        if !engine.watched {
            engine.watched = self.watch_for_idle();
        }
        Ok(engine.embedder.clone())
    }

    /// Let the model go when it has not been used for `idle` and nothing is
    /// using it now. Returns whether it is (now) not loaded.
    fn unload_if_idle(&self, idle: Duration) -> bool {
        let mut engine = self.inner.engine.lock();
        let Some(embedder) = &engine.embedder else {
            return true;
        };
        // A second owner is a search or a preparation in the middle of a run.
        if Arc::strong_count(embedder) > 1 || engine.last_used.elapsed() < idle {
            return false;
        }
        engine.embedder = None;
        log::info!(target: "notesage::knowledge", "Let go of the model for search by meaning: not used for a while");
        true
    }

    /// Start the thread that lets the model go when it goes unused. It takes
    /// no lock of this state's while starting (its caller holds one), and it
    /// never retires while the state lives: a watcher that left when the
    /// model was unloaded could leave just as the model was loaded again,
    /// and that model would then stay for good. Returns whether it started.
    fn watch_for_idle(&self) -> bool {
        let inner: Weak<Inner> = Arc::downgrade(&self.inner);
        std::thread::Builder::new()
            .name("knowledge-meaning-idle".into())
            .spawn(move || loop {
                std::thread::sleep(IDLE_CHECK);
                let Some(inner) = inner.upgrade() else {
                    return;
                };
                MeaningState { inner }.unload_if_idle(IDLE_UNLOAD);
            })
            .is_ok()
    }

    /// Whether there are vectors on disk or in memory. Without it nothing
    /// that only deletes them needs to open (and so create) the store.
    fn has_vectors(&self) -> bool {
        self.inner.vectors.lock().is_some() || self.inner.store_path.exists()
    }

    fn with_vectors<T>(&self, work: impl FnOnce(&mut Vectors) -> Result<T, String>) -> Result<T, String> {
        let mut guard = self.inner.vectors.lock();
        if guard.is_none() {
            let store = VectorStore::open(&self.inner.store_path)?;
            let by_key = store.load(self.inner.model.id, self.inner.model.dim)?;
            *guard = Some(Vectors { store, by_key, forgotten: None });
        }
        work(guard.as_mut().expect("just set"))
    }

    fn key(&self, text: &str) -> Key {
        key_of(self.inner.model.id, text)
    }

    /// The vector of what the user typed. `None` when there is no model, or
    /// nothing was typed.
    pub(crate) fn embed_query(&self, query: &str) -> Result<Option<Vec<f32>>, String> {
        let query = query.trim();
        if query.is_empty() {
            return Ok(None);
        }
        let Some(embedder) = self.embedder()? else {
            return Ok(None);
        };
        embedder.embed(query, TextKind::Query).map(Some)
    }

    /// The claims that are most like `query`, best first, at most `limit`:
    /// their ids, with how alike they are. A claim that is less like it than
    /// the model's floor, or far behind the best one, is no result (see
    /// [`best_matches`]), and neither is one that has no vector yet.
    pub(crate) fn rank(&self, query: &[f32], claims: &[(i64, String)], limit: usize) -> Result<Vec<(i64, f32)>, String> {
        Ok(best_matches(self.scored(query, claims)?, self.inner.model.floor, limit))
    }

    /// How alike each of `claims` is to `query`, for those that have a
    /// vector: in no order, and with nothing left out for being unlike it.
    pub(crate) fn scored(&self, query: &[f32], claims: &[(i64, String)]) -> Result<Vec<(i64, f32)>, String> {
        // Not downloaded (or just removed): nothing to compare with, and no
        // reason to create the store.
        if !self.installed() {
            return Ok(Vec::new());
        }
        self.with_vectors(|vectors| {
            Ok(claims
                .iter()
                .filter_map(|(id, text)| Some((*id, similarity(query, &vectors.by_key.get(&self.key(text))?.vector))))
                .collect())
        })
    }

    /// The least a claim has to be like a question to be a result.
    pub(crate) fn floor(&self) -> f32 {
        self.inner.model.floor
    }

    /// How many of `texts` (counted once each) have a vector, and how many
    /// there are.
    pub(crate) fn count_prepared(&self, texts: &[String]) -> Result<(u32, u32), String> {
        if !self.installed() {
            let total: HashSet<&str> = texts.iter().map(String::as_str).collect();
            return Ok((0, total.len() as u32));
        }
        self.with_vectors(|vectors| {
            let keys: HashSet<Key> = texts.iter().map(|text| self.key(text)).collect();
            let prepared = keys.iter().filter(|key| vectors.by_key.contains_key(*key)).count();
            Ok((prepared as u32, keys.len() as u32))
        })
    }

    /// Give every one of `texts` that has none a vector. Vectors are kept as
    /// they are made, so a pass that is stopped (or the app quitting) loses
    /// at most a batch. Does nothing without the model.
    pub(crate) fn prepare(
        &self,
        texts: &[String],
        on_progress: &mut dyn FnMut(Progress),
    ) -> Result<Prepared, String> {
        self.prepare_on(texts, on_progress, today())
    }

    /// [`Self::prepare`] on a given day (days since 1970).
    pub(crate) fn prepare_on(
        &self,
        texts: &[String],
        on_progress: &mut dyn FnMut(Progress),
        day: u32,
    ) -> Result<Prepared, String> {
        let nothing = Prepared { prepared: 0, total: 0, failed: 0, stopped: false };
        if !self.installed() || self.removing() {
            return Ok(nothing);
        }
        let model_id = self.inner.model.id;

        let mut wanted: HashSet<Key> = HashSet::with_capacity(texts.len());
        let mut pending: Vec<(Key, &str)> = Vec::new();
        self.with_vectors(|vectors| {
            for text in texts {
                let key = self.key(text);
                if wanted.insert(key) && !vectors.by_key.contains_key(&key) {
                    pending.push((key, text));
                }
            }
            // From here on, what is forgotten is noted for this pass.
            vectors.forgotten = Some(HashSet::new());
            Ok(())
        })?;
        // However the pass ends, the noting ends with it.
        let _noting = NotingForgotten(self);
        let total = wanted.len() as u32;
        let mut prepared = total - pending.len() as u32;
        let mut failed = 0u32;
        let mut first_failure: Option<String> = None;
        let mut stopped = false;
        // Only when there is something to prepare: loading the model takes a
        // second and a gigabyte, and most passes find every claim ready.
        let embedder = match pending.is_empty() {
            true => None,
            false => match self.embedder()? {
                Some(embedder) => Some(embedder),
                None => return Ok(nothing),
            },
        };
        if !pending.is_empty() {
            on_progress(Progress { preparing: true, prepared, total });
        }

        for batch in pending.chunks(BATCH) {
            let Some(embedder) = embedder.as_ref() else {
                break;
            };
            let mut made: Vec<(Key, Vec<f32>)> = Vec::with_capacity(batch.len());
            for (key, text) in batch {
                if self.inner.stop.load(Ordering::Relaxed) {
                    stopped = true;
                    break;
                }
                match embedder.embed(text, TextKind::Passage) {
                    Ok(vector) => made.push((*key, vector)),
                    Err(e) => {
                        failed += 1;
                        first_failure.get_or_insert(e);
                    }
                }
            }
            self.with_vectors(|vectors| {
                // Forgotten while the model was at work on it: not written.
                if let Some(forgotten) = &vectors.forgotten {
                    made.retain(|(key, _)| !forgotten.contains(key));
                }
                prepared += made.len() as u32;
                vectors.store.put(model_id, &made, day)?;
                vectors.by_key.extend(made.into_iter().map(|(key, vector)| (key, Stored { vector, seen: day })));
                Ok(())
            })?;
            if stopped {
                break;
            }
            on_progress(Progress { preparing: true, prepared, total });
        }
        // The claim's words stay out of the log: they are the user's documents.
        if let Some(e) = first_failure {
            log::warn!(target: "notesage::knowledge", "{failed} claim(s) could not be prepared for search by meaning: {e}");
        }

        if !stopped {
            self.with_vectors(|vectors| {
                // What was forgotten during the pass is not a claim any more,
                // whatever the list from before it says.
                if let Some(forgotten) = &vectors.forgotten {
                    wanted.retain(|key| !forgotten.contains(key));
                }
                // Every claim there is was seen today (written once a day).
                let seen_today: Vec<Key> = wanted
                    .iter()
                    .filter(|key| vectors.by_key.get(*key).is_some_and(|stored| stored.seen < day))
                    .copied()
                    .collect();
                vectors.store.touch(&seen_today, day)?;
                for key in &seen_today {
                    if let Some(stored) = vectors.by_key.get_mut(key) {
                        stored.seen = day;
                    }
                }
                // And what has been gone for long enough goes.
                let expired: Vec<Key> = vectors
                    .by_key
                    .iter()
                    .filter(|(key, stored)| !wanted.contains(*key) && stored.seen.saturating_add(KEEP_DAYS) < day)
                    .map(|(key, _)| *key)
                    .collect();
                if !expired.is_empty() {
                    let removed = vectors.store.remove(&expired)?;
                    for key in &expired {
                        vectors.by_key.remove(key);
                    }
                    log::info!(target: "notesage::knowledge", "Deleted {removed} vectors of claims gone for {KEEP_DAYS} days");
                }
                Ok(())
            })?;
        }
        Ok(Prepared { prepared, total, failed, stopped })
    }

    /// The user had documents forgotten: the vectors of `gone` (claim texts)
    /// are deleted now, except those a claim in `live` still says. Returns
    /// how many went. Forgetting is not "gone for a while": what was noted
    /// from a document the user wants out must not sit in a file for a month.
    ///
    /// A preparation that is running listed its claims before this, and may
    /// have some of `gone` still to do: the keys are noted for it under the
    /// same lock, so it neither writes their vectors nor keeps them.
    pub(crate) fn forget(&self, gone: &[String], live: &[String]) -> Result<usize, String> {
        if !self.has_vectors() {
            return Ok(0);
        }
        let live: HashSet<Key> = live.iter().map(|text| self.key(text)).collect();
        let keys: Vec<Key> = gone
            .iter()
            .map(|text| self.key(text))
            .filter(|key| !live.contains(key))
            .collect::<HashSet<Key>>()
            .into_iter()
            .collect();
        if keys.is_empty() {
            return Ok(0);
        }
        self.with_vectors(|vectors| {
            if let Some(forgotten) = &mut vectors.forgotten {
                forgotten.extend(keys.iter().copied());
            }
            let removed = vectors.store.remove(&keys)?;
            for key in &keys {
                vectors.by_key.remove(key);
            }
            Ok(removed)
        })
    }

    /// Claim the one preparation there may be. `false` when one is running:
    /// it is then told to make another pass when it is done.
    fn begin_work(&self) -> bool {
        let mut work = self.inner.work.lock();
        // Checked under the lock `remove` sets it under: no preparation
        // starts once a removal has begun.
        if self.removing() {
            return false;
        }
        if work.running {
            work.again = true;
            return false;
        }
        work.running = true;
        work.again = false;
        true
    }

    /// The running preparation finished a pass. `true` when it should make
    /// another; otherwise it is over.
    fn finish_pass(&self) -> bool {
        let mut work = self.inner.work.lock();
        if work.again && !self.inner.stop.load(Ordering::Relaxed) {
            work.again = false;
            return true;
        }
        work.running = false;
        work.again = false;
        false
    }

    fn preparing(&self) -> bool {
        self.inner.work.lock().running
    }

    fn downloading(&self) -> bool {
        self.inner.download.lock().is_some()
    }

    fn removing(&self) -> bool {
        self.inner.removing.load(Ordering::SeqCst)
    }

    /// Delete the model and every vector made with it. A preparation in
    /// progress is stopped first. Blocking. While it runs nothing loads the
    /// model, prepares with it or starts downloading it: any of those could
    /// otherwise bring back, a moment later, what was just removed.
    pub(crate) fn remove(&self) -> Result<(), String> {
        {
            let _work = self.inner.work.lock();
            if self.inner.removing.swap(true, Ordering::SeqCst) {
                return Err(BUSY.to_string());
            }
        }
        let result = self.remove_now();
        self.inner.removing.store(false, Ordering::SeqCst);
        result
    }

    fn remove_now(&self) -> Result<(), String> {
        if self.downloading() {
            return Err(DOWNLOAD_RUNNING.to_string());
        }
        self.inner.stop.store(true, Ordering::Relaxed);
        let deadline = Instant::now() + STOP_WAIT;
        while self.preparing() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        let result = if self.preparing() { Err(BUSY.to_string()) } else { self.remove_files() };
        self.inner.stop.store(false, Ordering::Relaxed);
        result
    }

    fn remove_files(&self) -> Result<(), String> {
        self.inner.engine.lock().embedder = None;
        match self.inner.vectors.lock().take() {
            Some(vectors) => vectors.store.delete(),
            None => store::remove_files(&self.inner.store_path),
        }
        models::delete(&self.inner.models_dir, self.inner.model)
    }

    fn model_info(&self) -> MeaningModelInfo {
        let model = self.inner.model;
        MeaningModelInfo {
            id: model.id.to_string(),
            name: model.name.to_string(),
            size_bytes: model.size_bytes(),
            licence: model.licence.to_string(),
            source: model.source.to_string(),
        }
    }

    /// Where things stand, given the text of every claim there is.
    pub(crate) fn status(&self, texts: &[String]) -> Result<MeaningStatus, String> {
        let (prepared, total) = self.count_prepared(texts)?;
        Ok(MeaningStatus {
            model: self.model_info(),
            installed: self.installed(),
            downloading: self.downloading(),
            preparing: self.preparing(),
            prepared,
            total,
        })
    }
}

impl Ctx<'_> {
    /// The text of every claim, as [`MeaningState::prepare`] takes it.
    pub(crate) fn claim_texts(&self) -> Result<Vec<String>, String> {
        let claims = self.state.with_db(&self.roots, db::claim_texts)?;
        Ok(claims.into_iter().map(|(_, text)| text).collect())
    }

    /// `knowledge_search_meaning`.
    pub(crate) fn search_meaning(
        &self,
        meaning: &MeaningState,
        query: &str,
        limit: u32,
        audience: Option<&Audience>,
    ) -> Result<Vec<ClaimHit>, String> {
        let limit = (limit as usize).min(MAX_RESULTS);
        // The model runs before the database is taken: a search by words
        // typed meanwhile does not wait for it. (The comparing is done with
        // the database held, a few milliseconds for thousands of claims:
        // claim rows are made anew whenever a document is read again, so the
        // ids compared and the rows fetched have to be of one moment.)
        let Some(vector) = meaning.embed_query(query)? else {
            return Ok(Vec::new());
        };
        let Some(audience) = audience else {
            // The user's own screen: nothing is withheld, so the best are
            // the results.
            let rows = self.state.with_db(&self.roots, |conn| {
                let best = meaning.rank(&vector, &db::claim_texts(conn)?, limit)?;
                db::claims_by_ids(conn, &best.iter().map(|(id, _)| *id).collect::<Vec<_>>())
            })?;
            return Ok(self.claim_hits(rows.into_iter().map(|(_, row)| row).collect(), None));
        };

        // For a model: what it may not be given must not decide what it is
        // given, nor take the place of what it may have. So which documents
        // are withheld is settled first, for all of them (with the database
        // let go of: that asks the index and reads project settings), and
        // their claims are left out before the best are chosen, by the same
        // rule as for the screen.
        let sources: Vec<db::SourceRow> =
            self.state.with_db(&self.roots, db::all_sources)?.into_iter().map(|(source, _)| source).collect();
        let resolved = self.resolve(sources.iter());
        let withheld = self.withheld(sources.iter(), &resolved, audience);
        let open: HashSet<&str> =
            sources.iter().map(|source| source.id.as_str()).filter(|id| !withheld.contains(*id)).collect();
        let rows = self.state.with_db(&self.roots, |conn| {
            let claims = db::claim_texts(conn)?;
            let from = db::claim_sources(conn)?;
            let mut scored = meaning.scored(&vector, &claims)?;
            // A document that was read since the sources were listed is not
            // known to be open: its claims wait for the next search.
            scored.retain(|(id, _)| from.get(id).is_some_and(|source| open.contains(source.as_str())));
            let best = best_matches(scored, meaning.floor(), limit);
            db::claims_by_ids(conn, &best.iter().map(|(id, _)| *id).collect::<Vec<_>>())
        })?;
        // Asked once more for the few that are returned: a project may have
        // been locked in the meantime.
        Ok(self.claim_hits(rows.into_iter().map(|(_, row)| row).collect(), Some(audience)))
    }
}

/// Ends the noting of forgotten keys that a preparation pass began, however
/// the pass ends (an error and a panic included): a set nobody reads must
/// not grow with everything that is ever forgotten.
struct NotingForgotten<'a>(&'a MeaningState);

impl Drop for NotingForgotten<'_> {
    fn drop(&mut self) {
        if let Some(vectors) = self.0.inner.vectors.lock().as_mut() {
            vectors.forgotten = None;
        }
    }
}

/// Run `action`, which forgets documents, and delete the vectors of the
/// claims that are gone afterwards. Whatever `action` did is returned as it
/// is: when it forgot some documents and failed on others, the vectors of the
/// ones it forgot still go.
pub(crate) fn forgetting<T>(meaning: &MeaningState, ctx: &Ctx<'_>, action: impl FnOnce() -> T) -> T {
    if !meaning.has_vectors() {
        return action();
    }
    let before = ctx.claim_texts();
    let result = action();
    let deleted = before.and_then(|before| meaning.forget(&before, &ctx.claim_texts()?));
    match deleted {
        Ok(0) => {}
        Ok(count) => log::info!(target: "notesage::knowledge", "Deleted the vectors of {count} forgotten claim(s)"),
        Err(e) => log::warn!(target: "notesage::knowledge", "Could not delete the vectors of forgotten claims: {e}"),
    }
    result
}

/// The preparation thread's claim on being the one that runs. If the thread
/// dies of a panic (in the engine, say), the claim is given up: otherwise
/// "preparing" would be true, and removing the model refused, until the app
/// is quit.
struct Pass<'a> {
    meaning: &'a MeaningState,
    app: &'a AppHandle,
}

impl Drop for Pass<'_> {
    fn drop(&mut self) {
        if std::thread::panicking() {
            {
                let mut work = self.meaning.inner.work.lock();
                work.running = false;
                work.again = false;
            }
            emit_progress(self.app, Progress { preparing: false, prepared: 0, total: 0 });
        }
    }
}

/// The running download's claim on the one slot there is. Given up however
/// the download ends, a panic included.
struct DownloadSlot<'a>(&'a MeaningState);

impl Drop for DownloadSlot<'_> {
    fn drop(&mut self) {
        *self.0.inner.download.lock() = None;
    }
}

// ---- The app's side: commands, events, the background preparation ----

fn emit_progress(app: &AppHandle, progress: Progress) {
    let _ = app.emit(EVENT_PROGRESS, progress);
}

/// Make sure every claim has a vector, in the background. Called whenever
/// what is known changes; does nothing without the model, and nothing new
/// while a preparation is running (that one makes another pass). Returns
/// whether a preparation is running afterwards.
pub(crate) fn kick(app: &AppHandle) -> bool {
    let meaning = global();
    if !meaning.installed() {
        return false;
    }
    if !meaning.begin_work() {
        // One is running (and will make another pass), or the model is
        // being removed.
        return meaning.preparing();
    }
    let worker = app.clone();
    let spawned = std::thread::Builder::new().name("knowledge-meaning".into()).spawn(move || {
        let meaning = global();
        let _pass = Pass { meaning, app: &worker };
        let mut last = Progress { preparing: false, prepared: 0, total: 0 };
        loop {
            let pass = with_ctx(&worker, |ctx| ctx.claim_texts()).and_then(|texts| {
                meaning.prepare(&texts, &mut |progress| {
                    last = progress;
                    emit_progress(&worker, progress);
                })
            });
            match pass {
                Ok(done) => last = Progress { preparing: false, prepared: done.prepared, total: done.total },
                Err(e) => log::warn!(target: "notesage::knowledge", "Preparing search by meaning failed: {e}"),
            }
            if !meaning.finish_pass() {
                break;
            }
        }
        emit_progress(&worker, Progress { preparing: false, ..last });
    });
    if let Err(e) = spawned {
        log::warn!(target: "notesage::knowledge", "Could not start preparing search by meaning: {e}");
        meaning.inner.work.lock().running = false;
        return false;
    }
    true
}

/// Which model search by meaning uses, whether it is downloaded, and how
/// many claims are ready to be found by it.
#[tauri::command]
pub async fn knowledge_meaning_status(app: AppHandle) -> Result<MeaningStatus, String> {
    run_blocking(move || {
        // Before the library is known there are no claims to count, and the
        // model can still be shown (and downloaded).
        let texts = with_ctx(&app, |ctx| ctx.claim_texts()).unwrap_or_default();
        global().status(&texts)
    })
    .await
}

/// Download the model. Resumes a partial download; every file is checked
/// against its SHA-256 before it is used. Emits
/// `knowledge-meaning-download-progress` (`{ downloaded, total }`). When it
/// is there, the claims start being prepared.
#[tauri::command]
pub async fn knowledge_meaning_download(app: AppHandle) -> Result<(), String> {
    let meaning = global().clone();
    let cancel = Arc::new(AtomicBool::new(false));
    {
        let mut slot = meaning.inner.download.lock();
        if slot.is_some() {
            return Err(DOWNLOAD_RUNNING.to_string());
        }
        *slot = Some(cancel.clone());
    }
    let slot = DownloadSlot(&meaning);
    // Claimed first, asked second, as `remove` does the other way round:
    // one of the two always sees the other.
    if meaning.removing() {
        return Err(BUSY.to_string());
    }
    let result = download_model(&app, &meaning, &cancel).await;
    drop(slot);
    match &result {
        Ok(()) => {
            kick(&app);
        }
        Err(e) => log::warn!(target: "notesage::knowledge", "Downloading the model for search by meaning failed: {e}"),
    }
    result
}

async fn download_model(app: &AppHandle, meaning: &MeaningState, cancel: &AtomicBool) -> Result<(), String> {
    let model = meaning.inner.model;
    let dir = &meaning.inner.models_dir;
    tokio::fs::create_dir_all(models::model_dir(dir, model))
        .await
        .map_err(|e| format!("Download failed: cannot create the model's folder: {e}"))?;
    // The model is published on Hugging Face: as the signed-in user when
    // there is one.
    let client = crate::commands::hf_account::client_builder()
        .connect_timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| format!("Download failed: {e}"))?;
    let total = model.size_bytes();
    let missing = models::missing_files(dir, model);
    let mut fetched = total - missing.iter().map(|file| file.size_bytes).sum::<u64>();
    for file in missing {
        // A file of the wrong size under the final name is a broken copy.
        let _ = tokio::fs::remove_file(models::file_path(dir, model, file)).await;
        let spec = DownloadSpec {
            url: file.url.to_string(),
            final_path: models::file_path(dir, model, file),
            temp_path: models::temp_path(dir, model, file),
            catalogue_size: Some(file.size_bytes),
            sha256: Some(file.sha256.to_string()),
            magic: None,
            send: Some(crate::commands::hf_account::global().sender()),
        };
        log::info!(target: "notesage::knowledge", "Downloading {} from {}", file.file_name, spec.url);
        let before = fetched;
        let mut on_progress = |downloaded: u64, _file_total: u64| {
            let _ = app.emit(
                EVENT_DOWNLOAD,
                serde_json::json!({ "downloaded": (before + downloaded).min(total), "total": total }),
            );
        };
        if let Err(e) = download_with_resume(&client, &spec, cancel, Tuning::default(), &mut on_progress).await {
            // A cancel is the user saying "not this": nothing is left. Any
            // other failure keeps the partial file for the next attempt.
            if e == DOWNLOAD_CANCELLED {
                discard_partial(&spec.temp_path).await;
            }
            return Err(e);
        }
        fetched += file.size_bytes;
    }
    Ok(())
}

/// Stop a running download of the model. Returns whether one was running.
/// The download then rejects with `Download cancelled`.
#[tauri::command]
pub async fn knowledge_meaning_cancel_download() -> Result<bool, String> {
    match global().inner.download.lock().as_ref() {
        Some(cancel) => {
            cancel.store(true, Ordering::Relaxed);
            Ok(true)
        }
        None => Ok(false),
    }
}

/// Delete the model and every vector made with it. What is known (the
/// records, the topics, the claims) is not touched.
#[tauri::command]
pub async fn knowledge_meaning_remove(app: AppHandle) -> Result<(), String> {
    run_blocking(|| global().remove()).await?;
    emit_progress(&app, Progress { preparing: false, prepared: 0, total: 0 });
    Ok(())
}

/// Make sure every claim is ready to be found by meaning, in the background
/// (`knowledge-meaning-progress` says how far it is). Returns whether a
/// preparation is running; `false` without the model.
#[tauri::command]
pub async fn knowledge_meaning_prepare(app: AppHandle) -> Result<bool, String> {
    run_blocking(move || Ok(kick(&app))).await
}

/// The claims that say something like `query`, best first. Empty without the
/// model. The same results as `knowledge_search` gives, found another way:
/// with an `audience`, claims from documents in a project locked to another
/// AI connection are left out here too.
#[tauri::command]
pub async fn knowledge_search_meaning(
    app: AppHandle,
    query: String,
    limit: u32,
    audience: Option<Audience>,
) -> Result<Vec<ClaimHit>, String> {
    run_blocking(move || with_ctx(&app, |ctx| ctx.search_meaning(global(), &query, limit, audience.as_ref()))).await
}
