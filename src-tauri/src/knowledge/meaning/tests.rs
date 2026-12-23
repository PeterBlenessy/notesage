//! Search by meaning without the real model: the state, the preparation and
//! the ranking, run against an embedder that counts words (see
//! `embedder::testing`), a temporary model folder and a temporary store.

use super::embedder::testing::{WordsEmbedder, TINY_MODEL, WORDS_DIM};
use super::models::MeaningModel;
use super::*;
use std::sync::atomic::AtomicUsize;

/// A model the words embedder can stand in for.
static WORDS_MODEL: MeaningModel = MeaningModel { id: "words-test-model", dim: WORDS_DIM, floor: 0.3, ..WORDS_BASE };
const WORDS_BASE: MeaningModel = MeaningModel {
    id: "",
    name: "Words test model",
    network: models::ModelFile { file_name: "model.onnx", url: "https://example.invalid/m", size_bytes: 5, sha256: "" },
    tokenizer: models::ModelFile { file_name: "tokenizer.json", url: "https://example.invalid/t", size_bytes: 5, sha256: "" },
    licence: "none",
    source: "https://example.invalid",
    dim: 0,
    max_tokens: 16,
    pad_token: "",
    sequence: models::Sequence::Open,
    query_prefix: "",
    passage_prefix: "",
    floor: 0.0,
};

/// One loading of the fixture's embedder.
struct Loaded(Arc<WordsEmbedder>);

impl Embedder for Loaded {
    fn dim(&self) -> usize {
        self.0.dim()
    }

    fn embed(&self, text: &str, kind: TextKind) -> Result<Vec<f32>, String> {
        self.0.embed(text, kind)
    }
}

pub(crate) struct Fixture {
    pub(crate) dir: tempfile::TempDir,
    pub(crate) state: MeaningState,
    pub(crate) embedder: Arc<WordsEmbedder>,
    /// How many times the model was loaded.
    pub(crate) loads: Arc<AtomicUsize>,
}

impl Fixture {
    /// A state whose model is "downloaded".
    pub(crate) fn installed() -> Self {
        let fixture = Self::with(WordsEmbedder::new());
        fixture.install();
        fixture
    }

    pub(crate) fn with(embedder: WordsEmbedder) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let embedder = Arc::new(embedder);
        let loads = Arc::new(AtomicUsize::new(0));
        let state = Self::state_in(&dir, &embedder, &loads);
        Self { dir, state, embedder, loads }
    }

    fn state_in(dir: &tempfile::TempDir, embedder: &Arc<WordsEmbedder>, loads: &Arc<AtomicUsize>) -> MeaningState {
        let (embedder, loads) = (embedder.clone(), loads.clone());
        MeaningState::with(
            &WORDS_MODEL,
            dir.path().join("models"),
            dir.path().join("vectors.db"),
            Box::new(move || {
                loads.fetch_add(1, Ordering::SeqCst);
                // A model of its own each time it is loaded, as the real one
                // is: whether it is in use is told by who else holds it.
                Ok(Arc::new(Loaded(embedder.clone())) as Arc<dyn Embedder>)
            }),
        )
    }

    /// The app started again: nothing in memory, the same files.
    pub(crate) fn restarted(&self) -> MeaningState {
        Self::state_in(&self.dir, &self.embedder, &self.loads)
    }

    pub(crate) fn install(&self) {
        let dir = self.dir.path().join("models");
        std::fs::create_dir_all(models::model_dir(&dir, &WORDS_MODEL)).unwrap();
        for file in WORDS_MODEL.files() {
            std::fs::write(models::file_path(&dir, &WORDS_MODEL, file), b"12345").unwrap();
        }
    }

    pub(crate) fn prepare(&self, texts: &[String]) -> Prepared {
        self.state.prepare(texts, &mut |_| {}).unwrap()
    }
}

/// An embedder for a state that has no model: it must never be run.
pub(crate) fn no_model() -> WordsEmbedder {
    WordsEmbedder::new()
}

fn texts(list: &[&str]) -> Vec<String> {
    list.iter().map(|text| text.to_string()).collect()
}

fn numbered(count: usize) -> Vec<String> {
    (0..count).map(|n| format!("statement number {n}")).collect()
}

#[test]
fn without_the_model_nothing_is_embedded_and_nothing_is_found() {
    let fixture = Fixture::with(WordsEmbedder::new());
    let claims = texts(&["tea is warm", "coffee is cold"]);

    assert!(!fixture.state.installed());
    assert_eq!(fixture.state.embed_query("warm tea").unwrap(), None);
    assert_eq!(fixture.prepare(&claims), Prepared { prepared: 0, total: 0, failed: 0, stopped: false });
    assert_eq!(fixture.state.count_prepared(&claims).unwrap(), (0, 2));
    assert_eq!(fixture.loads.load(Ordering::SeqCst), 0);
    assert_eq!(fixture.embedder.runs(), 0);
    // Counting did not create the store either.
    assert!(!fixture.dir.path().join("vectors.db").exists());

    let status = fixture.state.status(&claims).unwrap();
    assert!(!status.installed && !status.preparing && !status.downloading);
    assert_eq!((status.prepared, status.total), (0, 2));
    assert_eq!(status.model.id, "words-test-model");
    assert_eq!(status.model.size_bytes, 10);
}

#[test]
fn each_claim_is_embedded_once_and_never_again() {
    let fixture = Fixture::installed();
    let claims = texts(&["tea is warm", "coffee is cold", "tea is warm"]);

    assert_eq!(fixture.prepare(&claims), Prepared { prepared: 2, total: 2, failed: 0, stopped: false });
    assert_eq!(fixture.embedder.runs(), 2);
    assert_eq!(fixture.state.count_prepared(&claims).unwrap(), (2, 2));

    // Again: nothing to do.
    assert_eq!(fixture.prepare(&claims).prepared, 2);
    assert_eq!(fixture.embedder.runs(), 2);

    // One more claim: one more run.
    let more = texts(&["tea is warm", "coffee is cold", "water is wet"]);
    assert_eq!(fixture.prepare(&more), Prepared { prepared: 3, total: 3, failed: 0, stopped: false });
    assert_eq!(fixture.embedder.runs(), 3);

    // After a restart the vectors are read from the file, not made again.
    let restarted = fixture.restarted();
    assert_eq!(restarted.count_prepared(&more).unwrap(), (3, 3));
    assert_eq!(restarted.prepare(&more, &mut |_| {}).unwrap().prepared, 3);
    assert_eq!(fixture.embedder.runs(), 3);
}

#[test]
fn progress_is_reported_from_what_was_already_there_batch_by_batch() {
    let fixture = Fixture::installed();
    let claims = numbered(40);
    fixture.prepare(&claims[..4]);

    let mut seen: Vec<Progress> = Vec::new();
    fixture.state.prepare(&claims, &mut |progress| seen.push(progress)).unwrap();
    let at = |prepared| Progress { preparing: true, prepared, total: 40 };
    assert_eq!(seen, vec![at(4), at(20), at(36), at(40)]);

    // Nothing to prepare: nothing to report.
    let mut again: Vec<Progress> = Vec::new();
    fixture.state.prepare(&claims, &mut |progress| again.push(progress)).unwrap();
    assert!(again.is_empty());
}

#[test]
fn a_claim_the_model_cannot_take_is_counted_and_tried_again_next_time() {
    let fixture = Fixture::with(WordsEmbedder { fail_on: Some("poison"), ..WordsEmbedder::new() });
    fixture.install();
    let claims = texts(&["tea is warm", "a poison pill", "coffee is cold"]);

    assert_eq!(fixture.prepare(&claims), Prepared { prepared: 2, total: 3, failed: 1, stopped: false });
    assert_eq!(fixture.state.count_prepared(&claims).unwrap(), (2, 3));
    assert_eq!(fixture.embedder.runs(), 3);
    // Only the one that failed is tried again.
    assert_eq!(fixture.prepare(&claims).failed, 1);
    assert_eq!(fixture.embedder.runs(), 4);
}

#[test]
fn a_preparation_that_is_asked_to_stop_keeps_what_it_made() {
    let fixture = Fixture::installed();
    let claims = numbered(40);
    let state = fixture.state.clone();
    let mut calls = 0;
    // Asked to stop when the first batch has been reported.
    let done = fixture
        .state
        .prepare(&claims, &mut |progress| {
            calls += 1;
            if progress.prepared >= 16 {
                state.inner.stop.store(true, Ordering::Relaxed);
            }
        })
        .unwrap();
    assert_eq!(done, Prepared { prepared: 16, total: 40, failed: 0, stopped: true });
    assert_eq!(calls, 2);
    assert_eq!(fixture.embedder.runs(), 16);
    assert_eq!(fixture.restarted().count_prepared(&claims).unwrap(), (16, 40));
}

#[test]
fn the_best_matches_come_first_and_what_is_unlike_the_question_is_left_out() {
    let fixture = Fixture::installed();
    let claims: Vec<(i64, String)> = [
        (11, "green tea is warm"),
        (12, "coffee is cold"),
        (13, "warm green tea with honey"),
        (14, "quarterly revenue forecast"),
        (15, "green tea is warm"),
    ]
    .into_iter()
    .map(|(id, text)| (id, text.to_string()))
    .collect();
    fixture.prepare(&claims.iter().map(|(_, text)| text.clone()).collect::<Vec<_>>());

    let query = fixture.state.embed_query("  warm green tea ").unwrap().unwrap();
    let ranked = fixture.state.rank(&query, &claims, 10).unwrap();
    let ids: Vec<i64> = ranked.iter().map(|(id, _)| *id).collect();
    // The two claims with the same text are equally alike: the lower id first.
    assert_eq!(ids, vec![11, 15, 13]);
    assert!(ranked[0].1 > ranked[2].1 && ranked[2].1 >= 0.3);

    assert_eq!(fixture.state.rank(&query, &claims, 2).unwrap().len(), 2);
    assert!(fixture.state.rank(&query, &claims, 0).unwrap().is_empty());
    assert_eq!(fixture.state.embed_query("   ").unwrap(), None);
}

#[test]
fn a_claim_that_has_no_vector_yet_is_not_found() {
    let fixture = Fixture::installed();
    fixture.prepare(&texts(&["green tea is warm"]));
    let claims = vec![(1, "green tea is warm".to_string()), (2, "green tea is warm today".to_string())];
    let query = fixture.state.embed_query("green tea").unwrap().unwrap();
    let ids: Vec<i64> = fixture.state.rank(&query, &claims, 10).unwrap().into_iter().map(|(id, _)| id).collect();
    assert_eq!(ids, vec![1]);
}

#[test]
fn one_preparation_at_a_time_and_a_change_meanwhile_means_one_more_pass() {
    let fixture = Fixture::installed();
    let state = &fixture.state;
    assert!(!state.preparing());
    assert!(state.begin_work());
    assert!(state.preparing());
    // Nothing changed meanwhile: it is over after the pass.
    assert!(!state.finish_pass());
    assert!(!state.preparing());

    assert!(state.begin_work());
    assert!(!state.begin_work());
    assert!(!state.begin_work());
    // Asked twice meanwhile: one more pass, not two.
    assert!(state.finish_pass());
    assert!(state.preparing());
    assert!(!state.finish_pass());
    assert!(!state.preparing());

    // Asked to stop: no further pass, whatever changed.
    assert!(state.begin_work());
    assert!(!state.begin_work());
    state.inner.stop.store(true, Ordering::Relaxed);
    assert!(!state.finish_pass());
    assert!(!state.preparing());
}

#[test]
fn the_model_is_loaded_once_and_let_go_when_it_goes_unused() {
    let fixture = Fixture::installed();
    fixture.state.embed_query("tea").unwrap();
    fixture.state.embed_query("coffee").unwrap();
    assert_eq!(fixture.loads.load(Ordering::SeqCst), 1);

    // Used a moment ago: kept.
    assert!(!fixture.state.unload_if_idle(Duration::from_secs(60)));
    assert_eq!(fixture.loads.load(Ordering::SeqCst), 1);

    // In use right now: kept, however long ago it was last asked for.
    let in_use = fixture.state.embedder().unwrap().unwrap();
    assert!(!fixture.state.unload_if_idle(Duration::ZERO));
    drop(in_use);

    assert!(fixture.state.unload_if_idle(Duration::ZERO));
    assert!(fixture.state.unload_if_idle(Duration::ZERO));
    // The watcher stays for the model that is loaded next: one that retired
    // with the model could leave the next one loaded for good.
    assert!(fixture.state.inner.engine.lock().watched);
    fixture.state.embed_query("tea").unwrap();
    assert_eq!(fixture.loads.load(Ordering::SeqCst), 2);
    assert!(fixture.state.inner.engine.lock().watched);
}

#[test]
fn a_model_that_cannot_be_loaded_is_an_error_each_time_it_is_asked_for() {
    let dir = tempfile::tempdir().unwrap();
    let state = MeaningState::with(
        &WORDS_MODEL,
        dir.path().join("models"),
        dir.path().join("vectors.db"),
        Box::new(|| Err("the file is not a model".to_string())),
    );
    let models_dir = dir.path().join("models");
    std::fs::create_dir_all(models::model_dir(&models_dir, &WORDS_MODEL)).unwrap();
    for file in WORDS_MODEL.files() {
        std::fs::write(models::file_path(&models_dir, &WORDS_MODEL, file), b"12345").unwrap();
    }
    assert_eq!(state.embed_query("tea").err().as_deref(), Some("the file is not a model"));
    assert_eq!(state.prepare(&texts(&["tea"]), &mut |_| {}).err().as_deref(), Some("the file is not a model"));
}

#[test]
fn a_model_whose_vectors_have_another_length_is_refused() {
    // The files on disk are some other model's: its vectors could not be
    // compared with the ones in the store.
    static OTHER_LENGTH: MeaningModel = MeaningModel { id: "words-other-length", dim: WORDS_DIM + 1, ..WORDS_BASE };
    let dir = tempfile::tempdir().unwrap();
    let state = MeaningState::with(
        &OTHER_LENGTH,
        dir.path().join("models"),
        dir.path().join("vectors.db"),
        Box::new(|| Ok(Arc::new(WordsEmbedder::new()) as Arc<dyn Embedder>)),
    );
    let models_dir = dir.path().join("models");
    std::fs::create_dir_all(models::model_dir(&models_dir, &OTHER_LENGTH)).unwrap();
    for file in OTHER_LENGTH.files() {
        std::fs::write(models::file_path(&models_dir, &OTHER_LENGTH, file), b"12345").unwrap();
    }
    let refused = state.embed_query("tea").err().unwrap();
    assert!(refused.contains(&format!("length {WORDS_DIM}, expected {}", WORDS_DIM + 1)), "{refused}");
    assert!(state.prepare(&texts(&["tea"]), &mut |_| {}).is_err());
}

#[test]
fn removing_takes_the_model_and_every_vector_and_leaves_it_ready_to_start_over() {
    let fixture = Fixture::installed();
    let claims = texts(&["tea is warm", "coffee is cold"]);
    fixture.prepare(&claims);
    assert!(fixture.dir.path().join("vectors.db").exists());

    fixture.state.remove().unwrap();
    assert!(!fixture.state.installed());
    assert!(!fixture.dir.path().join("vectors.db").exists());
    assert!(!fixture.dir.path().join("models").join("words-test-model").exists());
    assert_eq!(fixture.state.embed_query("tea").unwrap(), None);
    assert_eq!(fixture.state.count_prepared(&claims).unwrap(), (0, 2));
    // Removing what is not there is fine.
    fixture.state.remove().unwrap();

    // Downloaded again: everything is made again, nothing is remembered.
    fixture.install();
    let runs = fixture.embedder.runs();
    assert_eq!(fixture.prepare(&claims).prepared, 2);
    assert_eq!(fixture.embedder.runs(), runs + 2);
}

#[test]
fn removing_waits_for_a_preparation_to_stop_and_refuses_during_a_download() {
    let fixture = Fixture::installed();
    *fixture.state.inner.download.lock() = Some(Arc::new(AtomicBool::new(false)));
    assert_eq!(fixture.state.remove().err().as_deref(), Some(DOWNLOAD_RUNNING));
    assert!(fixture.state.installed());
    *fixture.state.inner.download.lock() = None;

    // A preparation that ends when it is asked to.
    assert!(fixture.state.begin_work());
    let worker = fixture.state.clone();
    let handle = std::thread::spawn(move || {
        while !worker.inner.stop.load(Ordering::Relaxed) {
            std::thread::sleep(Duration::from_millis(5));
        }
        worker.finish_pass()
    });
    fixture.state.remove().unwrap();
    assert!(!handle.join().unwrap());
    assert!(!fixture.state.installed());
    // The request to stop does not outlive the removal.
    assert!(!fixture.state.inner.stop.load(Ordering::Relaxed));
}

#[test]
fn a_vector_outlives_its_claim_by_a_month_and_no_longer() {
    let fixture = Fixture::installed();
    let kept = numbered(10);
    let day = 20_000;
    let on = |texts: &[String], day: u32| fixture.state.prepare_on(texts, &mut |_| {}, day).unwrap();
    on(&kept, day);

    // Half the claims went away (a project was closed): their vectors stay,
    // to the last day of the month.
    on(&kept[..5], day + KEEP_DAYS);
    assert_eq!(fixture.restarted().count_prepared(&kept).unwrap(), (10, 10));

    // They are back within the month: nothing is run again, and the month
    // starts over for them.
    let runs = fixture.embedder.runs();
    on(&kept, day + KEEP_DAYS);
    assert_eq!(fixture.embedder.runs(), runs);
    on(&kept[..5], day + 2 * KEEP_DAYS);
    assert_eq!(fixture.restarted().count_prepared(&kept).unwrap(), (10, 10));

    // A day on which there are no claims at all (another library, a library
    // that is not there yet) takes nothing with it.
    on(&[], day + 2 * KEEP_DAYS);
    assert_eq!(fixture.restarted().count_prepared(&kept).unwrap(), (10, 10));
    // Nor does a clock that was set back.
    on(&kept[..5], day - 400);
    assert_eq!(fixture.restarted().count_prepared(&kept).unwrap(), (10, 10));

    // Gone for more than a month: deleted, on disk and in memory.
    on(&kept[..5], day + 2 * KEEP_DAYS + 1);
    assert_eq!(fixture.restarted().count_prepared(&kept).unwrap(), (5, 10));
    assert_eq!(fixture.state.count_prepared(&kept).unwrap(), (5, 10));
    assert_eq!(fixture.state.with_vectors(|vectors| Ok(vectors.by_key.len())).unwrap(), 5);
}

#[test]
fn what_the_user_has_forgotten_loses_its_vectors_at_once() {
    let fixture = Fixture::installed();
    let all = texts(&["tea is warm", "coffee is hot", "rain is wet"]);
    fixture.prepare(&all);

    // Two claims were forgotten; another document still says one of them.
    let gone = texts(&["tea is warm", "coffee is hot", "coffee is hot"]);
    let live = texts(&["tea is warm", "rain is wet"]);
    assert_eq!(fixture.state.forget(&gone, &live).unwrap(), 1);
    assert_eq!(fixture.state.count_prepared(&all).unwrap(), (2, 3));
    assert_eq!(fixture.restarted().count_prepared(&all).unwrap(), (2, 3));
    assert_eq!(fixture.state.count_prepared(&texts(&["coffee is hot"])).unwrap(), (0, 1));
    // Again: nothing left to delete.
    assert_eq!(fixture.state.forget(&gone, &live).unwrap(), 0);

    // Where there are no vectors, none are looked for: no file is made.
    let none = Fixture::with(no_model());
    assert_eq!(none.state.forget(&gone, &[]).unwrap(), 0);
    assert!(!none.dir.path().join("vectors.db").exists());
}

#[test]
fn a_pass_with_nothing_to_prepare_does_not_load_the_model() {
    let fixture = Fixture::installed();
    let claims = texts(&["tea is warm", "coffee is cold"]);
    fixture.prepare(&claims);
    assert_eq!(fixture.loads.load(Ordering::SeqCst), 1);

    // The app started again, and something else in the knowledge changed.
    let restarted = fixture.restarted();
    let mut progress = Vec::new();
    let done = restarted.prepare(&claims, &mut |step| progress.push(step)).unwrap();
    assert_eq!(done, Prepared { prepared: 2, total: 2, failed: 0, stopped: false });
    assert_eq!(fixture.loads.load(Ordering::SeqCst), 1);
    assert!(progress.is_empty());
    // And with a model that cannot be loaded, that is not found out here.
    assert_eq!(restarted.prepare(&claims[..1], &mut |_| {}).unwrap().prepared, 1);
}

#[test]
fn while_the_model_is_being_removed_nothing_loads_it_or_prepares_with_it() {
    let fixture = Fixture::installed();
    let claims = texts(&["tea is warm"]);
    fixture.state.inner.removing.store(true, Ordering::SeqCst);

    assert!(!fixture.state.begin_work());
    assert!(!fixture.state.preparing());
    assert_eq!(fixture.state.embed_query("tea").unwrap(), None);
    assert_eq!(fixture.prepare(&claims), Prepared { prepared: 0, total: 0, failed: 0, stopped: false });
    assert_eq!(fixture.loads.load(Ordering::SeqCst), 0);
    // A second removal does not run beside the first.
    assert_eq!(fixture.state.remove().err().as_deref(), Some(BUSY));
    assert!(fixture.state.installed());

    fixture.state.inner.removing.store(false, Ordering::SeqCst);
    assert_eq!(fixture.prepare(&claims).prepared, 1);
    // A removal that was refused (a download is running) is over: the next
    // one is not turned away as "already removing".
    *fixture.state.inner.download.lock() = Some(Arc::new(AtomicBool::new(false)));
    assert_eq!(fixture.state.remove().err().as_deref(), Some(DOWNLOAD_RUNNING));
    *fixture.state.inner.download.lock() = None;
    fixture.state.remove().unwrap();
    assert!(!fixture.state.installed());
}

#[test]
fn a_search_just_after_the_model_was_removed_does_not_bring_the_store_back() {
    let fixture = Fixture::installed();
    fixture.prepare(&texts(&["tea is warm"]));
    // A search that already had its question's vector when the model went.
    let query = fixture.state.embed_query("warm tea").unwrap().unwrap();
    fixture.state.remove().unwrap();
    assert!(fixture.state.rank(&query, &[(1, "tea is warm".to_string())], 10).unwrap().is_empty());
    assert!(!fixture.dir.path().join("vectors.db").exists());
}

#[test]
fn the_status_and_the_progress_serialise_with_the_contract_field_names() {
    let fixture = Fixture::installed();
    let json = serde_json::to_value(fixture.state.status(&texts(&["tea"])).unwrap()).unwrap();
    for key in ["model", "installed", "downloading", "preparing", "prepared", "total"] {
        assert!(json.get(key).is_some(), "missing {key}");
    }
    for key in ["id", "name", "sizeBytes", "licence", "source"] {
        assert!(json["model"].get(key).is_some(), "missing model.{key}");
    }
    let progress = serde_json::to_value(Progress { preparing: true, prepared: 1, total: 2 }).unwrap();
    assert_eq!(progress, serde_json::json!({ "preparing": true, "prepared": 1, "total": 2 }));
}

#[test]
fn the_tiny_model_is_not_what_the_app_ships() {
    // The stand-ins must never be mistaken for the catalogue's model.
    assert_ne!(models::catalogue().id, TINY_MODEL.id);
    assert_ne!(models::catalogue().id, WORDS_MODEL.id);
}

#[test]
fn what_is_forgotten_while_a_preparation_runs_is_neither_written_nor_kept() {
    let fixture = Fixture::installed();
    let claims = numbered(40);
    // One of the forgotten claims is in the batch the model is about to
    // work on, one in a later batch; neither has a vector yet.
    let gone = texts(&["statement number 3", "statement number 30"]);
    let live: Vec<String> = claims.iter().filter(|text| !gone.contains(text)).cloned().collect();
    let state = fixture.state.clone();
    let mut forgot = false;
    // The user forgets a document when the pass has listed its claims and
    // before it has made a vector.
    let done = fixture
        .state
        .prepare_on(
            &claims,
            &mut |progress| {
                if !forgot {
                    assert_eq!(progress.prepared, 0);
                    assert_eq!(state.forget(&gone, &live).unwrap(), 0);
                    forgot = true;
                }
            },
            1000,
        )
        .unwrap();
    assert!(forgot);
    assert_eq!((done.prepared, done.total, done.stopped), (38, 40, false));

    // Not in memory and not in the file.
    assert_eq!(fixture.state.count_prepared(&gone).unwrap(), (0, 2));
    assert_eq!(fixture.restarted().count_prepared(&gone).unwrap(), (0, 2));
    assert_eq!(fixture.restarted().count_prepared(&live).unwrap(), (38, 38));
    // The noting ended with the pass: a claim forgotten then and read again
    // later is prepared like any other.
    assert!(fixture.state.with_vectors(|vectors| Ok(vectors.forgotten.is_none())).unwrap());
    assert_eq!(fixture.prepare(&claims).prepared, 40);
}

#[test]
fn what_is_forgotten_between_two_batches_of_a_preparation_stays_forgotten() {
    let fixture = Fixture::installed();
    let claims = numbered(40);
    // Already written by the first batch, and still to come in the third.
    let gone = texts(&["statement number 2", "statement number 35"]);
    let live: Vec<String> = claims.iter().filter(|text| !gone.contains(text)).cloned().collect();
    let state = fixture.state.clone();
    let mut forgot = false;
    fixture
        .state
        .prepare_on(
            &claims,
            &mut |progress| {
                if progress.prepared == 16 && !forgot {
                    assert_eq!(state.forget(&gone, &live).unwrap(), 1);
                    forgot = true;
                }
            },
            1000,
        )
        .unwrap();
    assert!(forgot);
    assert_eq!(fixture.restarted().count_prepared(&gone).unwrap(), (0, 2));
    // A pass much later, with the claims that are left: nothing of the
    // forgotten ones was kept to be found then.
    fixture.state.prepare_on(&live, &mut |_| {}, 1000 + KEEP_DAYS + 1).unwrap();
    assert_eq!(fixture.restarted().count_prepared(&gone).unwrap(), (0, 2));
    assert_eq!(fixture.state.with_vectors(|vectors| Ok(vectors.by_key.len())).unwrap(), 38);
}
