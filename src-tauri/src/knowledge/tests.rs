//! Command-level tests: the logic behind each `knowledge_*` command, run
//! against a temporary library, a temporary knowledge database and a real
//! (temporary) content index database. No Tauri app is involved.

use super::records::{
    read_record, record_path, records_dir, stub_path, write_record, MAX_CLAIM_TEXT_CHARS, MAX_TOPICS,
    MAX_TOPIC_NAME_CHARS,
};
use super::text::{hash_bytes, ERR_CHANGED, ERR_UNSUPPORTED};
use super::*;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

struct Env {
    lib: tempfile::TempDir,
    _home: tempfile::TempDir,
    state: KnowledgeState,
    index_db: DbHandle,
}

impl Env {
    fn new() -> Self {
        let home = tempfile::tempdir().unwrap();
        let index_conn = crate::index::db::open_or_create(&home.path().join("index.db")).unwrap();
        Self {
            lib: tempfile::tempdir().unwrap(),
            state: KnowledgeState::at(home.path().join("knowledge.db")),
            index_db: Arc::new(Mutex::new(index_conn)),
            _home: home,
        }
    }

    fn root(&self) -> PathBuf {
        self.lib.path().to_path_buf()
    }

    fn ctx(&self) -> Ctx<'_> {
        Ctx {
            state: &self.state,
            roots: vec![self.root()],
            index: IndexLookup { dbs: vec![self.index_db.clone()] },
        }
    }

    fn abs(&self, rel: &str) -> String {
        self.lib.path().join(rel).to_string_lossy().to_string()
    }

    /// Write a document into the library and return its absolute path.
    fn write(&self, rel: &str, content: &str) -> String {
        let path = self.lib.path().join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, content).unwrap();
        path.to_string_lossy().to_string()
    }

    /// Give the index a row for `path` that is current for the file as it is
    /// now (its mtime and size), claiming `hash` as its content hash.
    fn index_as(&self, path: &str, hash: &str, title: &str) {
        let stat = RealFs.stat(Path::new(path)).unwrap();
        self.index_row(path, hash, title, stat.mtime_ns, stat.size);
    }

    /// A current index row with the file's real hash: what a finished index
    /// pass leaves behind.
    fn index(&self, path: &str) {
        let hash = hash_bytes(&std::fs::read(path).unwrap());
        self.index_as(path, &hash, &file_stem(path));
    }

    fn index_row(&self, path: &str, hash: &str, title: &str, mtime: i64, size: i64) {
        let name = Path::new(path).file_name().unwrap().to_string_lossy().to_string();
        self.index_db
            .lock()
            .execute(
                "INSERT OR REPLACE INTO files (path, name, project_path, content_hash, title, has_frontmatter, indexed_at, mtime, size)
                 VALUES (?1, ?2, NULL, ?3, ?4, 0, 0, ?5, ?6)",
                rusqlite::params![path, name, hash, title, mtime, size],
            )
            .unwrap();
    }

    fn unindex(&self, path: &str) {
        self.index_db.lock().execute("DELETE FROM files WHERE path = ?1", [path]).unwrap();
    }

    /// Digest the document at `path` with one verifiable claim per `claims`
    /// entry `(claim text, quote, topics)`.
    fn digest(&self, path: &str, topics: &[(&str, &str)], claims: &[(&str, &str, &[&str])]) -> SavedDigest {
        let ctx = self.ctx();
        let id = ctx.source_text(path).unwrap().id;
        ctx.save_digest(path, &id, digest_input("A summary.", topics, claims)).unwrap()
    }

    /// Rewrite the record of `id` as if it had been made at `digested_at`.
    /// Timestamps have seconds precision, and a test saves two digests well
    /// within one second.
    fn redate(&self, id: &str, digested_at: &str) {
        let mut record = read_record(&record_path(self.lib.path(), id)).unwrap();
        record.digested_at = digested_at.to_string();
        write_record(self.lib.path(), &record).unwrap();
        // So the database has read the record as it now is.
        self.sync();
    }

    /// A reconcile on request, as `(counts, whether anything changed)`.
    fn sync(&self) -> (KnowledgeOverview, bool) {
        let report = self.ctx().sync().unwrap();
        (report.overview, report.changed)
    }

    fn record_files(&self) -> Vec<String> {
        let mut names: Vec<String> = match std::fs::read_dir(records_dir(self.lib.path())) {
            Ok(entries) => entries.map(|e| e.unwrap().file_name().to_string_lossy().to_string()).collect(),
            Err(_) => Vec::new(),
        };
        names.sort();
        names
    }
}

fn digest_input(summary: &str, topics: &[(&str, &str)], claims: &[(&str, &str, &[&str])]) -> DigestInput {
    DigestInput {
        summary: summary.to_string(),
        topics: topics
            .iter()
            .map(|(name, kind)| TopicInput { name: name.to_string(), kind: kind.to_string() })
            .collect(),
        claims: claims
            .iter()
            .map(|(text, quote, topics)| ClaimInput {
                text: text.to_string(),
                quote: quote.to_string(),
                topics: topics.iter().map(|t| t.to_string()).collect(),
            })
            .collect(),
        model: "anthropic / claude-test".to_string(),
    }
}

fn set_mtime(path: &str, seconds_ago: u64) {
    let file = std::fs::File::options().write(true).open(path).unwrap();
    file.set_modified(SystemTime::now() - Duration::from_secs(seconds_ago)).unwrap();
}

const RATES_MD: &str = "---\ntitle: Rates\nsource_url: \"https://example.com/rates\"\n---\n\nRiksbanken lämnar räntan oförändrad på 4 procent.\n\nInflationen väntas falla under nästa år, enligt prognosen.\n";

// ---- knowledge_source_text ----

#[test]
fn source_text_strips_markdown_frontmatter_and_returns_the_source_url() {
    let env = Env::new();
    let path = env.write("Inbox/Rates.md", RATES_MD);
    let got = env.ctx().source_text(&path).unwrap();

    assert_eq!(got.id, hash_bytes(RATES_MD.as_bytes()));
    assert_eq!(got.id, crate::index::content_hash(RATES_MD));
    assert_eq!(got.path, path);
    assert_eq!(got.title, "Rates");
    assert_eq!(got.url.as_deref(), Some("https://example.com/rates"));
    assert_eq!(got.kind, "markdown");
    assert!(got.text.starts_with("Riksbanken lämnar räntan"), "{:?}", got.text);
    assert!(!got.text.contains("source_url"));
    assert!(!got.truncated);
}

#[test]
fn source_text_of_a_capture_and_of_unsupported_files() {
    let env = Env::new();
    let html = "<!doctype html><html><head><title>A Saved Page</title></head><body><h1>A Saved Page</h1>\
<p class=\"byline\">2 min read · example.com</p><p>Body of the page.</p>\
<hr><p class=\"source\">Clipped from <a href=\"https://example.com/p\">https://example.com/p</a></p></body></html>";
    let path = env.write("Inbox/A Saved Page.html", html);
    let got = env.ctx().source_text(&path).unwrap();
    assert_eq!(got.kind, "html");
    assert_eq!(got.title, "A Saved Page");
    assert_eq!(got.url.as_deref(), Some("https://example.com/p"));
    assert!(got.text.contains("Body of the page."));

    for name in ["Inbox/paper.pdf", "Inbox/photo.png", "Inbox/talk.m4a", "Inbox/book.epub", "Inbox/deck.pptx"] {
        let path = env.write(name, "binary");
        assert_eq!(env.ctx().source_text(&path).err().as_deref(), Some(ERR_UNSUPPORTED), "{}", name);
    }
}

// ---- knowledge_save_digest ----

#[test]
fn saving_a_digest_keeps_verified_claims_and_counts_the_rest() {
    let env = Env::new();
    let path = env.write("Inbox/Rates.md", RATES_MD);
    let ctx = env.ctx();
    let source = ctx.source_text(&path).unwrap();
    let long_text = "x".repeat(MAX_CLAIM_TEXT_CHARS + 1);

    let saved = ctx
        .save_digest(
            &path,
            &source.id,
            digest_input(
                "  The Riksbank held its rate.  ",
                &[("Riksbanken", "organization"), ("Sverige", "country")],
                &[
                    // Different case and spacing from the source.
                    ("The policy rate is unchanged.", "riksbanken lämnar räntan  oförändrad", &["Riksbanken"]),
                    // Wrapped in typographic quotes, with an ellipsis.
                    ("Inflation is expected to fall.", "\u{201C}Inflationen väntas falla under nästa år\u{2026}\u{201D}", &["Inflation", "riksbanken"]),
                    // Not in the source.
                    ("The rate will be raised.", "räntan höjs till 5 procent i mars", &[]),
                    // In the source, but too short to prove anything.
                    ("Four percent.", "4 procent", &[]),
                    // No claim text; claim text over the limit.
                    ("  ", "Riksbanken lämnar räntan oförändrad", &[]),
                    (long_text.as_str(), "Riksbanken lämnar räntan oförändrad", &[]),
                ],
            ),
        )
        .unwrap();
    assert_eq!(saved, SavedDigest { id: source.id.clone(), kept: 2, dropped: 4 });

    // The record on disk.
    let record = read_record(&record_path(env.lib.path(), &source.id)).unwrap();
    assert_eq!(record.version, 1);
    assert_eq!(record.path, "Inbox/Rates.md");
    assert_eq!(record.title, "Rates");
    assert_eq!(record.url.as_deref(), Some("https://example.com/rates"));
    assert_eq!(record.kind, "markdown");
    assert_eq!(record.model, "anthropic / claude-test");
    assert_eq!(record.summary, "The Riksbank held its rate.");
    assert_eq!(record.dropped, 4);
    assert_eq!(record.skipped, None);
    assert_eq!(record.topics, vec![
        TopicEntry { name: "Riksbanken".to_string(), kind: "organization".to_string() },
        // An unknown kind is stored as `other`.
        TopicEntry { name: "Sverige".to_string(), kind: "other".to_string() },
    ]);
    // 2026-12-16T10:00:00Z
    assert_eq!(record.digested_at.len(), 20);
    assert!(record.digested_at.ends_with('Z'));

    // Quotes are stored as the source has them, with their character offset.
    assert_eq!(record.claims.len(), 2);
    assert_eq!(record.claims[0].quote, "Riksbanken lämnar räntan oförändrad");
    assert_eq!(record.claims[0].start, 0);
    assert_eq!(record.claims[1].quote, "Inflationen väntas falla under nästa år");
    assert_eq!(record.claims[1].topics, vec!["Inflation", "riksbanken"]);
    for claim in &record.claims {
        let at_offset: String = source
            .text
            .chars()
            .skip(claim.start as usize)
            .take(claim.quote.chars().count())
            .collect();
        assert_eq!(at_offset, claim.quote);
    }
    // A byte offset would be further along: the text before it has å, ä, ö.
    assert!((record.claims[1].start as usize) < source.text.find("Inflationen").unwrap());

    // The database, updated in the same call.
    assert_eq!(ctx.overview().unwrap(), KnowledgeOverview { sources: 1, topics: 3, claims: 2 });
    let digest = ctx.for_source(&path).unwrap().expect("digest for the file");
    assert_eq!(digest.summary, "The Riksbank held its rate.");
    assert_eq!(digest.dropped, 4);
    assert_eq!(digest.model, "anthropic / claude-test");
    assert_eq!(digest.claims.len(), 2);
    assert_eq!(digest.claims[1].topics, vec!["Inflation", "Riksbanken"]);
    assert_eq!(digest.source.path.as_deref(), Some(path.as_str()));
    assert!(!digest.source.stale && !digest.source.missing);
    // The next reconcile has nothing to do: the save recorded the file's stat.
    assert_eq!(env.sync(), (KnowledgeOverview { sources: 1, topics: 3, claims: 2 }, false));
}

#[test]
fn a_digest_is_clamped_to_its_limits() {
    let env = Env::new();
    let sentences: Vec<String> = (0..45).map(|i| format!("Sentence number {:02} is here for the test.", i)).collect();
    let path = env.write("Inbox/many.txt", &sentences.join("\n"));
    let ctx = env.ctx();
    let id = ctx.source_text(&path).unwrap().id;

    let quotes: Vec<String> = (0..45).map(|i| format!("Sentence number {:02} is here", i)).collect();
    let mut input = DigestInput {
        summary: "word ".repeat(600),
        model: "m".repeat(500),
        ..Default::default()
    };
    // 20 topics, one of them twice and one with an overlong name.
    input.topics = (0..18).map(|i| TopicInput { name: format!("Topic {:02}", i), kind: "concept".to_string() }).collect();
    input.topics.insert(1, TopicInput { name: "  TOPIC   00 ".to_string(), kind: "person".to_string() });
    input.topics.insert(2, TopicInput { name: "n".repeat(MAX_TOPIC_NAME_CHARS + 1), kind: "concept".to_string() });
    input.claims = quotes
        .iter()
        .enumerate()
        .map(|(i, quote)| ClaimInput {
            text: format!("Claim {}", i),
            quote: quote.clone(),
            topics: (0..10).map(|t| format!("Claim topic {}", t)).collect(),
        })
        .collect();

    let saved = ctx.save_digest(&path, &id, input).unwrap();
    assert_eq!((saved.kept, saved.dropped), (MAX_CLAIMS as u32, 5));

    let record = read_record(&record_path(env.lib.path(), &id)).unwrap();
    assert!(record.summary.chars().count() <= MAX_SUMMARY_CHARS);
    assert!(record.summary.ends_with("word"));
    assert_eq!(record.model.chars().count(), MAX_LABEL_CHARS);
    assert_eq!(record.topics.len(), MAX_TOPICS);
    assert_eq!(record.topics[0].name, "Topic 00");
    assert_eq!(record.topics[0].kind, "concept");
    assert_eq!(record.topics[1].name, "Topic 01");
    assert_eq!(record.claims.len(), MAX_CLAIMS);
    assert_eq!(record.claims[39].text, "Claim 39");
    assert!(record.claims.iter().all(|c| c.topics.len() == MAX_CLAIM_TOPICS));
    assert_eq!(record.dropped, 5);
    // What is saved already meets the limits a record is held to when it is
    // read back, so the file and the database say the same thing.
    assert_eq!(records::clamped(&record), record);
    assert_eq!(ctx.for_source(&path).unwrap().unwrap().claims, record.claims);
}

#[test]
fn a_digest_with_no_surviving_claim_is_still_saved() {
    let env = Env::new();
    let path = env.write("Inbox/note.md", "# Note\n\nSome words about the weather in Östersund.\n");
    let saved = env.digest(&path, &[("Östersund", "place")], &[("It will snow.", "it will snow heavily tomorrow", &[])]);
    assert_eq!((saved.kept, saved.dropped), (0, 1));

    let ctx = env.ctx();
    assert_eq!(ctx.overview().unwrap(), KnowledgeOverview { sources: 1, topics: 1, claims: 0 });
    let digest = ctx.for_source(&path).unwrap().unwrap();
    assert_eq!(digest.summary, "A summary.");
    assert_eq!(digest.dropped, 1);
    assert!(digest.claims.is_empty());
    // It is done: not offered again.
    assert!(ctx.candidates(&env.abs("Inbox"), 10).unwrap().is_empty());
}

#[test]
fn saving_fails_with_changed_when_the_file_is_not_what_the_id_was_computed_from() {
    let env = Env::new();
    let path = env.write("Inbox/note.md", "The first version of this note has these words.\n");
    let ctx = env.ctx();
    let id = ctx.source_text(&path).unwrap().id;

    env.write("Inbox/note.md", "The second version of this note has other words.\n");
    let input = digest_input("s", &[], &[("c", "The first version of this note", &[])]);
    assert_eq!(ctx.save_digest(&path, &id, input).err().as_deref(), Some(ERR_CHANGED));
    assert_eq!(ctx.mark_skipped(&path, &id, "too-short").err().as_deref(), Some(ERR_CHANGED));
    assert!(env.record_files().is_empty());
    assert_eq!(ctx.overview().unwrap(), KnowledgeOverview::default());

    // And a file that cannot be a source at all.
    let pdf = env.write("Inbox/paper.pdf", "%PDF");
    let err = ctx.save_digest(&pdf, &id, DigestInput::default()).err();
    assert_eq!(err.as_deref(), Some(ERR_UNSUPPORTED));
}

#[test]
fn a_new_digest_replaces_the_record_of_the_documents_earlier_version() {
    let env = Env::new();
    let path = env.write("Inbox/note.md", "The first version talks about apples and pears.\n");
    let first = env.digest(&path, &[("Apples", "concept")], &[("About apples.", "talks about apples and pears", &["Apples"])]);
    env.redate(&first.id, "2026-01-01T00:00:00Z");
    // The index read the first version, and has not caught up with the edit
    // below: its row still claims the first version's hash for this path.
    env.index(&path);

    env.write("Inbox/note.md", "The second version talks about plums and cherries, at greater length.\n");
    let second = env.digest(&path, &[("Plums", "concept")], &[("About plums.", "talks about plums and cherries", &["Plums"])]);
    assert_ne!(first.id, second.id);

    // One record file, one source, and the first version's topic is gone.
    assert_eq!(env.record_files(), vec![format!("{}.json", second.id)]);
    let ctx = env.ctx();
    assert_eq!(ctx.overview().unwrap(), KnowledgeOverview { sources: 1, topics: 1, claims: 1 });
    assert_eq!(ctx.topic_names(10).unwrap(), vec!["Plums"]);
    let digest = ctx.for_source(&path).unwrap().unwrap();
    assert_eq!(digest.source.id, second.id);
    assert!(!digest.source.stale);
    // Still one after a reconcile: the old record really is off the disk.
    assert_eq!(env.sync().0.sources, 1);
}

#[test]
fn a_filed_documents_record_survives_a_new_capture_at_its_old_path() {
    let env = Env::new();
    // A capture is digested in the Inbox…
    let inbox = env.write("Inbox/Weekly Update.html", "<html><head><title>Weekly Update</title></head><body><p>The first weekly update is about the harbour.</p></body></html>");
    let first = env.digest(&inbox, &[("Harbour", "place")], &[("About the harbour.", "first weekly update is about the harbour", &["Harbour"])]);
    env.redate(&first.id, "2026-01-01T00:00:00Z");
    // …and then filed into a project. Its record still says Inbox/….
    let filed = env.abs("Projects/Town/Weekly Update.html");
    std::fs::create_dir_all(Path::new(&filed).parent().unwrap()).unwrap();
    std::fs::rename(&inbox, &filed).unwrap();
    env.index(&filed);

    // A later capture with the same title lands on the old path.
    env.write("Inbox/Weekly Update.html", "<html><head><title>Weekly Update</title></head><body><p>The second weekly update is about the railway station.</p></body></html>");
    let second = env.digest(&inbox, &[("Railway", "place")], &[("About the railway.", "second weekly update is about the railway", &["Railway"])]);
    assert_ne!(first.id, second.id);

    // Two documents, two records: the filed one is not an earlier version.
    assert_eq!(env.record_files().len(), 2);
    let ctx = env.ctx();
    assert_eq!(ctx.overview().unwrap(), KnowledgeOverview { sources: 2, topics: 2, claims: 2 });
    let harbour = ctx.topic("Harbour").unwrap().expect("the filed document's topic");
    assert_eq!(harbour.sources[0].path.as_deref(), Some(filed.as_str()));
    assert!(!harbour.sources[0].stale && !harbour.sources[0].missing);
    assert_eq!(ctx.for_source(&filed).unwrap().unwrap().source.id, first.id);
    assert_eq!(ctx.for_source(&inbox).unwrap().unwrap().source.id, second.id);
    // And it stays that way through a reconcile.
    assert_eq!(env.sync(), (KnowledgeOverview { sources: 2, topics: 2, claims: 2 }, false));
}

#[test]
fn a_save_never_removes_a_record_that_is_not_older_than_its_own() {
    let env = Env::new();
    let path = env.write("Inbox/note.md", "The version that was digested last talks about oak trees.\n");
    let newer = env.digest(&path, &[("Oaks", "concept")], &[("About oaks.", "digested last talks about oak trees", &["Oaks"])]);
    // As if made a moment from now: after the save below started.
    env.redate(&newer.id, "2099-01-01T00:00:00Z");

    // A save that was under way for another version of the document (the
    // model took its time) only finishes now.
    env.write("Inbox/note.md", "An in-between version of the note that talked about birch trees.\n");
    env.digest(&path, &[("Birches", "concept")], &[("About birches.", "talked about birch trees", &["Birches"])]);
    assert_eq!(env.record_files().len(), 2, "the newer record is still there");
    assert!(record_path(env.lib.path(), &newer.id).exists());
    // (Two records made in the same second are covered by `is_older`'s own
    // test: equal is not older.)

    // Nor one whose record has no usable timestamp at all.
    env.redate(&newer.id, "some time ago");
    env.write("Inbox/note.md", "A final version of the note, about rowan trees and nothing else.\n");
    env.digest(&path, &[("Rowans", "concept")], &[]);
    assert!(record_path(env.lib.path(), &newer.id).exists());
    assert!(env.ctx().topic("Oaks").unwrap().is_some());
}

#[test]
fn a_source_outside_every_library_root_is_recorded_under_the_first_root_and_found_by_its_content() {
    let env = Env::new();
    let elsewhere = tempfile::tempdir().unwrap();
    let outside = elsewhere.path().join("loose.txt");
    std::fs::write(&outside, "A loose text file with enough words in it to quote.\n").unwrap();
    let outside = outside.to_string_lossy().to_string();

    let saved = env.digest(&outside, &[("Loose", "concept")], &[("It is loose.", "A loose text file with enough words", &["Loose"])]);
    let record = read_record(&record_path(env.lib.path(), &saved.id)).unwrap();
    assert_eq!(record.path, outside);

    // Asked for by its path, it is found by what it contains.
    let ctx = env.ctx();
    let digest = ctx.for_source(&outside).unwrap().expect("found by hash");
    assert_eq!(digest.source.path.as_deref(), Some(outside.as_str()));
    assert!(ctx.candidates(&elsewhere.path().to_string_lossy(), 10).unwrap().is_empty());

    // An absolute path in a record is not followed (see the next test), so
    // on a topic page the document is found only through the index.
    let page = ctx.topic("loose").unwrap().unwrap();
    assert_eq!(page.sources[0].path, None);
    assert!(page.sources[0].missing);
    env.index(&outside);
    let page = ctx.topic("loose").unwrap().unwrap();
    assert_eq!(page.sources[0].path.as_deref(), Some(outside.as_str()));
    assert!(!page.sources[0].stale && !page.sources[0].missing);
}

#[test]
fn a_record_cannot_point_the_app_at_a_file_outside_its_library_root() {
    // The library is a folder inside this one, so "above the root" is still
    // inside the test's own directory.
    let outer = tempfile::tempdir().unwrap();
    let root = outer.path().join("library");
    std::fs::create_dir_all(root.join("Inbox")).unwrap();
    // Files a record must not be able to make the app stat, hash or show as
    // a document's location: one somewhere else, one above the root.
    let elsewhere = tempfile::tempdir().unwrap();
    let private = elsewhere.path().join("private.md");
    std::fs::write(&private, "Something that is none of this library's business.\n").unwrap();
    let above = outer.path().join("above-the-library.md");
    std::fs::write(&above, "A file one level above the library root.\n").unwrap();

    let id = |seed: u8| records::tests::id_of(seed);
    let planted = [
        (id(1), private.to_string_lossy().to_string(), "Absolute"),
        (id(2), "../above-the-library.md".to_string(), "Climbing"),
        (id(3), "Inbox/../../above-the-library.md".to_string(), "Climbing from a folder"),
        (id(4), String::new(), "Empty"),
    ];
    for (id, path, title) in &planted {
        let mut record = db::tests::record_with(id, path, "2026-01-01T00:00:00Z", &[("Planted", "concept")], &[("planted claim", &["Planted"])]);
        record.title = title.to_string();
        write_record(&root, &record).unwrap();
    }

    let state = KnowledgeState::at(outer.path().join("knowledge.db"));
    let ctx = Ctx { state: &state, roots: vec![root.clone()], index: IndexLookup { dbs: Vec::new() } };
    let page = ctx.topic("Planted").unwrap().unwrap();
    assert_eq!(page.sources.len(), planted.len());
    for source in page.sources.iter().chain(page.claims.iter().map(|claim| &claim.source)) {
        assert_eq!(source.path, None, "{}", source.title);
        assert!(source.missing && !source.stale, "{}", source.title);
    }
    assert!(ctx.search("planted", 10).unwrap().iter().all(|hit| hit.source.path.is_none()));
    // Nothing was hashed on the way.
    assert!(state.hashes.lock().is_empty());
    // Nor is a planted path a way to reach a digest.
    let asked = vec![private.to_string_lossy().to_string(), above.to_string_lossy().to_string()];
    assert!(ctx.for_sources(&asked).unwrap().is_empty());
    assert!(ctx.for_source(&asked[0]).unwrap().is_none());
    assert!(ctx.for_source(&asked[1]).unwrap().is_none());

    // A record whose path does stay inside the root is followed as before.
    let inside = root.join("Inbox/real.md");
    std::fs::write(&inside, "A real document inside the library.\n").unwrap();
    let real = db::tests::record_with(&id(5), "Inbox/real.md", "2026-01-02T00:00:00Z", &[("Real", "concept")], &[]);
    write_record(&root, &real).unwrap();
    ctx.sync().unwrap();
    let page = ctx.topic("Real").unwrap().unwrap();
    assert_eq!(page.sources[0].path.as_deref(), Some(&*inside.to_string_lossy()));
    // Its content is not what `id(5)` stands for, which is what `stale` says.
    assert!(page.sources[0].stale && !page.sources[0].missing);
}

#[test]
fn a_record_written_by_a_newer_build_is_never_overwritten() {
    let env = Env::new();
    let path = env.write("Inbox/note.md", "A note that a newer build has already digested somewhere.\n");
    let ctx = env.ctx();
    let id = ctx.source_text(&path).unwrap().id;
    let file = record_path(env.lib.path(), &id);
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    let newer = format!(r#"{{ "version": 2, "id": "{}", "graph": {{}} }}"#, id);
    std::fs::write(&file, &newer).unwrap();

    // It counts as done, and it is in no query result.
    assert!(ctx.candidates(&env.abs("Inbox"), 10).unwrap().is_empty());
    assert_eq!(ctx.overview().unwrap(), KnowledgeOverview::default());
    assert!(ctx.for_source(&path).unwrap().is_none());

    let input = digest_input("s", &[], &[("c", "a newer build has already digested", &[])]);
    let err = ctx.save_digest(&path, &id, input).err().expect("refused");
    assert!(!err.starts_with("knowledge:"), "{}", err);
    assert!(ctx.mark_skipped(&path, &id, "too-short").is_err());
    assert_eq!(std::fs::read_to_string(&file).unwrap(), newer);
}

// ---- Writes are decided from the record on disk ----

/// A document, with the database already reconciled: what arrives on disk
/// after this is something the database has not seen.
fn reconciled_env_with_note() -> (Env, String, String) {
    let env = Env::new();
    let path = env.write("Inbox/note.md", "A note that another Mac may have digested in the meantime.\n");
    let id = env.ctx().source_text(&path).unwrap().id;
    assert_eq!(env.ctx().overview().unwrap(), KnowledgeOverview::default());
    (env, path, id)
}

fn note_digest() -> DigestInput {
    digest_input("s", &[("Notes", "concept")], &[("c", "another Mac may have digested", &["Notes"])])
}

#[test]
fn a_record_that_is_not_downloaded_is_never_offered_again_or_written_over() {
    // Known from the first reconcile, or arrived after it: the same answer.
    for arrives_after_the_reconcile in [false, true] {
        let env = Env::new();
        let path = env.write("Inbox/note.md", "A note that another Mac has digested already, in full.\n");
        let id = hash_bytes(&std::fs::read(&path).unwrap());
        let stub = stub_path(env.lib.path(), &id);
        std::fs::create_dir_all(stub.parent().unwrap()).unwrap();
        let ctx = env.ctx();
        if arrives_after_the_reconcile {
            assert_eq!(ctx.overview().unwrap(), KnowledgeOverview::default());
        }
        // The other Mac's digest, as iCloud announces it before delivering it.
        std::fs::write(&stub, b"plist").unwrap();

        if !arrives_after_the_reconcile {
            // Not offered: digesting it again would be a second paid call.
            assert!(ctx.candidates(&env.abs("Inbox"), 10).unwrap().is_empty());
        }
        let input = digest_input("s", &[], &[("c", "another Mac has digested already", &[])]);
        assert_eq!(ctx.save_digest(&path, &id, input).err().as_deref(), Some(ERR_NOT_DOWNLOADED));
        assert_eq!(ctx.mark_skipped(&path, &id, "too-short").err().as_deref(), Some(ERR_NOT_DOWNLOADED));

        // Nothing was written beside or over it, and nothing is claimed.
        assert_eq!(env.record_files(), vec![format!(".{}.json.icloud", id)], "after: {}", arrives_after_the_reconcile);
        assert_eq!(std::fs::read(&stub).unwrap(), b"plist");
        assert_eq!(ctx.overview().unwrap(), KnowledgeOverview::default());
        assert!(ctx.for_source(&path).unwrap().is_none());
        // The refusal taught the database that the source has a record.
        assert!(ctx.candidates(&env.abs("Inbox"), 10).unwrap().is_empty(), "after: {}", arrives_after_the_reconcile);
        // A reconcile on request says which records this Mac is waiting for.
        assert_eq!(ctx.sync().unwrap().not_downloaded, vec![record_path(env.lib.path(), &id)]);

        // Delivered: it is simply the digest.
        std::fs::remove_file(&stub).unwrap();
        let delivered = db::tests::record_with(&id, "Inbox/note.md", "2026-01-01T00:00:00Z", &[("Delivered", "concept")], &[]);
        write_record(env.lib.path(), &delivered).unwrap();
        assert_eq!(env.sync(), (KnowledgeOverview { sources: 1, topics: 1, claims: 0 }, true));
        assert!(ctx.sync().unwrap().not_downloaded.is_empty());
    }
}

#[test]
fn a_skip_marker_never_replaces_a_digest_that_arrived_since_the_last_reconcile() {
    let (env, path, id) = reconciled_env_with_note();
    let ctx = env.ctx();
    // Another Mac digested the document; its record has just arrived. The
    // database has not been reconciled since and knows nothing of it.
    let theirs = db::tests::record_with(&id, "Inbox/note.md", "2026-01-01T00:00:00Z", &[("Theirs", "concept")], &[("their claim", &["Theirs"])]);
    let file = write_record(env.lib.path(), &theirs).unwrap();
    let before = std::fs::read_to_string(&file).unwrap();

    // It is not offered for digesting, reconciled or not: its record is
    // there to be seen.
    assert!(ctx.candidates(&env.abs("Inbox"), 10).unwrap().is_empty());
    assert_eq!(ctx.overview().unwrap(), KnowledgeOverview::default());

    // This Mac's own attempt came to nothing and wants to mark it skipped.
    // (`true`: a query result changed, so the command emits `knowledge-changed`.)
    assert!(ctx.mark_skipped(&path, &id, "unusable-answer").unwrap());
    assert!(!ctx.mark_skipped(&path, &id, "unusable-answer").unwrap());

    // The digest is untouched, and has been taken in.
    assert_eq!(std::fs::read_to_string(&file).unwrap(), before);
    assert_eq!(ctx.overview().unwrap(), KnowledgeOverview { sources: 1, topics: 1, claims: 1 });
    assert_eq!(ctx.for_source(&path).unwrap().unwrap().source.id, id);
    assert!(ctx.candidates(&env.abs("Inbox"), 10).unwrap().is_empty());
    // Exactly as the reconcile would have: nothing left for it to do.
    assert_eq!(env.sync(), (KnowledgeOverview { sources: 1, topics: 1, claims: 1 }, false));

    // A skip marker that arrived the same way is just replaced by a digest.
    let (env, path, id) = reconciled_env_with_note();
    let mut marker = db::tests::record_with(&id, "Inbox/note.md", "2026-01-01T00:00:00Z", &[], &[]);
    marker.summary.clear();
    marker.skipped = Some("too-short".to_string());
    write_record(env.lib.path(), &marker).unwrap();
    env.ctx().save_digest(&path, &id, note_digest()).unwrap();
    assert_eq!(read_record(&record_path(env.lib.path(), &id)).unwrap().skipped, None);
    assert_eq!(env.ctx().overview().unwrap().sources, 1);
}

#[test]
fn a_skip_marker_does_not_hide_a_digest_under_another_library_root() {
    let env = Env::new();
    let second_lib = tempfile::tempdir().unwrap();
    let roots = vec![env.root(), second_lib.path().to_path_buf()];
    let ctx = Ctx { state: &env.state, roots: roots.clone(), index: IndexLookup { dbs: Vec::new() } };
    assert_eq!(ctx.overview().unwrap(), KnowledgeOverview::default());

    // The same content lives under both roots; its digest is under the first.
    let content = "The same note, kept under both library roots at once.\n";
    env.write("Inbox/note.md", content);
    let copy = second_lib.path().join("note.md");
    std::fs::write(&copy, content).unwrap();
    let id = hash_bytes(content.as_bytes());
    write_record(env.lib.path(), &db::tests::record_with(&id, "Inbox/note.md", "2026-01-01T00:00:00Z", &[("Kept", "concept")], &[])).unwrap();

    ctx.mark_skipped(&copy.to_string_lossy(), &id, "too-short").unwrap();
    assert!(!record_path(second_lib.path(), &id).exists(), "no marker beside the digest");
    assert_eq!(ctx.overview().unwrap().sources, 1);
}

#[test]
fn a_record_that_cannot_be_read_right_now_is_not_written_over() {
    let (env, path, id) = reconciled_env_with_note();
    let ctx = env.ctx();
    let file = record_path(env.lib.path(), &id);
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();

    // Half of a record: what a sync in progress can leave for a moment.
    std::fs::write(&file, "{ \"version\": 1, \"id\": \"").unwrap();
    assert_eq!(ctx.save_digest(&path, &id, note_digest()).err().as_deref(), Some(ERR_NOT_DOWNLOADED));
    assert_eq!(ctx.mark_skipped(&path, &id, "too-short").err().as_deref(), Some(ERR_NOT_DOWNLOADED));
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "{ \"version\": 1, \"id\": \"");
    assert_eq!(ctx.overview().unwrap(), KnowledgeOverview::default());
    assert!(ctx.candidates(&env.abs("Inbox"), 10).unwrap().is_empty());

    // Something that cannot be read at all (here: not even a file).
    std::fs::remove_file(&file).unwrap();
    std::fs::create_dir(&file).unwrap();
    assert_eq!(ctx.save_digest(&path, &id, note_digest()).err().as_deref(), Some(ERR_NOT_DOWNLOADED));
    assert!(file.is_dir());

    // Once the whole record is there, the same call goes through: a retry
    // is all the frontend needs.
    std::fs::remove_dir(&file).unwrap();
    let theirs = db::tests::record_with(&id, "Inbox/note.md", "2026-01-01T00:00:00Z", &[("Theirs", "concept")], &[]);
    write_record(env.lib.path(), &theirs).unwrap();
    ctx.mark_skipped(&path, &id, "too-short").unwrap();
    assert_eq!(read_record(&file).unwrap().skipped, None);
    let saved = ctx.save_digest(&path, &id, note_digest()).unwrap();
    assert_eq!(saved.kept, 1);
    assert_eq!(read_record(&file).unwrap().topics[0].name, "Notes");
}

#[test]
fn a_newer_builds_record_that_arrived_since_the_last_reconcile_is_not_overwritten() {
    let (env, path, id) = reconciled_env_with_note();
    let ctx = env.ctx();
    let file = record_path(env.lib.path(), &id);
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    let newer = format!(r#"{{ "version": 2, "id": "{}", "graph": {{}} }}"#, id);
    std::fs::write(&file, &newer).unwrap();

    // The database still thinks the source has no record at all.
    let err = ctx.save_digest(&path, &id, note_digest()).err().expect("refused");
    assert!(!err.starts_with("knowledge:"), "{}", err);
    assert!(ctx.mark_skipped(&path, &id, "too-short").is_err());
    assert_eq!(std::fs::read_to_string(&file).unwrap(), newer);
    assert!(ctx.candidates(&env.abs("Inbox"), 10).unwrap().is_empty());
}

// ---- Before the library roots are known ----

#[test]
fn nothing_happens_until_the_frontend_has_reported_the_library_roots() {
    let home = tempfile::tempdir().unwrap();
    let db_path = home.path().join("knowledge.db");
    let state = KnowledgeState::at(db_path.clone());
    let index = IndexState::new();

    // Not reported yet: the index would answer with the `~/Notesage`
    // fallback, which may not be where the library is.
    assert!(!index.library_roots_reported());
    assert_eq!(ctx_from(&state, &index).err().as_deref(), Some(ERR_NOT_READY));
    assert_eq!(ERR_NOT_READY, "knowledge:not-ready");
    // Nothing was opened, reconciled or written.
    assert!(!db_path.exists());
    assert!(state.db.lock().is_none());
    assert!(state.synced_roots.lock().is_none());

    // Reported: the commands work, against the reported root.
    let lib = tempfile::tempdir().unwrap();
    let lib_root = lib.path().canonicalize().unwrap();
    index.set_library_roots(&[lib_root.to_string_lossy().to_string()], Some(home.path()));
    assert!(index.library_roots_reported());
    let ctx = ctx_from(&state, &index).expect("ready");
    assert_eq!(ctx.roots, vec![lib_root.clone()]);
    assert_eq!(ctx.overview().unwrap(), KnowledgeOverview::default());
    assert_eq!(state.synced_roots.lock().clone(), Some(vec![lib_root]));

    // An empty report still counts as one: the fallback is then the answer
    // the index itself works with, not a guess made too early.
    let unset = IndexState::new();
    unset.set_library_roots(&[], Some(home.path()));
    assert!(unset.library_roots_reported());
}

// ---- Resolving a source to a file ----

#[test]
fn a_moved_document_is_found_by_its_hash_through_the_index() {
    let env = Env::new();
    let path = env.write("Inbox/Moved.md", "This document is about to be moved into a project folder.\n");
    env.index(&path);
    env.digest(&path, &[("Moving", "concept")], &[("It moves.", "about to be moved into a project", &["Moving"])]);

    // Filed: Inbox → a project, under a new name. The index follows.
    let new_path = env.abs("Projects/Work/Renamed.md");
    std::fs::create_dir_all(Path::new(&new_path).parent().unwrap()).unwrap();
    std::fs::rename(&path, &new_path).unwrap();
    env.unindex(&path);
    env.index(&new_path);

    let ctx = env.ctx();
    let page = ctx.topic("Moving").unwrap().unwrap();
    assert_eq!(page.sources.len(), 1);
    assert_eq!(page.sources[0].path.as_deref(), Some(new_path.as_str()));
    assert!(!page.sources[0].stale && !page.sources[0].missing);
    assert_eq!(page.claims[0].source, page.sources[0]);

    let hits = ctx.search("moved", 10).unwrap();
    assert_eq!(hits[0].source.path.as_deref(), Some(new_path.as_str()));

    // Asked for by its new path, it is the same source: found by content.
    let digest = ctx.for_source(&new_path).unwrap().expect("found by hash");
    assert_eq!(digest.source.path.as_deref(), Some(new_path.as_str()));
    assert!(!digest.source.stale);
    // And it is not offered for digesting again from where it lives now.
    assert!(ctx.candidates(&env.abs("Projects"), 10).unwrap().is_empty());
}

#[test]
fn a_copy_elsewhere_does_not_take_over_from_the_recorded_path() {
    let env = Env::new();
    let path = env.write("Inbox/Original.md", "The same words live in two files of this library.\n");
    let copy = env.write("Archive/Copy.md", "The same words live in two files of this library.\n");
    env.index(&path);
    env.index(&copy);
    env.digest(&path, &[("Copies", "concept")], &[]);

    let page = env.ctx().topic("Copies").unwrap().unwrap();
    assert_eq!(page.sources[0].path.as_deref(), Some(path.as_str()));
}

#[test]
fn an_edited_document_is_stale_and_a_deleted_one_is_missing() {
    let env = Env::new();
    let edited = env.write("Inbox/Edited.md", "The original words of the document that gets edited.\n");
    let deleted = env.write("Inbox/Deleted.md", "The words of the document that gets deleted later.\n");
    let fresh = env.write("Inbox/Fresh.md", "The words of a document the index has not seen yet.\n");
    env.index(&edited);
    env.index(&deleted);
    for path in [&edited, &deleted, &fresh] {
        env.digest(path, &[("Shared", "concept")], &[]);
    }

    env.write("Inbox/Edited.md", "Entirely different words now live in this document, and more of them than before.\n");
    std::fs::remove_file(&deleted).unwrap();

    let by_path = |page: &TopicPage, path: &str| -> SourceRef {
        page.sources.iter().find(|s| s.title == file_stem(path)).cloned().unwrap()
    };
    let ctx = env.ctx();
    // Whether or not the index has caught up with the edit and the delete.
    for index_is_current in [false, true] {
        if index_is_current {
            env.index(&edited);
            env.unindex(&deleted);
        }
        let page = ctx.topic("Shared").unwrap().unwrap();
        assert_eq!(page.sources.len(), 3);

        let source = by_path(&page, &edited);
        assert_eq!(source.path.as_deref(), Some(edited.as_str()), "current: {}", index_is_current);
        assert!(source.stale && !source.missing, "current: {}", index_is_current);

        let source = by_path(&page, &deleted);
        assert_eq!(source.path, None, "current: {}", index_is_current);
        assert!(source.missing && !source.stale, "current: {}", index_is_current);

        // Not in the index at all, but unchanged: found at its recorded path.
        let source = by_path(&page, &fresh);
        assert_eq!(source.path.as_deref(), Some(fresh.as_str()));
        assert!(!source.stale && !source.missing);
    }

    // The digest of the earlier version is what the edited file still shows.
    let digest = ctx.for_source(&edited).unwrap().unwrap();
    assert!(digest.source.stale);
    assert_eq!(digest.source.path.as_deref(), Some(edited.as_str()));
    assert!(ctx.for_source(&env.abs("Inbox/Never digested.md")).unwrap().is_none());
}

// ---- knowledge_candidates ----

#[test]
fn candidates_are_undigested_supported_documents_newest_first() {
    let env = Env::new();
    let html = env.write("Inbox/new.html", "<html><head><title>New Page</title></head><body><p>Fresh page.</p></body></html>");
    let md = env.write("Inbox/middle.md", "# Middle Heading\n\nMiddle note.\n");
    let txt = env.write("Inbox/sub/deep/old.txt", "Old text file, deep in a folder.\n");
    let digested = env.write("Inbox/digested.md", "This one has been digested already, with these words.\n");
    env.write("Inbox/empty.md", "");
    env.write("Inbox/paper.pdf", "%PDF-1.7");
    env.write("Inbox/data.json", "{}");
    env.write("Inbox/.hidden.md", "A hidden file.\n");
    env.write("Inbox/.notesage/research/r.md", "Inside a .notesage folder.\n");
    env.write(".notesage/knowledge/notes.md", "Inside the library's .notesage folder.\n");
    env.write("Inbox/.evicted.md.icloud", "plist");
    set_mtime(&html, 10);
    set_mtime(&md, 20);
    set_mtime(&txt, 30);
    set_mtime(&digested, 5);
    env.digest(&digested, &[], &[("Digested.", "has been digested already", &[])]);

    let ctx = env.ctx();
    // The whole library is walked here, so every `.notesage/` is in reach.
    let got = ctx.candidates(&env.abs(""), 50).unwrap();
    let paths: Vec<&str> = got.iter().map(|c| c.path.as_str()).collect();
    assert_eq!(paths, vec![html.as_str(), md.as_str(), txt.as_str()]);

    assert_eq!(got[0].kind, "html");
    assert_eq!(got[0].title, "New Page");
    assert_eq!(got[0].id, hash_bytes(&std::fs::read(&html).unwrap()));
    assert_eq!(got[0].size, std::fs::metadata(&html).unwrap().len());
    let mtime_ms = RealFs.stat(Path::new(&html)).unwrap().mtime_ns / 1_000_000;
    assert_eq!(got[0].modified_ms, mtime_ms);
    assert_eq!((got[1].kind.as_str(), got[1].title.as_str()), ("markdown", "Middle Heading"));
    assert_eq!((got[2].kind.as_str(), got[2].title.as_str()), ("text", "old"));

    // The limit takes the newest; the same answer on a second call.
    let newest = ctx.candidates(&env.abs("Inbox"), 1).unwrap();
    assert_eq!(newest.len(), 1);
    assert_eq!(newest[0], got[0]);
    assert_eq!(ctx.candidates(&env.abs("Inbox"), 2).unwrap(), got[..2]);
    assert!(ctx.candidates(&env.abs("Inbox"), 0).unwrap().is_empty());
    assert!(ctx.candidates(&env.abs("No such folder"), 10).unwrap().is_empty());
    // A folder given with a trailing separator.
    assert_eq!(ctx.candidates(&format!("{}/", env.abs("Inbox/sub")), 10).unwrap().len(), 1);
}

#[test]
fn candidates_trust_a_current_index_row_and_hash_the_file_when_the_row_is_stale() {
    let env = Env::new();
    // The content of some other document, which has a digest.
    let digested = env.write("Elsewhere/digested.md", "The digested document says exactly this and no more.\n");
    let digested_id = env.digest(&digested, &[], &[]).id;

    // A current index row is believed: this file is taken to BE that content
    // (it is not read), so it is not offered.
    let trusted = env.write("Inbox/trusted.md", "Whatever this says, the index row is current for it.\n");
    env.index_as(&trusted, &digested_id, "trusted");

    // A row from before the file changed is not believed: the file is hashed.
    let changed = env.write("Inbox/changed.md", "This file changed after the index last read it.\n");
    let stat = RealFs.stat(Path::new(&changed)).unwrap();
    env.index_row(&changed, &digested_id, "changed", stat.mtime_ns - 5_000_000_000, stat.size);

    // Indexed and current, with its real hash and the title the index holds.
    let indexed = env.write("Inbox/indexed.md", "# In The File\n\nAn indexed and current document.\n");
    let real_hash = hash_bytes(&std::fs::read(&indexed).unwrap());
    env.index_as(&indexed, &real_hash, "Title From The Index");

    let ctx = env.ctx();
    let got = ctx.candidates(&env.abs("Inbox"), 10).unwrap();
    let by_name = |name: &str| got.iter().find(|c| c.path.ends_with(name));
    assert!(by_name("trusted.md").is_none(), "{:?}", got);
    assert_eq!(by_name("changed.md").unwrap().id, hash_bytes(&std::fs::read(&changed).unwrap()));
    assert_eq!(by_name("indexed.md").unwrap().id, real_hash);
    assert_eq!(by_name("indexed.md").unwrap().title, "Title From The Index");
    assert_eq!(got.len(), 2);
}

#[test]
fn two_files_with_the_same_content_are_one_candidate() {
    let env = Env::new();
    let a = env.write("Inbox/a.md", "Identical words in two different files of the inbox.\n");
    let b = env.write("Inbox/b.md", "Identical words in two different files of the inbox.\n");
    set_mtime(&a, 10);
    set_mtime(&b, 20);
    let ctx = env.ctx();
    let got = ctx.candidates(&env.abs("Inbox"), 10).unwrap();
    assert_eq!(got.len(), 1);
    assert_eq!(got[0].path, a);

    // Digesting the one covers the other.
    env.digest(&a, &[], &[]);
    assert!(ctx.candidates(&env.abs("Inbox"), 10).unwrap().is_empty());
}

// ---- knowledge_mark_skipped ----

#[test]
fn a_skipped_source_is_done_but_in_no_query_until_it_is_forgotten() {
    let env = Env::new();
    let path = env.write("Inbox/short.md", "# Short\n\nToo short.\n");
    let ctx = env.ctx();
    let candidate = ctx.candidates(&env.abs("Inbox"), 10).unwrap().remove(0);
    assert_eq!(candidate.path, path);

    // `false`: a skip marker changes no query result.
    assert!(!ctx.mark_skipped(&path, &candidate.id, "  too-short ").unwrap());

    // A minimal record, in the usual place.
    let file = record_path(env.lib.path(), &candidate.id);
    let record = read_record(&file).unwrap();
    assert_eq!(record.skipped.as_deref(), Some("too-short"));
    assert_eq!(record.path, "Inbox/short.md");
    assert_eq!(record.title, "Short");
    assert_eq!(record.kind, "markdown");
    assert!(record.summary.is_empty() && record.topics.is_empty() && record.claims.is_empty());
    assert!(std::fs::read_to_string(&file).unwrap().contains("\"skipped\": \"too-short\""));

    // Done, and nowhere else.
    assert!(ctx.candidates(&env.abs("Inbox"), 10).unwrap().is_empty());
    assert_eq!(ctx.overview().unwrap(), KnowledgeOverview::default());
    assert!(ctx.for_source(&path).unwrap().is_none());
    assert!(ctx.for_sources(&[path.clone()]).unwrap().is_empty());
    assert!(ctx.topics(None, 10).unwrap().is_empty());
    assert!(ctx.search("short", 10).unwrap().is_empty());
    // Also after the database is rebuilt from the records.
    assert_eq!(env.sync(), (KnowledgeOverview::default(), false));
    let rebuilt = KnowledgeState::at(env._home.path().join("other.db"));
    let rebuilt_ctx = Ctx { state: &rebuilt, roots: vec![env.root()], index: IndexLookup { dbs: Vec::new() } };
    assert!(rebuilt_ctx.candidates(&env.abs("Inbox"), 10).unwrap().is_empty());
    assert_eq!(rebuilt_ctx.overview().unwrap(), KnowledgeOverview::default());

    // Forgetting it is how the app is made to try again.
    ctx.forget_source(&candidate.id).unwrap();
    assert!(!file.exists());
    assert_eq!(ctx.candidates(&env.abs("Inbox"), 10).unwrap(), vec![candidate.clone()]);

    // A later digest simply takes the skip marker's place.
    ctx.mark_skipped(&path, &candidate.id, "").unwrap();
    assert_eq!(read_record(&file).unwrap().skipped.as_deref(), Some("skipped"));
    env.digest(&path, &[("Brevity", "concept")], &[]);
    assert_eq!(read_record(&file).unwrap().skipped, None);
    assert_eq!(ctx.overview().unwrap().sources, 1);
}

#[test]
fn marking_as_skipped_never_takes_a_digest_away() {
    let env = Env::new();
    let path = env.write("Inbox/note.md", "The first version has plenty of words to make claims about.\n");
    let first = env.digest(&path, &[("Words", "concept")], &[("Plenty.", "plenty of words to make claims", &["Words"])]);
    let ctx = env.ctx();

    // Same content: the digest stays.
    ctx.mark_skipped(&path, &first.id, "unusable-answer").unwrap();
    assert_eq!(ctx.overview().unwrap().sources, 1);
    assert_eq!(read_record(&record_path(env.lib.path(), &first.id)).unwrap().skipped, None);

    // Edited down to nothing much: the new version is skipped, and the
    // earlier version's digest is still there, marked stale.
    env.write("Inbox/note.md", "Short now.\n");
    let second = ctx.source_text(&path).unwrap().id;
    ctx.mark_skipped(&path, &second, "too-short").unwrap();
    assert_eq!(env.record_files().len(), 2);
    assert!(ctx.candidates(&env.abs("Inbox"), 10).unwrap().is_empty());
    let digest = ctx.for_source(&path).unwrap().expect("the earlier digest");
    assert_eq!(digest.source.id, first.id);
    assert!(digest.source.stale);
}

// ---- knowledge_forget_source ----

#[test]
fn forgetting_a_source_deletes_its_record_its_rows_and_orphaned_topics() {
    let env = Env::new();
    let a = env.write("Inbox/a.md", "Document A talks about a shared subject and its own.\n");
    let b = env.write("Inbox/b.md", "Document B talks about a shared subject only, really.\n");
    let saved_a = env.digest(&a, &[("Shared", "concept"), ("Only A", "concept")], &[("A says.", "talks about a shared subject and its own", &["Only A", "Named By A"])]);
    let saved_b = env.digest(&b, &[("shared", "concept")], &[("B says.", "talks about a shared subject only", &["Shared"])]);
    let ctx = env.ctx();
    assert_eq!(ctx.overview().unwrap(), KnowledgeOverview { sources: 2, topics: 3, claims: 2 });

    ctx.forget_source(&saved_a.id).unwrap();

    assert_eq!(env.record_files(), vec![format!("{}.json", saved_b.id)]);
    assert_eq!(ctx.overview().unwrap(), KnowledgeOverview { sources: 1, topics: 1, claims: 1 });
    assert_eq!(ctx.topic_names(10).unwrap(), vec!["Shared"]);
    assert!(ctx.topic("Only A").unwrap().is_none());
    assert!(ctx.for_source(&a).unwrap().is_none());
    assert!(ctx.search("says", 10).unwrap().iter().all(|hit| hit.text == "B says."));
    // It can be digested again.
    assert_eq!(ctx.candidates(&env.abs("Inbox"), 10).unwrap()[0].path, a);
    // It stays forgotten through a reconcile.
    assert_eq!(env.sync(), (KnowledgeOverview { sources: 1, topics: 1, claims: 1 }, false));

    // Forgetting what is not there is fine; a bad id is refused.
    ctx.forget_source(&saved_a.id).unwrap();
    assert!(ctx.forget_source("../../../etc/passwd").is_err());
    assert!(ctx.forget_source("").is_err());
}

// ---- Queries ----

#[test]
fn topics_and_topic_pages_through_the_command_layer() {
    let env = Env::new();
    let a = env.write("Inbox/a.md", "Riksbanken höll räntan stilla i Sverige under hösten.\n");
    let b = env.write("Inbox/b.md", "Riksbanken och Fed gick skilda vägar under året som gick.\n");
    env.digest(&a, &[("Riksbanken", "organization"), ("Sverige", "place")], &[("Held.", "höll räntan stilla i Sverige", &["Riksbanken", "Sverige"])]);
    env.digest(&b, &[("RIKSBANKEN", "person"), ("Fed", "organization")], &[("Diverged.", "gick skilda vägar under året", &["riksbanken", "Fed"])]);
    let ctx = env.ctx();

    let topics = ctx.topics(None, 10).unwrap();
    assert_eq!(topics[0].name, "Riksbanken");
    assert_eq!(topics[0].kind, "organization");
    assert_eq!((topics[0].source_count, topics[0].claim_count), (2, 2));
    assert_eq!(topics.len(), 3);
    assert_eq!(ctx.topics(Some("RIKS"), 10).unwrap().len(), 1);
    assert_eq!(ctx.topic_names(1).unwrap(), vec!["Riksbanken"]);

    let page = ctx.topic("riksbanken").unwrap().unwrap();
    assert_eq!(page.name, "Riksbanken");
    assert_eq!(page.claims.len(), 2);
    assert_eq!(page.sources.len(), 2);
    let mut related: Vec<(&str, u32)> = page.related.iter().map(|r| (r.name.as_str(), r.shared)).collect();
    related.sort();
    assert_eq!(related, vec![("Fed", 1), ("Sverige", 1)]);
    for claim in &page.claims {
        assert!(claim.source.path.is_some());
    }
    assert!(ctx.topic("Nobody").unwrap().is_none());

    // camelCase on the wire.
    let json = serde_json::to_value(&page).unwrap();
    assert!(json["claims"][0]["source"]["digestedAt"].is_string());
    assert!(json["sources"][0]["missing"].is_boolean());
    let json = serde_json::to_value(&topics[0]).unwrap();
    assert_eq!(json["claimCount"], 2);
    assert_eq!(json["sourceCount"], 2);
    assert!(json["lastSeen"].is_string());
}

#[test]
fn briefs_for_many_paths_use_index_hashes_and_recorded_paths_only() {
    let env = Env::new();
    let moved = env.write("Inbox/moved.md", "This document is digested and then filed somewhere else.\n");
    let stays = env.write("Inbox/stays.html", "<html><body><p>This page stays where it was saved, unindexed.</p></body></html>");
    let plain = env.write("Inbox/undigested.md", "Nobody has digested this document so far.\n");
    env.digest(&moved, &[("Filing", "concept")], &[("Filed.", "digested and then filed somewhere", &["Filing", "Moves"])]);
    env.digest(&stays, &[("Pages", "concept")], &[]);

    let new_path = env.abs("Projects/moved.md");
    std::fs::create_dir_all(Path::new(&new_path).parent().unwrap()).unwrap();
    std::fs::rename(&moved, &new_path).unwrap();
    env.index(&new_path);
    env.index(&plain);

    let asked = vec![new_path.clone(), stays.clone(), plain.clone(), env.abs("Inbox/missing.md")];
    let briefs = env.ctx().for_sources(&asked).unwrap();
    assert_eq!(briefs.len(), 2);
    // By the index's hash for the new path.
    assert_eq!(briefs[&new_path], SourceBrief {
        summary: "A summary.".to_string(),
        topics: vec!["Filing".to_string(), "Moves".to_string()],
        claim_count: 1,
    });
    // By the path the record was made for.
    assert_eq!(briefs[&stays].topics, vec!["Pages"]);
    assert_eq!(briefs[&stays].claim_count, 0);
    assert!(env.ctx().for_sources(&[]).unwrap().is_empty());

    let json = serde_json::to_value(&briefs[&new_path]).unwrap();
    assert_eq!(json["claimCount"], 1);
}

#[test]
fn search_returns_hits_with_their_topics_and_resolved_sources() {
    let env = Env::new();
    let path = env.write("Inbox/a.md", "Styrräntan lämnades oförändrad vid mötet i november.\n");
    env.digest(&path, &[("Riksbanken", "organization")], &[("The policy rate was left unchanged.", "styrräntan lämnades oförändrad", &["Riksbanken"])]);
    let ctx = env.ctx();

    let hits = ctx.search("policy rate", 10).unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].text, "The policy rate was left unchanged.");
    assert_eq!(hits[0].quote, "Styrräntan lämnades oförändrad");
    assert_eq!(hits[0].start, 0);
    assert_eq!(hits[0].topics, vec!["Riksbanken"]);
    assert_eq!(hits[0].source.path.as_deref(), Some(path.as_str()));
    assert_eq!(ctx.search("oförändr", 10).unwrap().len(), 1);

    assert!(ctx.search("", 10).unwrap().is_empty());
    assert!(ctx.search("   ", 10).unwrap().is_empty());
    assert!(ctx.search("zebra", 10).unwrap().is_empty());
}

// ---- Reconcile through the state ----

#[test]
fn records_are_picked_up_on_first_use_on_sync_and_when_the_roots_change() {
    let env = Env::new();
    // A record that arrived from another Mac before the app was started.
    let first = db::tests::record_with(&records::tests::id_of(1), "Inbox/a.md", "2026-01-01T00:00:00Z", &[("T", "concept")], &[("claim", &["T"])]);
    write_record(env.lib.path(), &first).unwrap();

    let ctx = env.ctx();
    assert_eq!(ctx.overview().unwrap(), KnowledgeOverview { sources: 1, topics: 1, claims: 1 });

    // Another arrives while the app runs: seen when the frontend asks for a
    // reconcile, which says whether anything changed.
    let second = db::tests::record_with(&records::tests::id_of(2), "Inbox/b.md", "2026-01-02T00:00:00Z", &[], &[]);
    write_record(env.lib.path(), &second).unwrap();
    assert_eq!(ctx.overview().unwrap().sources, 1);
    assert_eq!(env.sync(), (KnowledgeOverview { sources: 2, topics: 1, claims: 1 }, true));
    assert_eq!(env.sync(), (KnowledgeOverview { sources: 2, topics: 1, claims: 1 }, false));

    // The library moves: the next command reconciles against the new root.
    let other_lib = tempfile::tempdir().unwrap();
    let third = db::tests::record_with(&records::tests::id_of(3), "c.md", "2026-01-03T00:00:00Z", &[("Other", "place")], &[]);
    write_record(other_lib.path(), &third).unwrap();
    let moved = Ctx {
        state: &env.state,
        roots: vec![other_lib.path().to_path_buf()],
        index: IndexLookup { dbs: Vec::new() },
    };
    assert_eq!(moved.topic_names(10).unwrap(), vec!["Other"]);
    assert_eq!(moved.overview().unwrap().sources, 1);
    // And back.
    assert_eq!(ctx.overview().unwrap().sources, 2);
}

#[test]
fn a_database_that_cannot_be_opened_is_recreated() {
    let home = tempfile::tempdir().unwrap();
    let db_path = home.path().join("knowledge.db");
    std::fs::write(&db_path, b"this is not a sqlite database, not even close to one").unwrap();
    let lib = tempfile::tempdir().unwrap();
    write_record(lib.path(), &db::tests::record_with(&records::tests::id_of(1), "a.md", "2026-01-01T00:00:00Z", &[], &[])).unwrap();

    let state = KnowledgeState::at(db_path);
    let ctx = Ctx { state: &state, roots: vec![lib.path().to_path_buf()], index: IndexLookup { dbs: Vec::new() } };
    assert_eq!(ctx.overview().unwrap().sources, 1);
}

// ---- The index lookup ----

#[test]
fn index_lookups_cover_every_database_and_chunk_long_lists() {
    let env = Env::new();
    let second_home = tempfile::tempdir().unwrap();
    let second: DbHandle = Arc::new(Mutex::new(
        crate::index::db::open_or_create(&second_home.path().join("index.db")).unwrap(),
    ));
    env.index_row("/lib/Inbox/a.md", "hash-a", "A", 1, 10);
    env.index_row("/lib/Inbox/sub/b.md", "hash-b", "B", 2, 20);
    env.index_row("/lib/Inbox-archive/c.md", "hash-c", "C", 3, 30);
    second
        .lock()
        .execute(
            "INSERT INTO files (path, name, content_hash, title, indexed_at) VALUES ('/proj/d.md', 'd.md', 'hash-a', 'D', 0)",
            [],
        )
        .unwrap();
    let lookup = IndexLookup { dbs: vec![second, env.index_db.clone()] };

    // More ids than one statement takes.
    let mut ids: Vec<String> = (0..LOOKUP_CHUNK * 2 + 7).map(|i| format!("nope-{}", i)).collect();
    ids.push("hash-a".to_string());
    ids.insert(3, "hash-c".to_string());
    let found = lookup.files_for_hashes(&ids);
    assert_eq!(found.len(), 2);
    let paths = |hash: &str| -> Vec<&str> { found[hash].iter().map(|(path, _)| path.as_str()).collect() };
    assert_eq!(paths("hash-a"), vec!["/lib/Inbox/a.md", "/proj/d.md"]);
    assert_eq!(paths("hash-c"), vec!["/lib/Inbox-archive/c.md"]);
    assert_eq!(found["hash-c"][0].1.size, Some(30));
    assert!(lookup.files_for_hashes(&[]).is_empty());

    // Below a folder: not the folder's siblings that share its prefix.
    let under = lookup.files_under("/lib/Inbox");
    let mut paths: Vec<&String> = under.keys().collect();
    paths.sort();
    assert_eq!(paths, vec!["/lib/Inbox/a.md", "/lib/Inbox/sub/b.md"]);
    assert_eq!(under["/lib/Inbox/a.md"].hash, "hash-a");
    assert_eq!((under["/lib/Inbox/a.md"].mtime, under["/lib/Inbox/a.md"].size), (Some(1), Some(10)));

    let at = lookup.files_at(&["/proj/d.md".to_string(), "/lib/Inbox/a.md".to_string(), "/nowhere.md".to_string()]);
    assert_eq!(at.len(), 2);
    // A row from before the stat columns existed has none.
    assert_eq!(at["/proj/d.md"].mtime, None);
    assert_eq!(at["/proj/d.md"].title.as_deref(), Some("D"));
}
