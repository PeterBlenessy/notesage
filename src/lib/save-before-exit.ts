import { saveActiveDocumentBeforeLeaving } from "@/hooks/useFileOperations";
import { log } from "@/lib/logger";

/** What became of the open document's unsaved changes. */
export type SaveBeforeExitOutcome =
  /** Nothing was unsaved, or it was written. */
  | "saved"
  /** The write failed. A toast said why; the document is still open and unsaved. */
  | "failed"
  /** The backend did not answer in time. */
  | "timeout";

/**
 * Save the open document before the app restarts or the WebView reloads.
 *
 * Auto-save runs a second after the last keystroke; a restart for an update
 * or the reload after a slow wake-up inside that second used to discard the
 * text. (Quitting is covered separately, by the backend: `unsaved-stash.ts`.)
 *
 * Never rejects. `timeoutMs` bounds the wait, because one caller is the
 * recovery from a backend that has stopped answering.
 */
export async function saveBeforeExit(timeoutMs = 3000): Promise<SaveBeforeExitOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<SaveBeforeExitOutcome>((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  const saved = saveActiveDocumentBeforeLeaving().then(
    (ok): SaveBeforeExitOutcome => (ok ? "saved" : "failed"),
    (error: unknown): SaveBeforeExitOutcome => {
      log.warn("save", "Saving before exit failed", error);
      return "failed";
    },
  );
  try {
    return await Promise.race([saved, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Reload the WebView, saving the open document first. The reload is the
 * recovery from a backend that stopped answering after sleep, so the save is
 * given two seconds and the reload happens whatever came of it.
 */
export async function saveThenReload(reload: () => void = () => window.location.reload()): Promise<void> {
  await saveBeforeExit(2000);
  reload();
}
