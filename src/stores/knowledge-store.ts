import { create } from "zustand";
import { useEditorStore } from "@/stores/editor-store";
import { useInboxStore } from "@/stores/inbox-store";
import { useRecordingsStore } from "@/stores/recordings-store";
import { tauriApi } from "@/lib/tauri";
import { log } from "@/lib/logger";
import {
  isKnowledgeError,
  KNOWLEDGE_ERRORS,
  type KnowledgeOverview,
  type SourceBrief,
  type TopicPage,
  type TopicSummary,
} from "@/lib/knowledge/types";

/**
 * The Knowledge view: what has been learned from the library, by topic.
 *
 * A third mode of the document column, beside the Inbox and Recordings, and
 * for the same reason they are modes: Quiet Composer shows one thing at a
 * time, and this is a place, not a document. There is deliberately no folder
 * of pages behind it. A topic's page is assembled from the stored claims each
 * time it is opened, so there is nothing to file, rename or lose track of —
 * and every claim on it leads back to the passage in the original.
 */

/** Topics listed at once. A personal library has hundreds, not thousands;
 *  past this the filter is the way in. */
export const TOPIC_LIST_LIMIT = 500;

const EMPTY_OVERVIEW: KnowledgeOverview = { sources: 0, topics: 0, claims: 0 };

interface KnowledgeStore {
  open: boolean;
  /** The topic whose page is shown; `null` is the list. */
  topic: string | null;
  filter: string;
  overview: KnowledgeOverview;
  topics: TopicSummary[];
  page: TopicPage | null;
  loading: boolean;
  error: string | null;
  /**
   * The backend has answered at least once. For the first moments after
   * launch it refuses everything (`knowledge:not-ready`) until the app has
   * told it where the library is; that is a wait, not an error.
   */
  ready: boolean;
  /** Digest summaries for list rows elsewhere (the Inbox), keyed by path. */
  briefs: Record<string, SourceBrief>;

  openKnowledge: (topic?: string | null) => void;
  closeKnowledge: () => void;
  toggleKnowledge: () => void;
  showTopic: (name: string | null) => void;
  setFilter: (filter: string) => void;
  /** Re-read counts, the topic list and the open page. */
  refresh: () => Promise<void>;
  /** Pick up records written on another device, then refresh. Resolves
   *  `false` when the backend is not ready yet and nothing was done. */
  sync: () => Promise<boolean>;
  loadBriefs: (paths: string[]) => Promise<void>;
}

/** Bumped on every topic change so a slow answer for the previous topic
 *  cannot land on the page of the one now showing. */
let pageRequest = 0;

export const useKnowledgeStore = create<KnowledgeStore>((set, get) => ({
  open: false,
  topic: null,
  filter: "",
  overview: EMPTY_OVERVIEW,
  topics: [],
  page: null,
  loading: false,
  error: null,
  ready: false,
  briefs: {},

  openKnowledge: (topic = null) => {
    // The column shows one thing.
    useInboxStore.getState().closeInbox();
    useRecordingsStore.getState().closeRecordings();
    set({ open: true });
    get().showTopic(topic);
    void get().refresh();
  },

  closeKnowledge: () => {
    if (get().open) set({ open: false });
  },

  toggleKnowledge: () => {
    if (get().open) get().closeKnowledge();
    else get().openKnowledge(get().topic);
  },

  showTopic: (name) => {
    const request = ++pageRequest;
    if (name === null) {
      set({ topic: null, page: null });
      return;
    }
    // Keep the old page up until the new one arrives only when it IS the same
    // topic (a refresh); a different topic must not show the wrong claims.
    set((state) => ({ topic: name, page: state.page?.name === name ? state.page : null }));
    tauriApi
      .knowledgeTopic(name)
      .then((page) => {
        if (request !== pageRequest) return;
        // A topic that no longer exists (its last source was forgotten) falls
        // back to the list rather than an empty page.
        set(page ? { page } : { topic: null, page: null });
      })
      .catch((error: unknown) => {
        if (request !== pageRequest) return;
        if (isKnowledgeError(error, KNOWLEDGE_ERRORS.notReady)) return;
        log.warn("knowledge", "Could not load the topic", error);
        set({ error: error instanceof Error ? error.message : String(error) });
      });
  },

  setFilter: (filter) => {
    set({ filter });
    void get().refresh();
  },

  refresh: async () => {
    set({ loading: true });
    try {
      const filter = get().filter.trim();
      const [overview, topics] = await Promise.all([
        tauriApi.knowledgeOverview(),
        tauriApi.knowledgeTopics(filter === "" ? null : filter, TOPIC_LIST_LIMIT),
      ]);
      set({ overview, topics, error: null, ready: true });
      const topic = get().topic;
      if (topic !== null) get().showTopic(topic);
    } catch (error) {
      if (isKnowledgeError(error, KNOWLEDGE_ERRORS.notReady)) return;
      log.warn("knowledge", "Could not load knowledge", error);
      set({ error: error instanceof Error ? error.message : String(error) });
    } finally {
      set({ loading: false });
    }
  },

  sync: async () => {
    try {
      await tauriApi.knowledgeSync();
    } catch (error) {
      if (isKnowledgeError(error, KNOWLEDGE_ERRORS.notReady)) return false;
      // What this Mac already has is still worth showing.
      log.warn("knowledge", "Could not sync knowledge records", error);
    }
    await get().refresh();
    return true;
  },

  loadBriefs: async (paths) => {
    if (paths.length === 0) {
      set({ briefs: {} });
      return;
    }
    try {
      set({ briefs: await tauriApi.knowledgeForSources(paths) });
    } catch (error) {
      if (isKnowledgeError(error, KNOWLEDGE_ERRORS.notReady)) return;
      log.warn("knowledge", "Could not load digest summaries", error);
    }
  },
}));

// The Inbox or Recordings opening takes the column. Subscriptions rather than
// calls from their `open` actions, for the reason recordings-store gives: the
// other direction would be an import cycle.
useInboxStore.subscribe((state, previous) => {
  if (state.open && !previous.open) useKnowledgeStore.getState().closeKnowledge();
});
useRecordingsStore.subscribe((state, previous) => {
  if (state.open && !previous.open) useKnowledgeStore.getState().closeKnowledge();
});

// So does any document becoming active — opening a claim's source is exactly
// that. Same test as recordings-store: a switch, or the already-active
// document being shown again (which only the access order reveals).
if (typeof useEditorStore.subscribe === "function") {
  useEditorStore.subscribe((state, previous) => {
    const switched = state.activeTabId !== previous.activeTabId;
    const reopened =
      state.activeTabId !== null &&
      state.documentAccessOrder !== previous.documentAccessOrder &&
      state.documentAccessOrder?.[0] === state.activeTabId;
    if (switched || reopened) useKnowledgeStore.getState().closeKnowledge();
  });
}
