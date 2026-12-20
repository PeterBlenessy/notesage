/**
 * Knowledge — what the app has learned from the documents in the library.
 *
 * A source (an Inbox capture, a note) is digested ONCE by a model into a
 * summary, the topics it is about, and claims. Every claim carries a quote
 * the backend has found word for word in the source, so a claim is always one
 * click from the passage it came from.
 *
 * These mirror the Rust structs in `src-tauri/src/knowledge/` (serde
 * camelCase). The records themselves live in the library's hidden
 * `.notesage/knowledge/`, never as documents the user has to file.
 */

export type TopicKind = "person" | "organization" | "place" | "concept" | "event" | "work" | "other";

export const TOPIC_KINDS: readonly TopicKind[] = [
  "person",
  "organization",
  "place",
  "concept",
  "event",
  "work",
  "other",
];

export type SourceKind = "html" | "markdown" | "text" | "pdf";

/** A folder to look for documents in, recursively. */
export interface ScopeFolder {
  /** Absolute path. */
  path: string;
  /** Only the transcripts of the recordings below it. */
  onlyTranscripts?: boolean;
  /** A library rather than an inbox: tooling folders are not entered. */
  library?: boolean;
  /** Leave a document alone until it has been unchanged this long. */
  settleSecs?: number;
}

/** What counts as a document when looking for candidates. */
export interface CandidateOptions {
  /** Read the transcripts of recordings. */
  transcripts: boolean;
  /** Read PDFs. */
  pdfs: boolean;
  /** Folders (absolute paths) that are never entered. */
  exclude: string[];
  /**
   * The AI connection the documents will be sent to. A project locked to a
   * different connection is never entered; `null` matches no lock.
   */
  connection: string | null;
}

/**
 * The model that is going to read what a call returns.
 *
 * What is on screen is the user reading their own library: nothing is held
 * back, and no audience is passed. What is handed to a model leaves for a
 * provider, and a project locked to one AI connection keeps its documents —
 * and what was learned from them — from every other. Any call made on a
 * model's behalf passes the connection it is for.
 */
export interface KnowledgeAudience {
  /** The connection's id. `null` matches no lock: everything locked is withheld. */
  connection: string | null;
}

/** A file that could be digested and has not been. */
export interface KnowledgeCandidate {
  path: string;
  title: string;
  kind: SourceKind;
  /** Content hash — the source's identity, which survives moves and renames. */
  id: string;
  size: number;
  modifiedMs: number;
}

/** The text a source is digested from, and that quotes are verified against. */
export interface SourceText {
  id: string;
  path: string;
  title: string;
  url: string | null;
  kind: SourceKind;
  text: string;
  truncated: boolean;
  /**
   * The source is a PDF and no text was supplied: `text` is empty. The text
   * is read in the app window (the engine the viewer shows the file with) and
   * the question asked again with it.
   */
  needsText: boolean;
}

export interface TopicInput {
  name: string;
  kind: TopicKind;
}

export interface ClaimInput {
  text: string;
  quote: string;
  topics: string[];
}

/** What the model's answer is reduced to before the backend verifies it. */
export interface DigestInput {
  summary: string;
  topics: TopicInput[];
  claims: ClaimInput[];
  model: string;
}

export interface SavedDigest {
  id: string;
  /** Claims whose quote was found in the source. */
  kept: number;
  /** Claims rejected: quote not found, or over a limit. */
  dropped: number;
}

export interface KnowledgeOverview {
  sources: number;
  topics: number;
  claims: number;
}

export interface TopicSummary {
  name: string;
  kind: TopicKind;
  claimCount: number;
  sourceCount: number;
  /** ISO time of the newest source that mentions it. */
  lastSeen: string;
}

/** A source as a claim points at it, resolved to where the file is NOW. */
export interface SourceRef {
  id: string;
  title: string;
  url: string | null;
  kind: SourceKind;
  digestedAt: string;
  /** Absolute path of the file today, or null when it cannot be found. */
  path: string | null;
  /** The file at the recorded path has changed since it was digested. */
  stale: boolean;
  missing: boolean;
}

export interface ClaimView {
  text: string;
  quote: string;
  /** Character offset of the quote in the extracted text. */
  start: number;
  source: SourceRef;
}

export interface RelatedTopic {
  name: string;
  kind: TopicKind;
  /** Sources the two topics share. */
  shared: number;
}

/** Two claims of a topic that cannot both be true as stated. */
export interface ContradictionView {
  a: ClaimView;
  b: ClaimView;
  /** The model's reason, in a sentence. Its reading, not a verified fact. */
  why: string;
}

/** The stored result of asking where a topic's sources disagree. */
export interface TopicCheck {
  checkedAt: string;
  model: string;
  /** How many claims the topic had when it was checked. */
  claims: number;
  /** The topic's claims are no longer the ones that were checked. */
  outdated: boolean;
  contradictions: ContradictionView[];
}

export interface TopicPage {
  name: string;
  kind: TopicKind;
  claims: ClaimView[];
  sources: SourceRef[];
  related: RelatedTopic[];
  /** Names that were merged into this topic. */
  merged: string[];
  /** Identifies this exact set of claims; handed back with a check of them. */
  fingerprint: string;
  check: TopicCheck | null;
}

/** A pair found by a contradiction check, by position in `TopicPage.claims`. */
export interface CheckPairInput {
  a: number;
  b: number;
  why: string;
}

export interface CheckInput {
  model: string;
  pairs: CheckPairInput[];
}

/** Two topics that look like two names for one thing. */
export interface DuplicatePair {
  /** The more used of the two. */
  keep: string;
  merge: string;
  reason: "spelling" | "plural" | "word-order" | "acronym";
}

export interface HealthSource {
  source: SourceRef;
  claims: number;
}

/** A document that was set aside instead of read. */
export interface SkippedSource {
  id: string;
  title: string;
  reason: string;
  skippedAt: string;
  /** Where it was, if something is still there. */
  path: string | null;
}

export interface MergedName {
  name: string;
  into: string;
}

export interface TopicDisagreement {
  topic: string;
  count: number;
  checkedAt: string;
  outdated: boolean;
}

export interface HealthCounts {
  sources: number;
  missing: number;
  stale: number;
  withoutClaims: number;
  skipped: number;
  unreadable: number;
  newer: number;
  notDownloaded: number;
  rejected: number;
}

/** What in the knowledge needs looking at. Each list holds at most 200 rows;
 *  the counts say how many there are. */
export interface HealthReport {
  counts: HealthCounts;
  missing: HealthSource[];
  stale: HealthSource[];
  withoutClaims: HealthSource[];
  skipped: SkippedSource[];
  duplicates: DuplicatePair[];
  merges: MergedName[];
  disagreements: TopicDisagreement[];
}

export interface SourceClaim {
  text: string;
  quote: string;
  start: number;
  topics: string[];
}

export interface SourceDigest {
  source: SourceRef;
  summary: string;
  topics: TopicInput[];
  claims: SourceClaim[];
  dropped: number;
  model: string;
}

/** The little a list row needs. */
export interface SourceBrief {
  summary: string;
  topics: string[];
  claimCount: number;
}

export interface ClaimHit {
  text: string;
  quote: string;
  start: number;
  topics: string[];
  source: SourceRef;
}

/** Error prefixes the backend uses for conditions the runner acts on. */
export const KNOWLEDGE_ERRORS = {
  unsupported: "knowledge:unsupported",
  notDownloaded: "knowledge:not-downloaded",
  changed: "knowledge:changed",
  /** The app has not told the backend where the library is yet (the first
   *  moments after launch). Nothing was read or written; ask again shortly. */
  notReady: "knowledge:not-ready",
  /** A rename to a name that is another topic already: merge them instead. */
  topicExists: "knowledge:topic-exists",
  /** The topic that was named is not one (any more). */
  noTopic: "knowledge:no-topic",
  /** A PDF's digest was submitted without the text it was made from. */
  noText: "knowledge:no-text",
  /** The document is in a project locked to another AI connection. */
  locked: "knowledge:locked",
} as const;

export function isKnowledgeError(error: unknown, prefix: string): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes(prefix);
}
