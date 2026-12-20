import { TOPIC_KINDS, type SourceKind, type TopicKind, type TopicSummary } from "./types";

/**
 * Knowledge on the phone: the topics, built from the record files.
 *
 * The Mac keeps a database derived from the records
 * (`<library>/.notesage/knowledge/`). The phone has no such database and
 * should not need one to *read*: the records sync with the library, so this
 * builds the same topics from them in memory. It is the phone's counterpart
 * of `upsert_record`, `canonical_topic` and `topic_page` in
 * `src-tauri/src/knowledge/db.rs`, and follows their rules:
 *
 * - a topic's identity is its name without regard to case or spacing;
 * - a merge the user made ("this name is that topic") is followed, chains and
 *   rings included, and a spelling they chose is the one shown;
 * - a record is held to the limits of a digest before anything is taken from
 *   it — records arrive from another device and are not trusted to fit;
 * - a record this build does not understand (a newer version, not JSON, an
 *   id that is not the file's name) is left out, never guessed at.
 *
 * Pure: no I/O here. `phone-knowledge-store.ts` reads the files.
 */

export const RECORD_VERSION = 1;
export const ALIAS_VERSION = 1;

const MAX_SUMMARY_CHARS = 1200;
const MAX_TOPICS = 12;
const MAX_CLAIMS = 40;
const MAX_TOPIC_NAME_CHARS = 80;
const MAX_CLAIM_TEXT_CHARS = 400;
const MAX_CLAIM_TOPICS = 6;
const MAX_TITLE_CHARS = 300;
const MAX_STORED_QUOTE_CHARS = 2400;
const MAX_ALIAS_HOPS = 16;
/** A topic's page lists this many topics it shares documents with. */
export const RELATED_TOPICS = 20;

export interface PhoneTopicEntry {
  name: string;
  kind: TopicKind;
}

export interface PhoneClaim {
  text: string;
  quote: string;
  topics: string[];
  /** The page the quote is on (1-based), when the record says: a PDF. */
  page?: number;
}

/** One document that was read, as its record says. */
export interface PhoneSource {
  id: string;
  /** Relative to the library (forward slashes), or null when the record's
   *  path is not one the phone will follow: absolute, or with a `..`. */
  relPath: string | null;
  title: string;
  url: string | null;
  kind: SourceKind;
  digestedAt: string;
  summary: string;
  topics: PhoneTopicEntry[];
  claims: PhoneClaim[];
}

export interface PhoneAlias {
  /** The name that was merged away. */
  name: string;
  /** The topic it is part of now, as it is to be shown. */
  into: string;
}

/** Why a file was left out. */
export type RecordProblem = "malformed" | "newer";

export type ParsedRecord =
  | { ok: true; source: PhoneSource }
  /** A record that only says "do not offer this document again". */
  | { ok: true; source: null }
  | { ok: false; problem: RecordProblem };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function chars(value: string): number {
  return Array.from(value).length;
}

function clampLabel(value: string, max: number): string {
  return Array.from(value.trim()).slice(0, max).join("").trimEnd();
}

/** At most `max` characters, cut at the last whitespace before the cap when
 *  one is reasonably near it. */
function capChars(value: string, max: number): string {
  const all = Array.from(value);
  if (all.length <= max) return value;
  const head = all.slice(0, max).join("");
  const space = head.search(/\s\S*$/);
  const keep = space >= 0 && head.length - space <= 400 ? head.slice(0, space) : head;
  return keep.trimEnd();
}

/** A topic's display name: trimmed, inner whitespace collapsed to one space. */
export function cleanTopicName(name: string): string {
  return name.split(/\s+/u).filter(Boolean).join(" ");
}

/** A topic's identity: two spellings with the same key are one topic. */
export function topicKey(name: string): string {
  return cleanTopicName(name).toLowerCase();
}

function coerceKind(kind: unknown): TopicKind {
  const wanted = text(kind).trim().toLowerCase();
  return TOPIC_KINDS.find((known) => known === wanted) ?? "other";
}

function coerceSourceKind(kind: unknown): SourceKind {
  const wanted = text(kind);
  return wanted === "html" || wanted === "markdown" || wanted === "pdf" ? wanted : "text";
}

function isTopicName(name: string): boolean {
  const length = chars(cleanTopicName(name));
  return length >= 1 && length <= MAX_TOPIC_NAME_CHARS;
}

function cleanTopicNames(names: unknown, max: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  if (!Array.isArray(names)) return out;
  for (const raw of names) {
    if (out.length === max) break;
    const name = cleanTopicName(text(raw));
    if (!isTopicName(name) || seen.has(topicKey(name))) continue;
    seen.add(topicKey(name));
    out.push(name);
  }
  return out;
}

/** The recorded path, when it is one to follow: relative, and staying inside
 *  the library it is joined onto. */
export function confinedPath(recorded: string): string | null {
  if (recorded.trim() === "" || recorded.startsWith("/") || recorded.startsWith("\\")) return null;
  const parts = recorded.split("/");
  if (parts.some((part) => part === "..")) return null;
  const kept = parts.filter((part) => part !== "" && part !== ".");
  return kept.length > 0 ? kept.join("/") : null;
}

/**
 * Parse one record file. `expectedId` is the file's name without `.json`.
 */
export function parseRecord(json: string, expectedId: string): ParsedRecord {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return { ok: false, problem: "malformed" };
  }
  if (!isObject(value)) return { ok: false, problem: "malformed" };
  // The version before the shape: a newer record may not have this shape.
  const version = value.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 0) {
    return { ok: false, problem: "malformed" };
  }
  if (version > RECORD_VERSION) return { ok: false, problem: "newer" };
  if (typeof value.id !== "string" || typeof value.path !== "string" || value.id !== expectedId) {
    return { ok: false, problem: "malformed" };
  }
  if (typeof value.skipped === "string") return { ok: true, source: null };

  const topics: PhoneTopicEntry[] = [];
  const seen = new Set<string>();
  for (const raw of Array.isArray(value.topics) ? value.topics : []) {
    if (topics.length === MAX_TOPICS) break;
    if (!isObject(raw)) return { ok: false, problem: "malformed" };
    const name = cleanTopicName(text(raw.name));
    if (!isTopicName(name) || seen.has(topicKey(name))) continue;
    seen.add(topicKey(name));
    topics.push({ name, kind: coerceKind(raw.kind) });
  }

  const claims: PhoneClaim[] = [];
  for (const raw of Array.isArray(value.claims) ? value.claims : []) {
    if (claims.length === MAX_CLAIMS) break;
    if (!isObject(raw)) return { ok: false, problem: "malformed" };
    const claim = text(raw.text).trim();
    const quote = text(raw.quote);
    const fits =
      chars(claim) >= 1
      && chars(claim) <= MAX_CLAIM_TEXT_CHARS
      && chars(quote) >= 1
      && chars(quote) <= MAX_STORED_QUOTE_CHARS;
    if (!fits) continue;
    const page = typeof raw.page === "number" && Number.isInteger(raw.page) && raw.page > 0 ? raw.page : null;
    claims.push({
      text: claim,
      quote,
      topics: cleanTopicNames(raw.topics, MAX_CLAIM_TOPICS),
      ...(page === null ? {} : { page }),
    });
  }

  return {
    ok: true,
    source: {
      id: value.id,
      relPath: confinedPath(value.path),
      title: clampLabel(text(value.title), MAX_TITLE_CHARS),
      url: typeof value.url === "string" && value.url !== "" ? value.url : null,
      kind: coerceSourceKind(value.kind),
      digestedAt: text(value.digestedAt),
      summary: capChars(text(value.summary).trim(), MAX_SUMMARY_CHARS),
      topics,
      claims,
    },
  };
}

/** Parse one alias file. Null when it is not one this build accepts. */
export function parseAlias(json: string): PhoneAlias | null {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return null;
  }
  if (!isObject(value)) return null;
  const version = value.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 0 || version > ALIAS_VERSION) {
    return null;
  }
  const name = cleanTopicName(text(value.name));
  const into = cleanTopicName(text(value.into));
  if (!isTopicName(name) || !isTopicName(into)) return null;
  return { name, into };
}

export interface PhoneClaimView {
  text: string;
  quote: string;
  /** The page the quote is on, for a PDF whose record says. */
  page?: number;
  source: PhoneSource;
}

export interface PhoneRelated {
  name: string;
  kind: TopicKind;
  /** Documents the two topics share. */
  shared: number;
}

export interface PhoneTopicPage {
  name: string;
  kind: TopicKind;
  /** Newest document first, then in the order the document's record has them. */
  claims: PhoneClaimView[];
  /** Newest first. */
  sources: PhoneSource[];
  related: PhoneRelated[];
  /** Names that were merged into this topic. */
  merged: string[];
}

interface TopicState {
  key: string;
  name: string;
  kind: TopicKind;
  sources: Set<string>;
  /** `<source id>:<position>` of each claim filed here. */
  claims: Set<string>;
}

export interface PhoneKnowledge {
  /** Most used first: by documents, then claims, then name. */
  topics: TopicSummary[];
  sources: number;
  claims: number;
  /** The page of the topic `name` stands for, or null when there is none. */
  page: (name: string) => PhoneTopicPage | null;
}

/**
 * Build the topics from the records and the merges.
 *
 * Deterministic: the records are taken oldest first (then by id), so which
 * spelling of a topic is shown does not depend on the order files were read
 * in. (On the Mac it is the order they arrived in; the two can differ in the
 * capitalisation of a topic nobody renamed.)
 */
export function buildKnowledge(sources: readonly PhoneSource[], aliases: readonly PhoneAlias[]): PhoneKnowledge {
  // key → where it was merged to. A file whose two names are one key is a
  // spelling, not a merge.
  const merges = new Map<string, { key: string; name: string }>();
  const spellings = new Map<string, string>();
  for (const alias of [...aliases].sort((a, b) => (topicKey(a.name) < topicKey(b.name) ? -1 : 1))) {
    const key = topicKey(alias.name);
    const intoKey = topicKey(alias.into);
    if (key === intoKey) spellings.set(key, alias.into);
    else if (!merges.has(key)) merges.set(key, { key: intoKey, name: alias.into });
  }

  const canonical = (raw: string): { key: string; name: string } => {
    const name = cleanTopicName(raw);
    const walked: { key: string; name: string }[] = [{ key: topicKey(name), name }];
    for (let hop = 0; hop < MAX_ALIAS_HOPS; hop += 1) {
      const next = merges.get(walked[walked.length - 1].key);
      if (!next) break;
      const start = walked.findIndex((step) => step.key === next.key);
      if (start >= 0) {
        // Two devices each merged one name into the other: every name in the
        // ring resolves to the one whose key sorts first.
        const ring = walked.slice(start).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
        walked.push(ring[0]);
        break;
      }
      walked.push(next);
    }
    const end = walked[walked.length - 1];
    return { key: end.key, name: spellings.get(end.key) ?? end.name };
  };

  const ordered = [...sources].sort((a, b) =>
    a.digestedAt === b.digestedAt ? (a.id < b.id ? -1 : 1) : a.digestedAt < b.digestedAt ? -1 : 1,
  );
  const byId = new Map(ordered.map((source) => [source.id, source]));
  const topics = new Map<string, TopicState>();
  const file = (raw: string, kind: TopicKind): TopicState | null => {
    if (cleanTopicName(raw) === "") return null;
    const { key, name } = canonical(raw);
    let topic = topics.get(key);
    if (!topic) {
      topic = { key, name, kind, sources: new Set(), claims: new Set() };
      topics.set(key, topic);
    } else if (topic.kind === "other" && kind !== "other") {
      // `other` is what a topic gets when nothing said what it is; the first
      // specific kind replaces it.
      topic.kind = kind;
    }
    return topic;
  };

  let claimCount = 0;
  for (const source of ordered) {
    // The document's own list first, so its spelling is the one kept.
    for (const entry of source.topics) file(entry.name, entry.kind)?.sources.add(source.id);
    source.claims.forEach((claim, position) => {
      claimCount += 1;
      for (const name of claim.topics) {
        const topic = file(name, "other");
        if (!topic) continue;
        topic.claims.add(`${source.id}:${position}`);
        topic.sources.add(source.id);
      }
    });
  }

  const newest = (ids: Iterable<string>): string => {
    let last = "";
    for (const id of ids) {
      const at = byId.get(id)?.digestedAt ?? "";
      if (at > last) last = at;
    }
    return last;
  };
  const summaries: (TopicSummary & { key: string })[] = [...topics.values()]
    .filter((topic) => topic.sources.size > 0)
    .map((topic) => ({
      key: topic.key,
      name: topic.name,
      kind: topic.kind,
      claimCount: topic.claims.size,
      sourceCount: topic.sources.size,
      lastSeen: newest(topic.sources),
    }))
    .sort(
      (a, b) =>
        b.sourceCount - a.sourceCount || b.claimCount - a.claimCount || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
    );

  const newestFirst = (a: PhoneSource, b: PhoneSource): number =>
    a.digestedAt === b.digestedAt ? (a.id < b.id ? -1 : 1) : a.digestedAt > b.digestedAt ? -1 : 1;

  const page = (name: string): PhoneTopicPage | null => {
    const topic = topics.get(canonical(name).key);
    if (!topic || topic.sources.size === 0) return null;
    const mine = [...topic.sources]
      .map((id) => byId.get(id))
      .filter((source): source is PhoneSource => source !== undefined)
      .sort(newestFirst);
    const claims: PhoneClaimView[] = [];
    for (const source of mine) {
      source.claims.forEach((claim, position) => {
        if (topic.claims.has(`${source.id}:${position}`)) claims.push({ text: claim.text, quote: claim.quote, ...(claim.page ? { page: claim.page } : {}), source });
      });
    }
    const related: (PhoneRelated & { key: string })[] = [];
    for (const other of topics.values()) {
      if (other.key === topic.key) continue;
      let shared = 0;
      for (const id of other.sources) if (topic.sources.has(id)) shared += 1;
      if (shared > 0) related.push({ key: other.key, name: other.name, kind: other.kind, shared });
    }
    related.sort((a, b) => b.shared - a.shared || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const merged = [...merges.keys()]
      .filter((key) => key !== topic.key && canonical(key).key === topic.key)
      .sort()
      .map((key) => aliases.find((alias) => topicKey(alias.name) === key)?.name ?? key);
    return {
      name: topic.name,
      kind: topic.kind,
      claims,
      sources: mine,
      related: related.slice(0, RELATED_TOPICS).map(({ name: n, kind, shared }) => ({ name: n, kind, shared })),
      merged,
    };
  };

  return {
    topics: summaries.map(({ key: _key, ...summary }) => summary),
    sources: ordered.length,
    claims: claimCount,
    page,
  };
}
