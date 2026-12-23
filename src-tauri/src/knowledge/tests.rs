//! Command-level tests: the logic behind each `knowledge_*` command, run
//! against a temporary library, a temporary knowledge database and a real
//! (temporary) content index database. No Tauri app is involved.

use super::records::{
    read_record, record_path, records_dir, stub_path, write_record, MAX_CLAIM_TEXT_CHARS, MAX_TOPICS,
    MAX_TOPIC_NAME_CHARS,
};
use super::text::{hash_bytes, ERR_CHANGED, ERR_LOCKED, ERR_NO_TEXT, ERR_UNSUPPORTED};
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
        let id = ctx.source_text(path, None, None).unwrap().id;
        ctx.save_digest(path, &id, digest_input("A summary.", topics, claims), None).unwrap()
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

/// The candidates of one inbox folder: everything in it, as it arrives.
fn candidates_in(ctx: &Ctx<'_>, folder: &str, limit: u32) -> Result<Vec<Candidate>, String> {
    let folders = [ScopeFolder { path: folder.to_string(), ..ScopeFolder::default() }];
    ctx.candidates(&folders, &CandidateOptions { pdfs: true, ..CandidateOptions::default() }, limit)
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
    let got = env.ctx().source_text(&path, None, None).unwrap();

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
    let got = env.ctx().source_text(&path, None, None).unwrap();
    assert_eq!(got.kind, "html");
    assert_eq!(got.title, "A Saved Page");
    assert_eq!(got.url.as_deref(), Some("https://example.com/p"));
    assert!(got.text.contains("Body of the page."));

    for name in ["Inbox/paper.pdfx", "Inbox/photo.png", "Inbox/talk.m4a", "Inbox/book.epub", "Inbox/deck.pptx"] {
        let path = env.write(name, "binary");
        assert_eq!(env.ctx().source_text(&path, None, None).err().as_deref(), Some(ERR_UNSUPPORTED), "{}", name);
    }
}

// ---- knowledge_save_digest ----

#[test]
fn saving_a_digest_keeps_verified_claims_and_counts_the_rest() {
    let env = Env::new();
    let path = env.write("Inbox/Rates.md", RATES_MD);
    let ctx = env.ctx();
    let source = ctx.source_text(&path, None, None).unwrap();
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
            None,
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
    let id = ctx.source_text(&path, None, None).unwrap().id;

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

    let saved = ctx.save_digest(&path, &id, input, None).unwrap();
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
    assert!(candidates_in(&ctx, &env.abs("Inbox"), 10).unwrap().is_empty());
}

#[test]
fn saving_fails_with_changed_when_the_file_is_not_what_the_id_was_computed_from() {
    let env = Env::new();
    let path = env.write("Inbox/note.md", "The first version of this note has these words.\n");
    let ctx = env.ctx();
    let id = ctx.source_text(&path, None, None).unwrap().id;

    env.write("Inbox/note.md", "The second version of this note has other words.\n");
    let input = digest_input("s", &[], &[("c", "The first version of this note", &[])]);
    assert_eq!(ctx.save_digest(&path, &id, input, None).err().as_deref(), Some(ERR_CHANGED));
    assert_eq!(ctx.mark_skipped(&path, &id, "too-short").err().as_deref(), Some(ERR_CHANGED));
    assert!(env.record_files().is_empty());
    assert_eq!(ctx.overview().unwrap(), KnowledgeOverview::default());

    // And a file that cannot be a source at all.
    let image = env.write("Inbox/photo.png", "png");
    let err = ctx.save_digest(&image, &id, DigestInput::default(), None).err();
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
    assert_eq!(ctx.topic_names(10, None).unwrap(), vec!["Plums"]);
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
    let harbour = ctx.topic("Harbour", None).unwrap().expect("the filed document's topic");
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
    assert!(env.ctx().topic("Oaks", None).unwrap().is_some());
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
    assert!(candidates_in(&ctx, &elsewhere.path().to_string_lossy(), 10).unwrap().is_empty());

    // An absolute path in a record is not followed (see the next test). On
    // a topic page the document is found by its content all the same: this
    // Mac hashed the file when it read it, and remembers where that was.
    let page = ctx.topic("loose", None).unwrap().unwrap();
    assert_eq!(page.sources[0].path.as_deref(), Some(outside.as_str()));
    assert!(!page.sources[0].stale && !page.sources[0].missing);

    // On a Mac that never hashed it (the record arrived through iCloud), it
    // is found only through the index.
    let other_home = tempfile::tempdir().unwrap();
    let other_mac = KnowledgeState::at(other_home.path().join("knowledge.db"));
    let ctx = Ctx { state: &other_mac, roots: vec![env.root()], index: IndexLookup { dbs: vec![env.index_db.clone()] } };
    let page = ctx.topic("loose", None).unwrap().unwrap();
    assert_eq!(page.sources[0].path, None);
    assert!(page.sources[0].missing);
    env.index(&outside);
    let page = ctx.topic("loose", None).unwrap().unwrap();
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
    let page = ctx.topic("Planted", None).unwrap().unwrap();
    assert_eq!(page.sources.len(), planted.len());
    for source in page.sources.iter().chain(page.claims.iter().map(|claim| &claim.source)) {
        assert_eq!(source.path, None, "{}", source.title);
        assert!(source.missing && !source.stale, "{}", source.title);
    }
    assert!(ctx.search("planted", 10, false, None).unwrap().iter().all(|hit| hit.source.path.is_none()));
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
    let page = ctx.topic("Real", None).unwrap().unwrap();
    assert_eq!(page.sources[0].path.as_deref(), Some(&*inside.to_string_lossy()));
    // Its content is not what `id(5)` stands for, which is what `stale` says.
    assert!(page.sources[0].stale && !page.sources[0].missing);
}

#[test]
fn a_record_written_by_a_newer_build_is_never_overwritten() {
    let env = Env::new();
    let path = env.write("Inbox/note.md", "A note that a newer build has already digested somewhere.\n");
    let ctx = env.ctx();
    let id = ctx.source_text(&path, None, None).unwrap().id;
    let file = record_path(env.lib.path(), &id);
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    let newer = format!(r#"{{ "version": 2, "id": "{}", "graph": {{}} }}"#, id);
    std::fs::write(&file, &newer).unwrap();

    // It counts as done, and it is in no query result.
    assert!(candidates_in(&ctx, &env.abs("Inbox"), 10).unwrap().is_empty());
    assert_eq!(ctx.overview().unwrap(), KnowledgeOverview::default());
    assert!(ctx.for_source(&path).unwrap().is_none());

    let input = digest_input("s", &[], &[("c", "a newer build has already digested", &[])]);
    let err = ctx.save_digest(&path, &id, input, None).err().expect("refused");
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
    let id = env.ctx().source_text(&path, None, None).unwrap().id;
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
            assert!(candidates_in(&ctx, &env.abs("Inbox"), 10).unwrap().is_empty());
        }
        let input = digest_input("s", &[], &[("c", "another Mac has digested already", &[])]);
        assert_eq!(ctx.save_digest(&path, &id, input, None).err().as_deref(), Some(ERR_NOT_DOWNLOADED));
        assert_eq!(ctx.mark_skipped(&path, &id, "too-short").err().as_deref(), Some(ERR_NOT_DOWNLOADED));

        // Nothing was written beside or over it, and nothing is claimed.
        assert_eq!(env.record_files(), vec![format!(".{}.json.icloud", id)], "after: {}", arrives_after_the_reconcile);
        assert_eq!(std::fs::read(&stub).unwrap(), b"plist");
        assert_eq!(ctx.overview().unwrap(), KnowledgeOverview::default());
        assert!(ctx.for_source(&path).unwrap().is_none());
        // The refusal taught the database that the source has a record.
        assert!(candidates_in(&ctx, &env.abs("Inbox"), 10).unwrap().is_empty(), "after: {}", arrives_after_the_reconcile);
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
    assert!(candidates_in(&ctx, &env.abs("Inbox"), 10).unwrap().is_empty());
    assert_eq!(ctx.overview().unwrap(), KnowledgeOverview::default());

    // This Mac's own attempt came to nothing and wants to mark it skipped.
    // (`true`: a query result changed, so the command emits `knowledge-changed`.)
    assert!(ctx.mark_skipped(&path, &id, "unusable-answer").unwrap());
    assert!(!ctx.mark_skipped(&path, &id, "unusable-answer").unwrap());

    // The digest is untouched, and has been taken in.
    assert_eq!(std::fs::read_to_string(&file).unwrap(), before);
    assert_eq!(ctx.overview().unwrap(), KnowledgeOverview { sources: 1, topics: 1, claims: 1 });
    assert_eq!(ctx.for_source(&path).unwrap().unwrap().source.id, id);
    assert!(candidates_in(&ctx, &env.abs("Inbox"), 10).unwrap().is_empty());
    // Exactly as the reconcile would have: nothing left for it to do.
    assert_eq!(env.sync(), (KnowledgeOverview { sources: 1, topics: 1, claims: 1 }, false));

    // A skip marker that arrived the same way is just replaced by a digest.
    let (env, path, id) = reconciled_env_with_note();
    let mut marker = db::tests::record_with(&id, "Inbox/note.md", "2026-01-01T00:00:00Z", &[], &[]);
    marker.summary.clear();
    marker.skipped = Some("too-short".to_string());
    write_record(env.lib.path(), &marker).unwrap();
    env.ctx().save_digest(&path, &id, note_digest(), None).unwrap();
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
    assert_eq!(ctx.save_digest(&path, &id, note_digest(), None).err().as_deref(), Some(ERR_NOT_DOWNLOADED));
    assert_eq!(ctx.mark_skipped(&path, &id, "too-short").err().as_deref(), Some(ERR_NOT_DOWNLOADED));
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "{ \"version\": 1, \"id\": \"");
    assert_eq!(ctx.overview().unwrap(), KnowledgeOverview::default());
    assert!(candidates_in(&ctx, &env.abs("Inbox"), 10).unwrap().is_empty());

    // Something that cannot be read at all (here: not even a file).
    std::fs::remove_file(&file).unwrap();
    std::fs::create_dir(&file).unwrap();
    assert_eq!(ctx.save_digest(&path, &id, note_digest(), None).err().as_deref(), Some(ERR_NOT_DOWNLOADED));
    assert!(file.is_dir());

    // Once the whole record is there, the same call goes through: a retry
    // is all the frontend needs.
    std::fs::remove_dir(&file).unwrap();
    let theirs = db::tests::record_with(&id, "Inbox/note.md", "2026-01-01T00:00:00Z", &[("Theirs", "concept")], &[]);
    write_record(env.lib.path(), &theirs).unwrap();
    ctx.mark_skipped(&path, &id, "too-short").unwrap();
    assert_eq!(read_record(&file).unwrap().skipped, None);
    let saved = ctx.save_digest(&path, &id, note_digest(), None).unwrap();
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
    let err = ctx.save_digest(&path, &id, note_digest(), None).err().expect("refused");
    assert!(!err.starts_with("knowledge:"), "{}", err);
    assert!(ctx.mark_skipped(&path, &id, "too-short").is_err());
    assert_eq!(std::fs::read_to_string(&file).unwrap(), newer);
    assert!(candidates_in(&ctx, &env.abs("Inbox"), 10).unwrap().is_empty());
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
    let page = ctx.topic("Moving", None).unwrap().unwrap();
    assert_eq!(page.sources.len(), 1);
    assert_eq!(page.sources[0].path.as_deref(), Some(new_path.as_str()));
    assert!(!page.sources[0].stale && !page.sources[0].missing);
    assert_eq!(page.claims[0].source, page.sources[0]);

    let hits = ctx.search("moved", 10, false, None).unwrap();
    assert_eq!(hits[0].source.path.as_deref(), Some(new_path.as_str()));

    // Asked for by its new path, it is the same source: found by content.
    let digest = ctx.for_source(&new_path).unwrap().expect("found by hash");
    assert_eq!(digest.source.path.as_deref(), Some(new_path.as_str()));
    assert!(!digest.source.stale);
    // And it is not offered for digesting again from where it lives now.
    assert!(candidates_in(&ctx, &env.abs("Projects"), 10).unwrap().is_empty());
}

#[test]
fn a_copy_elsewhere_does_not_take_over_from_the_recorded_path() {
    let env = Env::new();
    let path = env.write("Inbox/Original.md", "The same words live in two files of this library.\n");
    let copy = env.write("Archive/Copy.md", "The same words live in two files of this library.\n");
    env.index(&path);
    env.index(&copy);
    env.digest(&path, &[("Copies", "concept")], &[]);

    let page = env.ctx().topic("Copies", None).unwrap().unwrap();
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
        let page = ctx.topic("Shared", None).unwrap().unwrap();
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
    env.write("Inbox/photo.png", "png");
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
    let got = candidates_in(&ctx, &env.abs(""), 50).unwrap();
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
    let newest = candidates_in(&ctx, &env.abs("Inbox"), 1).unwrap();
    assert_eq!(newest.len(), 1);
    assert_eq!(newest[0], got[0]);
    assert_eq!(candidates_in(&ctx, &env.abs("Inbox"), 2).unwrap(), got[..2]);
    assert!(candidates_in(&ctx, &env.abs("Inbox"), 0).unwrap().is_empty());
    assert!(candidates_in(&ctx, &env.abs("No such folder"), 10).unwrap().is_empty());
    // A folder given with a trailing separator.
    assert_eq!(candidates_in(&ctx, &format!("{}/", env.abs("Inbox/sub")), 10).unwrap().len(), 1);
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
    let got = candidates_in(&ctx, &env.abs("Inbox"), 10).unwrap();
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
    let got = candidates_in(&ctx, &env.abs("Inbox"), 10).unwrap();
    assert_eq!(got.len(), 1);
    assert_eq!(got[0].path, a);

    // Digesting the one covers the other.
    env.digest(&a, &[], &[]);
    assert!(candidates_in(&ctx, &env.abs("Inbox"), 10).unwrap().is_empty());
}

// ---- knowledge_mark_skipped ----

#[test]
fn a_skipped_source_is_done_but_in_no_query_until_it_is_forgotten() {
    let env = Env::new();
    let path = env.write("Inbox/short.md", "# Short\n\nToo short.\n");
    let ctx = env.ctx();
    let candidate = candidates_in(&ctx, &env.abs("Inbox"), 10).unwrap().remove(0);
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
    assert!(candidates_in(&ctx, &env.abs("Inbox"), 10).unwrap().is_empty());
    assert_eq!(ctx.overview().unwrap(), KnowledgeOverview::default());
    assert!(ctx.for_source(&path).unwrap().is_none());
    assert!(ctx.for_sources(&[path.clone()]).unwrap().is_empty());
    assert!(ctx.topics(None, 10).unwrap().is_empty());
    assert!(ctx.search("short", 10, false, None).unwrap().is_empty());
    // Also after the database is rebuilt from the records.
    assert_eq!(env.sync(), (KnowledgeOverview::default(), false));
    let rebuilt = KnowledgeState::at(env._home.path().join("other.db"));
    let rebuilt_ctx = Ctx { state: &rebuilt, roots: vec![env.root()], index: IndexLookup { dbs: Vec::new() } };
    assert!(candidates_in(&rebuilt_ctx, &env.abs("Inbox"), 10).unwrap().is_empty());
    assert_eq!(rebuilt_ctx.overview().unwrap(), KnowledgeOverview::default());

    // Forgetting it is how the app is made to try again.
    ctx.forget_source(&candidate.id).unwrap();
    assert!(!file.exists());
    assert_eq!(candidates_in(&ctx, &env.abs("Inbox"), 10).unwrap(), vec![candidate.clone()]);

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
    let second = ctx.source_text(&path, None, None).unwrap().id;
    ctx.mark_skipped(&path, &second, "too-short").unwrap();
    assert_eq!(env.record_files().len(), 2);
    assert!(candidates_in(&ctx, &env.abs("Inbox"), 10).unwrap().is_empty());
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
    assert_eq!(ctx.topic_names(10, None).unwrap(), vec!["Shared"]);
    assert!(ctx.topic("Only A", None).unwrap().is_none());
    assert!(ctx.for_source(&a).unwrap().is_none());
    assert!(ctx.search("says", 10, false, None).unwrap().iter().all(|hit| hit.text == "B says."));
    // It can be digested again.
    assert_eq!(candidates_in(&ctx, &env.abs("Inbox"), 10).unwrap()[0].path, a);
    // It stays forgotten through a reconcile.
    assert_eq!(env.sync(), (KnowledgeOverview { sources: 1, topics: 1, claims: 1 }, false));

    // Forgetting what is not there is fine; a bad id is refused.
    ctx.forget_source(&saved_a.id).unwrap();
    assert!(ctx.forget_source("../../../etc/passwd").is_err());
    assert!(ctx.forget_source("").is_err());
}

#[test]
fn a_folder_can_be_counted_and_forgotten_as_a_whole() {
    let env = Env::new();
    let diary = env.write("Diary/monday.md", "On Monday the diary says something private about the week.\n");
    let deep = env.write("Diary/2026/june.md", "In June the diary says something else that is private.\n");
    let beside = env.write("Diary-notes/plan.md", "A plan kept in a folder beside the diary, not in it.\n");
    let moved = env.write("Inbox/moved.md", "A capture that is filed into the diary after it was read.\n");
    env.digest(&diary, &[("Diary", "concept")], &[("Private.", "says something private about the week", &["Diary"])]);
    env.digest(&deep, &[("Diary", "concept")], &[("Also private.", "says something else that is private", &["Diary"])]);
    let kept = env.digest(&beside, &[("Plans", "concept")], &[("A plan.", "kept in a folder beside the diary", &["Plans"])]);
    env.digest(&moved, &[("Filing", "concept")], &[("Filed.", "filed into the diary after it was read", &["Filing"])]);
    // Filed into the folder since: where a document is now decides.
    let filed = env.abs("Diary/moved.md");
    std::fs::rename(&moved, &filed).unwrap();
    env.index(&filed);
    let ctx = env.ctx();

    assert_eq!(ctx.folder_sources(&env.abs("Diary")).unwrap(), 3);
    assert_eq!(ctx.folder_sources(&format!("{}/", env.abs("Diary"))).unwrap(), 3);
    assert_eq!(ctx.folder_sources(&env.abs("Diary/2026")).unwrap(), 1);
    assert_eq!(ctx.folder_sources(&env.abs("Nowhere")).unwrap(), 0);
    // Not a folder to forget: the whole disk, or a path that is not absolute.
    assert!(ctx.folder_sources("/").is_err());
    assert!(ctx.folder_sources("Diary").is_err());
    assert!(ctx.forget_folder("").is_err());

    assert_eq!(ctx.forget_folder(&env.abs("Diary")).unwrap(), (3, None));

    assert_eq!(env.record_files(), vec![format!("{}.json", kept.id)]);
    assert_eq!(ctx.overview().unwrap(), KnowledgeOverview { sources: 1, topics: 1, claims: 1 });
    assert_eq!(ctx.topic_names(10, None).unwrap(), vec!["Plans"]);
    assert_eq!(ctx.forget_folder(&env.abs("Diary")).unwrap(), (0, None));

    // Left out of the reading, the forgotten documents are not offered again.
    let folders = [ScopeFolder { path: env.abs(""), library: true, ..ScopeFolder::default() }];
    let options = CandidateOptions { exclude: vec![env.abs("Diary")], ..CandidateOptions::default() };
    assert!(ctx.candidates(&folders, &options, 10).unwrap().is_empty());
    assert_eq!(ctx.candidates(&folders, &CandidateOptions::default(), 10).unwrap().len(), 3);
}

#[test]
fn the_map_is_the_most_used_topics_and_the_documents_they_share() {
    let env = Env::new();
    let a = env.write("Inbox/a.md", "Riksbanken höll räntan stilla i Sverige under hösten.\n");
    let b = env.write("Inbox/b.md", "Riksbanken och Fed gick skilda vägar under året som gick.\n");
    let c = env.write("Inbox/c.md", "Riksbanken och Fed sänkte båda räntan under våren i år.\n");
    let d = env.write("Inbox/d.md", "En dikt om havet som inte nämner någon bank alls.\n");
    env.digest(&a, &[("Riksbanken", "organization"), ("Sverige", "place")], &[("Held.", "höll räntan stilla i Sverige", &["Riksbanken", "Sverige"])]);
    env.digest(&b, &[("RIKSBANKEN", "organization"), ("Fed", "organization")], &[("Diverged.", "gick skilda vägar under året", &["riksbanken", "Fed"])]);
    env.digest(&c, &[("Riksbanken", "organization"), ("Fed", "organization")], &[("Cut.", "sänkte båda räntan under våren", &["Riksbanken", "Fed"])]);
    env.digest(&d, &[("Havet", "place")], &[("A poem.", "En dikt om havet", &["Havet"])]);
    let ctx = env.ctx();

    let map = ctx.topic_map(100, 100).unwrap();
    let names: Vec<&str> = map.topics.iter().map(|topic| topic.name.as_str()).collect();
    assert_eq!(names, vec!["Riksbanken", "Fed", "Havet", "Sverige"]);
    assert_eq!((map.total_topics, map.total_links), (4, 2));
    let links: Vec<(&str, &str, u32)> = map.links.iter().map(|l| (l.a.as_str(), l.b.as_str(), l.shared)).collect();
    // Most shared first; a topic nothing shares a document with has no link.
    assert_eq!(links, vec![("Riksbanken", "Fed", 2), ("Riksbanken", "Sverige", 1)]);

    // Fewer topics than there are: only links among the ones listed, and the
    // totals say what was left out.
    let small = ctx.topic_map(2, 100).unwrap();
    assert_eq!(small.topics.len(), 2);
    assert_eq!((small.total_topics, small.total_links), (4, 1));
    assert_eq!(small.links.len(), 1);
    let fewer = ctx.topic_map(100, 1).unwrap();
    assert_eq!((fewer.links.len(), fewer.total_links), (1, 2));
    assert_eq!(fewer.links[0].shared, 2);
    // Never nothing, never more than the cap.
    assert_eq!(ctx.topic_map(0, 0).unwrap().topics.len(), 1);

    // A merge is one topic on the map too.
    ctx.merge_topics("Fed", "Riksbanken").unwrap();
    let merged = ctx.topic_map(100, 100).unwrap();
    assert_eq!(merged.topics.iter().map(|t| t.name.as_str()).collect::<Vec<_>>(), vec!["Riksbanken", "Havet", "Sverige"]);
    assert_eq!(merged.links.len(), 1);

    // camelCase on the wire.
    let json = serde_json::to_value(&map).unwrap();
    assert_eq!(json["totalTopics"], 4);
    assert_eq!(json["links"][0]["shared"], 2);
    assert!(json["topics"][0]["sourceCount"].is_number());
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
    assert_eq!(ctx.topic_names(1, None).unwrap(), vec!["Riksbanken"]);

    let page = ctx.topic("riksbanken", None).unwrap().unwrap();
    assert_eq!(page.name, "Riksbanken");
    assert_eq!(page.claims.len(), 2);
    assert_eq!(page.sources.len(), 2);
    let mut related: Vec<(&str, u32)> = page.related.iter().map(|r| (r.name.as_str(), r.shared)).collect();
    related.sort();
    assert_eq!(related, vec![("Fed", 1), ("Sverige", 1)]);
    for claim in &page.claims {
        assert!(claim.source.path.is_some());
    }
    assert!(ctx.topic("Nobody", None).unwrap().is_none());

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

    let hits = ctx.search("policy rate", 10, false, None).unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].text, "The policy rate was left unchanged.");
    assert_eq!(hits[0].quote, "Styrräntan lämnades oförändrad");
    assert_eq!(hits[0].start, 0);
    assert_eq!(hits[0].topics, vec!["Riksbanken"]);
    assert_eq!(hits[0].source.path.as_deref(), Some(path.as_str()));
    assert_eq!(ctx.search("oförändr", 10, false, None).unwrap().len(), 1);

    assert!(ctx.search("", 10, false, None).unwrap().is_empty());
    assert!(ctx.search("   ", 10, false, None).unwrap().is_empty());
    assert!(ctx.search("zebra", 10, false, None).unwrap().is_empty());
}

// ---- Search by meaning (the plumbing; the model is stood in for) ----

#[cfg(not(target_os = "ios"))]
#[test]
fn search_by_meaning_returns_claims_as_the_search_by_words_does() {
    use super::meaning::tests::Fixture;
    let env = Env::new();
    let tea = env.write("Inbox/tea.md", "Green tea is best served warm, the guide says.\nIt keeps for a year.\n");
    let money = env.write("Inbox/money.md", "The quarterly revenue forecast was raised in May.\n");
    env.digest(
        &tea,
        &[("Tea", "concept")],
        &[
            ("Green tea should be served warm.", "green tea is best served warm", &["Tea"]),
            ("Tea keeps for a year.", "it keeps for a year", &["Tea"]),
        ],
    );
    env.digest(&money, &[("Revenue", "concept")], &[("The revenue forecast was raised.", "the quarterly revenue forecast was raised", &["Revenue"])]);
    let ctx = env.ctx();
    let meaning = Fixture::installed();

    // Nothing has a vector yet: nothing is found, and that is not an error.
    assert!(ctx.search_meaning(&meaning.state, "warm green tea", 10, None).unwrap().is_empty());

    assert_eq!(ctx.claim_texts().unwrap().len(), 3);
    assert_eq!(meaning.prepare(&ctx.claim_texts().unwrap()).prepared, 3);

    let hits = ctx.search_meaning(&meaning.state, "serve green tea warm", 10, None).unwrap();
    assert_eq!(hits.len(), 1, "{hits:?}");
    assert_eq!(hits[0].text, "Green tea should be served warm.");
    assert_eq!(hits[0].quote, "Green tea is best served warm");
    assert_eq!(hits[0].start, 0);
    assert_eq!(hits[0].page, None);
    assert_eq!(hits[0].topics, vec!["Tea"]);
    assert_eq!(hits[0].source.path.as_deref(), Some(tea.as_str()));

    assert_eq!(ctx.search_meaning(&meaning.state, "tea", 1, None).unwrap().len(), 1);
    assert!(ctx.search_meaning(&meaning.state, "", 10, None).unwrap().is_empty());
    assert!(ctx.search_meaning(&meaning.state, "zebra crossing", 10, None).unwrap().is_empty());

    // The source is read again: its claims are new rows, and still found.
    env.digest(&tea, &[("Tea", "concept")], &[("Green tea should be served warm.", "green tea is best served warm", &["Tea"])]);
    assert_eq!(ctx.search_meaning(&meaning.state, "serve green tea warm", 10, None).unwrap().len(), 1);

    // Without the model: nothing, and the model is not asked.
    let none = Fixture::with(super::meaning::tests::no_model());
    assert!(ctx.search_meaning(&none.state, "serve green tea warm", 10, None).unwrap().is_empty());
    assert_eq!(none.embedder.runs(), 0);
}

#[cfg(not(target_os = "ios"))]
#[test]
fn search_by_meaning_keeps_a_locked_project_from_another_connection() {
    use super::meaning::tests::Fixture;
    let env = Env::new();
    let open = env.write("Notes/open.md", "The harbour opens to traffic in March, the council said.\n");
    let locked = env.write("Projects/secret/plan.md", "The harbour budget is nine million, the plan says.\n");
    env.digest(&open, &[("Harbour", "place")], &[("The harbour opens in March.", "the harbour opens to traffic in March", &["Harbour"])]);
    env.digest(&locked, &[("Harbour", "place")], &[("The harbour budget is nine million.", "the harbour budget is nine million", &["Harbour"])]);
    env.write("Projects/secret/.notesage/project.json", LOCKED_TO_LOCAL);
    let ctx = env.ctx();
    let meaning = Fixture::installed();
    // What a locked project says is prepared like the rest: that happens on
    // this Mac. It is who is given the result that the lock is about.
    assert_eq!(meaning.prepare(&ctx.claim_texts().unwrap()).prepared, 2);

    let texts = |audience: Option<&Audience>| -> Vec<String> {
        let mut texts: Vec<String> = ctx
            .search_meaning(&meaning.state, "the harbour", 10, audience)
            .unwrap()
            .into_iter()
            .map(|hit| hit.text)
            .collect();
        texts.sort();
        texts
    };
    assert_eq!(texts(None).len(), 2);
    assert_eq!(texts(Some(&audience_of(Some("local")))).len(), 2);
    assert_eq!(texts(Some(&audience_of(Some("cloud")))), vec!["The harbour opens in March."]);
    assert_eq!(texts(Some(&audience_of(None))), vec!["The harbour opens in March."]);

    // A question the locked claim answers word for word. On the screen that
    // claim is the result, and the other is too far behind it to be one...
    let asked = |audience: Option<&Audience>, limit: u32| -> Vec<String> {
        ctx.search_meaning(&meaning.state, "the harbour budget is nine million", limit, audience)
            .unwrap()
            .into_iter()
            .map(|hit| hit.text)
            .collect()
    };
    assert_eq!(asked(None, 10), vec!["The harbour budget is nine million."]);
    assert_eq!(asked(Some(&audience_of(Some("local"))), 10), vec!["The harbour budget is nine million."]);
    // ...but a claim that is withheld decides nothing about the ones that
    // are not: not which are near enough to the best, and not how many fit.
    assert_eq!(asked(Some(&audience_of(Some("cloud"))), 10), vec!["The harbour opens in March."]);
    assert_eq!(asked(Some(&audience_of(Some("cloud"))), 1), vec!["The harbour opens in March."]);
    assert_eq!(asked(Some(&audience_of(None)), 1), vec!["The harbour opens in March."]);
}

#[cfg(not(target_os = "ios"))]
#[test]
fn forgetting_a_document_deletes_what_search_by_meaning_kept_of_it() {
    use super::meaning::{forgetting, tests::Fixture};
    let env = Env::new();
    let diary = env.write("Diary/monday.md", "I slept badly and the tea was cold, the diary says.
");
    let notes = env.write("Notes/tea.md", "Green tea is best served warm, the guide says.
");
    let saved = env.digest(&diary, &[("Sleep", "concept")], &[("The diarist slept badly.", "I slept badly", &["Sleep"])]);
    env.digest(&notes, &[("Tea", "concept")], &[("Green tea should be served warm.", "green tea is best served warm", &["Tea"])]);
    let ctx = env.ctx();
    let meaning = Fixture::installed();
    assert_eq!(meaning.prepare(&ctx.claim_texts().unwrap()).prepared, 2);
    let diary_claim = vec!["The diarist slept badly.".to_string()];
    assert_eq!(meaning.state.count_prepared(&diary_claim).unwrap(), (1, 1));

    forgetting(&meaning.state, &ctx, || ctx.forget_source(&saved.id)).unwrap();
    // Gone from the file, not only from this run's memory; the other stays.
    assert_eq!(meaning.restarted().count_prepared(&diary_claim).unwrap(), (0, 1));
    assert_eq!(meaning.restarted().count_prepared(&ctx.claim_texts().unwrap()).unwrap(), (1, 1));

    // A whole folder, and what the action returns is passed on as it is.
    let again = env.digest(&diary, &[("Sleep", "concept")], &[("The diarist slept badly.", "I slept badly", &["Sleep"])]);
    assert_eq!(again.id, saved.id);
    assert_eq!(meaning.prepare(&ctx.claim_texts().unwrap()).prepared, 2);
    let forgotten = forgetting(&meaning.state, &ctx, || ctx.forget_folder(&env.abs("Diary")));
    assert_eq!(forgotten.unwrap(), (1, None));
    assert_eq!(meaning.restarted().count_prepared(&diary_claim).unwrap(), (0, 1));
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
    assert_eq!(moved.topic_names(10, None).unwrap(), vec!["Other"]);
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

// ---- Merging, renaming ----

/// Two documents about the same bank under two names, and one about another.
fn env_with_two_names() -> (Env, String, String) {
    let env = Env::new();
    let a = env.write("Inbox/a.md", "The Riksbank held its policy rate at four percent this autumn.\n");
    let b = env.write("Inbox/b.md", "Riksbanken och Fed gick skilda vägar under året som gick.\n");
    env.digest(&a, &[("The Riksbank", "organization")], &[("Held.", "held its policy rate at four percent", &["The Riksbank"])]);
    env.digest(&b, &[("Riksbanken", "organization"), ("Fed", "organization")], &[("Diverged.", "gick skilda vägar under året", &["Riksbanken", "Fed"])]);
    (env, a, b)
}

fn topic_names_of(ctx: &Ctx<'_>) -> Vec<String> {
    let mut names = ctx.topic_names(50, None).unwrap();
    names.sort();
    names
}

fn alias_files(env: &Env) -> Vec<String> {
    let mut names: Vec<String> = match std::fs::read_dir(aliases::aliases_dir(env.lib.path())) {
        Ok(entries) => entries.map(|e| e.unwrap().file_name().to_string_lossy().to_string()).collect(),
        Err(_) => Vec::new(),
    };
    names.sort();
    names
}

#[test]
fn merging_a_topic_moves_what_is_filed_under_it_and_rewrites_no_record() {
    let (env, a, _b) = env_with_two_names();
    let ctx = env.ctx();
    assert_eq!(topic_names_of(&ctx), vec!["Fed", "Riksbanken", "The Riksbank"]);
    let records_before: Vec<(String, Vec<u8>)> = env
        .record_files()
        .into_iter()
        .map(|name| (name.clone(), std::fs::read(records_dir(env.lib.path()).join(&name)).unwrap()))
        .collect();

    // Asked for in any case or spacing; answered with the topic it is part of.
    assert_eq!(ctx.merge_topics("  the   riksbank ", "RIKSBANKEN").unwrap(), "Riksbanken");

    assert_eq!(topic_names_of(&ctx), vec!["Fed", "Riksbanken"]);
    let page = ctx.topic("Riksbanken", None).unwrap().unwrap();
    assert_eq!(page.claims.len(), 2);
    assert_eq!(page.sources.len(), 2);
    assert_eq!(page.merged, vec!["The Riksbank"]);
    // The old name still leads somewhere: to the topic it is part of.
    assert_eq!(ctx.topic("the riksbank", None).unwrap().unwrap().name, "Riksbanken");
    // The source's own digest shows the topic it is filed under now.
    let digest = ctx.for_source(&a).unwrap().unwrap();
    assert_eq!(digest.topics.iter().map(|t| t.name.as_str()).collect::<Vec<_>>(), vec!["Riksbanken"]);
    assert_eq!(digest.claims[0].topics, vec!["Riksbanken"]);
    let hits = ctx.search("policy rate", 10, false, None).unwrap();
    assert_eq!(hits[0].topics, vec!["Riksbanken"]);

    // The merge is one small file, named after the merged name. No record changed.
    assert_eq!(alias_files(&env), vec![format!("{}.json", aliases::alias_id("the riksbank"))]);
    let alias = aliases::read_alias(&aliases::alias_path(env.lib.path(), "the riksbank"), &RealFs).unwrap();
    assert_eq!((alias.name.as_str(), alias.into.as_str()), ("The Riksbank", "Riksbanken"));
    for (name, bytes) in &records_before {
        assert_eq!(&std::fs::read(records_dir(env.lib.path()).join(name)).unwrap(), bytes, "{name}");
    }

    // A document read afterwards that uses the old name is filed under the topic.
    let c = env.write("Inbox/c.md", "THE RIKSBANK publicerade en ny prognos i veckan som gick.\n");
    env.digest(&c, &[("THE RIKSBANK", "organization")], &[("Forecast.", "publicerade en ny prognos", &["the riksbank"])]);
    assert_eq!(topic_names_of(&ctx), vec!["Fed", "Riksbanken"]);
    assert_eq!(ctx.topic("Riksbanken", None).unwrap().unwrap().claims.len(), 3);

    // A database rebuilt from the library alone (another Mac) says the same.
    let rebuilt = KnowledgeState::at(env._home.path().join("other.db"));
    let rebuilt_ctx = Ctx { state: &rebuilt, roots: vec![env.root()], index: IndexLookup { dbs: Vec::new() } };
    assert_eq!(topic_names_of(&rebuilt_ctx), vec!["Fed", "Riksbanken"]);
    let page = rebuilt_ctx.topic("The Riksbank", None).unwrap().unwrap();
    assert_eq!((page.name.as_str(), page.claims.len(), page.merged.len()), ("Riksbanken", 3, 1));
}

#[test]
fn a_merge_is_undone_by_taking_its_file_away() {
    let (env, _a, _b) = env_with_two_names();
    let ctx = env.ctx();
    ctx.merge_topics("The Riksbank", "Riksbanken").unwrap();
    assert_eq!(ctx.overview().unwrap().topics, 2);

    assert!(ctx.unmerge_topic(" the  RIKSBANK").unwrap());
    assert!(alias_files(&env).is_empty());
    assert_eq!(topic_names_of(&ctx), vec!["Fed", "Riksbanken", "The Riksbank"]);
    let page = ctx.topic("The Riksbank", None).unwrap().unwrap();
    assert_eq!((page.name.as_str(), page.claims.len(), page.sources.len()), ("The Riksbank", 1, 1));
    let page = ctx.topic("Riksbanken", None).unwrap().unwrap();
    assert_eq!((page.claims.len(), page.sources.len()), (1, 1));
    assert!(page.merged.is_empty());

    // Nothing to undo a second time, and nothing for a name that never was merged.
    assert!(!ctx.unmerge_topic("The Riksbank").unwrap());
    assert!(!ctx.unmerge_topic("Fed").unwrap());
    assert!(!ctx.unmerge_topic("   ").unwrap());

    // A merge that another device undid (its file is gone when this Mac next
    // looks) is undone here too.
    ctx.merge_topics("The Riksbank", "Riksbanken").unwrap();
    std::fs::remove_file(aliases::alias_path(env.lib.path(), "the riksbank")).unwrap();
    let (overview, changed) = env.sync();
    assert!(changed);
    assert_eq!(overview.topics, 3);
    // And nothing more to do on the next look.
    assert!(!env.sync().1);
}

#[test]
fn merges_chain_and_can_be_turned_around() {
    let (env, _a, _b) = env_with_two_names();
    let ctx = env.ctx();
    // The Riksbank → Riksbanken, then Riksbanken → Fed (a mistake, but allowed).
    ctx.merge_topics("The Riksbank", "Riksbanken").unwrap();
    assert_eq!(ctx.merge_topics("Riksbanken", "Fed").unwrap(), "Fed");
    assert_eq!(topic_names_of(&ctx), vec!["Fed"]);
    let page = ctx.topic("the riksbank", None).unwrap().unwrap();
    assert_eq!((page.name.as_str(), page.claims.len()), ("Fed", 2));
    assert_eq!(page.merged, vec!["Riksbanken", "The Riksbank"]);

    // Merging something into a name that was merged away files it under the
    // topic that name is part of, without lengthening the chain.
    let c = env.write("Inbox/c.md", "Sveriges centralbank grundades redan år 1668 i Stockholm.\n");
    env.digest(&c, &[("Sveriges centralbank", "organization")], &[("Old.", "grundades redan år 1668", &["Sveriges centralbank"])]);
    assert_eq!(ctx.merge_topics("Sveriges centralbank", "The Riksbank").unwrap(), "Fed");
    let alias = aliases::read_alias(&aliases::alias_path(env.lib.path(), "sveriges centralbank"), &RealFs).unwrap();
    assert_eq!(alias.into, "Fed");

    // Turned around: Fed into Riksbanken. Riksbanken is a topic again and Fed
    // is part of it; the names that led to Fed now lead to Riksbanken.
    assert_eq!(ctx.merge_topics("Fed", "Riksbanken").unwrap(), "Riksbanken");
    assert_eq!(topic_names_of(&ctx), vec!["Riksbanken"]);
    let page = ctx.topic("Fed", None).unwrap().unwrap();
    assert_eq!((page.name.as_str(), page.claims.len(), page.sources.len()), ("Riksbanken", 3, 3));
    assert_eq!(page.merged, vec!["Fed", "Sveriges centralbank", "The Riksbank"]);
    assert_eq!(alias_files(&env).len(), 3);
}

#[test]
fn two_devices_merging_each_name_into_the_other_still_end_up_with_one_topic() {
    let (env, _a, _b) = env_with_two_names();
    let ctx = env.ctx();
    let alias = |name: &str, into: &str| aliases::AliasRecord {
        version: aliases::ALIAS_VERSION,
        name: name.to_string(),
        into: into.to_string(),
        merged_at: "2026-12-19T10:00:00Z".to_string(),
    };
    // iCloud delivers both files.
    aliases::write_alias(env.lib.path(), &alias("The Riksbank", "Riksbanken")).unwrap();
    aliases::write_alias(env.lib.path(), &alias("Riksbanken", "The Riksbank")).unwrap();
    assert!(env.sync().1);

    // The name whose key sorts first is the one both resolve to.
    assert_eq!(topic_names_of(&ctx), vec!["Fed", "Riksbanken"]);
    for name in ["Riksbanken", "The Riksbank"] {
        let page = ctx.topic(name, None).unwrap().unwrap();
        assert_eq!((page.name.as_str(), page.claims.len()), ("Riksbanken", 2), "{name}");
        assert_eq!(page.merged, vec!["The Riksbank"]);
    }
    assert!(!env.sync().1);

    // The user can still settle it either way.
    assert_eq!(ctx.merge_topics("Riksbanken", "The Riksbank").unwrap(), "The Riksbank");
    assert_eq!(topic_names_of(&ctx), vec!["Fed", "The Riksbank"]);
    assert_eq!(alias_files(&env).len(), 1);
}

#[test]
fn a_merge_that_makes_no_sense_is_refused_and_changes_nothing() {
    let (env, _a, _b) = env_with_two_names();
    let ctx = env.ctx();
    assert!(ctx.merge_topics("Riksbanken", " riksbanken ").is_err());
    assert!(ctx.merge_topics("", "Riksbanken").is_err());
    assert!(ctx.merge_topics("Riksbanken", "  ").is_err());
    assert!(ctx.merge_topics("Riksbanken", &"x".repeat(MAX_TOPIC_NAME_CHARS + 1)).is_err());
    // Only a topic can be merged away.
    assert_eq!(ctx.merge_topics("Nobody", "Riksbanken"), Err(ERR_NO_TOPIC.to_string()));
    assert!(alias_files(&env).is_empty());
    assert_eq!(ctx.overview().unwrap().topics, 3);

    // A file in the aliases folder that is not an alias is no merge.
    let dir = aliases::aliases_dir(env.lib.path());
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join(format!("{}.json", aliases::alias_id("fed"))), "{ not json").unwrap();
    std::fs::write(
        dir.join(format!("{}.json", aliases::alias_id("riksbanken"))),
        r#"{"version":99,"name":"Riksbanken","into":"Fed"}"#,
    )
    .unwrap();
    assert!(!env.sync().1);
    assert_eq!(ctx.overview().unwrap().topics, 3);
}

#[test]
fn renaming_a_topic() {
    let env = Env::new();
    let a = env.write("Inbox/a.md", "openai released a new model during the spring of this year.\n");
    let b = env.write("Inbox/b.md", "Anthropic published a long paper on interpretability methods.\n");
    env.digest(&a, &[("openai", "organization")], &[("Released.", "released a new model", &["openai"])]);
    env.digest(&b, &[("Anthropic", "organization")], &[("Published.", "published a long paper", &["Anthropic"])]);
    let ctx = env.ctx();

    // Only the spelling: the same topic, shown the way the user wrote it.
    assert_eq!(ctx.rename_topic("openai", "OpenAI").unwrap(), "OpenAI");
    assert_eq!(topic_names_of(&ctx), vec!["Anthropic", "OpenAI"]);
    let page = ctx.topic("OPENAI", None).unwrap().unwrap();
    assert_eq!((page.name.as_str(), page.claims.len()), ("OpenAI", 1));
    assert!(page.merged.is_empty());
    assert_eq!(ctx.for_source(&a).unwrap().unwrap().claims[0].topics, vec!["OpenAI"]);
    // Again, to yet another spelling; and to the one it has, which is nothing.
    assert_eq!(ctx.rename_topic("OpenAI", "  OPENAI ").unwrap(), "OPENAI");
    assert_eq!(ctx.rename_topic("openai", "OPENAI").unwrap(), "OPENAI");
    assert_eq!(topic_names_of(&ctx), vec!["Anthropic", "OPENAI"]);
    assert_eq!(alias_files(&env).len(), 1);

    // The spelling survives a rebuild from the library.
    let rebuilt = KnowledgeState::at(env._home.path().join("other.db"));
    let rebuilt_ctx = Ctx { state: &rebuilt, roots: vec![env.root()], index: IndexLookup { dbs: Vec::new() } };
    assert_eq!(topic_names_of(&rebuilt_ctx), vec!["Anthropic", "OPENAI"]);

    // A new name: the topic is that name now, and the old one leads to it.
    assert_eq!(ctx.rename_topic("Anthropic", "Anthropic PBC").unwrap(), "Anthropic PBC");
    assert_eq!(topic_names_of(&ctx), vec!["Anthropic PBC", "OPENAI"]);
    let page = ctx.topic("anthropic", None).unwrap().unwrap();
    assert_eq!((page.name.as_str(), page.claims.len()), ("Anthropic PBC", 1));
    assert_eq!(page.merged, vec!["Anthropic"]);

    // A name that is another topic, or leads to one, is a merge: the user is asked.
    assert_eq!(ctx.rename_topic("OPENAI", "Anthropic PBC"), Err(ERR_TOPIC_EXISTS.to_string()));
    assert_eq!(ctx.rename_topic("OPENAI", "anthropic"), Err(ERR_TOPIC_EXISTS.to_string()));
    // Back to a name it had: also a merge (which turns the earlier one around).
    assert_eq!(ctx.rename_topic("Anthropic PBC", "Anthropic"), Err(ERR_TOPIC_EXISTS.to_string()));
    assert_eq!(ctx.merge_topics("Anthropic PBC", "Anthropic").unwrap(), "Anthropic");
    assert_eq!(topic_names_of(&ctx), vec!["Anthropic", "OPENAI"]);

    assert_eq!(ctx.rename_topic("Nobody", "Somebody"), Err(ERR_NO_TOPIC.to_string()));
    assert!(ctx.rename_topic("OPENAI", "  ").is_err());
}

// ---- Contradiction checks ----

#[test]
fn a_contradiction_check_is_stored_by_what_its_claims_are() {
    let env = Env::new();
    let a = env.write("Inbox/a.md", "Riksbanken höjde räntan till fyra procent under hösten.\n");
    let b = env.write("Inbox/b.md", "Riksbanken lämnade räntan oförändrad hela hösten, på tre procent.\n");
    env.digest(&a, &[("Riksbanken", "organization")], &[("The rate was raised to four percent.", "höjde räntan till fyra procent", &["Riksbanken"])]);
    env.digest(&b, &[("Riksbanken", "organization")], &[
        ("The rate was left unchanged.", "lämnade räntan oförändrad", &["Riksbanken"]),
        ("The rate was three percent.", "på tre procent", &["Riksbanken"]),
    ]);
    let ctx = env.ctx();
    let page = ctx.topic("Riksbanken", None).unwrap().unwrap();
    assert!(page.check.is_none());
    assert_eq!(page.fingerprint.len(), 64);
    let raised = page.claims.iter().position(|c| c.text.contains("raised")).unwrap() as u32;
    let unchanged = page.claims.iter().position(|c| c.text.contains("unchanged")).unwrap() as u32;

    // A check made on other claims than the topic has is refused.
    let input = |pairs: Vec<(u32, u32, &str)>| CheckInput {
        model: "anthropic / claude-test".to_string(),
        pairs: pairs.into_iter().map(|(a, b, why)| CheckPairInput { a, b, why: why.to_string() }).collect(),
    };
    assert_eq!(
        ctx.save_topic_check("Riksbanken", "not-the-fingerprint", input(vec![(raised, unchanged, "x")])),
        Err(ERR_CHANGED.to_string())
    );
    assert_eq!(ctx.save_topic_check("Nobody", &page.fingerprint, input(vec![])), Err(ERR_NO_TOPIC.to_string()));

    // The pair, the same pair the other way round, a claim against itself
    // and a claim that does not exist: one pair is kept.
    let long_why = "y".repeat(checks::MAX_WHY_CHARS + 50);
    let kept = ctx
        .save_topic_check(
            "riksbanken",
            &page.fingerprint,
            input(vec![(raised, unchanged, &long_why), (unchanged, raised, "again"), (raised, raised, "self"), (raised, 99, "gone")]),
        )
        .unwrap();
    assert_eq!(kept, 1);

    let page = ctx.topic("Riksbanken", None).unwrap().unwrap();
    let check = page.check.clone().unwrap();
    assert!(!check.outdated);
    assert_eq!(check.claims, 3);
    assert_eq!(check.model, "anthropic / claude-test");
    assert_eq!(check.contradictions.len(), 1);
    assert_eq!(check.contradictions[0].a, page.claims[raised as usize]);
    assert_eq!(check.contradictions[0].b, page.claims[unchanged as usize]);
    assert_eq!(check.contradictions[0].why.chars().count(), checks::MAX_WHY_CHARS);
    // On the wire.
    let json = serde_json::to_value(&page).unwrap();
    assert!(json["check"]["checkedAt"].is_string());
    assert_eq!(json["check"]["contradictions"][0]["a"]["source"]["id"], page.claims[raised as usize].source.id);
    assert!(json["fingerprint"].is_string() && json["merged"].is_array());
    // In the library, beside the records.
    let file = checks::check_path(env.lib.path(), "riksbanken");
    assert!(file.starts_with(env.lib.path().join(".notesage/knowledge/checks")));
    assert!(std::fs::read_to_string(&file).unwrap().contains("\"checkedAt\""));

    // A third document adds a claim: the check is out of date, its pair still stands.
    let c = env.write("Inbox/c.md", "Riksbanken väntas sänka räntan under nästa år enligt prognosen.\n");
    env.digest(&c, &[("Riksbanken", "organization")], &[("A cut is expected.", "väntas sänka räntan under nästa år", &["Riksbanken"])]);
    let page = ctx.topic("Riksbanken", None).unwrap().unwrap();
    let check = page.check.clone().unwrap();
    assert!(check.outdated);
    assert_eq!(check.claims, 3);
    assert_eq!(check.contradictions.len(), 1);
    assert!(check.contradictions[0].a.text.contains("raised"));

    // The check can be cleared by hand.
    assert!(ctx.clear_topic_check("RIKSBANKEN").unwrap());
    assert!(!file.exists());
    assert!(ctx.topic("Riksbanken", None).unwrap().unwrap().check.is_none());
    assert!(!ctx.clear_topic_check("Riksbanken").unwrap());
}

/// Two documents that disagree about one topic, with the check that found
/// it stored. Returns the ids of the two sources.
fn env_with_a_stored_disagreement() -> (Env, String, String) {
    let env = Env::new();
    let a = env.write("Inbox/a.md", "Riksbanken höjde räntan till fyra procent under hösten.\n");
    let b = env.write("Inbox/b.md", "Riksbanken lämnade räntan oförändrad hela hösten, på tre procent.\n");
    let saved_a = env.digest(&a, &[("Riksbanken", "organization"), ("Hösten", "concept")], &[
        ("The rate was raised to four percent.", "höjde räntan till fyra procent", &["Riksbanken"]),
    ]);
    let saved_b = env.digest(&b, &[("Riksbanken", "organization")], &[
        ("The rate was left unchanged.", "lämnade räntan oförändrad", &["Riksbanken"]),
    ]);
    let page = env.ctx().topic("Riksbanken", None).unwrap().unwrap();
    let pairs = vec![CheckPairInput { a: 0, b: 1, why: "One says raised, the other unchanged.".to_string() }];
    env.ctx()
        .save_topic_check("Riksbanken", &page.fingerprint, CheckInput { model: "anthropic / claude-test".to_string(), pairs })
        .unwrap();
    (env, saved_a.id, saved_b.id)
}

#[test]
fn forgetting_a_document_deletes_the_stored_checks_that_quote_it() {
    let (env, id_a, _) = env_with_a_stored_disagreement();
    let ctx = env.ctx();
    let file = checks::check_path(env.lib.path(), "riksbanken");
    // The check holds the text of the claims it found to disagree.
    let stored = std::fs::read_to_string(&file).unwrap();
    assert!(stored.contains("The rate was raised to four percent.") && stored.contains("One says raised"), "{stored}");
    // A topic only document A speaks of has a check too, with nothing found.
    let only_a = ctx.topic("Hösten", None).unwrap().unwrap();
    ctx.save_topic_check("Hösten", &only_a.fingerprint, CheckInput::default()).unwrap();
    let orphan = checks::check_path(env.lib.path(), "hösten");
    assert!(orphan.exists());
    // And so does a topic A has nothing to do with.
    let c = env.write("Inbox/c.md", "Hamnen öppnar för trafik i mars, enligt kommunen.\n");
    env.digest(&c, &[("Hamnen", "place")], &[("The harbour opens in March.", "öppnar för trafik i mars", &["Hamnen"])]);
    let harbour = ctx.topic("Hamnen", None).unwrap().unwrap();
    ctx.save_topic_check("Hamnen", &harbour.fingerprint, CheckInput::default()).unwrap();
    let unrelated = checks::check_path(env.lib.path(), "hamnen");

    ctx.forget_source(&id_a).unwrap();

    // Nothing of the forgotten document is left in the library's hidden
    // folder: not the check that quoted it, and not the check of the topic
    // that went with it (which nothing would ever show or replace again).
    assert!(!file.exists(), "the check that quotes the forgotten document is still there");
    assert!(!orphan.exists(), "the check of a topic that no longer exists is still there");
    assert!(unrelated.exists());
    assert!(ctx.topic("Riksbanken", None).unwrap().unwrap().check.is_none());
    assert!(ctx.health().unwrap().disagreements.is_empty());
}

#[test]
fn forgetting_a_folder_deletes_the_stored_checks_under_every_root() {
    let (env, _, _) = env_with_a_stored_disagreement();
    // A copy of the check under a second library root (an older library).
    let second = tempfile::tempdir().unwrap();
    let file = checks::check_path(env.lib.path(), "riksbanken");
    let copy = checks::check_path(second.path(), "riksbanken");
    std::fs::create_dir_all(copy.parent().unwrap()).unwrap();
    std::fs::copy(&file, &copy).unwrap();
    let ctx = Ctx {
        state: &env.state,
        roots: vec![env.root(), second.path().to_path_buf()],
        index: IndexLookup { dbs: vec![env.index_db.clone()] },
    };

    assert_eq!(ctx.forget_folder(&env.abs("Inbox")).unwrap(), (2, None));
    assert!(!file.exists() && !copy.exists());
}

#[test]
fn a_document_read_again_takes_the_checks_that_quote_its_earlier_version_along() {
    let (env, id_a, _) = env_with_a_stored_disagreement();
    env.redate(&id_a, "2026-01-01T00:00:00Z");
    let file = checks::check_path(env.lib.path(), "riksbanken");
    assert!(file.exists());

    // The document is edited and read again: its earlier record goes, and
    // what the check quoted of that version goes with it.
    let a = env.write("Inbox/a.md", "Riksbanken sänkte räntan till två procent under våren, skriver de nu.\n");
    env.digest(&a, &[("Riksbanken", "organization")], &[("The rate was cut to two percent.", "sänkte räntan till två procent", &["Riksbanken"])]);
    assert!(!record_path(env.lib.path(), &id_a).exists());
    assert!(!file.exists());
}

#[test]
fn a_merged_topics_check_goes_with_the_merge() {
    let (env, _a, _b) = env_with_two_names();
    let ctx = env.ctx();
    for name in ["The Riksbank", "Riksbanken"] {
        let page = ctx.topic(name, None).unwrap().unwrap();
        ctx.save_topic_check(name, &page.fingerprint, CheckInput::default()).unwrap();
    }
    ctx.merge_topics("The Riksbank", "Riksbanken").unwrap();
    // What was found about the merged name on its own is gone; the topic it
    // joined was checked before it had these claims.
    assert!(!checks::check_path(env.lib.path(), "the riksbank").exists());
    let check = ctx.topic("Riksbanken", None).unwrap().unwrap().check.unwrap();
    assert!(check.outdated);
    assert_eq!(check.claims, 1);
}

// ---- Health ----

#[test]
fn the_health_report_lists_what_needs_looking_at() {
    let env = Env::new();
    let fine = env.write("Inbox/fine.md", "Riksbanken höll räntan stilla i Sverige under hösten.\n");
    let gone = env.write("Inbox/gone.md", "The Riksbanken press release was short and to the point.\n");
    let edited = env.write("Inbox/edited.md", "Fed höjde räntan med en kvarts procentenhet i mars.\n");
    let empty = env.write("Inbox/empty.md", "En text som modellen inte hittade något påstående i alls.\n");
    let short = env.write("Inbox/short.md", "# Short\n\nToo short.\n");
    env.digest(&fine, &[("Riksbanken", "organization")], &[("Held.", "höll räntan stilla", &["Riksbanken"])]);
    env.digest(&gone, &[("The Riksbanken", "organization")], &[("Short.", "was short and to the point", &["The Riksbanken"])]);
    env.digest(&edited, &[("Fed", "organization")], &[("Raised.", "höjde räntan med en kvarts procentenhet", &["Fed"])]);
    env.digest(&empty, &[("Ingenting", "concept")], &[("Made up.", "a quote that is not in the text", &["Ingenting"])]);
    let ctx = env.ctx();
    let short_id = ctx.source_text(&short, None, None).unwrap().id;
    ctx.mark_skipped(&short, &short_id, "too-short").unwrap();

    // Everything in place: nothing to report but the look-alike names and
    // the document that was set aside.
    let report = ctx.health().unwrap();
    assert_eq!(report.counts.sources, 4);
    assert_eq!((report.counts.missing, report.counts.stale), (0, 0));
    assert_eq!(report.counts.without_claims, 1);
    assert_eq!(report.without_claims[0].source.title, "empty");
    assert_eq!(report.without_claims[0].claims, 0);
    assert_eq!(report.counts.skipped, 1);
    assert_eq!(
        report.skipped,
        vec![SkippedSource {
            id: short_id.clone(),
            title: "Short".to_string(),
            reason: "too-short".to_string(),
            skipped_at: report.skipped[0].skipped_at.clone(),
            path: Some(short.clone()),
        }]
    );
    assert!(!report.skipped[0].skipped_at.is_empty());
    assert_eq!(report.duplicates.len(), 1);
    let pair = &report.duplicates[0];
    let mut names = vec![pair.keep.as_str(), pair.merge.as_str()];
    names.sort();
    assert_eq!((names, pair.reason.as_str()), (vec!["Riksbanken", "The Riksbanken"], "spelling"));
    assert!(report.merges.is_empty() && report.disagreements.is_empty());

    // A document is deleted, one is edited, the set-aside one is removed.
    std::fs::remove_file(&gone).unwrap();
    std::fs::write(&edited, "Fed sänkte räntan i stället, visade det sig senare.\n").unwrap();
    std::fs::remove_file(&short).unwrap();
    // The suggested merge is made, and a check finds nothing but is then outdated.
    ctx.merge_topics("The Riksbanken", "Riksbanken").unwrap();
    let page = ctx.topic("Fed", None).unwrap().unwrap();
    ctx.save_topic_check("Fed", &page.fingerprint, CheckInput::default()).unwrap();
    let page = ctx.topic("Riksbanken", None).unwrap().unwrap();
    ctx.save_topic_check(
        "Riksbanken",
        &page.fingerprint,
        CheckInput { model: String::new(), pairs: vec![CheckPairInput { a: 0, b: 1, why: "One says short.".to_string() }] },
    )
    .unwrap();

    let report = ctx.health().unwrap();
    assert_eq!((report.counts.missing, report.counts.stale, report.counts.without_claims), (1, 1, 1));
    assert_eq!(report.missing[0].source.title, "gone");
    assert!(report.missing[0].source.missing && report.missing[0].source.path.is_none());
    assert_eq!(report.missing[0].claims, 1);
    assert_eq!(report.stale[0].source.title, "edited");
    assert_eq!(report.stale[0].source.path.as_deref(), Some(edited.as_str()));
    assert_eq!(report.skipped[0].path, None);
    assert!(report.duplicates.is_empty());
    assert_eq!(report.merges, vec![MergedName { name: "The Riksbanken".to_string(), into: "Riksbanken".to_string() }]);
    // A check that found nothing and is current is not worth a row.
    assert_eq!(
        report.disagreements,
        vec![TopicDisagreement {
            topic: "Riksbanken".to_string(),
            count: 1,
            checked_at: report.disagreements[0].checked_at.clone(),
            outdated: false,
        }]
    );
    assert_eq!(
        (report.counts.unreadable, report.counts.newer, report.counts.not_downloaded, report.counts.rejected),
        (0, 0, 0, 0)
    );

    // On the wire.
    let json = serde_json::to_value(&report).unwrap();
    assert_eq!(json["counts"]["withoutClaims"], 1);
    assert_eq!(json["counts"]["notDownloaded"], 0);
    assert!(json["withoutClaims"].is_array());
    assert_eq!(json["skipped"][0]["skippedAt"], report.skipped[0].skipped_at);
    assert_eq!(json["disagreements"][0]["checkedAt"], report.disagreements[0].checked_at);
    assert_eq!(json["merges"][0]["into"], "Riksbanken");

    // A record this build cannot use is counted, not hidden.
    let other = super::records::tests::id_of(9);
    std::fs::write(record_path(env.lib.path(), &other), r#"{"version": 99, "id": "x"}"#).unwrap();
    env.sync();
    assert_eq!(ctx.health().unwrap().counts.newer, 1);
}

#[test]
fn search_can_match_any_word_of_a_question() {
    let env = Env::new();
    let a = env.write("Inbox/a.md", "Riksbanken höll räntan stilla i Sverige under hösten.\n");
    let b = env.write("Inbox/b.md", "Fed raised the policy rate by a quarter point in March.\n");
    env.digest(&a, &[("Riksbanken", "organization")], &[("Riksbanken held the rate.", "höll räntan stilla", &["Riksbanken"])]);
    env.digest(&b, &[("Fed", "organization")], &[("Fed raised the rate in March.", "raised the policy rate by a quarter point", &["Fed"])]);
    let ctx = env.ctx();

    let question = "What did the Fed do with the policy rate in March?";
    // Every word: nothing has them all.
    assert!(ctx.search(question, 10, false, None).unwrap().is_empty());
    // Any word: both claims mention the rate; the one with more of the words is first.
    let hits = ctx.search(question, 10, true, None).unwrap();
    assert_eq!(hits.len(), 2);
    assert!(hits[0].text.starts_with("Fed raised"));
    // Punctuation and FTS syntax in a question are just separators.
    assert_eq!(ctx.search("\"rate\" OR (NEAR -fed*", 10, true, None).unwrap().len(), 2);
    assert!(ctx.search("? ! -", 10, true, None).unwrap().is_empty());
    assert!(ctx.search("a I", 10, true, None).unwrap().is_empty(), "one-letter words say nothing");
}

// ---- More sources: PDFs, transcripts, the rest of the library ----

fn folder(path: &str) -> ScopeFolder {
    ScopeFolder { path: path.to_string(), ..ScopeFolder::default() }
}

fn paths_of(candidates: &[Candidate], env: &Env) -> Vec<String> {
    let root = format!("{}/", env.lib.path().to_string_lossy());
    let mut paths: Vec<String> = candidates.iter().map(|c| c.path.replacen(&root, "", 1)).collect();
    paths.sort();
    paths
}

#[test]
fn a_pdf_is_digested_from_the_text_the_app_window_read_from_it() {
    let env = Env::new();
    let pdf = env.write("Inbox/Annual Report.pdf", "%PDF-1.7 not really a pdf, and not text either");
    let ctx = env.ctx();

    // Offered like any document, by its bytes, with the file's name as its title.
    let offered = candidates_in(&ctx, &env.abs("Inbox"), 10).unwrap();
    assert_eq!(offered.len(), 1);
    assert_eq!((offered[0].kind.as_str(), offered[0].title.as_str()), ("pdf", "Annual Report"));
    assert_eq!(offered[0].id, hash_bytes(&std::fs::read(&pdf).unwrap()));
    // Not when PDFs are not to be read.
    let no_pdfs = ctx.candidates(&[folder(&env.abs("Inbox"))], &CandidateOptions::default(), 10).unwrap();
    assert!(no_pdfs.is_empty());

    // Its text is not read here: the answer says so, and gives none.
    let asked = ctx.source_text(&pdf, None, None).unwrap();
    assert!(asked.needs_text);
    assert_eq!((asked.kind.as_str(), asked.text.as_str(), asked.id.as_str()), ("pdf", "", offered[0].id.as_str()));

    // With the text the window read, it comes back as it will be verified against.
    let read_in_window = "Revenue grew by twelve percent in 2026.\r\n\r\n\r\n\r\nThe board proposes a dividend of 4 kronor per share.";
    let given = ctx.source_text(&pdf, Some(read_in_window), None).unwrap();
    assert!(!given.needs_text && !given.truncated);
    assert_eq!(given.text, "Revenue grew by twelve percent in 2026.\n\nThe board proposes a dividend of 4 kronor per share.");

    // A digest without the text it was made from is refused: there is
    // nothing to verify its quotes against.
    let input = || digest_input(
        "s",
        &[("Dividend", "concept")],
        &[
            ("Revenue grew 12%.", "Revenue grew by twelve percent", &["Revenue"]),
            ("A dividend is proposed.", "proposes a dividend of 4 kronor per share", &["Dividend"]),
            ("Made up.", "the company was sold to a competitor", &[]),
        ],
    );
    assert_eq!(ctx.save_digest(&pdf, &given.id, input(), None).err().as_deref(), Some(ERR_NO_TEXT));
    assert!(env.record_files().is_empty());

    let saved = ctx.save_digest(&pdf, &given.id, input(), Some(read_in_window)).unwrap();
    assert_eq!((saved.kept, saved.dropped), (2, 1));
    let record = read_record(&record_path(env.lib.path(), &saved.id)).unwrap();
    assert_eq!((record.kind.as_str(), record.title.as_str(), record.path.as_str()), ("pdf", "Annual Report", "Inbox/Annual Report.pdf"));
    assert_eq!(record.claims[1].start as usize, given.text.find("proposes a dividend").unwrap());
    assert!(candidates_in(&ctx, &env.abs("Inbox"), 10).unwrap().is_empty());

    // Found again by its content, though no index lists a PDF.
    let page = ctx.topic("Dividend", None).unwrap().unwrap();
    assert_eq!(page.claims[0].source.path.as_deref(), Some(pdf.as_str()));
    assert!(!page.claims[0].source.stale && !page.claims[0].source.missing);
    assert_eq!(ctx.for_source(&pdf).unwrap().unwrap().claims.len(), 2);
    // A changed PDF is stale, and a candidate again.
    std::fs::write(&pdf, "%PDF-1.7 a second edition").unwrap();
    assert!(ctx.topic("Dividend", None).unwrap().unwrap().claims[0].source.stale);
    assert_eq!(candidates_in(&ctx, &env.abs("Inbox"), 10).unwrap().len(), 1);
    // The id it was offered under is no longer its content.
    assert_eq!(ctx.save_digest(&pdf, &given.id, input(), Some(read_in_window)).err().as_deref(), Some(ERR_CHANGED));
}

#[test]
fn a_claim_from_a_pdf_says_which_page_its_quote_is_on() {
    let env = Env::new();
    let pdf = env.write("Inbox/Scan.pdf", "%PDF-1.7 pictures of pages");
    let ctx = env.ctx();
    let id = ctx.source_text(&pdf, None, None).unwrap().id;

    // Four pages as the app window hands them over: a form feed where each
    // page ends, page 3 with nothing on it (a blank side of a scan).
    let read_in_window = "  Revenue grew by twelve percent in 2026.\u{c}\n\nThe board proposes a dividend of 4 kronor per share.\u{c}\u{c}\n\nThe auditors had no remarks on the annual accounts.";
    let given = ctx.source_text(&pdf, Some(read_in_window), None).unwrap();
    // The page marks are not part of the text a model is shown.
    assert_eq!(
        given.text,
        "Revenue grew by twelve percent in 2026.\n\nThe board proposes a dividend of 4 kronor per share.\n\nThe auditors had no remarks on the annual accounts."
    );

    let input = digest_input(
        "s",
        &[("Annual report", "work")],
        &[
            ("Revenue grew 12%.", "Revenue grew by twelve percent", &["Annual report"]),
            ("A dividend is proposed.", "proposes a dividend of 4 kronor per share", &["Annual report"]),
            ("The audit was clean.", "auditors had no remarks", &["Annual report"]),
        ],
    );
    let saved = ctx.save_digest(&pdf, &id, input, Some(read_in_window)).unwrap();
    assert_eq!((saved.kept, saved.dropped), (3, 0));

    let record = read_record(&record_path(env.lib.path(), &saved.id)).unwrap();
    assert_eq!(record.claims.iter().map(|claim| claim.page).collect::<Vec<_>>(), vec![Some(1), Some(2), Some(4)]);
    // And the offsets are still into the text without the marks.
    assert_eq!(record.claims[2].start as usize, given.text.find("auditors had no remarks").unwrap());

    let page = ctx.topic("Annual report", None).unwrap().unwrap();
    let mut pages: Vec<Option<u32>> = page.claims.iter().map(|claim| claim.page).collect();
    pages.sort();
    assert_eq!(pages, vec![Some(1), Some(2), Some(4)]);

    // After the database is rebuilt from the records, too.
    let relaunched = KnowledgeState::at(env._home.path().join("rebuilt.db"));
    let rebuilt = Ctx { state: &relaunched, roots: vec![env.root()], index: IndexLookup { dbs: Vec::new() } };
    rebuilt.sync().unwrap();
    let again = rebuilt.topic("Annual report", None).unwrap().unwrap();
    assert_eq!(again.claims.iter().filter(|claim| claim.page == Some(4)).count(), 1);
}

#[test]
fn a_source_read_by_text_recognition_says_so_and_only_a_pdf_can() {
    let env = Env::new();
    let pdf = env.write("Inbox/Scan.pdf", "%PDF-1.7 pictures of pages");
    let note = env.write("Inbox/note.md", &format!("# Note\n\n{}Solar panels fell in price by half.", "Filler sentence. ".repeat(30)));
    let ctx = env.ctx();

    let recognised = "The policy rate was left unchanged at 2.25 percent.\u{c}\n\nInflation is expected to stay near the target.";
    let id = ctx.source_text(&pdf, None, None).unwrap().id;
    let input = digest_input("s", &[("Riksbanken", "organization")], &[("Rate unchanged.", "left unchanged at 2.25 percent", &["Riksbanken"])]);
    let saved = ctx.save_digest_as(&pdf, &id, input, Some(recognised), true).unwrap();
    let path = record_path(env.lib.path(), &saved.id);
    assert!(read_record(&path).unwrap().recognized);
    let page = ctx.topic("Riksbanken", None).unwrap().unwrap();
    assert!(page.claims[0].source.recognized);
    assert!(page.sources[0].recognized);

    // A note has text of its own whatever the caller says.
    let id = ctx.source_text(&note, None, None).unwrap().id;
    let input = digest_input("s", &[("Solar power", "concept")], &[("Cheaper.", "Solar panels fell in price by half", &["Solar power"])]);
    let saved = ctx.save_digest_as(&note, &id, input, None, true).unwrap();
    let note_record = record_path(env.lib.path(), &saved.id);
    assert!(!read_record(&note_record).unwrap().recognized);
    // Not written when it is not so: an older build reads the same file.
    assert!(!std::fs::read_to_string(&note_record).unwrap().contains("recognized"));
    assert!(!ctx.topic("Solar power", None).unwrap().unwrap().sources[0].recognized);

    // The flag survives the database being rebuilt from the records.
    let relaunched = KnowledgeState::at(env._home.path().join("rebuilt.db"));
    let rebuilt = Ctx { state: &relaunched, roots: vec![env.root()], index: IndexLookup { dbs: Vec::new() } };
    rebuilt.sync().unwrap();
    assert!(rebuilt.topic("Riksbanken", None).unwrap().unwrap().sources[0].recognized);
}

#[test]
fn a_claim_from_anything_but_a_pdf_has_no_page_and_an_older_record_is_read_as_before() {
    let env = Env::new();
    let note = env.write("Inbox/note.md", &format!("# Note\n\n{}\u{c}Solar panels fell in price by half.", "Filler sentence. ".repeat(30)));
    let ctx = env.ctx();
    let id = ctx.source_text(&note, None, None).unwrap().id;
    let input = digest_input("s", &[("Solar power", "concept")], &[("Cheaper.", "Solar panels fell in price by half", &["Solar power"])]);
    let saved = ctx.save_digest(&note, &id, input, None).unwrap();
    let path = record_path(env.lib.path(), &saved.id);
    let record = read_record(&path).unwrap();
    assert_eq!(record.claims[0].page, None);
    // Not written at all, so a build from before pages reads the same file.
    assert!(!std::fs::read_to_string(&path).unwrap().contains("\"page\""));
    assert_eq!(ctx.topic("Solar power", None).unwrap().unwrap().claims[0].page, None);

    // A record that says page 0 (hand-edited, or another build's mistake) has no page.
    let json = std::fs::read_to_string(&path).unwrap().replace("\"start\":", "\"page\": 0,\n      \"start\":");
    assert!(json.contains("\"page\": 0"));
    std::fs::write(&path, json).unwrap();
    let relaunched = KnowledgeState::at(env._home.path().join("rebuilt.db"));
    let rebuilt = Ctx { state: &relaunched, roots: vec![env.root()], index: IndexLookup { dbs: Vec::new() } };
    rebuilt.sync().unwrap();
    assert_eq!(rebuilt.topic("Solar power", None).unwrap().unwrap().claims[0].page, None);
}

#[test]
fn a_hash_that_had_to_be_computed_is_remembered_across_launches() {
    let env = Env::new();
    let pdf = env.write("Inbox/paper.pdf", "%PDF-1.7 the first content");
    let id = hash_bytes(&std::fs::read(&pdf).unwrap());
    assert_eq!(candidates_in(&env.ctx(), &env.abs("Inbox"), 10).unwrap()[0].id, id);

    // The file is swapped for other bytes of the same length, and its
    // modification time put back: only a remembered hash can still say `id`.
    let stat = RealFs.stat(Path::new(&pdf)).unwrap();
    std::fs::write(&pdf, "%PDF-1.7 other content xxx").unwrap();
    assert_eq!(std::fs::metadata(&pdf).unwrap().len() as i64, stat.size);
    let file = std::fs::File::options().write(true).open(&pdf).unwrap();
    file.set_modified(SystemTime::UNIX_EPOCH + Duration::from_nanos(stat.mtime_ns as u64)).unwrap();
    drop(file);
    assert_eq!(RealFs.stat(Path::new(&pdf)).unwrap().mtime_ns, stat.mtime_ns);

    // A new launch: new state over the same database.
    let relaunched = KnowledgeState::at(env._home.path().join("knowledge.db"));
    let ctx = Ctx { state: &relaunched, roots: vec![env.root()], index: IndexLookup { dbs: Vec::new() } };
    let again = candidates_in(&ctx, &env.abs("Inbox"), 10).unwrap();
    assert_eq!((again[0].id.as_str(), again[0].title.as_str()), (id.as_str(), "paper"));

    // A file that really changed (its stat moved) is hashed again.
    std::fs::write(&pdf, "%PDF-1.7 a longer third content").unwrap();
    let third = candidates_in(&ctx, &env.abs("Inbox"), 10).unwrap();
    assert_eq!(third[0].id, hash_bytes(b"%PDF-1.7 a longer third content"));
}

/// A library with an inbox, loose notes, a code folder and two recordings.
fn env_with_a_library() -> Env {
    let env = Env::new();
    env.write("Inbox/capture.md", "A capture that arrived from the phone a moment ago.\n");
    env.write("Notes/idea.md", "An idea written down in the library, outside the inbox.\n");
    env.write("Notes/deep/paper.pdf", "%PDF-1.7");
    env.write("Projects/app/README.md", "A project's readme, which is writing.\n");
    env.write("Projects/app/node_modules/pkg/README.md", "A dependency's readme, which is not.\n");
    env.write("Projects/app/src/notes.md", "Markdown inside a source folder.\n");
    env.write("skills/writer/SKILL.md", "A skill definition.\n");
    // A recording whose manifest names its transcript.
    env.write("Recordings/Recording 2026-12-01/recording.json", r#"{"version":1,"transcript":{"file":"Weekly sync.md"}}"#);
    env.write("Recordings/Recording 2026-12-01/Weekly sync.md", "---\ntype: meeting-transcript\ntitle: Weekly sync\n---\n\n# Weekly sync\n\n**Me:** We ship on Friday.\n");
    env.write("Recordings/Recording 2026-12-01/Weekly sync (2).md", "A second transcript kept beside the first.\n");
    env.write("Recordings/Recording 2026-12-01/teams-transcript.txt", "An attached transcript from another tool.\n");
    env.write("Recordings/Recording 2026-12-01/audio.m4a", "audio");
    // An older one, without a named transcript.
    env.write("Recordings/Recording 2026-11-01/recording.json", "{}");
    env.write("Recordings/Recording 2026-11-01/transcript.md", "# Recording 2026-11-01\n\n**Others:** Thanks everyone.\n");
    // One that has not been transcribed, and a loose note beside the recordings.
    env.write("Recordings/Recording 2026-10-01/recording.json", r#"{"transcript":{"file":"../../Notes/idea.md"}}"#);
    env.write("Recordings/about.md", "A note that happens to live in the recordings folder.\n");
    env
}

#[test]
fn the_inbox_alone_is_the_default_and_recordings_are_not_entered_unasked() {
    let env = env_with_a_library();
    let ctx = env.ctx();
    let got = candidates_in(&ctx, &env.abs("Inbox"), 50).unwrap();
    assert_eq!(paths_of(&got, &env), vec!["Inbox/capture.md"]);

    // Walking a recordings folder without asking for transcripts finds the
    // loose note, and nothing that is inside a recording.
    let got = candidates_in(&ctx, &env.abs("Recordings"), 50).unwrap();
    assert_eq!(paths_of(&got, &env), vec!["Recordings/about.md"]);
}

#[test]
fn transcripts_are_the_one_document_of_a_recording() {
    let env = env_with_a_library();
    let ctx = env.ctx();
    let transcripts = CandidateOptions { transcripts: true, ..CandidateOptions::default() };
    let only = ScopeFolder { only_transcripts: true, library: true, ..folder(&env.abs("")) };
    let got = ctx.candidates(&[folder(&env.abs("Inbox")), only], &transcripts, 50).unwrap();
    assert_eq!(
        paths_of(&got, &env),
        vec![
            "Inbox/capture.md",
            "Recordings/Recording 2026-11-01/transcript.md",
            "Recordings/Recording 2026-12-01/Weekly sync.md",
        ]
    );
    let sync = got.iter().find(|c| c.path.ends_with("Weekly sync.md")).unwrap();
    assert_eq!((sync.kind.as_str(), sync.title.as_str()), ("markdown", "Weekly sync"));

    // The frontmatter is not part of what is read.
    let text = ctx.source_text(&sync.path, None, None).unwrap();
    assert!(text.text.starts_with("# Weekly sync"));
    assert!(text.text.contains("We ship on Friday."));
}

#[test]
fn the_whole_library_is_read_with_the_indexs_idea_of_what_is_writing() {
    let env = env_with_a_library();
    let ctx = env.ctx();
    let library = ScopeFolder { library: true, ..folder(&env.abs("")) };
    let everything = CandidateOptions { transcripts: true, pdfs: true, ..CandidateOptions::default() };
    let got = ctx.candidates(&[folder(&env.abs("Inbox")), library.clone()], &everything, 50).unwrap();
    assert_eq!(
        paths_of(&got, &env),
        vec![
            "Inbox/capture.md",
            "Notes/deep/paper.pdf",
            "Notes/idea.md",
            "Projects/app/README.md",
            "Recordings/Recording 2026-11-01/transcript.md",
            "Recordings/Recording 2026-12-01/Weekly sync.md",
            "Recordings/about.md",
        ]
    );

    // Without transcripts and PDFs; and with a project that is not to be read.
    let plain = CandidateOptions { exclude: vec![format!("{}/", env.abs("Projects/app"))], ..CandidateOptions::default() };
    let got = ctx.candidates(&[folder(&env.abs("Inbox")), library.clone()], &plain, 50).unwrap();
    assert_eq!(paths_of(&got, &env), vec!["Inbox/capture.md", "Notes/idea.md", "Recordings/about.md"]);
    // Excluding a folder does not exclude one whose name merely starts the same.
    env.write("Projects/app-notes/plan.md", "A plan in a folder beside the excluded one.\n");
    let got = ctx.candidates(&[library.clone()], &plain, 50).unwrap();
    assert!(paths_of(&got, &env).contains(&"Projects/app-notes/plan.md".to_string()));
    // Excluding the folder that was asked for finds nothing.
    let nothing = CandidateOptions { exclude: vec![env.abs("")], ..CandidateOptions::default() };
    assert!(ctx.candidates(&[library], &nothing, 50).unwrap().is_empty());
}

#[test]
fn a_project_locked_to_another_connection_is_never_offered() {
    let env = env_with_a_library();
    let ctx = env.ctx();
    let library = ScopeFolder { library: true, ..folder(&env.abs("")) };
    let lock = |connection: &str| format!(r#"{{"name":"app","description":"","ai":{{}},"aiLock":{{"connectionId":"{connection}"}}}}"#);
    let offered = |options: &CandidateOptions| -> bool {
        let got = ctx.candidates(std::slice::from_ref(&library), options, 50).unwrap();
        paths_of(&got, &env).contains(&"Projects/app/README.md".to_string())
    };
    let to = |connection: Option<&str>| CandidateOptions {
        connection: connection.map(str::to_string),
        ..CandidateOptions::default()
    };

    // A project with settings and no lock is read by anything.
    env.write("Projects/app/.notesage/project.json", r#"{"name":"app","description":"","ai":{}}"#);
    assert!(offered(&to(None)));
    assert!(offered(&to(Some("cloud"))));

    // Locked: only the connection it is locked to gets its documents.
    env.write("Projects/app/.notesage/project.json", &lock("local"));
    assert!(offered(&to(Some("local"))));
    assert!(!offered(&to(Some("cloud"))));
    assert!(!offered(&to(None)));
    // The rest of the library is unaffected.
    let got = ctx.candidates(std::slice::from_ref(&library), &to(Some("cloud")), 50).unwrap();
    assert!(paths_of(&got, &env).contains(&"Notes/idea.md".to_string()));

    // A folder inside a locked project, asked for directly, is covered too.
    env.write("Projects/app/docs/guide.md", "A guide inside the locked project.\n");
    let inside = folder(&env.abs("Projects/app/docs"));
    assert!(ctx.candidates(std::slice::from_ref(&inside), &to(Some("cloud")), 50).unwrap().is_empty());
    assert_eq!(ctx.candidates(std::slice::from_ref(&inside), &to(Some("local")), 50).unwrap().len(), 1);

    // Settings that cannot be understood count as a lock nobody matches.
    // (The app writes a lock as an object or not at all, and reads `null`
    // as settings it cannot trust.)
    for unreadable in
        ["{ not json", r#"{"aiLock":{}}"#, r#"{"aiLock":"local"}"#, r#"{"aiLock":{"connectionId":7}}"#, r#"{"name":"app","aiLock":null}"#]
    {
        env.write("Projects/app/.notesage/project.json", unreadable);
        assert!(!offered(&to(Some("local"))), "{unreadable}");
    }
    // So do settings that iCloud has evicted.
    std::fs::remove_file(env.abs("Projects/app/.notesage/project.json")).unwrap();
    assert!(offered(&to(Some("cloud"))));
    env.write("Projects/app/.notesage/.project.json.icloud", "stub");
    assert!(!offered(&to(Some("cloud"))));
}

#[test]
fn what_was_learned_in_a_locked_project_is_not_given_to_another_connection() {
    let env = Env::new();
    let open = env.write("Notes/open.md", "The harbour opens to traffic in March, the council said.\n");
    let locked = env.write("Projects/secret/plan.md", "The harbour budget is nine million, the plan says.\n");
    env.digest(&open, &[("Harbour", "place")], &[("The harbour opens in March.", "the harbour opens to traffic in March", &["Harbour"])]);
    let saved = env.digest(
        &locked,
        &[("Harbour", "place"), ("Budget", "concept")],
        &[("The harbour budget is nine million.", "the harbour budget is nine million", &["Harbour"])],
    );
    env.write(
        "Projects/secret/.notesage/project.json",
        r#"{"name":"secret","description":"","ai":{},"aiLock":{"connectionId":"local"}}"#,
    );
    let ctx = env.ctx();
    let audience = |connection: Option<&str>| Audience { connection: connection.map(str::to_string) };
    let texts = |audience: Option<&Audience>| -> Vec<String> {
        let mut texts: Vec<String> =
            ctx.search("harbour", 10, false, audience).unwrap().into_iter().map(|hit| hit.text).collect();
        texts.sort();
        texts
    };

    // On screen, everything: the user is reading their own library.
    assert_eq!(texts(None).len(), 2);
    // For a model: only the connection the project is locked to gets it.
    assert_eq!(texts(Some(&audience(Some("local")))).len(), 2);
    assert_eq!(texts(Some(&audience(Some("cloud")))), vec!["The harbour opens in March."]);
    assert_eq!(texts(Some(&audience(None))), vec!["The harbour opens in March."]);

    // The topic's page, asked for on a model's behalf, comes without it too.
    let page = ctx.topic("Harbour", Some(&audience(Some("cloud")))).unwrap().unwrap();
    assert_eq!(page.claims.len(), 1);
    assert_eq!(page.sources.len(), 1);
    // Nor with the names of the topics its documents share: "Budget" is
    // something only the locked plan said.
    assert!(page.related.is_empty());
    assert_eq!(ctx.topic("Harbour", Some(&audience(Some("local")))).unwrap().unwrap().claims.len(), 2);
    let on_screen = ctx.topic("Harbour", None).unwrap().unwrap();
    assert_eq!(on_screen.claims.len(), 2);
    assert_eq!(on_screen.related.iter().map(|topic| topic.name.as_str()).collect::<Vec<_>>(), vec!["Budget"]);

    assert_eq!(ctx.topic_withheld("Harbour", &audience(Some("local"))).unwrap(), 0);
    assert_eq!(ctx.topic_withheld("Harbour", &audience(Some("cloud"))).unwrap(), 1);
    assert_eq!(ctx.topic_withheld("Nowhere", &audience(None)).err().as_deref(), Some(ERR_NO_TOPIC));

    // A document that has left the project, to nobody knows where: what was
    // read while it was locked stays locked.
    let moved = env.abs("Notes/moved/plan.md");
    std::fs::create_dir_all(env.abs("Notes/moved")).unwrap();
    std::fs::rename(&locked, &moved).unwrap();
    assert_eq!(ctx.topic_withheld("Harbour", &audience(Some("cloud"))).unwrap(), 1);
    // Found again outside the project (the user moved it out): where it is
    // now decides, and nothing locks it there.
    env.index_as(&moved, &saved.id, "plan");
    assert_eq!(ctx.topic_withheld("Harbour", &audience(Some("cloud"))).unwrap(), 0);

    let parsed: Audience = serde_json::from_str(r#"{"connection":"conn-1"}"#).unwrap();
    assert_eq!(parsed, audience(Some("conn-1")));
    assert_eq!(serde_json::from_str::<Audience>("{}").unwrap(), audience(None));
}

const LOCKED_TO_LOCAL: &str = r#"{"name":"secret","description":"","ai":{},"aiLock":{"connectionId":"local"}}"#;

fn audience_of(connection: Option<&str>) -> Audience {
    Audience { connection: connection.map(str::to_string) }
}

fn options_for(connection: Option<&str>) -> CandidateOptions {
    CandidateOptions { connection: connection.map(str::to_string), transcripts: true, ..CandidateOptions::default() }
}

#[test]
fn a_lock_covers_a_document_however_deep_in_the_project_it_lies() {
    let env = Env::new();
    let deep = "Projects/secret/a/b/c/d/e/f/g/h/i/j/k/l/m/n";
    let note = env.write(&format!("{deep}/plan.md"), "The harbour budget is nine million, the plan says.\n");
    env.digest(&note, &[("Harbour", "place")], &[("The budget is nine million.", "the harbour budget is nine million", &["Harbour"])]);
    env.write("Projects/secret/.notesage/project.json", LOCKED_TO_LOCAL);
    let ctx = env.ctx();

    // What was learned from it.
    assert_eq!(ctx.topic_withheld("Harbour", &audience_of(Some("cloud"))).unwrap(), 1);
    assert_eq!(ctx.topic_withheld("Harbour", &audience_of(Some("local"))).unwrap(), 0);
    assert!(ctx.search("harbour", 10, false, Some(&audience_of(Some("cloud")))).unwrap().is_empty());
    // And its folder, asked for directly, with something new in it.
    env.write(&format!("{deep}/more.md"), "More about the harbour, written later.\n");
    let inside = folder(&env.abs(deep));
    assert!(ctx.candidates(std::slice::from_ref(&inside), &options_for(Some("cloud")), 50).unwrap().is_empty());
    assert_eq!(ctx.candidates(std::slice::from_ref(&inside), &options_for(Some("local")), 50).unwrap().len(), 1);
}

#[test]
fn a_lock_above_the_library_covers_the_library() {
    // The library is a folder inside a project that is locked.
    let env = Env::new();
    let note = env.write("Library/Notes/plan.md", "The harbour budget is nine million, the plan says.\n");
    let ctx = Ctx { state: &env.state, roots: vec![env.root().join("Library")], index: IndexLookup { dbs: vec![env.index_db.clone()] } };
    let id = ctx.source_text(&note, None, None).unwrap().id;
    let claims: &[(&str, &str, &[&str])] = &[("The budget is nine million.", "the harbour budget is nine million", &["Harbour"])];
    ctx.save_digest(&note, &id, digest_input("A summary.", &[("Harbour", "place")], claims), None).unwrap();
    env.write("Library/Notes/new.md", "Something new about the harbour.\n");
    let library = ScopeFolder { library: true, ..folder(&env.abs("Library")) };
    let offered = |connection: Option<&str>| ctx.candidates(std::slice::from_ref(&library), &options_for(connection), 50).unwrap().len();

    assert_eq!(offered(Some("cloud")), 1);
    assert_eq!(ctx.topic_withheld("Harbour", &audience_of(Some("cloud"))).unwrap(), 0);

    env.write(".notesage/project.json", LOCKED_TO_LOCAL);
    assert_eq!(offered(Some("cloud")), 0);
    assert_eq!(offered(None), 0);
    assert_eq!(offered(Some("local")), 1);
    assert_eq!(ctx.topic_withheld("Harbour", &audience_of(Some("cloud"))).unwrap(), 1);
    assert_eq!(ctx.topic_withheld("Harbour", &audience_of(Some("local"))).unwrap(), 0);
    assert_eq!(ctx.source_text(&note, None, Some(&audience_of(Some("cloud")))).err().as_deref(), Some(ERR_LOCKED));
    assert!(ctx.source_text(&note, None, Some(&audience_of(Some("local")))).is_ok());
}

#[cfg(unix)]
#[test]
fn settings_that_cannot_be_looked_at_lock_a_folder_in_the_library_but_not_one_above_it() {
    let env = Env::new();
    env.write("Library/Projects/odd/note.md", "A note in a project whose settings cannot be looked at.\n");
    env.write("Library/Notes/idea.md", "An idea in the library.\n");
    let ctx = Ctx { state: &env.state, roots: vec![env.root().join("Library")], index: IndexLookup { dbs: vec![env.index_db.clone()] } };
    let library = ScopeFolder { library: true, ..folder(&env.abs("Library")) };
    let offered = || {
        let got = ctx.candidates(std::slice::from_ref(&library), &options_for(Some("cloud")), 50).unwrap();
        paths_of(&got, &env)
    };
    // A link to itself: looking at it fails, and not with "there is no such file".
    let unlookable = |dir: &str| {
        let settings = env.root().join(dir).join(".notesage/project.json");
        std::fs::create_dir_all(settings.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(&settings, &settings).unwrap();
    };

    // Above the library the app has no business and no say: a refusal there
    // is not a lock (macOS refuses some of the folders above an iCloud library).
    unlookable("");
    assert_eq!(offered(), vec!["Library/Notes/idea.md", "Library/Projects/odd/note.md"]);
    // Inside it, what cannot be looked at may be a lock.
    unlookable("Library/Projects/odd");
    assert_eq!(offered(), vec!["Library/Notes/idea.md"]);
    // A `.notesage` that is a file holds no settings.
    env.write("Library/Projects/plain/.notesage", "not a folder");
    env.write("Library/Projects/plain/note.md", "A note in a folder with an odd file in it.\n");
    assert!(offered().contains(&"Library/Projects/plain/note.md".to_string()));
}

#[test]
fn what_was_read_in_a_project_that_is_no_longer_where_it_was_is_withheld() {
    let env = Env::new();
    let open = env.write("Notes/open.md", "The harbour opens to traffic in March, the council said.\n");
    let locked = env.write("Projects/secret/plans/plan.md", "The harbour budget is nine million, the plan says.\n");
    env.digest(&open, &[("Harbour", "place")], &[("The harbour opens in March.", "the harbour opens to traffic in March", &["Harbour"])]);
    env.digest(&locked, &[("Harbour", "place")], &[("The budget is nine million.", "the harbour budget is nine million", &["Harbour"])]);
    env.write("Projects/secret/.notesage/project.json", LOCKED_TO_LOCAL);
    let ctx = env.ctx();
    let cloud = audience_of(Some("cloud"));
    assert_eq!(ctx.topic_withheld("Harbour", &cloud).unwrap(), 1);

    // The project is renamed. Until the index has found the document again,
    // nothing says which project it is in: the folder that would have said
    // so is gone, and so is its lock.
    std::fs::rename(env.abs("Projects/secret"), env.abs("Projects/renamed")).unwrap();
    assert_eq!(ctx.topic_withheld("Harbour", &cloud).unwrap(), 1);
    let texts: Vec<String> = ctx.search("harbour", 10, false, Some(&cloud)).unwrap().into_iter().map(|hit| hit.text).collect();
    assert_eq!(texts, vec!["The harbour opens in March."]);
    // That is so for the connection it was locked to as well: in doubt, withheld.
    assert_eq!(ctx.topic_withheld("Harbour", &audience_of(Some("local"))).unwrap(), 1);
    // Only the folder it was directly in is gone: the same.
    std::fs::rename(env.abs("Projects/renamed"), env.abs("Projects/secret")).unwrap();
    std::fs::rename(env.abs("Projects/secret/plans"), env.abs("Projects/secret/drafts")).unwrap();
    assert_eq!(ctx.topic_withheld("Harbour", &audience_of(Some("local"))).unwrap(), 1);

    // Found again by the index, where it is decides.
    env.index(&env.abs("Projects/secret/drafts/plan.md"));
    assert_eq!(ctx.topic_withheld("Harbour", &audience_of(Some("local"))).unwrap(), 0);
    assert_eq!(ctx.topic_withheld("Harbour", &cloud).unwrap(), 1);
    // On screen nothing is ever withheld.
    assert_eq!(ctx.topic("Harbour", None).unwrap().unwrap().claims.len(), 2);
}

#[test]
fn topic_names_for_a_model_leave_out_what_only_a_locked_project_speaks_of() {
    let env = Env::new();
    let open = env.write("Notes/open.md", "The harbour opens to traffic in March, the council said.\n");
    let locked = env.write("Projects/secret/plan.md", "The harbour budget is nine million, says Project Nightjar.\n");
    env.digest(&open, &[("Harbour", "place"), ("Council", "organization")], &[
        ("The harbour opens in March.", "the harbour opens to traffic in March", &["Harbour", "Council"]),
    ]);
    env.digest(&locked, &[("Harbour", "place"), ("Project Nightjar", "concept"), ("Budget", "concept")], &[
        ("The budget is nine million.", "the harbour budget is nine million", &["Harbour", "Project Nightjar", "Budget"]),
    ]);
    let ctx = env.ctx();
    let names = |limit: u32, audience: Option<&Audience>| ctx.topic_names(limit, audience).unwrap();
    let all = names(200, None);
    assert_eq!(all.len(), 4);
    assert_eq!(all[0], "Harbour");

    // Nothing is locked: everybody gets the same list.
    assert_eq!(names(200, Some(&audience_of(Some("cloud")))), all);
    assert_eq!(names(200, Some(&audience_of(None))), all);

    env.write("Projects/secret/.notesage/project.json", LOCKED_TO_LOCAL);
    assert_eq!(names(200, Some(&audience_of(Some("local")))), all);
    assert_eq!(names(200, Some(&audience_of(Some("cloud")))), vec!["Harbour", "Council"]);
    assert_eq!(names(200, Some(&audience_of(None))), vec!["Harbour", "Council"]);
    // On screen, all of them.
    assert_eq!(names(200, None), all);
    // The limit counts the names that are left, in the same order.
    assert_eq!(names(1, Some(&audience_of(Some("cloud")))), vec!["Harbour"]);
    assert_eq!(names(2, Some(&audience_of(Some("cloud")))), vec!["Harbour", "Council"]);
    assert!(names(0, Some(&audience_of(Some("cloud")))).is_empty());
}

#[test]
fn a_document_is_not_read_for_a_connection_its_project_was_locked_against_in_the_meantime() {
    let env = env_with_a_library();
    let ctx = env.ctx();
    let readme = env.abs("Projects/app/README.md");
    let library = ScopeFolder { library: true, ..folder(&env.abs("")) };
    // Listed while the project was open to anything.
    let listed = ctx.candidates(std::slice::from_ref(&library), &options_for(Some("cloud")), 50).unwrap();
    assert!(paths_of(&listed, &env).contains(&"Projects/app/README.md".to_string()));

    // Locked before its turn came.
    env.write("Projects/app/.notesage/project.json", LOCKED_TO_LOCAL);
    assert_eq!(ctx.source_text(&readme, None, Some(&audience_of(Some("cloud")))).err().as_deref(), Some(ERR_LOCKED));
    assert_eq!(ctx.source_text(&readme, None, Some(&audience_of(None))).err().as_deref(), Some(ERR_LOCKED));
    assert!(ctx.source_text(&readme, None, Some(&audience_of(Some("local")))).is_ok());
    // Deeper in the project too, and nothing else in the library.
    let deeper = env.abs("Projects/app/src/notes.md");
    assert_eq!(ctx.source_text(&deeper, None, Some(&audience_of(Some("cloud")))).err().as_deref(), Some(ERR_LOCKED));
    assert!(ctx.source_text(&env.abs("Notes/idea.md"), None, Some(&audience_of(Some("cloud")))).is_ok());
    // Reading for the screen (no model is involved) is never refused.
    assert!(ctx.source_text(&readme, None, None).is_ok());
    // A document that is not there is an ordinary failure, not a lock.
    let gone = ctx.source_text(&env.abs("Projects/app/gone.md"), None, Some(&audience_of(Some("local"))));
    assert_ne!(gone.err().as_deref(), Some(ERR_LOCKED));

    let parsed: Audience = serde_json::from_str(r#"{"connection":null}"#).unwrap();
    assert_eq!(parsed, audience_of(None));
}

#[cfg(unix)]
#[test]
fn a_link_into_a_locked_project_is_not_a_way_in() {
    let env = env_with_a_library();
    let secret = env.write("Projects/secret/plan.md", "The harbour budget is nine million, the plan says.\n");
    env.write("Projects/secret/.notesage/project.json", LOCKED_TO_LOCAL);
    let ctx = env.ctx();
    let listed = |scope: &ScopeFolder, connection: &str| {
        let got = ctx.candidates(std::slice::from_ref(scope), &options_for(Some(connection)), 50).unwrap();
        paths_of(&got, &env)
    };

    // A recording whose transcript is a link to the plan.
    env.write("Recordings/Recording 2026-12-05/recording.json", "{}");
    std::os::unix::fs::symlink(&secret, env.abs("Recordings/Recording 2026-12-05/transcript.md")).unwrap();
    // A note that is one, and a folder that is one.
    std::os::unix::fs::symlink(&secret, env.abs("Notes/shortcut.md")).unwrap();
    std::os::unix::fs::symlink(env.abs("Projects/secret"), env.abs("Notes/linked")).unwrap();
    let library = ScopeFolder { library: true, ..folder(&env.abs("")) };
    for connection in ["cloud", "local"] {
        let got = listed(&library, connection);
        assert!(!got.iter().any(|path| path.contains("2026-12-05") || path.contains("shortcut") || path.contains("linked")), "{got:?}");
    }
    assert!(listed(&library, "local").contains(&"Projects/secret/plan.md".to_string()));
    assert!(!listed(&library, "cloud").contains(&"Projects/secret/plan.md".to_string()));

    // The linked folder asked for by name: it is where it really is.
    let linked = folder(&env.abs("Notes/linked"));
    assert!(listed(&linked, "cloud").is_empty());
    assert_eq!(listed(&linked, "local"), vec!["Notes/linked/plan.md"]);
    // And a document named through it.
    let through = env.abs("Notes/linked/plan.md");
    assert_eq!(ctx.source_text(&through, None, Some(&audience_of(Some("cloud")))).err().as_deref(), Some(ERR_LOCKED));
    assert_eq!(ctx.source_text(&env.abs("Notes/shortcut.md"), None, Some(&audience_of(Some("cloud")))).err().as_deref(), Some(ERR_LOCKED));
    assert!(ctx.source_text(&through, None, Some(&audience_of(Some("local")))).is_ok());
    // A folder that is not there offers nothing.
    assert!(listed(&folder(&env.abs("Nowhere")), "local").is_empty());
}

#[test]
fn a_topic_page_for_a_model_has_no_other_names_and_no_stored_check() {
    let (env, _, _) = env_with_two_names();
    let ctx = env.ctx();
    ctx.merge_topics("The Riksbank", "Riksbanken").unwrap();
    let page = ctx.topic("Riksbanken", None).unwrap().unwrap();
    assert_eq!(page.merged, vec!["The Riksbank"]);
    ctx.save_topic_check(
        "Riksbanken",
        &page.fingerprint,
        CheckInput { model: "anthropic / claude-test".to_string(), pairs: vec![CheckPairInput { a: 0, b: 1, why: "They differ.".to_string() }] },
    )
    .unwrap();
    assert!(ctx.topic("Riksbanken", None).unwrap().unwrap().check.is_some());

    let for_a_model = ctx.topic("Riksbanken", Some(&audience_of(Some("cloud")))).unwrap().unwrap();
    assert_eq!(for_a_model.claims.len(), 2);
    assert!(for_a_model.merged.is_empty());
    assert!(for_a_model.check.is_none());
    assert!(for_a_model.related.is_empty());
}

#[test]
fn a_topic_exported_from_here_is_not_read_back_in() {
    let env = Env::new();
    let export = env.write(
        "Notes/Harbour.html",
        "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"generator\" content=\"Notesage Knowledge export\">\n<title>Harbour</title>\n</head>\n<body><h1>Harbour</h1><p>The harbour opens in March.</p></body></html>\n",
    );
    let capture = env.write(
        "Notes/Capture.html",
        "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"generator\" content=\"Notesage\">\n<title>Harbour</title>\n</head>\n<body><h1>Harbour</h1><p>The harbour opens in March, an article about Notesage Knowledge export says.</p></body></html>\n",
    );
    let ctx = env.ctx();
    assert_eq!(ctx.source_text(&export, None, None).err().as_deref(), Some(ERR_UNSUPPORTED));
    assert_eq!(ctx.source_text(&export, None, Some(&audience_of(None))).err().as_deref(), Some(ERR_UNSUPPORTED));
    assert!(ctx.source_text(&capture, None, None).unwrap().text.contains("opens in March"));
    assert!(!text::is_knowledge_export(&"é".repeat(5000)));
}

#[test]
fn a_note_that_changed_a_moment_ago_is_left_until_it_has_settled() {
    let env = env_with_a_library();
    let ctx = env.ctx();
    let old = env.abs("Notes/idea.md");
    set_mtime(&old, 3 * 3600);
    let settled = ScopeFolder { library: true, settle_secs: 3600, ..folder(&env.abs("")) };
    let options = CandidateOptions::default();

    // Everything else was written just now.
    let got = ctx.candidates(&[settled.clone()], &options, 50).unwrap();
    assert_eq!(paths_of(&got, &env), vec!["Notes/idea.md"]);
    // The inbox has no such rule: a capture is finished when it arrives,
    // also when the library that contains it is walked too, and whichever
    // of the two is listed first.
    let got = ctx.candidates(&[folder(&env.abs("Inbox")), settled.clone()], &options, 50).unwrap();
    assert_eq!(paths_of(&got, &env), vec!["Inbox/capture.md", "Notes/idea.md"]);
    let got = ctx.candidates(&[settled, folder(&env.abs("Inbox"))], &options, 50).unwrap();
    assert_eq!(paths_of(&got, &env), vec!["Inbox/capture.md", "Notes/idea.md"]);
}

#[test]
fn the_scope_arguments_are_read_from_camel_case() {
    let folders: Vec<ScopeFolder> = serde_json::from_str(
        r#"[{"path":"/l/Inbox"},{"path":"/l","onlyTranscripts":true,"library":true,"settleSecs":1800}]"#,
    )
    .unwrap();
    assert_eq!(folders[0], folder("/l/Inbox"));
    assert_eq!(
        folders[1],
        ScopeFolder { path: "/l".to_string(), only_transcripts: true, library: true, settle_secs: 1800 }
    );
    let options: CandidateOptions = serde_json::from_str(r#"{"transcripts":true,"pdfs":true,"exclude":["/l/Secret"]}"#).unwrap();
    assert_eq!(
        options,
        CandidateOptions { transcripts: true, pdfs: true, exclude: vec!["/l/Secret".to_string()], connection: None }
    );
    let routed: CandidateOptions = serde_json::from_str(r#"{"connection":"conn-1"}"#).unwrap();
    assert_eq!(routed.connection.as_deref(), Some("conn-1"));
    assert_eq!(serde_json::from_str::<CandidateOptions>("{}").unwrap(), CandidateOptions::default());
    let text = SourceText {
        id: "i".into(), path: "p".into(), title: "t".into(), url: None, kind: "pdf".into(), text: String::new(), truncated: false, needs_text: true,
    };
    assert_eq!(serde_json::to_value(&text).unwrap()["needsText"], true);
}

// ---- Documents the index does not list (PDFs), moved after they were read ----

/// Digest the PDF at `path` from `text` (what the app window read from it),
/// with one claim filed under `topic`.
fn digest_pdf(ctx: &Ctx<'_>, path: &str, text: &str, topic: &str, claim: &str, quote: &str) -> SavedDigest {
    let id = ctx.source_text(path, Some(text), None).unwrap().id;
    let input = digest_input("A summary.", &[(topic, "concept")], &[(claim, quote, &[topic])]);
    ctx.save_digest(path, &id, input, Some(text)).unwrap()
}

/// Move a file, creating the folder it goes to.
fn move_file(from: &str, to: &str) {
    std::fs::create_dir_all(Path::new(to).parent().unwrap()).unwrap();
    std::fs::rename(from, to).unwrap();
}

/// An environment in which a look through the library is never put off
/// because one was made a moment ago (a test moves files faster than that).
fn env_that_always_looks() -> Env {
    let mut env = Env::new();
    env.state.catch_up_again_after = Duration::ZERO;
    env
}

#[test]
fn a_filed_pdfs_record_survives_another_pdf_at_its_old_path() {
    let env = Env::new();
    let ctx = env.ctx();
    // A scan is read in the Inbox…
    let inbox = env.write("Inbox/scan.pdf", "%PDF-1.7 the first scan, which is about the harbour");
    let first = digest_pdf(&ctx, &inbox, "The harbour opens to traffic in March.", "Harbour", "The harbour opens in March.", "harbour opens to traffic in March");
    env.redate(&first.id, "2026-01-01T00:00:00Z");
    // …and filed into a project. No index lists a PDF, and nothing has
    // looked at the project since.
    let filed = env.abs("Projects/Town/scan.pdf");
    move_file(&inbox, &filed);

    // Another scan gets the same name, and is read.
    env.write("Inbox/scan.pdf", "%PDF-1.7 a second scan, about the railway station this time");
    let second = digest_pdf(&ctx, &inbox, "The railway station closes for repairs in May.", "Railway", "The station closes in May.", "railway station closes for repairs in May");
    assert_ne!(first.id, second.id);

    // Two documents, two records: the filed one and its claim are still there.
    assert!(record_path(env.lib.path(), &first.id).exists(), "the filed PDF's record was deleted");
    assert_eq!(env.record_files().len(), 2);
    assert_eq!(ctx.overview().unwrap(), KnowledgeOverview { sources: 2, topics: 2, claims: 2 });
    let harbour = ctx.topic("Harbour", None).unwrap().expect("the filed PDF's topic");
    assert_eq!(harbour.claims.len(), 1);
    assert_eq!(harbour.sources[0].path.as_deref(), Some(filed.as_str()));
    assert!(!harbour.sources[0].stale && !harbour.sources[0].missing);
    assert_eq!(ctx.for_source(&filed).unwrap().unwrap().source.id, first.id);
    assert_eq!(ctx.for_source(&inbox).unwrap().unwrap().source.id, second.id);
    // And it stays that way through a reconcile: the record is on the disk.
    assert_eq!(env.sync(), (KnowledgeOverview { sources: 2, topics: 2, claims: 2 }, false));
    assert_eq!(ctx.topic("Harbour", None).unwrap().unwrap().claims.len(), 1);
    // Neither is offered again.
    assert!(candidates_in(&ctx, &env.abs(""), 10).unwrap().is_empty());
}

#[test]
fn a_pdf_replaced_where_it_lies_takes_its_earlier_record_along() {
    let env = Env::new();
    let ctx = env.ctx();
    let pdf = env.write("Inbox/report.pdf", "%PDF-1.7 the first edition of the report");
    let first = digest_pdf(&ctx, &pdf, "Revenue grew by twelve percent in 2026.", "Revenue", "Revenue grew 12%.", "Revenue grew by twelve percent");
    env.redate(&first.id, "2026-01-01T00:00:00Z");
    // Other PDFs in the library that nobody has read yet: they are looked
    // at (and are not the first edition) before anything is removed.
    env.write("Projects/Town/other.pdf", "%PDF-1.7 another document altogether");

    env.write("Inbox/report.pdf", "%PDF-1.7 the second edition of the report, corrected");
    let second = digest_pdf(&ctx, &pdf, "Revenue grew by nine percent in 2026.", "Revenue", "Revenue grew 9%.", "Revenue grew by nine percent");

    // The first edition is in no file any more: one record, one claim.
    assert_eq!(env.record_files(), vec![format!("{}.json", second.id)]);
    assert_eq!(ctx.overview().unwrap(), KnowledgeOverview { sources: 1, topics: 1, claims: 1 });
}

#[test]
fn a_moved_notes_record_survives_while_the_index_has_not_caught_up_with_the_move() {
    let env = Env::new();
    let inbox = env.write("Inbox/Weekly.md", "The first weekly update is about the harbour and its quay.\n");
    env.index(&inbox);
    let first = env.digest(&inbox, &[("Harbour", "place")], &[("About the harbour.", "first weekly update is about the harbour", &["Harbour"])]);
    env.redate(&first.id, "2026-01-01T00:00:00Z");
    // Filed, and the index has not seen it: its only row still says the
    // Inbox, and it has none for where the note is now.
    let filed = env.abs("Projects/Town/Weekly.md");
    move_file(&inbox, &filed);

    env.write("Inbox/Weekly.md", "The second weekly update is about the railway station, and it is longer.\n");
    let second = env.digest(&inbox, &[("Railway", "place")], &[("About the railway.", "second weekly update is about the railway", &["Railway"])]);
    assert_ne!(first.id, second.id);

    assert!(record_path(env.lib.path(), &first.id).exists(), "the filed note's record was deleted");
    let ctx = env.ctx();
    assert_eq!(ctx.overview().unwrap(), KnowledgeOverview { sources: 2, topics: 2, claims: 2 });
    let harbour = ctx.topic("Harbour", None).unwrap().unwrap();
    assert_eq!(harbour.sources[0].path.as_deref(), Some(filed.as_str()));
    assert!(!harbour.sources[0].stale && !harbour.sources[0].missing);
    assert_eq!(env.sync(), (KnowledgeOverview { sources: 2, topics: 2, claims: 2 }, false));
}

#[test]
fn a_pdf_filed_into_a_project_is_found_again_and_its_lock_is_the_one_of_where_it_is_now() {
    let env = env_that_always_looks();
    let ctx = env.ctx();
    let secret = env.write("Inbox/Paper.pdf", "%PDF-1.7 the paper about the harbour budget");
    let open = env.write("Inbox/Leaflet.pdf", "%PDF-1.7 the leaflet about the harbour opening");
    let saved = digest_pdf(&ctx, &secret, "The harbour budget is nine million, says Project Nightjar.", "Project Nightjar", "The harbour budget is nine million.", "harbour budget is nine million");
    digest_pdf(&ctx, &open, "The harbour opens to traffic in March.", "Opening", "The harbour opens in March.", "harbour opens to traffic in March");
    let texts = |audience: Option<&Audience>| -> Vec<String> {
        let mut texts: Vec<String> =
            ctx.search("harbour", 10, false, audience).unwrap().into_iter().map(|hit| hit.text).collect();
        texts.sort();
        texts
    };
    let both = vec!["The harbour budget is nine million.".to_string(), "The harbour opens in March.".to_string()];
    let chat = audience_of(None);
    let cloud = audience_of(Some("cloud"));
    let local = audience_of(Some("local"));
    // In the Inbox, which nothing locks, both are anybody's.
    assert_eq!(texts(Some(&chat)), both);

    // Both are filed: one into a project locked to the local connection,
    // one into a project that is open. No index lists a PDF.
    let secret_now = env.abs("Projects/secret/Paper.pdf");
    let open_now = env.abs("Projects/town/Leaflet.pdf");
    move_file(&secret, &secret_now);
    move_file(&open, &open_now);
    env.write("Projects/secret/.notesage/project.json", LOCKED_TO_LOCAL);

    // Where the document is now decides: the Inbox it left is open to
    // anybody, and says nothing about it.
    for audience in [&chat, &cloud] {
        assert_eq!(texts(Some(audience)), vec!["The harbour opens in March."], "{audience:?}");
        assert!(ctx.topic("Project Nightjar", Some(audience)).unwrap().unwrap().claims.is_empty(), "{audience:?}");
        assert_eq!(ctx.topic_withheld("Project Nightjar", audience).unwrap(), 1);
        assert_eq!(ctx.topic_names(10, Some(audience)).unwrap(), vec!["Opening"], "{audience:?}");
        // The one in the open project is found again, and given.
        assert_eq!(ctx.topic("Opening", Some(audience)).unwrap().unwrap().claims.len(), 1);
        assert_eq!(ctx.topic_withheld("Opening", audience).unwrap(), 0);
    }
    // The connection the project is locked to gets both.
    assert_eq!(texts(Some(&local)), both);
    assert_eq!(ctx.topic("Project Nightjar", Some(&local)).unwrap().unwrap().claims.len(), 1);
    assert_eq!(ctx.topic_names(10, Some(&local)).unwrap().len(), 2);

    // On screen both are where they are now, and neither is "no longer in
    // the library".
    let page = ctx.topic("Project Nightjar", None).unwrap().unwrap();
    assert_eq!(page.sources[0].path.as_deref(), Some(secret_now.as_str()));
    assert!(!page.sources[0].missing && !page.sources[0].stale);
    let health = ctx.health().unwrap();
    assert_eq!((health.counts.missing, health.counts.stale), (0, 0), "{:?}", health.missing);
    // A folder counts (and forgets) the documents that are in it now.
    assert_eq!(ctx.folder_sources(&env.abs("Inbox")).unwrap(), 0);
    assert_eq!(ctx.folder_sources(&env.abs("Projects/secret")).unwrap(), 1);
    assert_eq!(ctx.forget_folder(&env.abs("Projects/secret")).unwrap(), (1, None));
    assert!(!record_path(env.lib.path(), &saved.id).exists());
    assert_eq!(texts(None), vec!["The harbour opens in March."]);
}

#[test]
fn a_moved_pdf_is_hashed_once_and_found_again_after_a_new_launch() {
    let env = env_that_always_looks();
    let ctx = env.ctx();
    let inbox = env.write("Inbox/Paper.pdf", "%PDF-1.7 the paper about the harbour budget");
    let saved = digest_pdf(&ctx, &inbox, "The harbour budget is nine million.", "Harbour", "The budget is nine million.", "harbour budget is nine million");
    let filed = env.abs("Projects/town/Paper.pdf");
    move_file(&inbox, &filed);
    assert_eq!(ctx.topic("Harbour", None).unwrap().unwrap().sources[0].path.as_deref(), Some(filed.as_str()));

    // The file is swapped for other bytes of the same length with its
    // modification time put back: only a remembered hash still says it is
    // the paper. A new launch (new state, same database) finds it without
    // reading it again, by the one row for its path.
    let stat = RealFs.stat(Path::new(&filed)).unwrap();
    std::fs::write(&filed, "%PDF-1.7 XXX paper about the harbour budget").unwrap();
    let file = std::fs::File::options().write(true).open(&filed).unwrap();
    file.set_modified(SystemTime::UNIX_EPOCH + Duration::from_nanos(stat.mtime_ns as u64)).unwrap();
    drop(file);
    assert_eq!(RealFs.stat(Path::new(&filed)).unwrap(), stat);

    let mut relaunched = KnowledgeState::at(env._home.path().join("knowledge.db"));
    relaunched.catch_up_again_after = Duration::ZERO;
    let ctx = Ctx { state: &relaunched, roots: vec![env.root()], index: IndexLookup { dbs: Vec::new() } };
    let source = ctx.topic("Harbour", None).unwrap().unwrap().sources[0].clone();
    assert_eq!((source.id.as_str(), source.path.as_deref()), (saved.id.as_str(), Some(filed.as_str())));
    assert!(!source.missing && !source.stale);
}

#[test]
fn the_hash_cache_asks_for_one_row_on_a_miss_and_lets_one_entry_go_when_it_is_full() {
    let env = Env::new();
    let ctx = env.ctx();
    let pdf = env.write("Inbox/paper.pdf", "%PDF-1.7 the first content");
    let id = hash_bytes(&std::fs::read(&pdf).unwrap());
    assert_eq!(ctx.identity(&pdf, None).unwrap().id, id);
    let stat = RealFs.stat(Path::new(&pdf)).unwrap();

    // The cache fills up with other files (as a launch that loaded 4096
    // rows leaves it), and one more is remembered: everything else stays.
    {
        let mut hashes = env.state.hashes.lock();
        hashes.clear();
        for n in 0..HASH_CACHE_CAP {
            hashes.insert(format!("/elsewhere/{n}.pdf"), CachedHash { mtime_ns: 1, size: 1, id: id.clone(), title: None });
        }
    }
    ctx.remember("/elsewhere/new.pdf", 2, 2, &id, None);
    {
        let hashes = env.state.hashes.lock();
        assert_eq!(hashes.len(), HASH_CACHE_CAP);
        assert!(hashes.contains_key("/elsewhere/new.pdf"));
    }

    // The paper is not in memory any more. Swapped for other bytes with the
    // same stat, only the row in the database can still say `id`: it is
    // asked for, and the file is not read.
    assert!(!env.state.hashes.lock().contains_key(&pdf));
    std::fs::write(&pdf, "%PDF-1.7 other content xxx").unwrap();
    let file = std::fs::File::options().write(true).open(&pdf).unwrap();
    file.set_modified(SystemTime::UNIX_EPOCH + Duration::from_nanos(stat.mtime_ns as u64)).unwrap();
    drop(file);
    assert_eq!(RealFs.stat(Path::new(&pdf)).unwrap(), stat);
    let found = ctx.identity(&pdf, None).unwrap();
    assert_eq!(found.id, id);
    assert!(found.content.is_none(), "the file was read although its hash is remembered");
}

/// Two notes about the harbour, one of which has since been deleted (or
/// moved to where nothing has found it). Returns the environment.
fn env_with_a_document_that_cannot_be_found() -> Env {
    let env = Env::new();
    let kept = env.write("Notes/kept.md", "The harbour opens to traffic in March, the council said.\n");
    let gone = env.write("Notes/gone.md", "The harbour budget is nine million, says Project Nightjar.\n");
    env.digest(&kept, &[("Harbour", "place")], &[("The harbour opens in March.", "the harbour opens to traffic in March", &["Harbour"])]);
    env.digest(&gone, &[("Harbour", "place"), ("Project Nightjar", "concept")], &[
        ("The harbour budget is nine million.", "the harbour budget is nine million", &["Harbour", "Project Nightjar"]),
    ]);
    std::fs::remove_file(&gone).unwrap();
    env
}

/// What a search for "harbour" gives `audience`, sorted.
fn harbour_for(ctx: &Ctx<'_>, audience: Option<&Audience>) -> Vec<String> {
    let mut texts: Vec<String> =
        ctx.search("harbour", 10, false, audience).unwrap().into_iter().map(|hit| hit.text).collect();
    texts.sort();
    texts
}

#[test]
fn what_was_read_in_a_document_that_cannot_be_found_is_withheld_only_where_something_is_locked() {
    let env = env_with_a_document_that_cannot_be_found();
    let ctx = env.ctx();
    let both = vec!["The harbour budget is nine million.".to_string(), "The harbour opens in March.".to_string()];
    let kept = vec!["The harbour opens in March.".to_string()];
    let (chat, cloud, local) = (audience_of(None), audience_of(Some("cloud")), audience_of(Some("local")));

    // Nothing in the library is locked: wherever the document went, it is
    // not in a locked project. Read and then thrown away is how an Inbox is
    // used, and what was learned is still anybody's.
    for audience in [&chat, &cloud, &local] {
        assert_eq!(harbour_for(&ctx, Some(audience)), both, "{audience:?}");
        let any: Vec<String> =
            ctx.search("what is the harbour budget", 10, true, Some(audience)).unwrap().into_iter().map(|hit| hit.text).collect();
        assert_eq!(any.len(), 2, "{audience:?}");
        assert_eq!(ctx.topic("Harbour", Some(audience)).unwrap().unwrap().claims.len(), 2, "{audience:?}");
        assert_eq!(ctx.topic_withheld("Harbour", audience).unwrap(), 0, "{audience:?}");
        assert_eq!(ctx.topic_names(10, Some(audience)).unwrap().len(), 2, "{audience:?}");
    }

    // A project somewhere in the library is locked to the local connection.
    // The document may have been moved into it for all anybody knows: the
    // open folder it left says nothing.
    env.write("Projects/far/away/.notesage/project.json", LOCKED_TO_LOCAL);
    for audience in [&chat, &cloud] {
        assert_eq!(harbour_for(&ctx, Some(audience)), kept, "{audience:?}");
        let any: Vec<String> =
            ctx.search("what is the harbour budget", 10, true, Some(audience)).unwrap().into_iter().map(|hit| hit.text).collect();
        assert_eq!(any, kept, "{audience:?}");
        assert_eq!(ctx.topic("Harbour", Some(audience)).unwrap().unwrap().claims.len(), 1, "{audience:?}");
        assert_eq!(ctx.topic_withheld("Harbour", audience).unwrap(), 1, "{audience:?}");
        assert_eq!(ctx.topic_names(10, Some(audience)).unwrap(), vec!["Harbour"], "{audience:?}");
    }
    // No lock is against the connection the project is locked to.
    assert_eq!(harbour_for(&ctx, Some(&local)), both);
    assert_eq!(ctx.topic_withheld("Harbour", &local).unwrap(), 0);
    assert_eq!(ctx.topic_names(10, Some(&local)).unwrap().len(), 2);

    // On screen it is all there either way, marked as missing.
    let page = ctx.topic("Harbour", None).unwrap().unwrap();
    assert_eq!(page.claims.len(), 2);
    assert_eq!(page.sources.iter().filter(|source| source.missing).count(), 1);
    assert_eq!(harbour_for(&ctx, None), both);

    // The folder the document was in is gone as well: nothing is left to
    // ask, lock or no lock.
    std::fs::remove_dir_all(env.abs("Projects")).unwrap();
    assert_eq!(harbour_for(&ctx, Some(&chat)), both);
    std::fs::remove_dir_all(env.abs("Notes")).unwrap();
    assert!(harbour_for(&ctx, Some(&chat)).is_empty());
}

#[test]
fn where_a_lock_cannot_be_ruled_out_a_document_that_cannot_be_found_is_withheld() {
    let both = vec!["The harbour budget is nine million.".to_string(), "The harbour opens in March.".to_string()];
    let kept = vec!["The harbour opens in March.".to_string()];
    let (chat, local) = (audience_of(None), audience_of(Some("local")));

    // Project settings that are not downloaded may hold a lock, and nobody
    // can say to whom.
    let env = env_with_a_document_that_cannot_be_found();
    let ctx = env.ctx();
    assert_eq!(harbour_for(&ctx, Some(&chat)), both);
    let stub = env.write("Projects/far/away/.notesage/.project.json.icloud", "");
    for audience in [&chat, &local] {
        assert_eq!(harbour_for(&ctx, Some(audience)), kept, "{audience:?}");
        assert_eq!(ctx.topic_withheld("Harbour", audience).unwrap(), 1, "{audience:?}");
    }
    std::fs::remove_file(stub).unwrap();
    assert_eq!(harbour_for(&ctx, Some(&chat)), both);

    // Settings in a folder the look does not enter lock nothing a document
    // could be found in.
    env.write("Projects/app/node_modules/pkg/.notesage/project.json", LOCKED_TO_LOCAL);
    env.write("Projects/app/.cache/.notesage/project.json", LOCKED_TO_LOCAL);
    assert_eq!(harbour_for(&ctx, Some(&chat)), both);

    // A folder in the library that is a link into a locked project outside
    // it: the link is not entered, and where it leads is asked.
    #[cfg(unix)]
    {
        let vault = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(vault.path().join("secret/deep/.notesage")).unwrap();
        std::fs::create_dir_all(vault.path().join("secret/.notesage")).unwrap();
        std::fs::write(vault.path().join("secret/.notesage/project.json"), LOCKED_TO_LOCAL).unwrap();
        std::fs::create_dir_all(vault.path().join("open/shelf")).unwrap();
        // A link to a folder nothing locks is no lock…
        std::os::unix::fs::symlink(vault.path().join("open/shelf"), env.abs("Notes/Shelf")).unwrap();
        // …and neither is one that leads nowhere.
        std::os::unix::fs::symlink(vault.path().join("nowhere"), env.abs("Notes/Broken")).unwrap();
        assert_eq!(harbour_for(&ctx, Some(&chat)), both);
        // A second library that is itself a link into the locked project.
        let other = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(vault.path().join("secret/deep"), other.path().join("Library")).unwrap();
        let two = Ctx {
            state: &env.state,
            roots: vec![env.root(), other.path().join("Library")],
            index: IndexLookup { dbs: vec![env.index_db.clone()] },
        };
        assert_eq!(harbour_for(&two, Some(&chat)), kept);
        assert_eq!(harbour_for(&two, Some(&local)), both);
        assert_eq!(harbour_for(&ctx, Some(&chat)), both);

        std::os::unix::fs::symlink(vault.path().join("secret/deep"), env.abs("Notes/Linked")).unwrap();
        assert_eq!(harbour_for(&ctx, Some(&chat)), kept);
        assert_eq!(ctx.topic_withheld("Harbour", &chat).unwrap(), 1);
        assert_eq!(harbour_for(&ctx, Some(&local)), both);
    }
}

#[test]
fn a_pdf_whose_place_another_pdf_took_is_withheld_where_something_is_locked_until_it_is_found() {
    let env = env_that_always_looks();
    let ctx = env.ctx();
    let inbox = env.write("Inbox/scan.pdf", "%PDF-1.7 the first scan, about the harbour budget");
    digest_pdf(&ctx, &inbox, "The harbour budget is nine million.", "Harbour", "The budget is nine million.", "harbour budget is nine million");
    // Moved to where a look through the library does not go, and another
    // PDF now has its name: the file at the recorded place is not it.
    let away = tempfile::tempdir().unwrap();
    let moved = away.path().join("scan.pdf").to_string_lossy().to_string();
    move_file(&inbox, &moved);
    env.write("Inbox/scan.pdf", "%PDF-1.7 a second scan, about something else");
    let (chat, cloud, local) = (audience_of(None), audience_of(Some("cloud")), audience_of(Some("local")));
    let found = vec!["The budget is nine million.".to_string()];

    // On screen: changed since it was read, as far as anybody can tell.
    let source = ctx.topic("Harbour", None).unwrap().unwrap().sources[0].clone();
    assert!(source.stale && !source.missing);
    // Nothing is locked, so wherever the first scan went it is not locked:
    // it is judged where it was, like a note that changed.
    for audience in [&chat, &cloud, &local] {
        assert_eq!(harbour_for(&ctx, Some(audience)), found, "{audience:?}");
        assert_eq!(ctx.topic_withheld("Harbour", audience).unwrap(), 0, "{audience:?}");
    }

    // With a locked project in the library, the open Inbox does not speak
    // for a scan that may have been filed there.
    env.write("Projects/secret/.notesage/project.json", LOCKED_TO_LOCAL);
    for audience in [&chat, &cloud] {
        assert!(harbour_for(&ctx, Some(audience)).is_empty(), "{audience:?}");
        assert_eq!(ctx.topic_withheld("Harbour", audience).unwrap(), 1, "{audience:?}");
    }
    assert_eq!(harbour_for(&ctx, Some(&local)), found);
    assert_eq!(ctx.topic_withheld("Harbour", &local).unwrap(), 0);

    // A note that was edited where it lies is still the same document,
    // lock elsewhere or not.
    let note = env.write("Notes/plan.md", "The quay is rebuilt during the winter months.\n");
    env.digest(&note, &[("Quay", "place")], &[("The quay is rebuilt in winter.", "quay is rebuilt during the winter", &["Quay"])]);
    env.write("Notes/plan.md", "The quay is rebuilt during the winter months, and the spring too.\n");
    assert_eq!(ctx.search("quay", 10, false, Some(&chat)).unwrap().len(), 1);
}

// ---- A library reached through a link ----

#[cfg(unix)]
#[test]
fn what_was_read_through_a_link_into_a_locked_project_is_locked() {
    let env = Env::new();
    // The folders really lie below a locked project…
    env.write("Vault/secret/.notesage/project.json", LOCKED_TO_LOCAL);
    env.write("Vault/secret/deep/Library/Notes/plan.md", "The harbour budget is nine million, the plan says.\n");
    env.write("Vault/secret/deep/Inbox/memo.md", "The quay is rebuilt during the winter months, the memo says.\n");
    // …and the library is a link to one of them, the Inbox of another
    // library a link to the other. Neither link names the project's own
    // folder, so nothing on the way down the names has settings to read.
    std::os::unix::fs::symlink(env.abs("Vault/secret/deep/Library"), env.abs("Linked")).unwrap();
    std::fs::create_dir_all(env.abs("Plain")).unwrap();
    std::os::unix::fs::symlink(env.abs("Vault/secret/deep/Inbox"), env.abs("Plain/Inbox")).unwrap();

    let digest = |root: &str, path: &str, topic: &str, claim: &str, quote: &str| {
        let ctx = Ctx { state: &env.state, roots: vec![env.root().join(root)], index: IndexLookup { dbs: vec![env.index_db.clone()] } };
        let id = ctx.source_text(path, None, None).unwrap().id;
        ctx.save_digest(path, &id, digest_input("A summary.", &[(topic, "concept")], &[(claim, quote, &[topic])]), None).unwrap();
        // Still found where the record says, through the link.
        let source = ctx.topic(topic, None).unwrap().unwrap().sources[0].clone();
        assert_eq!(source.path.as_deref(), Some(path));
        for audience in [audience_of(None), audience_of(Some("cloud"))] {
            assert_eq!(ctx.topic_withheld(topic, &audience).unwrap(), 1, "{root}: {audience:?}");
            assert!(ctx.search(topic, 10, false, Some(&audience)).unwrap().is_empty(), "{root}: {audience:?}");
            assert!(ctx.topic_names(10, Some(&audience)).unwrap().is_empty(), "{root}: {audience:?}");
        }
        // The connection the project is locked to is given it.
        assert_eq!(ctx.topic_withheld(topic, &audience_of(Some("local"))).unwrap(), 0, "{root}");
        assert_eq!(ctx.search(topic, 10, false, Some(&audience_of(Some("local")))).unwrap().len(), 1, "{root}");
    };
    digest("Linked", &env.abs("Linked/Notes/plan.md"), "Harbour", "The harbour budget is nine million.", "the harbour budget is nine million");
    digest("Plain", &env.abs("Plain/Inbox/memo.md"), "Quay", "The quay is rebuilt in winter.", "quay is rebuilt during the winter");
}

// ---- Records deleted behind the app's back ----

#[test]
fn a_record_deleted_behind_the_apps_back_is_not_given_to_a_model() {
    let mut env = Env::new();
    let a = env.write("Notes/a.md", "The harbour budget is nine million, says Project Nightjar.\n");
    let b = env.write("Notes/b.md", "The harbour opens to traffic in March, the council said.\n");
    let c = env.write("Notes/c.md", "The harbour quay is rebuilt during the winter months.\n");
    let saved_a = env.digest(&a, &[("Harbour", "place"), ("Project Nightjar", "concept")], &[
        ("The harbour budget is nine million.", "the harbour budget is nine million", &["Harbour", "Project Nightjar"]),
    ]);
    env.digest(&b, &[("Harbour", "place")], &[("The harbour opens in March.", "the harbour opens to traffic in March", &["Harbour"])]);
    let saved_c = env.digest(&c, &[("Harbour", "place")], &[("The harbour quay is rebuilt in winter.", "harbour quay is rebuilt during the winter", &["Harbour"])]);
    let chat = audience_of(None);
    let texts = |env: &Env, audience: Option<&Audience>| -> Vec<String> {
        let mut texts: Vec<String> =
            env.ctx().search("harbour", 10, false, audience).unwrap().into_iter().map(|hit| hit.text).collect();
        texts.sort();
        texts
    };
    assert_eq!(texts(&env, Some(&chat)).len(), 3);

    // Document A is forgotten on another Mac: iCloud takes its record away
    // here. Nothing tells the app, and the Knowledge screen is not opened.
    std::fs::remove_file(record_path(env.lib.path(), &saved_a.id)).unwrap();
    // Document C's record is evicted, on an older macOS: a placeholder is
    // in its place. That is not a deleted record.
    std::fs::rename(record_path(env.lib.path(), &saved_c.id), stub_path(env.lib.path(), &saved_c.id)).unwrap();

    // The very next question a model asks is answered without A.
    let without_a = vec!["The harbour opens in March.".to_string(), "The harbour quay is rebuilt in winter.".to_string()];
    assert_eq!(texts(&env, Some(&chat)), without_a);
    assert_eq!(texts(&env, Some(&audience_of(Some("cloud")))), without_a);
    let ctx = env.ctx();
    assert_eq!(ctx.topic("Harbour", Some(&chat)).unwrap().unwrap().claims.len(), 2);
    assert_eq!(ctx.topic_withheld("Harbour", &chat).unwrap(), 1);
    assert_eq!(ctx.topic_names(10, Some(&chat)).unwrap(), vec!["Harbour"]);
    // The database has not been reconciled yet (that is at most a minute
    // away): the screen still counts three.
    assert_eq!(ctx.overview().unwrap().sources, 3);
    assert_eq!(texts(&env, None).len(), 3);

    // When that time has passed, whichever command comes next reconciles:
    // no visit to the Knowledge screen is needed.
    env.state.reconcile_after = Duration::ZERO;
    assert_eq!(texts(&env, None), without_a);
    let ctx = env.ctx();
    assert_eq!(ctx.overview().unwrap(), KnowledgeOverview { sources: 2, topics: 1, claims: 2 });
    assert!(ctx.topic("Project Nightjar", None).unwrap().is_none());
    assert_eq!(texts(&env, Some(&chat)), without_a);
}

#[test]
fn the_database_is_reconciled_again_only_when_the_last_time_is_long_enough_ago() {
    let mut env = Env::new();
    let first = db::tests::record_with(&records::tests::id_of(1), "Inbox/a.md", "2026-01-01T00:00:00Z", &[("T", "concept")], &[("claim", &["T"])]);
    write_record(env.lib.path(), &first).unwrap();
    assert_eq!(env.ctx().overview().unwrap().sources, 1);
    let second = db::tests::record_with(&records::tests::id_of(2), "Inbox/b.md", "2026-01-02T00:00:00Z", &[], &[]);
    write_record(env.lib.path(), &second).unwrap();
    // Within the minute: not looked at again.
    assert_eq!(env.ctx().overview().unwrap().sources, 1);
    assert_eq!(RECONCILE_AFTER, Duration::from_secs(60));
    // After it: the next command sees what arrived, and what went.
    env.state.reconcile_after = Duration::ZERO;
    assert_eq!(env.ctx().overview().unwrap().sources, 2);
    std::fs::remove_file(record_path(env.lib.path(), &first.id)).unwrap();
    assert_eq!(env.ctx().overview().unwrap(), KnowledgeOverview { sources: 1, topics: 0, claims: 0 });
}

// ---- A search for a model, when the best matches are withheld ----

/// A locked project with `documents` notes of forty claims each, every one
/// of them a better match for "harbour" than the one claim of the open note
/// beside it. Returns the open claim's text.
fn env_with_a_locked_project_full_of_better_matches(documents: usize) -> (Env, String) {
    let env = Env::new();
    for doc in 0..documents {
        let lines: Vec<String> =
            (0..40).map(|n| format!("Harbour harbour ledger {doc} line {n} is settled in full.")).collect();
        let path = env.write(&format!("Projects/secret/ledger-{doc}.md"), &format!("{}\n", lines.join("\n\n")));
        let texts: Vec<String> = (0..40).map(|n| format!("Harbour harbour {doc} {n}.")).collect();
        let claims: Vec<(&str, &str, &[&str])> =
            texts.iter().zip(&lines).map(|(text, line)| (text.as_str(), line.as_str(), &["Ledger"][..])).collect();
        assert_eq!(env.digest(&path, &[("Ledger", "concept")], &claims).kept, 40);
    }
    let open = "A long statement about the town, its council, the weather that week and many other things, which mentions the harbour once.";
    let note = env.write("Notes/town.md", "The town council met in the week of the storm and spoke of the harbour at the end.\n");
    env.digest(&note, &[("Town", "place")], &[(open, "spoke of the harbour at the end", &["Town"])]);
    env.write("Projects/secret/.notesage/project.json", LOCKED_TO_LOCAL);
    (env, open.to_string())
}

#[test]
fn a_search_for_a_model_is_not_emptied_by_better_matches_it_may_not_have() {
    // More withheld claims than one page of the search goes through.
    let (env, open) = env_with_a_locked_project_full_of_better_matches(6);
    let ctx = env.ctx();
    let texts = |query: &str, limit: u32, any: bool, audience: Option<&Audience>| -> Vec<String> {
        ctx.search(query, limit, any, audience).unwrap().into_iter().map(|hit| hit.text).collect()
    };
    // On screen the best eight are all from the locked project.
    let on_screen = texts("harbour", 8, false, None);
    assert_eq!(on_screen.len(), 8);
    assert!(!on_screen.contains(&open));

    // A chat, and another connection, get the claim they may have.
    for audience in [audience_of(None), audience_of(Some("cloud"))] {
        assert_eq!(texts("harbour", 8, false, Some(&audience)), vec![open.clone()], "{audience:?}");
        assert_eq!(texts("what about the harbour", 8, true, Some(&audience)), vec![open.clone()], "{audience:?}");
        assert_eq!(texts("harbour", 1, false, Some(&audience)), vec![open.clone()], "{audience:?}");
    }
    // The connection the project is locked to gets the best eight, cut to
    // the limit after the filter and not before.
    let local = texts("harbour", 8, false, Some(&audience_of(Some("local"))));
    assert_eq!(local, on_screen);
    assert_eq!(texts("harbour", 250, false, Some(&audience_of(Some("local")))).len(), 241);
    assert!(texts("harbour", 0, false, Some(&audience_of(None))).is_empty());
}

#[cfg(not(target_os = "ios"))]
#[test]
fn a_search_by_meaning_for_a_model_is_not_emptied_by_better_matches_it_may_not_have() {
    use super::meaning::tests::Fixture;
    // More than five hundred claims that say what is asked, all locked.
    let (env, open) = env_with_a_locked_project_full_of_better_matches(13);
    let ctx = env.ctx();
    let meaning = Fixture::installed();
    assert_eq!(meaning.prepare(&ctx.claim_texts().unwrap()).prepared, 13 * 40 + 1);
    let asked = |audience: Option<&Audience>| -> Vec<String> {
        ctx.search_meaning(&meaning.state, "harbour council mentions once", 5, audience).unwrap().into_iter().map(|hit| hit.text).collect()
    };
    let on_screen = asked(None);
    assert_eq!(on_screen.len(), 5);
    assert!(!on_screen.contains(&open));
    assert_eq!(asked(Some(&audience_of(Some("local")))), on_screen);
    assert_eq!(asked(Some(&audience_of(None))), vec![open.clone()]);
    assert_eq!(asked(Some(&audience_of(Some("cloud")))), vec![open]);
}
