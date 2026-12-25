import { tauriApi } from "@/lib/tauri";
import { useEditorStore } from "@/stores/editor-store";
import { serializeFrontmatter, type Frontmatter } from "@/lib/frontmatter";
import { isLibraryPathLocked } from "@/lib/library-lock";
import { log } from "@/lib/logger";

/**
 * How long a change waits before it is handed to the backend. Source mode
 * updates the store on every keystroke and the message carries the whole
 * document, so one message per burst of typing is enough.
 */
export const UNSAVED_STASH_DELAY_MS = 200;

/** A recovery that has not answered by then does not hold the start up. */
const RECOVERY_TIMEOUT_MS = 3000;

let recovery: Promise<void> | null = null;

/**
 * Have the backend WRITE whatever a previous WebView of this process left
 * held, before this one reads any document from disk.
 *
 * A WebView starts over without the process exiting when the app reloads it
 * after sleep. A save runs first, but in exactly that situation it often
 * cannot finish (the reload exists because the bridge stopped answering).
 * What the backend still holds then is text whose save never happened, the
 * only copy of it, and this used to clear it. On a fresh launch nothing is
 * held and this does nothing.
 *
 * Resolves when documents may be read. Never rejects, and never waits long:
 * a document that opens without the recovered words is better than an app
 * that does not start.
 */
export function recoverUnsavedFromBeforeReload(): Promise<void> {
  recovery ??= new Promise<void>((resolve) => {
    const timeout = setTimeout(() => {
      log.warn("save", "Recovering unsaved text from before a reload did not answer in time");
      resolve();
    }, RECOVERY_TIMEOUT_MS);
    // Inside a `then`, so that even a call that throws outright ends in the
    // warning below and not in a rejection: this promise is awaited by the
    // start-up document restore.
    Promise.resolve()
      .then(() => tauriApi.recoverUnsavedDocument())
      .then(
        (path) => {
          if (path) log.info("save", `Wrote unsaved text held from before a reload: ${path}`);
        },
        (error: unknown) => {
          log.warn("save", "Could not write unsaved text held from before a reload", error);
        },
      )
      .finally(() => {
        clearTimeout(timeout);
        resolve();
      });
  });
  return recovery;
}

/** Test seam: the next call asks the backend again. */
export function resetUnsavedRecovery(): void {
  recovery = null;
}

// From the clock rather than a counter from zero, so that numbers never
// repeat within one WebView even if this module is evaluated twice. The
// backend starts its own count over when a WebView asks for the recovery.
let lastSeq = 0;
function nextSeq(): number {
  lastSeq = Math.max(lastSeq + 1, Date.now());
  return lastSeq;
}

/**
 * Keep the backend holding the open document's unsaved text, so it can write
 * it when the app exits.
 *
 * Auto-save runs a second after the last keystroke. ⌘Q, Quit in the Dock menu
 * and logging out terminate the app without giving this WebView a turn to
 * save, so text typed inside that second was lost. The backend cannot ask for
 * it at that point; it has to hold it already. See `commands/unsaved.rs`.
 *
 * What is still exposed: the last `UNSAVED_STASH_DELAY_MS` plus the editor's
 * own serialize debounce (150 ms).
 *
 * Returns a function that stops watching.
 */
export function startUnsavedStash(): () => void {
  let held = false;
  let ready = false;
  let sendWhenReady = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let sentPath: string | null = null;
  let sentContent: string | null = null;
  let sentFrontmatter: Frontmatter | null = null;
  let sentSavedAt: number | undefined;

  /** The open document, if the backend should be holding its text. */
  const unsaved = () => {
    const { openDocuments, activeTabId } = useEditorStore.getState();
    const doc = openDocuments.find((d) => d.id === activeTabId);
    if (!doc || !doc.isDirty || doc.deleted || doc.contentLoaded === false) return null;
    // A save is refused inside a library that is being moved; so is this.
    if (isLibraryPathLocked(doc.filePath)) return null;
    return doc;
  };

  const clear = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    sentPath = null;
    sentContent = null;
    sentFrontmatter = null;
    sentSavedAt = undefined;
    sendWhenReady = false;
    if (!held) return;
    held = false;
    tauriApi.clearUnsavedDocument(nextSeq()).catch((error: unknown) => {
      log.warn("save", "Could not clear the unsaved-text stash", error);
    });
  };

  const send = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    // Not before the recovery has answered: it writes and empties whatever
    // the backend holds, and must find the previous WebView's text there.
    if (!ready) {
      sendWhenReady = true;
      return;
    }
    const doc = unsaved();
    if (!doc) return;
    sentPath = doc.filePath;
    sentContent = doc.content;
    sentFrontmatter = doc.frontmatter;
    sentSavedAt = doc.lastSavedAt;
    held = true;
    tauriApi
      .stashUnsavedDocument(doc.filePath, serializeFrontmatter(doc.frontmatter, doc.content), nextSeq())
      .catch((error: unknown) => {
        log.warn("save", "Could not stash unsaved text", error);
      });
  };

  const sync = () => {
    const doc = unsaved();
    if (!doc) {
      // At once: text the backend still held after a save, a close or a
      // delete would be written over the file on exit.
      clear();
      return;
    }
    if (
      doc.filePath === sentPath &&
      doc.content === sentContent &&
      doc.frontmatter === sentFrontmatter &&
      // A save completed and the document is STILL unsaved (it wrote older
      // text than this). The backend dropped what it held when that save
      // landed, so it is told again.
      doc.lastSavedAt === sentSavedAt
    ) {
      return;
    }
    if (held && sentPath !== null && doc.filePath !== sentPath) {
      // Renamed or moved. Until told, the backend names the OLD file, and a
      // quit would re-create it beside the renamed note.
      send();
      return;
    }
    if (!timer) timer = setTimeout(send, UNSAVED_STASH_DELAY_MS);
  };

  void recoverUnsavedFromBeforeReload().then(() => {
    if (stopped) return;
    ready = true;
    if (sendWhenReady) {
      sendWhenReady = false;
      send();
    }
  });
  sync();
  const unsubscribe = useEditorStore.subscribe(sync);

  return () => {
    stopped = true;
    unsubscribe();
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
}
