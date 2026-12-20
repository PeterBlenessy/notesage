import { buildDigestPrompt, isEmptyDigest, MAX_KNOWN_TOPICS, parseDigestResponse } from "./digest-prompt";
import {
  isKnowledgeError,
  KNOWLEDGE_ERRORS,
  type DigestInput,
  type KnowledgeAudience,
  type KnowledgeCandidate,
  type SavedDigest,
  type SourceText,
} from "./types";

/**
 * Digesting one source: read its text, ask the model once, hand the answer to
 * the backend to verify and store.
 *
 * Kept free of stores and of Tauri so the whole decision table — what is
 * saved, what is skipped for good, what is tried again later, what counts as
 * the provider being broken — can be tested as plain functions.
 */

/** Below this there is nothing to learn that the title does not already say:
 *  a link-only capture, a cookie wall, an empty note. */
export const MIN_SOURCE_CHARS = 400;

/** An answer that cannot be read is asked for once more, then given up on. */
export const MAX_UNREADABLE_ATTEMPTS = 2;

/** A PDF that cannot be opened is tried once more (the reader may simply not
 *  have been ready), then set aside. */
export const MAX_PDF_ATTEMPTS = 2;

/**
 * Why a source will not be offered again. Stored on its record.
 *
 * - `no-text`: a PDF with no text in it — a scan, pictures of pages — that
 *   text recognition was not asked to read, or found nothing in.
 * - `unreadable-document`: a PDF that could not be opened (damaged, or
 *   protected by a password).
 */
export type SkipReason =
  | "unsupported"
  | "too-short"
  | "no-content"
  | "unreadable-answer"
  | "no-text"
  | "unreadable-document";

export const SKIP_REASONS: readonly SkipReason[] = [
  "unsupported",
  "too-short",
  "no-content",
  "unreadable-answer",
  "no-text",
  "unreadable-document",
];

export type DigestOutcome =
  /** Stored. `kept` claims had their quote found in the source. */
  | { status: "saved"; kept: number; dropped: number }
  /** Recorded as not worth digesting; never offered again. */
  | { status: "skipped"; reason: SkipReason }
  /** Not now — the file is in iCloud only, or changed mid-way, or its project
   *  was locked to another AI connection after it was listed. No record. */
  | { status: "deferred"; reason: "not-downloaded" | "changed" | "locked" }
  /** The model call failed or answered nonsense. Counts against the provider. */
  | { status: "failed"; error: string };

/** The backend calls a digest needs — `tauriApi` satisfies it. */
export interface DigestApi {
  knowledgeSourceText(path: string, audience: KnowledgeAudience, text?: string): Promise<SourceText>;
  knowledgeTopicNames(limit: number, audience: KnowledgeAudience): Promise<string[]>;
  knowledgeSaveDigest(
    path: string,
    id: string,
    digest: DigestInput,
    text?: string,
    recognized?: boolean,
  ): Promise<SavedDigest>;
  knowledgeMarkSkipped(path: string, id: string, reason: string): Promise<void>;
}

export interface DigestDeps {
  api: DigestApi;
  /** One model call: prompt in, whole answer out. */
  complete: (prompt: string) => Promise<string>;
  /** What produced the digest, stored on the record. */
  modelLabel: string;
  /**
   * Who `complete` sends the prompt to. The backend is told with every
   * question whose answer goes into the prompt, and leaves out what that
   * connection may not have: a document in a project locked to another
   * connection (refused, even when it was listed a moment ago and locked
   * since), and the names of topics only such documents speak of.
   */
  audience: KnowledgeAudience;
  /**
   * The text of a PDF. The backend does not read PDFs: the app window does,
   * with the engine the viewer shows them with, so that a quote verified
   * against this text is one the viewer can find. Without it PDFs wait.
   */
  readPdfText?: (path: string) => Promise<string>;
  /**
   * The text of a PDF that has none of its own — a scan — by recognising it
   * in pictures of the pages. Absent where the system cannot do that, or the
   * user has switched it off: a scan is then set aside (`no-text`).
   */
  readScannedPdfText?: (path: string, stopped: () => boolean) => Promise<string>;
  /**
   * Whether scans are to be read, asked for each scan: the user may switch
   * it off while a pass is running, and the next scan must then be left
   * alone. Absent means yes, wherever `readScannedPdfText` is given.
   */
  scansWanted?: () => boolean;
  /**
   * True once the user has paused, or the feature is switched off. Reading
   * a scan takes minutes: it is handed to the reader so the reading stops,
   * and a scan given up on because of it is not counted as one that failed.
   * The reader rejects when it stops early; it never hands back the pages
   * it had as if they were the document.
   */
  stopped?: () => boolean;
  /** Unreadable answers so far, per source id. The caller owns the map so the
   *  count survives from one pass to the next. PDFs that would not open are
   *  counted in it too, under `pdf:<id>`, and scans whose text recognition
   *  failed under `scan:<id>`. */
  unreadable: Map<string, number>;
  /** Called just before the model is asked — the point a call is spent. */
  onModelCall?: () => void;
}

/** How much text a PDF gave, its page marks (and the space around them) not
 *  counted: forty empty pages are forty marks and no text. */
function pdfTextLength(text: string): number {
  return text.replace(/\f/g, "").trim().length;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A refused write that is "not now" rather than "broken":
 *
 * - the file is no longer the one that was read — it comes back as a
 *   candidate under its new content;
 * - a record for this source already exists but is not on this Mac yet
 *   (another Mac read it; iCloud has not brought it down) — writing would
 *   replace that Mac's work, so it waits for the download instead.
 */
function deferral(error: unknown): DigestOutcome | null {
  if (isKnowledgeError(error, KNOWLEDGE_ERRORS.changed)) return { status: "deferred", reason: "changed" };
  if (isKnowledgeError(error, KNOWLEDGE_ERRORS.notDownloaded)) return { status: "deferred", reason: "not-downloaded" };
  return null;
}

export async function digestOne(candidate: KnowledgeCandidate, deps: DigestDeps): Promise<DigestOutcome> {
  const { api } = deps;
  const skip = async (id: string, reason: SkipReason): Promise<DigestOutcome> => {
    try {
      await api.knowledgeMarkSkipped(candidate.path, id, reason);
    } catch (error) {
      const deferred = deferral(error);
      if (deferred) return deferred;
      throw error;
    }
    return { status: "skipped", reason };
  };

  let source: SourceText;
  try {
    source = await api.knowledgeSourceText(candidate.path, deps.audience);
  } catch (error) {
    // Not this connection's to read. Nothing is recorded: the lock may go,
    // and another connection may be routed to tomorrow.
    if (isKnowledgeError(error, KNOWLEDGE_ERRORS.locked)) return { status: "deferred", reason: "locked" };
    if (isKnowledgeError(error, KNOWLEDGE_ERRORS.notDownloaded)) return { status: "deferred", reason: "not-downloaded" };
    if (isKnowledgeError(error, KNOWLEDGE_ERRORS.unsupported)) return skip(candidate.id, "unsupported");
    // Unreadable for a reason of its own (permissions, a vanished file): not
    // the provider's fault, and not worth a permanent record.
    return { status: "deferred", reason: "changed" };
  }

  /** The PDF's text as it was read here; handed back with the digest so the
   *  backend verifies quotes against the very text the model saw. */
  let pdfText: string | undefined;
  /** That text was recognised in pictures of the pages, not read from the file. */
  let recognized = false;
  if (source.needsText) {
    if (!deps.readPdfText) return { status: "deferred", reason: "changed" };
    const key = `pdf:${source.id}`;
    try {
      pdfText = await deps.readPdfText(candidate.path);
    } catch {
      const attempts = (deps.unreadable.get(key) ?? 0) + 1;
      deps.unreadable.set(key, attempts);
      if (attempts >= MAX_PDF_ATTEMPTS) return skip(source.id, "unreadable-document");
      return { status: "deferred", reason: "changed" };
    }
    deps.unreadable.delete(key);
    if (pdfTextLength(pdfText) < MIN_SOURCE_CHARS) {
      // No text layer worth the name: a scan. Read the pictures instead, if
      // that can be done here.
      if (!deps.readScannedPdfText || deps.scansWanted?.() === false) return skip(source.id, "no-text");
      const scanKey = `scan:${source.id}`;
      const stopped = () => deps.stopped?.() ?? false;
      try {
        pdfText = await deps.readScannedPdfText(candidate.path, stopped);
      } catch {
        // Stopped half-way is not a scan that could not be read.
        if (stopped()) return { status: "deferred", reason: "changed" };
        const attempts = (deps.unreadable.get(scanKey) ?? 0) + 1;
        deps.unreadable.set(scanKey, attempts);
        if (attempts >= MAX_PDF_ATTEMPTS) return skip(source.id, "no-text");
        return { status: "deferred", reason: "changed" };
      }
      deps.unreadable.delete(scanKey);
      if (pdfTextLength(pdfText) < MIN_SOURCE_CHARS) return skip(source.id, "no-text");
      recognized = true;
    }
    const id = source.id;
    try {
      // Asked again with the text: what comes back is that text as the
      // backend will verify against (tidied, cut to the length limit).
      source = await api.knowledgeSourceText(candidate.path, deps.audience, pdfText);
    } catch (error) {
      if (isKnowledgeError(error, KNOWLEDGE_ERRORS.locked)) return { status: "deferred", reason: "locked" };
      if (isKnowledgeError(error, KNOWLEDGE_ERRORS.notDownloaded)) return { status: "deferred", reason: "not-downloaded" };
      return { status: "deferred", reason: "changed" };
    }
    // The file was replaced between the two questions.
    if (source.id !== id || source.needsText) return { status: "deferred", reason: "changed" };
  }

  if (source.text.trim().length < MIN_SOURCE_CHARS) return skip(source.id, pdfText === undefined ? "too-short" : "no-text");

  let knownTopics: string[] = [];
  try {
    knownTopics = await api.knowledgeTopicNames(MAX_KNOWN_TOPICS, deps.audience);
  } catch {
    // Expected only when the store is unavailable; the save below will say so.
  }

  let raw: string;
  deps.onModelCall?.();
  try {
    raw = await deps.complete(
      buildDigestPrompt({ title: source.title, url: source.url, text: source.text, knownTopics }),
    );
  } catch (error) {
    return { status: "failed", error: message(error) };
  }

  const parsed = parseDigestResponse(raw);
  if (!parsed) {
    const attempts = (deps.unreadable.get(source.id) ?? 0) + 1;
    deps.unreadable.set(source.id, attempts);
    if (attempts >= MAX_UNREADABLE_ATTEMPTS) return skip(source.id, "unreadable-answer");
    return { status: "failed", error: "The model's answer could not be read." };
  }
  deps.unreadable.delete(source.id);
  if (isEmptyDigest(parsed)) return skip(source.id, "no-content");

  try {
    const digest = { ...parsed, model: deps.modelLabel };
    const saved = recognized
      ? await api.knowledgeSaveDigest(candidate.path, source.id, digest, pdfText, true)
      : await api.knowledgeSaveDigest(candidate.path, source.id, digest, pdfText);
    return { status: "saved", kept: saved.kept, dropped: saved.dropped };
  } catch (error) {
    const deferred = deferral(error);
    if (deferred) return deferred;
    throw error;
  }
}

/** What is known about a source whose model call has failed. */
export interface SourceFailure {
  /** The connection has answered for another document around this one's
   *  failure, so the failure is this document's own and not an outage. */
  suspect: boolean;
  /** Failures counted against the document — only those while `suspect`. */
  blamed: number;
}

/** A document that keeps failing on a connection that answers for others
 *  (too long for the model, declined, an answer cut short) is left alone
 *  after this many such failures, until the app is restarted. Not recorded
 *  as skipped: a different model may read it fine. */
export const MAX_SOURCE_FAILURES = 2;

export interface QueueDeps extends DigestDeps {
  /** Failed model calls so far, per source id. The caller owns the map so a
   *  document that failed in one pass goes to the back of the next. */
  failures: Map<string, SourceFailure>;
  /** The next batch of undigested sources, newest first. */
  candidates: (limit: number) => Promise<KnowledgeCandidate[]>;
  /** Model calls still allowed today. */
  callsLeft: () => number;
  /** False as soon as the user pauses, or the feature is switched off. */
  shouldContinue: () => boolean;
  onStart?: (candidate: KnowledgeCandidate) => void;
  onOutcome?: (candidate: KnowledgeCandidate, outcome: DigestOutcome) => void;
}

export type QueueEnd =
  /** Nothing left to digest. */
  | "done"
  /** Today's allowance is used up; more remains. */
  | "limit"
  /** Paused or switched off mid-way. */
  | "stopped"
  /** The provider failed twice running — stop asking until later. */
  | "failing";

export interface QueueResult {
  end: QueueEnd;
  saved: number;
  skipped: number;
  /** The last failure's message, when `end` is `failing`. */
  error?: string;
}

const BATCH = 10;
/** Two failures in a row is a provider problem (no credit, no network, an
 *  agent that will not start), not a document problem. Carrying on would
 *  spend the whole queue discovering the same thing. */
const MAX_CONSECUTIVE_FAILURES = 2;

/**
 * Work through the undigested sources one at a time until there are none, the
 * day's allowance is spent, the user stops it, or the provider is failing.
 *
 * Sequential on purpose: this runs behind someone's back on their connection,
 * and one call at a time is what keeps it from competing with their own chat.
 *
 * One failure says nothing about whose fault it was. A document is only
 * blamed for failing once the connection has answered for another one: during
 * an outage every document fails and none is given up on, while a document
 * that alone keeps failing is dropped for the session after
 * `MAX_SOURCE_FAILURES`.
 */
export async function runDigestQueue(deps: QueueDeps): Promise<QueueResult> {
  const result: QueueResult = { end: "done", saved: 0, skipped: 0 };
  const { failures } = deps;
  /** Sources that could not be done this pass and must not be re-offered in it. */
  const setAside = new Set<string>();
  let consecutiveFailures = 0;
  /** The connection produced a usable answer during this pass. */
  let answered = false;

  for (;;) {
    const offered = (await deps.candidates(BATCH + setAside.size + failures.size)).filter(
      (c) => !setAside.has(c.id),
    );
    // Documents that failed before go last. Two that always fail would
    // otherwise sit at the head of a newest-first queue and end every pass
    // before anything behind them was read.
    const fresh = offered.filter((c) => !failures.has(c.id));
    const batch =
      fresh.length > 0 ? fresh : offered.filter((c) => (failures.get(c.id)?.blamed ?? 0) < MAX_SOURCE_FAILURES);
    if (batch.length === 0) return result;

    for (const candidate of batch) {
      if (!deps.shouldContinue()) return { ...result, end: "stopped" };
      if (deps.callsLeft() <= 0) return { ...result, end: "limit" };

      deps.onStart?.(candidate);
      const outcome = await digestOne(candidate, { ...deps, stopped: () => !deps.shouldContinue() });
      deps.onOutcome?.(candidate, outcome);

      if (outcome.status === "saved") result.saved += 1;
      else if (outcome.status === "skipped") result.skipped += 1;
      else setAside.add(candidate.id);

      if (outcome.status === "saved" || outcome.status === "skipped") failures.delete(candidate.id);
      if (outcome.status === "saved" || (outcome.status === "skipped" && outcome.reason === "no-content")) {
        // The connection works, so whatever failed before failed on its own
        // account. From here on those failures count against the document.
        answered = true;
        for (const failure of failures.values()) failure.suspect = true;
      }

      if (outcome.status === "failed") {
        const known = failures.get(candidate.id) ?? { suspect: false, blamed: 0 };
        const suspect = known.suspect || answered;
        failures.set(candidate.id, { suspect, blamed: suspect ? known.blamed + 1 : 0 });
        consecutiveFailures += 1;
        if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          return { ...result, end: "failing", error: outcome.error };
        }
      } else {
        consecutiveFailures = 0;
      }
    }
  }
}
