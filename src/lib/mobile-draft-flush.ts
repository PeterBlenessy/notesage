/**
 * Saving the note being edited when something OTHER than the Reader decides
 * to leave it.
 *
 * The Reader's own Back saves the draft and then leaves. That was the only
 * save-on-leave there was, and with the native navigation shell up it is
 * unreachable: the web Back control is removed (`useNativeChrome`), the SYSTEM
 * pops the screen, and the web layer is told afterwards (`didPop`), at which
 * point the store closes the document and the Reader unmounts with the draft
 * still in React state. The Back button and the edge swipe both discarded the
 * edit, and a brand-new note was never created at all. A notification tap
 * (`jumpToFolder`) lost it the same way.
 *
 * So the save cannot depend on the Reader staying mounted, and cannot be
 * something only the Reader can start. While a note is in edit mode the Reader
 * registers a flush here; everything that leaves the document calls
 * `flushOpenDraft()` first — the `didPop` handler, `closeDocument`,
 * `jumpToFolder` — and the Reader calls its own flush when it unmounts for any
 * other reason. The flush itself is at most one write per draft, so calling it
 * from two of those places for one departure is harmless.
 *
 * Deliberately synchronous and fire-and-forget, for the reason
 * `setNavigationGate` is: the pop has already happened, and making the store's
 * navigation actions wait for a coordinated iCloud write would hold every one
 * of them behind it. The flush starts the write with the text it has now and
 * re-reads the listings when the write has finished.
 *
 * No imports: the store calls this, and it must not pull a screen in with it.
 */

let flush: (() => void) | null = null;

/** Register the open note's save. Returns the unregister, which only removes
 *  the flush it added — a document switch mounts the next Reader before the
 *  previous one's cleanup has necessarily run. */
export function registerDraftFlush(fn: () => void): () => void {
  flush = fn;
  return () => {
    if (flush === fn) flush = null;
  };
}

/** Save the note being edited, if one is. Never throws: this runs inside
 *  navigation actions, and a save that cannot start must not stop the user
 *  leaving the screen. */
export function flushOpenDraft(): void {
  try {
    flush?.();
  } catch {
    /* the flush reports its own failures; nothing here may block navigation */
  }
}

/**
 * Drafts whose save FAILED after the screen had already gone.
 *
 * There is no editor left to keep the text in at that point, and reporting
 * the failure while dropping what the user typed would be half an answer. The
 * text waits here, for the life of the process, and the Reader puts it back in
 * the editor the next time that note is opened (or, for a note that was never
 * created, the next "+" in the same folder).
 */
const unsaved = new Map<string, string>();

/**
 * A pending note has no file, so its path is only where it WOULD go — and a
 * real `Untitled.md` can sit at that very path. Keyed apart, so a draft that
 * never became a file is not put into the editor of a different note.
 */
export function draftKey(relPath: string, isNew: boolean): string {
  return isNew ? `new:${relPath}` : relPath;
}

export function keepUnsavedDraft(key: string, text: string): void {
  unsaved.set(key, text);
}

export function unsavedDraft(key: string): string | undefined {
  return unsaved.get(key);
}

export function forgetUnsavedDraft(key: string): void {
  unsaved.delete(key);
}

/** Test seam: forget the registered flush and every kept draft. */
export function resetDraftFlush(): void {
  flush = null;
  unsaved.clear();
}
