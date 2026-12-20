import { create } from "zustand";
import { tauriApi } from "@/lib/tauri";
import { log } from "@/lib/logger";
import {
  isKnowledgeError,
  KNOWLEDGE_ERRORS,
  type MeaningDownloadProgress,
  type MeaningProgress,
  type MeaningStatus,
} from "@/lib/knowledge/types";

/**
 * Search by meaning: whether its model is on this Mac, and how far the
 * statements are from all being findable by it.
 *
 * The model is a download the user asks for (it is hundreds of megabytes and
 * most people will never want it), so this store starts from "not there" and
 * everything that uses it works without it.
 */

/** What the backend rejects a cancelled download with. */
const DOWNLOAD_CANCELLED = "Download cancelled";

interface KnowledgeMeaningStore {
  /** `null` until the backend has been asked. */
  status: MeaningStatus | null;
  /** How far a running download is; `null` when none is. */
  download: MeaningDownloadProgress | null;
  /** Why the last download or removal failed. */
  error: string | null;
  removing: boolean;

  /** Ask the backend where things stand. */
  refresh: () => Promise<void>;
  /** At launch: where things stand, and get on with preparing what is not
   *  ready yet. */
  start: () => Promise<void>;
  startDownload: () => Promise<void>;
  cancelDownload: () => Promise<void>;
  /** Delete the model and everything prepared with it. */
  remove: () => Promise<void>;
  /** `knowledge-meaning-progress`. */
  onProgress: (progress: MeaningProgress) => void;
  /** `knowledge-meaning-download-progress`. */
  onDownloadProgress: (progress: MeaningDownloadProgress) => void;
}

/** Which question to the backend is the latest; an answer to an earlier one
 *  is older news than the answer already shown. */
let statusRequest = 0;
/** The last progress heard while a question was out. The answer may have
 *  been written before it, so it is laid over the answer when that comes:
 *  "all done" must not be undone by an answer from a moment earlier, after
 *  which nothing more would be heard. */
let heardSinceAsked: MeaningProgress | null = null;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const useKnowledgeMeaningStore = create<KnowledgeMeaningStore>((set, get) => ({
  status: null,
  download: null,
  error: null,
  removing: false,

  refresh: async () => {
    const request = ++statusRequest;
    heardSinceAsked = null;
    try {
      const status = await tauriApi.knowledgeMeaningStatus();
      if (request !== statusRequest) return;
      // Set by `onProgress` while the question was out; the compiler only
      // sees the `null` assigned above.
      const heard = heardSinceAsked as MeaningProgress | null;
      set({ status: heard ? { ...status, ...heard } : status });
    } catch (error) {
      if (isKnowledgeError(error, KNOWLEDGE_ERRORS.notReady)) return;
      log.warn("knowledge", "Could not read the state of search by meaning", error);
    }
  },

  start: async () => {
    await get().refresh();
    if (!get().status?.installed) return;
    try {
      await tauriApi.knowledgeMeaningPrepare();
    } catch (error) {
      log.warn("knowledge", "Could not start preparing search by meaning", error);
    }
  },

  startDownload: async () => {
    if (get().download !== null) return;
    const total = get().status?.model.sizeBytes ?? 0;
    set({ download: { downloaded: 0, total }, error: null });
    try {
      await tauriApi.knowledgeMeaningDownload();
    } catch (error) {
      // Cancelling is the user's own doing, and needs no explaining.
      if (message(error) !== DOWNLOAD_CANCELLED) {
        log.warn("knowledge", "Could not download the model for search by meaning", error);
        set({ error: message(error) });
      }
    } finally {
      set({ download: null });
      await get().refresh();
    }
  },

  cancelDownload: async () => {
    try {
      await tauriApi.knowledgeMeaningCancelDownload();
    } catch (error) {
      log.warn("knowledge", "Could not cancel the model download", error);
    }
  },

  remove: async () => {
    if (get().removing) return;
    set({ removing: true, error: null });
    try {
      await tauriApi.knowledgeMeaningRemove();
    } catch (error) {
      log.warn("knowledge", "Could not remove the model for search by meaning", error);
      set({ error: message(error) });
    } finally {
      set({ removing: false });
      await get().refresh();
    }
  },

  onProgress: (progress) => {
    heardSinceAsked = progress;
    const status = get().status;
    // Before the first answer there is nothing to update; the answer, when it
    // comes, has these numbers laid over it.
    if (status) set({ status: { ...status, ...progress } });
  },

  onDownloadProgress: (progress) => {
    // A late event must not bring a finished download back.
    if (get().download !== null) set({ download: progress });
  },
}));
