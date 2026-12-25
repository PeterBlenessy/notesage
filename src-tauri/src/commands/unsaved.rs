//! The open document's unsaved text, held here so it can be written when the
//! app exits.
//!
//! The editor saves one second after the last keystroke. Quitting inside that
//! second used to lose the text: ⌘Q, Quit in the Dock menu and logging out all
//! go straight to `applicationWillTerminate`, which gives the WebView no turn
//! to run a save, and the Rust side knew nothing about what had been typed.
//!
//! So the frontend mirrors the open document here while it has unsaved
//! changes ([`stash_unsaved_document`]) and takes it back when it is saved or
//! closed ([`clear_unsaved_document`]). `RunEvent::Exit` — which every way of
//! quitting reaches — calls [`UnsavedDocumentState::flush_for_exit`], which
//! writes whatever is still held.
//!
//! There is ONE slot because the app shows one document. Each message carries
//! a sequence number that only grows: commands are async and may be handled
//! out of order, and a late "stash" must not resurrect text that a later
//! "clear" (the document was saved, or deleted) took back.
//!
//! Three more rules keep the held text from ever being OLDER than the file:
//!
//! - A save that completes drops text that was held before it started
//!   ([`UnsavedDocumentState::write_through`], used by `write_file`). The
//!   frontend sends its own "clear" after a save, but ⌘S followed at once by
//!   ⌘Q can quit before that message arrives.
//! - The exit write waits (briefly) for a save of the same file that is still
//!   being written, so the two cannot interleave.
//! - A WebView that starts over (the reload after sleep) asks for the held
//!   text to be WRITTEN before it reads the file
//!   ([`recover_unsaved_document`]): what is still held then is text whose
//!   save never happened, and the only copy of it.

use std::collections::HashMap;
use std::fs;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::State;

/// How long the exit write waits for a save of the same file that is still in
/// flight. A stuck volume must not hold the quit up.
const EXIT_WAIT_FOR_SAVE: Duration = Duration::from_millis(750);

#[derive(Default)]
struct Slot {
    /// Highest sequence number applied so far.
    seq: u64,
    /// Bumped whenever `doc` is set or dropped: lets a save tell whether the
    /// held text is the one that was there when it started.
    generation: u64,
    /// `(path, full file text)` of the document with unsaved changes.
    doc: Option<(String, String)>,
    /// Saves being written right now, by path.
    writing: HashMap<String, usize>,
}

#[derive(Default)]
pub struct UnsavedDocumentState(Mutex<Slot>);

impl UnsavedDocumentState {
    pub fn new() -> Self {
        Self::default()
    }

    fn slot(&self) -> std::sync::MutexGuard<'_, Slot> {
        // A poisoned lock still holds the user's text; keep using it.
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Hold `content` as the unsaved text of `path`. Ignored (returns `false`)
    /// when a message with a higher sequence number was already applied.
    pub fn stash(&self, path: String, content: String, seq: u64) -> bool {
        let mut slot = self.slot();
        if seq <= slot.seq {
            return false;
        }
        slot.seq = seq;
        slot.generation += 1;
        slot.doc = Some((path, content));
        true
    }

    /// Drop the held text: the document was saved, closed or deleted.
    pub fn clear(&self, seq: u64) -> bool {
        let mut slot = self.slot();
        if seq <= slot.seq {
            return false;
        }
        slot.seq = seq;
        slot.generation += 1;
        slot.doc = None;
        true
    }

    /// Run a save of `path`. If it succeeds, text held for that file since
    /// BEFORE the save started is dropped: the save wrote the document as it
    /// was later than that, so the held text is older than the file now.
    /// Text stashed while the save was being written is kept — it may be
    /// newer than what the save wrote.
    pub fn write_through<T>(
        &self,
        path: &str,
        write: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        let generation = {
            let mut slot = self.slot();
            *slot.writing.entry(path.to_string()).or_insert(0) += 1;
            slot.generation
        };
        let result = write();
        let mut slot = self.slot();
        if let Some(count) = slot.writing.get_mut(path) {
            *count -= 1;
            if *count == 0 {
                slot.writing.remove(path);
            }
        }
        let held_since_before = slot.generation == generation
            && slot.doc.as_ref().is_some_and(|(held, _)| held == path);
        if result.is_ok() && held_since_before {
            slot.generation += 1;
            slot.doc = None;
        }
        result
    }

    /// Write the held text to its file, if there is any. Called from
    /// `RunEvent::Exit`. Returns the path written and the outcome, or `None`
    /// when nothing was unsaved.
    pub fn flush_for_exit(&self) -> Option<(String, Result<(), String>)> {
        // A save of this very file may be mid-write on another thread. Let it
        // finish: it will usually take the held text with it, and two writes
        // at once could leave a mix of both.
        let deadline = Instant::now() + EXIT_WAIT_FOR_SAVE;
        loop {
            let mut slot = self.slot();
            let busy = slot
                .doc
                .as_ref()
                .is_some_and(|(path, _)| slot.writing.contains_key(path));
            if busy && Instant::now() < deadline {
                drop(slot);
                std::thread::sleep(Duration::from_millis(10));
                continue;
            }
            let (path, content) = slot.doc.take()?;
            slot.generation += 1;
            drop(slot);
            let result = write_in_place(&path, &content);
            return Some((path, result));
        }
    }

    /// Write the held text because the WebView is starting over, and let its
    /// sequence numbers start over too (they come from that WebView's clock,
    /// which may have stepped back).
    pub fn recover(&self) -> Option<(String, Result<(), String>)> {
        let written = self.flush_for_exit();
        self.slot().seq = 0;
        written
    }
}

/// Write `content` the way a save does: into the file itself.
///
/// Not a temp file renamed over the note. That replaces the file, and with it
/// its Finder tags and other extended attributes, its creation date and any
/// hard link — and it succeeds on a note the user made read-only, which a
/// save rightly cannot write. `fs::write` also follows a symlink and does not
/// create a missing folder (the document was moved or deleted; re-creating a
/// tree for it would be wrong).
fn write_in_place(path: &str, content: &str) -> Result<(), String> {
    fs::write(path, content).map_err(|e| format!("Failed to write {}: {}", path, e))
}

/// Mirror the open document's unsaved text. `content` is the whole file as a
/// save would write it (frontmatter included). `seq` must grow with every
/// call to this command or [`clear_unsaved_document`].
#[tauri::command]
pub async fn stash_unsaved_document(
    state: State<'_, UnsavedDocumentState>,
    path: String,
    content: String,
    seq: u64,
) -> Result<(), String> {
    state.stash(path, content, seq);
    Ok(())
}

/// The open document has no unsaved text any more (saved, closed, deleted).
#[tauri::command]
pub async fn clear_unsaved_document(
    state: State<'_, UnsavedDocumentState>,
    seq: u64,
) -> Result<(), String> {
    state.clear(seq);
    Ok(())
}

/// Called once by a WebView as it starts, BEFORE it reads any document: write
/// whatever a previous WebView of this process left held. Returns the path
/// that was written, or `None` when nothing was held (every fresh launch).
#[tauri::command]
pub async fn recover_unsaved_document(
    state: State<'_, UnsavedDocumentState>,
) -> Result<Option<String>, String> {
    match state.recover() {
        None => Ok(None),
        Some((path, Ok(()))) => {
            log::info!(target: "notesage::lifecycle", "Wrote unsaved edits held from before a reload: {path}");
            Ok(Some(path))
        }
        Some((_, Err(e))) => {
            log::error!(target: "notesage::lifecycle", "Could not write unsaved edits held from before a reload: {e}");
            Err(e)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn note(dir: &tempfile::TempDir, name: &str, text: &str) -> String {
        let path = dir.path().join(name);
        fs::write(&path, text).unwrap();
        path.to_string_lossy().into_owned()
    }

    #[test]
    fn exit_writes_the_unsaved_text() {
        let dir = tempfile::tempdir().unwrap();
        let path = note(&dir, "a.md", "saved");
        let state = UnsavedDocumentState::new();
        state.stash(path.clone(), "saved\n\ntyped just before quitting".into(), 1);

        let (written, result) = state.flush_for_exit().expect("something to write");

        assert_eq!(written, path);
        assert!(result.is_ok(), "{result:?}");
        assert_eq!(fs::read_to_string(&path).unwrap(), "saved\n\ntyped just before quitting");
        // No temp file is left next to the note.
        let leftovers: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n != "a.md")
            .collect();
        assert!(leftovers.is_empty(), "{leftovers:?}");
    }

    #[test]
    fn exit_writes_nothing_when_nothing_is_unsaved() {
        let state = UnsavedDocumentState::new();
        assert!(state.flush_for_exit().is_none());
    }

    #[test]
    fn a_saved_document_is_not_written_again() {
        let dir = tempfile::tempdir().unwrap();
        let path = note(&dir, "a.md", "on disk");
        let state = UnsavedDocumentState::new();
        state.stash(path.clone(), "older unsaved text".into(), 1);
        state.clear(2);

        assert!(state.flush_for_exit().is_none());
        assert_eq!(fs::read_to_string(&path).unwrap(), "on disk");
    }

    #[test]
    fn a_stash_that_arrives_after_a_later_clear_is_ignored() {
        let dir = tempfile::tempdir().unwrap();
        let path = note(&dir, "a.md", "on disk");
        let state = UnsavedDocumentState::new();
        // The save's "clear" (seq 5) is handled before the "stash" (seq 4)
        // that was sent ahead of it.
        assert!(state.clear(5));
        assert!(!state.stash(path.clone(), "stale".into(), 4));

        assert!(state.flush_for_exit().is_none());
        assert_eq!(fs::read_to_string(&path).unwrap(), "on disk");
    }

    #[test]
    fn a_clear_that_arrives_after_a_later_stash_is_ignored() {
        let dir = tempfile::tempdir().unwrap();
        let path = note(&dir, "a.md", "on disk");
        let state = UnsavedDocumentState::new();
        assert!(state.stash(path.clone(), "typed after the save".into(), 7));
        assert!(!state.clear(6));

        let (_, result) = state.flush_for_exit().expect("something to write");
        assert!(result.is_ok());
        assert_eq!(fs::read_to_string(&path).unwrap(), "typed after the save");
    }

    #[test]
    fn the_latest_document_replaces_the_previous_one() {
        let dir = tempfile::tempdir().unwrap();
        let a = note(&dir, "a.md", "a on disk");
        let b = note(&dir, "b.md", "b on disk");
        let state = UnsavedDocumentState::new();
        state.stash(a.clone(), "a unsaved".into(), 1);
        state.stash(b.clone(), "b unsaved".into(), 2);

        state.flush_for_exit();

        assert_eq!(fs::read_to_string(&a).unwrap(), "a on disk");
        assert_eq!(fs::read_to_string(&b).unwrap(), "b unsaved");
    }

    #[test]
    fn exit_flushes_only_once() {
        let dir = tempfile::tempdir().unwrap();
        let path = note(&dir, "a.md", "saved");
        let state = UnsavedDocumentState::new();
        state.stash(path, "unsaved".into(), 1);

        assert!(state.flush_for_exit().is_some());
        assert!(state.flush_for_exit().is_none());
    }

    #[test]
    fn a_document_whose_folder_is_gone_is_not_recreated() {
        let dir = tempfile::tempdir().unwrap();
        let gone = dir.path().join("moved-away").join("a.md");
        let state = UnsavedDocumentState::new();
        state.stash(gone.to_string_lossy().into_owned(), "unsaved".into(), 1);

        let (_, result) = state.flush_for_exit().expect("an attempt");

        assert!(result.is_err());
        assert!(!dir.path().join("moved-away").exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_symlinked_note_is_written_through_the_link() {
        let dir = tempfile::tempdir().unwrap();
        let real = note(&dir, "real.md", "saved");
        let link = dir.path().join("link.md");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let state = UnsavedDocumentState::new();
        state.stash(link.to_string_lossy().into_owned(), "unsaved".into(), 1);

        let (_, result) = state.flush_for_exit().expect("something to write");

        assert!(result.is_ok(), "{result:?}");
        assert!(fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
        assert_eq!(fs::read_to_string(&real).unwrap(), "unsaved");
    }

    #[cfg(unix)]
    #[test]
    fn the_note_keeps_its_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = note(&dir, "a.md", "saved");
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        let state = UnsavedDocumentState::new();
        state.stash(path.clone(), "unsaved".into(), 1);

        state.flush_for_exit();

        let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

    #[cfg(unix)]
    #[test]
    fn exit_writes_into_the_note_itself_rather_than_replacing_it() {
        // Replacing the file would drop its Finder tags, its creation date
        // and any hard link.
        use std::os::unix::fs::MetadataExt;
        let dir = tempfile::tempdir().unwrap();
        let path = note(&dir, "a.md", "saved");
        let inode = fs::metadata(&path).unwrap().ino();
        let state = UnsavedDocumentState::new();
        state.stash(path.clone(), "unsaved".into(), 1);

        state.flush_for_exit();

        assert_eq!(fs::read_to_string(&path).unwrap(), "unsaved");
        assert_eq!(fs::metadata(&path).unwrap().ino(), inode);
    }

    #[test]
    fn a_completed_save_drops_the_text_held_from_before_it() {
        // ⌘S then ⌘Q: the quit can arrive before the frontend's "clear".
        let dir = tempfile::tempdir().unwrap();
        let path = note(&dir, "a.md", "on disk");
        let state = UnsavedDocumentState::new();
        state.stash(path.clone(), "older unsaved text".into(), 1);

        state
            .write_through(&path, || fs::write(&path, "what the save wrote").map_err(|e| e.to_string()))
            .unwrap();

        assert!(state.flush_for_exit().is_none());
        assert_eq!(fs::read_to_string(&path).unwrap(), "what the save wrote");
    }

    #[test]
    fn text_stashed_while_a_save_was_being_written_is_kept() {
        let dir = tempfile::tempdir().unwrap();
        let path = note(&dir, "a.md", "on disk");
        let state = UnsavedDocumentState::new();
        state.stash(path.clone(), "older".into(), 1);

        state
            .write_through(&path, || {
                state.stash(path.clone(), "typed during the save".into(), 2);
                fs::write(&path, "what the save wrote").map_err(|e| e.to_string())
            })
            .unwrap();

        let (_, result) = state.flush_for_exit().expect("the newer text is still held");
        assert!(result.is_ok());
        assert_eq!(fs::read_to_string(&path).unwrap(), "typed during the save");
    }

    #[test]
    fn a_save_of_another_file_or_a_failed_save_leaves_the_held_text_alone() {
        let dir = tempfile::tempdir().unwrap();
        let a = note(&dir, "a.md", "a on disk");
        let b = note(&dir, "b.md", "b on disk");
        let state = UnsavedDocumentState::new();
        state.stash(a.clone(), "a unsaved".into(), 1);

        state.write_through(&b, || fs::write(&b, "b saved").map_err(|e| e.to_string())).unwrap();
        let failed: Result<(), String> = state.write_through(&a, || Err("disk full".to_string()));
        assert!(failed.is_err());

        let (written, result) = state.flush_for_exit().expect("a is still held");
        assert_eq!(written, a);
        assert!(result.is_ok());
        assert_eq!(fs::read_to_string(&a).unwrap(), "a unsaved");
    }

    #[test]
    fn exit_waits_for_a_save_of_the_same_file_that_is_still_being_written() {
        use std::sync::{mpsc, Arc};
        let dir = tempfile::tempdir().unwrap();
        let path = note(&dir, "a.md", "on disk");
        let state = Arc::new(UnsavedDocumentState::new());
        state.stash(path.clone(), "older unsaved text".into(), 1);

        let (started_tx, started_rx) = mpsc::channel();
        let saver = {
            let state = Arc::clone(&state);
            let path = path.clone();
            std::thread::spawn(move || {
                state
                    .write_through(&path, || {
                        started_tx.send(()).unwrap();
                        std::thread::sleep(Duration::from_millis(150));
                        fs::write(&path, "what the save wrote").map_err(|e| e.to_string())
                    })
                    .unwrap();
            })
        };
        started_rx.recv().unwrap();

        // The save is mid-write. The exit must not write the older text now
        // (the save would then land on top of it, or under it).
        let flushed = state.flush_for_exit();
        saver.join().unwrap();

        assert!(flushed.is_none(), "the save took the held text with it");
        assert_eq!(fs::read_to_string(&path).unwrap(), "what the save wrote");
    }

    #[cfg(unix)]
    #[test]
    fn a_note_made_read_only_is_not_overwritten_on_exit() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = note(&dir, "a.md", "saved");
        fs::set_permissions(&path, fs::Permissions::from_mode(0o444)).unwrap();
        // Root ignores the mode bits; the rule cannot be observed then.
        if fs::OpenOptions::new().write(true).open(&path).is_ok() {
            return;
        }
        let state = UnsavedDocumentState::new();
        state.stash(path.clone(), "unsaved".into(), 1);

        let (_, result) = state.flush_for_exit().expect("an attempt");

        assert!(result.is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "saved");
    }

    #[test]
    fn a_reloaded_webview_gets_the_held_text_written_and_a_fresh_sequence() {
        let dir = tempfile::tempdir().unwrap();
        let path = note(&dir, "a.md", "on disk");
        let state = UnsavedDocumentState::new();
        // The previous WebView's numbers came from its clock.
        state.stash(path.clone(), "typed before the reload".into(), 1_800_000_000_000);

        let (written, result) = state.recover().expect("something was held");

        assert_eq!(written, path);
        assert!(result.is_ok());
        assert_eq!(fs::read_to_string(&path).unwrap(), "typed before the reload");
        // The new WebView's clock may be behind the old one's.
        assert!(state.stash(path.clone(), "typed after the reload".into(), 5));
        assert!(state.recover().is_some());
        assert!(UnsavedDocumentState::new().recover().is_none());
    }
}
