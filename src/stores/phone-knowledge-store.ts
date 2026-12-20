import { create } from "zustand";
import { iosEnsureDownloaded, iosListDirectory, iosReadFile } from "@/lib/ios-api";
import {
  buildKnowledge,
  parseAlias,
  parseRecord,
  type ParsedRecord,
  type PhoneAlias,
  type PhoneKnowledge,
  type PhoneSource,
} from "@/lib/knowledge/phone-knowledge";
import { log } from "@/lib/logger";
import type { FileEntry } from "@/lib/tauri";

/**
 * Knowledge on the phone: reading the record files and holding the result.
 *
 * Read-only. The phone never writes a record, a merge or anything else under
 * `.notesage/knowledge/` — reading documents and deciding what they say
 * happens on the Mac. What is here is the Mac's work, shown.
 *
 * Every record is a small JSON file and each read is a trip over the native
 * bridge, so a file is read once and remembered for as long as its
 * modification time stays the same; coming back to the screen costs two
 * directory listings.
 */

export const KNOWLEDGE_SOURCES_DIR = ".notesage/knowledge/sources";
export const KNOWLEDGE_ALIASES_DIR = ".notesage/knowledge/aliases";
/** Files read at the same time. */
const READ_AT_ONCE = 6;

type Outcome<T> =
  | { state: "read"; value: T }
  /** In iCloud, not on this phone yet; the download has been asked for. */
  | { state: "waiting" }
  /** Could not be read, or is not something this build understands. */
  | { state: "left-out" };

interface Remembered<T> {
  modified: number;
  outcome: Outcome<T>;
}

const records = new Map<string, Remembered<PhoneSource | null>>();
const aliases = new Map<string, Remembered<PhoneAlias>>();
let libraryOfCache = "";
let request = 0;

function isRecordFile(entry: FileEntry): boolean {
  return !entry.is_directory && /^[0-9a-f]{64}\.json$/.test(entry.name);
}

async function listFiles(dir: string): Promise<FileEntry[]> {
  return (await iosListDirectory(dir)).filter(isRecordFile);
}

/** A file's text, asking iCloud for it when it is not on the phone. */
async function readText(relPath: string): Promise<Outcome<string>> {
  try {
    return { state: "read", value: await iosReadFile(relPath) };
  } catch (error) {
    try {
      const download = await iosEnsureDownloaded(relPath);
      if (download === "downloading") return { state: "waiting" };
      if (download === "ready") return { state: "read", value: await iosReadFile(relPath) };
    } catch {
      /* the first error is the one worth logging */
    }
    log.warn("knowledge", `Could not read ${relPath}`, error);
    return { state: "left-out" };
  }
}

async function readAll<T>(
  dir: string,
  files: FileEntry[],
  cache: Map<string, Remembered<T>>,
  parse: (json: string, id: string) => Outcome<T>,
  onRead: () => void,
): Promise<Outcome<T>[]> {
  const out = new Array<Outcome<T>>(files.length);
  let next = 0;
  const worker = async () => {
    while (next < files.length) {
      const index = next;
      next += 1;
      const file = files[index];
      const known = cache.get(file.name);
      // Only what was READ is remembered: a file that was waiting for iCloud
      // or failed is tried again, whatever its modification time says.
      if (known && file.modified !== undefined && known.modified === file.modified && known.outcome.state === "read") {
        out[index] = known.outcome;
      } else {
        const text = await readText(`${dir}/${file.name}`);
        const outcome = text.state === "read" ? parse(text.value, file.name.slice(0, -".json".length)) : text;
        out[index] = outcome;
        if (file.modified !== undefined) cache.set(file.name, { modified: file.modified, outcome });
      }
      onRead();
    }
  };
  await Promise.all(Array.from({ length: Math.min(READ_AT_ONCE, files.length) }, worker));
  // What is no longer listed is no longer remembered.
  const listed = new Set(files.map((file) => file.name));
  for (const name of [...cache.keys()]) if (!listed.has(name)) cache.delete(name);
  return out;
}

function recordOutcome(json: string, id: string): Outcome<PhoneSource | null> {
  const parsed: ParsedRecord = parseRecord(json, id);
  return parsed.ok ? { state: "read", value: parsed.source } : { state: "left-out" };
}

function aliasOutcome(json: string): Outcome<PhoneAlias> {
  const alias = parseAlias(json);
  return alias ? { state: "read", value: alias } : { state: "left-out" };
}

export type PhoneKnowledgeStatus = "idle" | "loading" | "ready" | "error";

interface PhoneKnowledgeStore {
  /** Whether the library has any record at all. Null until looked. */
  available: boolean | null;
  status: PhoneKnowledgeStatus;
  error: string | null;
  /** Files read so far, of `total`, while loading. */
  done: number;
  total: number;
  knowledge: PhoneKnowledge | null;
  /** Record files still in iCloud. Their documents are missing from what is
   *  shown until they arrive. */
  waiting: number;
  /** Record files that could not be used: unreadable, not a record, or
   *  written by a newer version of the app. */
  leftOut: number;
  /** Look whether there is anything to show. One directory listing.
   *  `library` identifies the library being looked at. */
  check: (library: string) => Promise<void>;
  /** Read the records and build the topics. */
  load: (library: string) => Promise<void>;
  reset: () => void;
}

const EMPTY = {
  available: null,
  status: "idle" as PhoneKnowledgeStatus,
  error: null,
  done: 0,
  total: 0,
  knowledge: null,
  waiting: 0,
  leftOut: 0,
};

function forLibrary(library: string, reset: () => void): void {
  if (library === libraryOfCache) return;
  // Another library: nothing remembered about the last one applies.
  libraryOfCache = library;
  reset();
}

export const usePhoneKnowledgeStore = create<PhoneKnowledgeStore>((set, get) => ({
  ...EMPTY,

  check: async (library) => {
    forLibrary(library, get().reset);
    try {
      const files = await listFiles(KNOWLEDGE_SOURCES_DIR);
      if (library === libraryOfCache) set({ available: files.length > 0 });
    } catch {
      // No such folder: nothing was ever read in this library.
      if (library === libraryOfCache) set({ available: false });
    }
  },

  load: async (library) => {
    forLibrary(library, get().reset);
    const mine = ++request;
    const current = () => mine === request && library === libraryOfCache;
    set({ status: get().knowledge ? "ready" : "loading", error: null, done: 0, total: 0 });
    try {
      const recordFiles = await listFiles(KNOWLEDGE_SOURCES_DIR);
      // No merge was ever made in most libraries, and then there is no folder.
      const aliasFiles = await listFiles(KNOWLEDGE_ALIASES_DIR).catch(() => [] as FileEntry[]);
      if (!current()) return;
      const total = recordFiles.length + aliasFiles.length;
      let done = 0;
      set({ total });
      const tick = () => {
        done += 1;
        // Not one render per file: every twentieth, and the last.
        if (current() && (done % 20 === 0 || done === total)) set({ done });
      };
      const [readRecords, readAliases] = await Promise.all([
        readAll(KNOWLEDGE_SOURCES_DIR, recordFiles, records, recordOutcome, tick),
        readAll(KNOWLEDGE_ALIASES_DIR, aliasFiles, aliases, aliasOutcome, tick),
      ]);
      if (!current()) return;
      const sources: PhoneSource[] = [];
      for (const outcome of readRecords) {
        if (outcome.state === "read" && outcome.value) sources.push(outcome.value);
      }
      const merges: PhoneAlias[] = [];
      for (const outcome of readAliases) if (outcome.state === "read") merges.push(outcome.value);
      const all = [...readRecords, ...readAliases];
      set({
        status: "ready",
        available: recordFiles.length > 0,
        knowledge: buildKnowledge(sources, merges),
        waiting: all.filter((outcome) => outcome.state === "waiting").length,
        leftOut: all.filter((outcome) => outcome.state === "left-out").length,
        done: total,
      });
    } catch (error) {
      if (!current()) return;
      log.warn("knowledge", "Could not read the knowledge records", error);
      set({ status: "error", error: error instanceof Error ? error.message : String(error) });
    }
  },

  reset: () => {
    request += 1;
    records.clear();
    aliases.clear();
    set({ ...EMPTY });
  },
}));
