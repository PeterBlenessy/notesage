import { create } from "zustand";
import { useEditorStore } from "@/stores/editor-store";
import { useInboxStore } from "@/stores/inbox-store";
import { useRecordingsStore } from "@/stores/recordings-store";
import { digestRoute } from "@/stores/knowledge-digest-store";
import { tauriApi } from "@/lib/tauri";
import { log } from "@/lib/logger";
import { canDigestWith, completeOnce, connectionModelLabel } from "@/lib/knowledge/complete";
import {
  buildContradictionPrompt,
  CHECK_SYSTEM_MESSAGE,
  MIN_CHECK_CLAIMS,
  parseContradictionResponse,
} from "@/lib/knowledge/contradictions";
import {
  isKnowledgeError,
  KNOWLEDGE_ERRORS,
  type HealthReport,
  type KnowledgeOverview,
  type SourceBrief,
  type TopicMap,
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

/** Topics drawn on the map at most. Past this the ring is too fine to read;
 *  the map says how many it leaves out, and the list has them all. */
export const MAP_TOPIC_LIMIT = 150;
/** Links drawn at most, strongest first. */
export const MAP_LINK_LIMIT = 1500;

/** What the column shows while no topic is open. */
export type KnowledgeListView = "topics" | "map" | "review";

/** How asking where a topic's documents disagree ended. */
export type CheckOutcome =
  /** Stored. `found` pairs of statements contradict each other. */
  | { status: "done"; found: number }
  /** A check is already running, or no topic is open. */
  | { status: "busy" }
  /** Fewer than two statements: nothing to compare. */
  | { status: "too-few" }
  | { status: "no-connection" }
  | { status: "unsupported-connection" }
  /** Some of the topic's documents may not be given to the connection that
   *  would check it: in a project locked to another one, or (while some
   *  project is locked) no longer to be found, or forgotten on another
   *  device. Nothing was sent. */
  | { status: "locked"; documents: number }
  /** The model answered something that is not a list of pairs. */
  | { status: "unreadable" }
  /** The topic's statements changed while the model was reading them. */
  | { status: "changed" }
  | { status: "failed"; error: string };

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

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
  /** Topics, or what needs looking at. Kept while a topic is open, so going
   *  back returns to where the topic was opened from. */
  view: KnowledgeListView;
  /** What needs looking at; `null` until it has been asked for. */
  health: HealthReport | null;
  healthLoading: boolean;
  /** What the map is drawn from; `null` until it has been asked for. */
  map: TopicMap | null;
  mapLoading: boolean;
  /** The topic a contradiction check is running for. */
  checking: string | null;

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

  showView: (view: KnowledgeListView) => void;
  loadHealth: () => Promise<void>;
  loadMap: () => Promise<void>;
  /**
   * Make the topic `from` part of `into`. Resolves with the name of the
   * topic it is part of afterwards. Rejects when the backend refuses.
   */
  mergeTopics: (from: string, into: string) => Promise<string>;
  /** Make a merged name a topic of its own again. */
  unmergeTopic: (name: string) => Promise<void>;
  /**
   * Show a topic under another name. `"exists"` when that name is another
   * topic already — the caller offers to merge the two instead.
   */
  renameTopic: (name: string, newName: string) => Promise<"renamed" | "exists">;
  /** Ask a model where the open topic's documents disagree. One call. */
  checkTopic: () => Promise<CheckOutcome>;
  /** Forget the open topic's stored check. */
  clearCheck: () => Promise<void>;
  /** Forget what was learned from (or decided about) a document. It is read
   *  again the next time documents are read. */
  forgetSource: (id: string) => Promise<void>;
  /** Forget several documents, one refresh at the end. Resolves with how
   *  many could not be forgotten. */
  forgetSources: (ids: string[]) => Promise<number>;
}

/** A newer answer about what needs looking at replaces an older one. */
let healthRequest = 0;
let mapRequest = 0;

/** Topic names are one name whatever their case. */
function sameTopic(a: string, b: string): boolean {
  const key = (name: string) => name.replace(/\s+/g, " ").trim().toLowerCase();
  return key(a) === key(b);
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
  view: "topics",
  health: null,
  healthLoading: false,
  map: null,
  mapLoading: false,
  checking: null,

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
      else if (get().view === "review" && get().open) void get().loadHealth();
      else if (get().view === "map" && get().open) void get().loadMap();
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

  showView: (view) => {
    set({ view });
    if (get().topic !== null) get().showTopic(null);
    if (view === "review") void get().loadHealth();
    if (view === "map") void get().loadMap();
  },

  loadMap: async () => {
    const request = ++mapRequest;
    set({ mapLoading: true });
    try {
      const map = await tauriApi.knowledgeTopicMap(MAP_TOPIC_LIMIT, MAP_LINK_LIMIT);
      if (request !== mapRequest) return;
      // While documents are being read the map is asked for again after
      // every one of them, and most of them change nothing on it. The same
      // map stays the same object, so nothing is laid out or drawn again.
      const same = JSON.stringify(map) === JSON.stringify(get().map);
      set(same ? { error: null } : { map, error: null });
    } catch (error) {
      if (isKnowledgeError(error, KNOWLEDGE_ERRORS.notReady)) return;
      log.warn("knowledge", "Could not load the map of topics", error);
      if (request === mapRequest) set({ error: message(error) });
    } finally {
      if (request === mapRequest) set({ mapLoading: false });
    }
  },

  loadHealth: async () => {
    const request = ++healthRequest;
    set({ healthLoading: true });
    try {
      const health = await tauriApi.knowledgeHealth();
      if (request === healthRequest) set({ health, error: null });
    } catch (error) {
      if (isKnowledgeError(error, KNOWLEDGE_ERRORS.notReady)) return;
      log.warn("knowledge", "Could not load what needs looking at", error);
      if (request === healthRequest) set({ error: message(error) });
    } finally {
      if (request === healthRequest) set({ healthLoading: false });
    }
  },

  mergeTopics: async (from, into) => {
    const name = await tauriApi.knowledgeMergeTopics(from, into);
    // The open page is the one that was merged away (or into): show what it
    // is part of now. `refresh` reloads the page it finds open.
    const open = get().topic;
    if (open !== null && (sameTopic(open, from) || sameTopic(open, into))) set({ topic: name });
    await get().refresh();
    return name;
  },

  unmergeTopic: async (name) => {
    await tauriApi.knowledgeUnmergeTopic(name);
    await get().refresh();
  },

  renameTopic: async (name, newName) => {
    let renamed: string;
    try {
      renamed = await tauriApi.knowledgeRenameTopic(name, newName);
    } catch (error) {
      if (isKnowledgeError(error, KNOWLEDGE_ERRORS.topicExists)) return "exists";
      throw error;
    }
    if (get().topic !== null && sameTopic(get().topic ?? "", name)) set({ topic: renamed });
    await get().refresh();
    return "renamed";
  },

  checkTopic: async () => {
    const page = get().page;
    if (!page || get().checking !== null) return { status: "busy" };
    if (page.claims.length < MIN_CHECK_CLAIMS) return { status: "too-few" };
    const route = digestRoute();
    if (!route) return { status: "no-connection" };
    const { connection, model } = route;
    if (!canDigestWith(connection)) return { status: "unsupported-connection" };
    const workDir = useInboxStore.getState().dir;
    if (!workDir) return { status: "failed", error: "The library folder is not known yet." };

    set({ checking: page.name });
    try {
      // A project locked to one AI connection keeps what was learned from it
      // away from every other. Asked of the backend, which reads the locks
      // from the projects themselves, before anything is sent.
      const audience = { connection: connection.id };
      const withheld = await tauriApi.knowledgeTopicWithheld(page.name, audience);
      if (withheld > 0) return { status: "locked", documents: withheld };

      // What is sent is not the page on screen, which was fetched a while
      // ago and for the user's eyes: it is the topic as the backend gives it
      // to this connection now, with the locks as they are now. The two are
      // the same claims unless something changed in between (a document was
      // read, forgotten, or its project locked), and then nothing is sent.
      const sendable = await tauriApi.knowledgeTopic(page.name, audience);
      if (!sendable || sendable.fingerprint !== page.fingerprint) {
        await get().refresh();
        return { status: "changed" };
      }

      const answer = await completeOnce(buildContradictionPrompt(sendable.name, sendable.claims), connection, {
        workDir,
        model,
        system: CHECK_SYSTEM_MESSAGE,
      });
      const pairs = parseContradictionResponse(answer, sendable.claims.length);
      if (pairs === null) return { status: "unreadable" };
      const found = await tauriApi.knowledgeSaveTopicCheck(page.name, sendable.fingerprint, {
        model: connectionModelLabel(connection, model),
        pairs,
      });
      await get().refresh();
      return { status: "done", found };
    } catch (error) {
      if (isKnowledgeError(error, KNOWLEDGE_ERRORS.changed)) {
        await get().refresh();
        return { status: "changed" };
      }
      log.warn("knowledge", "Could not check the topic for contradictions", error);
      return { status: "failed", error: message(error) };
    } finally {
      set({ checking: null });
    }
  },

  clearCheck: async () => {
    const topic = get().topic;
    if (topic === null) return;
    await tauriApi.knowledgeClearTopicCheck(topic);
    await get().refresh();
  },

  forgetSource: async (id) => {
    await tauriApi.knowledgeForgetSource(id);
    await get().refresh();
  },

  forgetSources: async (ids) => {
    let failed = 0;
    // One at a time: each is a file deletion and a database write behind
    // one lock, and nothing is gained by queueing them all at once.
    for (const id of ids) {
      try {
        await tauriApi.knowledgeForgetSource(id);
      } catch (error) {
        failed += 1;
        log.warn("knowledge", "Could not forget a document", error);
      }
    }
    await get().refresh();
    return failed;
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
