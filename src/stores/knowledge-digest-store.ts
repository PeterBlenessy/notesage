import { create } from "zustand";
import { persist } from "zustand/middleware";
import { handleRehydrateResult } from "@/lib/persist-rehydrate";
import { isFlagEnabled } from "@/stores/flag-store";
import { useInboxStore } from "@/stores/inbox-store";
import { useRoutingStore } from "@/stores/routing-store";
import { canDigestWith, completeOnce, connectionModelLabel } from "@/lib/knowledge/complete";
import {
  MAX_SOURCE_FAILURES,
  runDigestQueue,
  type DigestOutcome,
  type SourceFailure,
} from "@/lib/knowledge/digest-runner";
import {
  isKnowledgeError,
  KNOWLEDGE_ERRORS,
  type CandidateOptions,
  type ScopeFolder,
} from "@/lib/knowledge/types";
import { libraryRootOfInbox, recordingsDir } from "@/lib/notes-root";
import type { Connection } from "@/lib/ai/connections";
import { tauriApi } from "@/lib/tauri";
import { log } from "@/lib/logger";

/**
 * Turning Inbox captures into knowledge, in the background.
 *
 * The Inbox fills from the phone faster than anyone files it, so nothing here
 * waits to be asked: when the feature is on, every capture that arrives is
 * read once by the model routed to Agent Tasks and stored as topics and
 * claims. What keeps that from being a surprise on someone's bill or
 * subscription is the daily allowance — a count of documents, because a count
 * is the one cost the app can state truthfully for every kind of connection
 * (it never learns what an API call or a subscription turn actually cost).
 */

export const DEFAULT_DAILY_LIMIT = 30;
export const MAX_DAILY_LIMIT = 500;

/** After the provider fails twice running, leave it alone for this long. */
export const RETRY_AFTER_MS = 10 * 60 * 1000;

/** How soon to ask again when the backend does not know the library yet. */
export const NOT_READY_RETRY_MS = 3000;

/** How many waiting documents are counted before the number becomes "N+". */
export const PENDING_COUNT_CAP = 200;

/**
 * A note is left alone until it has been unchanged this long. A capture is
 * finished the moment it arrives; a note may be mid-sentence, and reading it
 * now would spend a model call on a draft and another on the next draft.
 */
export const NOTE_SETTLE_SECS = 60 * 60;

/** A transcript is rewritten while speakers are being named; shorter, because
 *  nobody types a transcript. */
export const TRANSCRIPT_SETTLE_SECS = 10 * 60;

/** What is read, beyond the Inbox. Persisted. */
export interface DigestScope {
  /** The transcripts of recordings. */
  includeTranscripts: boolean;
  /** Every document in the library, not only the Inbox. */
  includeLibrary: boolean;
  /** PDFs, wherever documents are read. */
  includePdfs: boolean;
  /** Scanned PDFs (no text of their own), read by text recognition on this
   *  Mac. Only means something where the system can do that, and with PDFs on. */
  includeScans: boolean;
}

export const DEFAULT_SCOPE: DigestScope = {
  includeTranscripts: false,
  includeLibrary: false,
  includePdfs: true,
  includeScans: true,
};

/**
 * Where to look and what counts, for the Inbox at `inbox`.
 *
 * The Inbox is always read, and at once. The rest of the library is opt-in:
 * those are the user's own notes rather than things they sent here to be
 * read, so nothing outside the Inbox reaches a model until they say so.
 * `connectionId` is the connection the text will be sent to — the backend
 * leaves out every project locked to a different one. `exclude` are folders
 * the user has taken out of the reading: nothing in them is listed.
 */
export function digestScope(
  inbox: string,
  scope: DigestScope,
  connectionId: string | null,
  exclude: readonly string[] = [],
): { folders: ScopeFolder[]; options: CandidateOptions } {
  const folders: ScopeFolder[] = [{ path: inbox }];
  const root = libraryRootOfInbox(inbox);
  if (root && scope.includeTranscripts) {
    folders.push({ path: recordingsDir(root), onlyTranscripts: true, settleSecs: TRANSCRIPT_SETTLE_SECS });
  }
  if (root && scope.includeLibrary) {
    folders.push({ path: root, library: true, settleSecs: NOTE_SETTLE_SECS });
  }
  return {
    folders,
    options: {
      transcripts: scope.includeTranscripts,
      pdfs: scope.includePdfs,
      exclude: [...exclude],
      connection: connectionId,
    },
  };
}

/** At most this many folders can be left out; a list longer than this is a
 *  sign the switch should be off instead. */
export const MAX_EXCLUDED_FOLDERS = 50;

/** A folder path as it is compared: no trailing slash. */
function folderKey(path: string): string {
  const trimmed = path.trim().replace(/\/+$/, "");
  return trimmed === "" && path.trim().startsWith("/") ? "/" : trimmed;
}

/** True when `path` is `folder` or lies inside it. */
export function isInsideFolder(path: string, folder: string): boolean {
  const inner = folderKey(path);
  const outer = folderKey(folder);
  if (outer === "" || inner === "") return false;
  return inner === outer || inner.startsWith(outer === "/" ? "/" : `${outer}/`);
}

/**
 * Why a folder cannot be left out of the reading, or `null` when it can.
 *
 * - `outside`: it is not in the library, so nothing in it is read anyway;
 * - `everything`: it is the Inbox, or holds it — leaving it out would stop
 *   all reading, and the switch above the list is the honest way to do that;
 * - `listed`: it is already left out, itself or through a folder above it;
 * - `full`: the list is as long as it gets.
 */
export type ExcludeProblem = "outside" | "everything" | "listed" | "full";

export function excludeProblem(folder: string, inbox: string, listed: readonly string[]): ExcludeProblem | null {
  const key = folderKey(folder);
  const root = libraryRootOfInbox(inbox);
  if (key === "" || !key.startsWith("/")) return "outside";
  if (isInsideFolder(inbox, key)) return "everything";
  if (!isInsideFolder(key, root ?? inbox)) return "outside";
  if (listed.some((entry) => isInsideFolder(key, entry))) return "listed";
  if (listed.length >= MAX_EXCLUDED_FOLDERS) return "full";
  return null;
}

/** How often to look again while more than the Inbox is being read: nothing
 *  announces a note that has just settled the way a listing change announces
 *  a capture. */
export const WIDE_SCOPE_POLL_MS = 15 * 60 * 1000;

export type DigestStatus =
  | "idle"
  | "running"
  /** Today's allowance is used up and documents remain. */
  | "limit"
  /** No AI connection is set up for Agent Tasks (or at all). */
  | "no-connection"
  /** The routed connection cannot do single background calls. */
  | "unsupported-connection"
  /** The provider failed repeatedly; retried later or on "Process now". */
  | "failing";

interface DailyUsage {
  /** Local calendar day, `YYYY-MM-DD`. */
  day: string;
  count: number;
}

interface KnowledgeDigestStore extends DigestScope {
  /** Process new Inbox items without being asked. Persisted. */
  autoProcess: boolean;
  /** Documents sent to the model per day, at most. Persisted. */
  dailyLimit: number;
  usage: DailyUsage;
  /**
   * Folders (absolute paths) that are never read, whatever the switches
   * say. Persisted, per device: a path is where the library is on this Mac.
   */
  excludedFolders: string[];

  status: DigestStatus;
  /** Title of the document being read right now. */
  current: string | null;
  /** Documents waiting, capped at {@link PENDING_COUNT_CAP}. */
  pending: number;
  /** Digests saved since launch — proof the thing is doing something. */
  savedThisSession: number;
  /**
   * Documents this connection keeps failing on while answering for others
   * (too long for the model, declined). Left alone until the app restarts or
   * the connection changes; not recorded as skipped, because another model
   * may read them fine.
   */
  gaveUp: number;
  lastError: string | null;
  /** Not before this time (ms) unless the user asks. */
  retryAt: number;
  /** Whether this system can recognise text in a picture of a page. Null
   *  until asked; not persisted (it is a fact about the build). */
  ocrAvailable: boolean | null;
  /** The scans set aside before they could be read have been offered again.
   *  Persisted: it is done once, and again when the switch is turned on. */
  scansRetried: boolean;

  setAutoProcess: (on: boolean) => void;
  setDailyLimit: (limit: number) => void;
  /** Change what is read beyond the Inbox. */
  setScope: (scope: Partial<DigestScope>) => void;
  /**
   * Leave a folder out of the reading. Resolves why not, or `null` when it
   * was added. A folder inside it that was listed before is dropped: the new
   * entry covers it.
   */
  excludeFolder: (folder: string) => ExcludeProblem | null;
  /** Read a folder again. */
  includeFolder: (folder: string) => void;
  /** Ask the system whether it can recognise text (once per launch). */
  checkOcr: () => Promise<boolean>;
  /**
   * Offer the PDFs that were set aside as scans again. Resolves with how
   * many that was. They are only read if scans are being read now; one with
   * nothing to recognise is set aside again.
   */
  retryScans: () => Promise<number>;
  usedToday: () => number;
  /**
   * Work through the Inbox. `manual` is the user pressing "Process now": it
   * runs even with auto-processing off and ignores the retry delay, but never
   * the daily allowance.
   */
  run: (options?: { manual?: boolean }) => Promise<void>;
  /** Stop after the document in hand. */
  stop: () => void;
  refreshPending: () => Promise<void>;
}

export function localDay(now: Date = new Date()): string {
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${month}-${day}`;
}

/**
 * The connection background work is routed to, else the chat one — with the
 * model picked for that use case in Settings, which is how the provider and
 * model stay the user's choice without a second set of controls here.
 */
export function digestRoute(): { connection: Connection; model: string | undefined } | null {
  const routing = useRoutingStore.getState();
  for (const useCase of ["agent_tasks", "interactive"] as const) {
    const connection = routing.getConnectionForUseCase(useCase);
    if (connection) return { connection, model: routing.getModelForUseCase(useCase) };
  }
  return null;
}

/** Unreadable-answer counts per source, kept across passes within a session. */
const unreadable = new Map<string, number>();
/** Failed model calls per source id, so a failing document goes to the back. */
const failures = new Map<string, SourceFailure>();
let stopRequested = false;
let running = false;
/** The connection the failure counts were collected against. */
let failuresFor: string | null = null;

function countGaveUp(): number {
  let count = 0;
  for (const failure of failures.values()) if (failure.blamed >= MAX_SOURCE_FAILURES) count += 1;
  return count;
}

/** The PDF reader pulls in the whole PDF engine; loaded when a PDF turns up. */
async function readPdfText(path: string): Promise<string> {
  const { readPdfText: read } = await import("@/lib/knowledge/pdf-text");
  return read(path);
}

/** The same, for a PDF that is pictures of pages. */
async function readScannedPdfText(path: string, stopped: () => boolean): Promise<string> {
  const { readScannedPdfText: read } = await import("@/lib/knowledge/pdf-ocr");
  return read(path, { stopped });
}

/** The reason a scan was set aside under, before scans could be read. */
const NO_TEXT_REASON = "no-text";

export const useKnowledgeDigestStore = create<KnowledgeDigestStore>()(
  persist(
    (set, get) => ({
      autoProcess: true,
      dailyLimit: DEFAULT_DAILY_LIMIT,
      usage: { day: localDay(), count: 0 },
      excludedFolders: [],
      ...DEFAULT_SCOPE,

      status: "idle",
      current: null,
      pending: 0,
      savedThisSession: 0,
      gaveUp: 0,
      lastError: null,
      retryAt: 0,
      ocrAvailable: null,
      scansRetried: false,

      setAutoProcess: (on) => {
        set({ autoProcess: on });
        if (!on) get().stop();
      },

      setDailyLimit: (limit) => {
        const clamped = Math.min(MAX_DAILY_LIMIT, Math.max(1, Math.round(limit)));
        set({ dailyLimit: Number.isFinite(clamped) ? clamped : DEFAULT_DAILY_LIMIT });
      },

      setScope: (scope) => {
        // Turning scans on is a reason to look at the ones set aside while
        // they were off.
        set(scope.includeScans ? { ...scope, scansRetried: false } : scope);
        // Switched on while a pass is running: the pass asks whether scans
        // can be read here before its next scan, so find out now.
        if (scope.includeScans) void get().checkOcr();
        void get().refreshPending();
      },

      checkOcr: async () => {
        const known = get().ocrAvailable;
        if (known !== null) return known;
        let available = false;
        try {
          available = (await tauriApi.ocrAvailable()) === true;
        } catch (error) {
          log.warn("knowledge", "Could not ask about text recognition", error);
        }
        set({ ocrAvailable: available });
        return available;
      },

      retryScans: async () => {
        let offered = 0;
        try {
          const health = await tauriApi.knowledgeHealth();
          for (const skipped of health.skipped) {
            if (skipped.reason !== NO_TEXT_REASON) continue;
            try {
              await tauriApi.knowledgeForgetSource(skipped.id);
              offered += 1;
            } catch (error) {
              log.warn("knowledge", `Could not offer "${skipped.title}" again`, error);
            }
          }
          set({ scansRetried: true });
        } catch (error) {
          // Not marked done: tried again on the next pass.
          if (!isKnowledgeError(error, KNOWLEDGE_ERRORS.notReady)) {
            log.warn("knowledge", "Could not look for scans that were set aside", error);
          }
        }
        return offered;
      },

      excludeFolder: (folder) => {
        const inbox = useInboxStore.getState().dir;
        if (!inbox) return "outside";
        const listed = get().excludedFolders;
        const problem = excludeProblem(folder, inbox, listed);
        if (problem) return problem;
        const key = folderKey(folder);
        set({ excludedFolders: [...listed.filter((entry) => !isInsideFolder(entry, key)), key].sort() });
        void get().refreshPending();
        return null;
      },

      includeFolder: (folder) => {
        const key = folderKey(folder);
        set({ excludedFolders: get().excludedFolders.filter((entry) => folderKey(entry) !== key) });
        void get().refreshPending();
      },

      usedToday: () => {
        const { usage } = get();
        return usage.day === localDay() ? usage.count : 0;
      },

      stop: () => {
        if (running) stopRequested = true;
      },

      refreshPending: async () => {
        const dir = useInboxStore.getState().dir;
        if (!dir || !isFlagEnabled("knowledge")) {
          set({ pending: 0 });
          return;
        }
        try {
          const { folders, options } = digestScope(
            dir,
            get(),
            digestRoute()?.connection.id ?? null,
            get().excludedFolders,
          );
          const waiting = await tauriApi.knowledgeCandidates(folders, options, PENDING_COUNT_CAP);
          set({ pending: waiting.length });
        } catch (error) {
          if (isKnowledgeError(error, KNOWLEDGE_ERRORS.notReady)) return;
          log.warn("knowledge", "Could not count waiting documents", error);
        }
      },

      run: async ({ manual = false } = {}) => {
        if (running) return;
        if (!isFlagEnabled("knowledge")) return;
        if (!manual && !get().autoProcess) return;
        if (!manual && Date.now() < get().retryAt) return;

        const dir = useInboxStore.getState().dir;
        if (!dir) return;

        const route = digestRoute();
        if (!route) {
          set({ status: "no-connection" });
          return;
        }
        const { connection, model } = route;
        if (!canDigestWith(connection)) {
          set({ status: "unsupported-connection" });
          return;
        }

        running = true;
        stopRequested = false;
        // What one model could not read says nothing about another.
        const routed = `${connection.id}\n${model ?? ""}`;
        if (failuresFor !== routed) {
          failures.clear();
          unreadable.clear();
          failuresFor = routed;
        }
        set({ status: "running", lastError: null, gaveUp: countGaveUp() });
        try {
          // Asked for every scan, not once per pass: the user may switch
          // scans off (or on) while the pass is running. Whether this Mac
          // can recognise text is only asked when scans are wanted at all.
          const scansSwitchedOn = () => get().includePdfs && get().includeScans;
          const scansWanted = () => scansSwitchedOn() && get().ocrAvailable === true;
          if (scansSwitchedOn()) await get().checkOcr();
          if (scansWanted() && !get().scansRetried) await get().retryScans();
          const result = await runDigestQueue({
            api: tauriApi,
            complete: (prompt) => completeOnce(prompt, connection, { workDir: dir, model }),
            modelLabel: connectionModelLabel(connection, model),
            audience: { connection: connection.id },
            unreadable,
            failures,
            readPdfText,
            readScannedPdfText,
            scansWanted,
            // Asked for afresh each time: the switches may change mid-pass.
            candidates: (limit) => {
              const { folders, options } = digestScope(dir, get(), connection.id, get().excludedFolders);
              return tauriApi.knowledgeCandidates(folders, options, limit);
            },
            callsLeft: () => get().dailyLimit - get().usedToday(),
            shouldContinue: () => !stopRequested && isFlagEnabled("knowledge") && (manual || get().autoProcess),
            onModelCall: () => {
              const today = localDay();
              const used = get().usage.day === today ? get().usage.count : 0;
              set({ usage: { day: today, count: used + 1 } });
            },
            onStart: (candidate) => set({ current: candidate.title }),
            onOutcome: (candidate, outcome: DigestOutcome) => {
              if (outcome.status === "saved") set({ savedThisSession: get().savedThisSession + 1 });
              if (outcome.status === "failed") {
                log.warn("knowledge", "Could not digest a document", { path: candidate.path, error: outcome.error });
              }
            },
          });

          if (result.end === "failing") {
            set({ status: "failing", lastError: result.error ?? null, retryAt: Date.now() + RETRY_AFTER_MS });
          } else if (result.end === "limit") {
            set({ status: "limit" });
          } else {
            set({ status: "idle" });
          }
        } catch (error) {
          if (isKnowledgeError(error, KNOWLEDGE_ERRORS.notReady)) {
            // Launch is still in progress: nothing was read or sent. Not a
            // failure to show anyone — just come back in a moment.
            set({ status: "idle", retryAt: Date.now() + NOT_READY_RETRY_MS });
            return;
          }
          // The store itself failed (the database, the records folder) — not
          // the provider. Say so and wait, rather than loop on it.
          const message = error instanceof Error ? error.message : String(error);
          log.error("knowledge", "Inbox processing stopped", error);
          set({ status: "failing", lastError: message, retryAt: Date.now() + RETRY_AFTER_MS });
        } finally {
          running = false;
          stopRequested = false;
          set({ current: null, gaveUp: countGaveUp() });
          await get().refreshPending();
        }
      },
    }),
    {
      name: "notesage-knowledge-digest",
      onRehydrateStorage: () => (_state, error) => handleRehydrateResult("notesage-knowledge-digest", error),
      partialize: (state) => ({
        autoProcess: state.autoProcess,
        dailyLimit: state.dailyLimit,
        usage: state.usage,
        includeTranscripts: state.includeTranscripts,
        includeLibrary: state.includeLibrary,
        includePdfs: state.includePdfs,
        includeScans: state.includeScans,
        scansRetried: state.scansRetried,
        excludedFolders: state.excludedFolders,
      }),
    },
  ),
);

/** Test seam: the module-level run state does not reset with the store. */
export function resetKnowledgeDigestForTests(): void {
  running = false;
  stopRequested = false;
  unreadable.clear();
  failures.clear();
  failuresFor = null;
}
