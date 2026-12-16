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

export type SourceKind = "html" | "markdown" | "text";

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

export interface TopicPage {
  name: string;
  kind: TopicKind;
  claims: ClaimView[];
  sources: SourceRef[];
  related: RelatedTopic[];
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
} as const;

export function isKnowledgeError(error: unknown, prefix: string): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes(prefix);
}
