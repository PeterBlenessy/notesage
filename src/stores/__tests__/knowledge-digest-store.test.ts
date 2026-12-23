// @vitest-environment jsdom
import "@/test/tauri-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setMockInvokeHandler } from "@/test/tauri-mock";
import type { Connection } from "@/lib/ai/connections";
import type { KnowledgeCandidate } from "@/lib/knowledge/types";

type Options = { workDir: string; model?: string };
const completeOnce = vi.fn<(prompt: string, connection: Connection, options: Options) => Promise<string>>();
vi.mock("@/lib/knowledge/complete", async (original) => ({
  ...(await original<typeof import("@/lib/knowledge/complete")>()),
  completeOnce: (prompt: string, connection: Connection, options: Options) =>
    completeOnce(prompt, connection, options),
}));

interface PdfReadOptions {
  bytes?: number[];
  onBytes?: (bytes: number[]) => void;
}
/** The options the store handed the two PDF readers, in call order. */
const pdfReads: Array<{ reader: "text" | "scan"; options: PdfReadOptions }> = [];

let handsOverBytes = true;
function bytesOf(path: string): number[] {
  return Array.from(path, (char) => char.charCodeAt(0));
}

const readPdfText = vi.fn<(path: string) => Promise<string>>();
vi.mock("@/lib/knowledge/pdf-text", () => ({
  readPdfText: (path: string, options: PdfReadOptions = {}) => {
    pdfReads.push({ reader: "text", options });
    // The real reader hands over the file's bytes once it has them.
    if (handsOverBytes) options.onBytes?.(bytesOf(path));
    return readPdfText(path);
  },
}));

const readScannedPdfText = vi.fn<(path: string) => Promise<string>>();
vi.mock("@/lib/knowledge/pdf-ocr", () => ({
  readScannedPdfText: (path: string, options: PdfReadOptions = {}) => {
    pdfReads.push({ reader: "scan", options });
    return readScannedPdfText(path);
  },
}));

import {
  DEFAULT_DAILY_LIMIT,
  DEFAULT_SCOPE,
  digestRouteKey,
  digestScope,
  excludeProblem,
  isInsideFolder,
  localDay,
  MAX_EXCLUDED_FOLDERS,
  MAX_DAILY_LIMIT,
  NOT_READY_RETRY_MS,
  NOTE_SETTLE_SECS,
  resetKnowledgeDigestForTests,
  TRANSCRIPT_SETTLE_SECS,
  useKnowledgeDigestStore,
} from "@/stores/knowledge-digest-store";
import { useFlagStore } from "@/stores/flag-store";
import { useInboxStore } from "@/stores/inbox-store";
import { useRoutingStore } from "@/stores/routing-store";

const DIR = "/lib/Inbox";
const TEXT = "The panel array produced 4.2 kWh on a cloudy day in March. ".repeat(12);
const QUOTE = "The panel array produced 4.2 kWh on a cloudy day in March.";
const ANSWER = JSON.stringify({
  summary: "A solar array's output.",
  topics: [{ name: "Solar power", kind: "concept" }],
  claims: [{ text: "The array made 4.2 kWh on a cloudy day.", quote: QUOTE, topics: ["Solar power"] }],
});

const connection = {
  id: "c1", provider: "openai", authMethod: "api_key", label: "OpenAI",
  credentials: { type: "api_key" }, config: { model: "gpt-x" },
} as unknown as Connection;

function candidate(n: number): KnowledgeCandidate {
  return { path: `${DIR}/doc-${n}.html`, title: `Doc ${n}`, kind: "html", id: `hash-${n}`, size: 1000, modifiedMs: n };
}

/** A tiny stand-in for the backend: a queue that shrinks as digests are saved. */
function backend(count: number) {
  const waiting = Array.from({ length: count }, (_, i) => candidate(i + 1));
  const saved: string[] = [];
  setMockInvokeHandler("knowledge_candidates", (args) => waiting.slice(0, Number(args?.limit)));
  setMockInvokeHandler("knowledge_topic_names", () => []);
  setMockInvokeHandler("knowledge_source_text", (args) => {
    const found = waiting.find((c) => c.path === args?.path) ?? candidate(0);
    return { id: found.id, path: found.path, title: found.title, url: null, kind: "html", text: TEXT, truncated: false, needsText: false };
  });
  setMockInvokeHandler("knowledge_save_digest", (args) => {
    saved.push(String(args?.id));
    const at = waiting.findIndex((c) => c.id === args?.id);
    if (at !== -1) waiting.splice(at, 1);
    return { id: String(args?.id), kept: 1, dropped: 0 };
  });
  setMockInvokeHandler("knowledge_mark_skipped", (args) => {
    const at = waiting.findIndex((c) => c.id === args?.id);
    if (at !== -1) waiting.splice(at, 1);
    return undefined;
  });
  return { waiting, saved };
}

interface Listing {
  folders: Array<{ path: string }>;
  options: { pdfs: boolean; exclude: string[]; connection: string | null };
}

/**
 * A stand-in for the backend that lists the way the real one does: what lies
 * in the folders asked for, less the folders left out and (when PDFs are off)
 * the PDFs. `listings` is every question it was asked.
 */
function library(documents: KnowledgeCandidate[]) {
  let waiting = [...documents];
  const saved: string[] = [];
  const skipped: Array<{ id: string; reason: string }> = [];
  const listings: Listing[] = [];
  setMockInvokeHandler("knowledge_candidates", (args) => {
    const { folders, options } = args as unknown as Listing;
    listings.push({ folders, options });
    return waiting
      .filter((c) => folders.some((folder) => isInsideFolder(c.path, folder.path)))
      .filter((c) => !options.exclude.some((folder) => isInsideFolder(c.path, folder)))
      .filter((c) => options.pdfs || c.kind !== "pdf")
      .slice(0, Number(args?.limit));
  });
  setMockInvokeHandler("knowledge_topic_names", () => []);
  setMockInvokeHandler("knowledge_source_text", (args) => {
    const found = documents.find((c) => c.path === args?.path) ?? candidate(0);
    const pdf = found.kind === "pdf";
    return {
      id: found.id, path: found.path, title: found.title, url: null, kind: found.kind,
      text: pdf ? (typeof args?.text === "string" ? args.text : "") : TEXT,
      truncated: false, needsText: pdf && typeof args?.text !== "string",
    };
  });
  setMockInvokeHandler("knowledge_save_digest", (args) => {
    saved.push(String(args?.id));
    waiting = waiting.filter((c) => c.id !== args?.id);
    return { id: String(args?.id), kept: 1, dropped: 0 };
  });
  setMockInvokeHandler("knowledge_mark_skipped", (args) => {
    skipped.push({ id: String(args?.id), reason: String(args?.reason) });
    waiting = waiting.filter((c) => c.id !== args?.id);
    return undefined;
  });
  return { saved, skipped, listings, waiting: () => waiting.map((c) => c.id) };
}

function doc(path: string, kind: KnowledgeCandidate["kind"] = "html"): KnowledgeCandidate {
  const name = path.slice(path.lastIndexOf("/") + 1).replace(/\.[a-z]+$/, "");
  return { path, title: `Title of ${name}`, kind, id: `hash-${name}`, size: 1000, modifiedMs: 1 };
}

/** The titles of the documents that were sent to a model, in order. */
function sent(): string[] {
  return completeOnce.mock.calls.map(([prompt]) => /Title: Title of (\S+)/.exec(prompt)?.[1] ?? "?");
}

function route(to: Connection | null, model?: string) {
  useRoutingStore.setState({
    getConnectionForUseCase: () => to,
    getModelForUseCase: () => model,
  } as unknown as Partial<ReturnType<typeof useRoutingStore.getState>>);
}

describe("knowledge-digest-store", () => {
  beforeEach(() => {
    resetKnowledgeDigestForTests();
    completeOnce.mockReset();
    completeOnce.mockResolvedValue(ANSWER);
    useKnowledgeDigestStore.setState({
      autoProcess: true, dailyLimit: DEFAULT_DAILY_LIMIT, usage: { day: localDay(), count: 0 },
      status: "idle", current: null, pending: 0, savedThisSession: 0, lastError: null, retryAt: 0,
      gaveUp: 0, excludedFolders: [], ocrAvailable: null, scansRetried: false, ...DEFAULT_SCOPE,
    });
    readPdfText.mockReset();
    readScannedPdfText.mockReset();
    pdfReads.length = 0;
    handsOverBytes = true;
    useFlagStore.setState({ enabled: ["knowledge"] });
    useInboxStore.setState({ dir: DIR });
    route(connection);
  });

  it("does nothing — not one command — while the Labs flag is off", async () => {
    useFlagStore.setState({ enabled: [] });
    // No handlers registered: any command would throw and fail the run.
    await useKnowledgeDigestStore.getState().run();
    await useKnowledgeDigestStore.getState().run({ manual: true });
    expect(completeOnce).not.toHaveBeenCalled();
    expect(useKnowledgeDigestStore.getState().status).toBe("idle");
  });

  it("reads everything waiting, counts each document against today, and ends idle", async () => {
    const { saved } = backend(3);
    await useKnowledgeDigestStore.getState().run();

    expect(saved).toEqual(["hash-1", "hash-2", "hash-3"]);
    const state = useKnowledgeDigestStore.getState();
    expect(state.status).toBe("idle");
    expect(state.usedToday()).toBe(3);
    expect(state.savedThisSession).toBe(3);
    expect(state.pending).toBe(0);
    expect(state.current).toBeNull();
    // The agent is scoped to the Inbox folder and nothing wider.
    expect(completeOnce.mock.calls[0][2]).toEqual({ workDir: DIR, model: undefined });
  });

  it("uses the model chosen for the use case in Settings, and records it on the digest", async () => {
    backend(1);
    const labels: unknown[] = [];
    setMockInvokeHandler("knowledge_save_digest", (args) => {
      labels.push((args?.digest as { model?: string }).model);
      return { id: "hash-1", kept: 1, dropped: 0 };
    });
    route(connection, "gpt-small");
    await useKnowledgeDigestStore.getState().run();
    expect(completeOnce.mock.calls[0][2].model).toBe("gpt-small");
    expect(labels[0]).toBe("OpenAI / gpt-small");
  });

  it("stops at the daily limit and says so, leaving the rest for tomorrow", async () => {
    const { saved, waiting } = backend(5);
    useKnowledgeDigestStore.setState({ dailyLimit: 2 });
    await useKnowledgeDigestStore.getState().run();

    expect(saved).toHaveLength(2);
    expect(waiting).toHaveLength(3);
    expect(useKnowledgeDigestStore.getState().status).toBe("limit");
    expect(useKnowledgeDigestStore.getState().pending).toBe(3);

    // "Read now" does not get around the allowance either.
    await useKnowledgeDigestStore.getState().run({ manual: true });
    expect(saved).toHaveLength(2);
  });

  it("starts a new allowance on a new day", () => {
    useKnowledgeDigestStore.setState({ usage: { day: "2001-01-01", count: 30 } });
    expect(useKnowledgeDigestStore.getState().usedToday()).toBe(0);
  });

  it("does not run on its own when automatic reading is off, but does when asked", async () => {
    const { saved } = backend(1);
    useKnowledgeDigestStore.getState().setAutoProcess(false);
    await useKnowledgeDigestStore.getState().run();
    expect(saved).toHaveLength(0);
    await useKnowledgeDigestStore.getState().run({ manual: true });
    expect(saved).toHaveLength(1);
  });

  it("says when there is no AI connection, or one that cannot do this", async () => {
    backend(1);
    route(null);
    await useKnowledgeDigestStore.getState().run();
    expect(useKnowledgeDigestStore.getState().status).toBe("no-connection");

    route({ ...connection, authMethod: "agent_managed", credentials: { type: "agent_managed", agentBinary: "copilot-language-server" } } as unknown as Connection);
    await useKnowledgeDigestStore.getState().run();
    expect(useKnowledgeDigestStore.getState().status).toBe("unsupported-connection");
    expect(completeOnce).not.toHaveBeenCalled();
  });

  it("backs off when the connection keeps failing, and only a person can override the wait", async () => {
    const { saved } = backend(4);
    completeOnce.mockRejectedValue(new Error("429 rate limited"));
    await useKnowledgeDigestStore.getState().run();

    const state = useKnowledgeDigestStore.getState();
    expect(state.status).toBe("failing");
    expect(state.lastError).toContain("429");
    expect(state.retryAt).toBeGreaterThan(Date.now());
    // Two documents tried, not all four: a dead provider is not hammered.
    expect(completeOnce).toHaveBeenCalledTimes(2);

    completeOnce.mockResolvedValue(ANSWER);
    await useKnowledgeDigestStore.getState().run();
    expect(saved).toHaveLength(0);
    await useKnowledgeDigestStore.getState().run({ manual: true });
    expect(saved).toHaveLength(4);
    expect(useKnowledgeDigestStore.getState().status).toBe("idle");
  });

  it("stops after the document in hand when asked to", async () => {
    const { saved } = backend(3);
    completeOnce.mockImplementation(async () => {
      useKnowledgeDigestStore.getState().stop();
      return ANSWER;
    });
    await useKnowledgeDigestStore.getState().run();
    expect(saved).toHaveLength(1);
    expect(useKnowledgeDigestStore.getState().status).toBe("idle");
  });

  it("is one pass at a time", async () => {
    const { saved } = backend(2);
    await Promise.all([useKnowledgeDigestStore.getState().run(), useKnowledgeDigestStore.getState().run()]);
    expect(saved).toEqual(["hash-1", "hash-2"]);
  });

  it("reports a failing store without looping on it", async () => {
    setMockInvokeHandler("knowledge_candidates", () => {
      throw new Error("records folder is read-only");
    });
    await useKnowledgeDigestStore.getState().run();
    const state = useKnowledgeDigestStore.getState();
    expect(state.status).toBe("failing");
    expect(state.lastError).toContain("read-only");
    expect(state.retryAt).toBeGreaterThan(Date.now());
  });

  it("comes back in a moment when the backend does not know the library yet", async () => {
    setMockInvokeHandler("knowledge_candidates", () => {
      throw new Error("knowledge:not-ready");
    });
    const before = Date.now();
    await useKnowledgeDigestStore.getState().run();
    const state = useKnowledgeDigestStore.getState();
    // Not shown as a failing connection, and not a ten-minute wait.
    expect(state.status).toBe("idle");
    expect(state.lastError).toBeNull();
    expect(state.retryAt).toBeGreaterThan(before);
    expect(state.retryAt).toBeLessThanOrEqual(Date.now() + NOT_READY_RETRY_MS);
    expect(completeOnce).not.toHaveBeenCalled();
  });

  it("keeps the daily limit inside sane bounds", () => {
    const store = useKnowledgeDigestStore.getState();
    store.setDailyLimit(0);
    expect(useKnowledgeDigestStore.getState().dailyLimit).toBe(1);
    store.setDailyLimit(99999);
    expect(useKnowledgeDigestStore.getState().dailyLimit).toBe(MAX_DAILY_LIMIT);
    store.setDailyLimit(12.6);
    expect(useKnowledgeDigestStore.getState().dailyLimit).toBe(13);
  });

  describe("what is read", () => {
    it("is the Inbox alone until the user widens it, and names the connection the text is for", async () => {
      backend(1);
      const asked: Array<Record<string, unknown> | undefined> = [];
      setMockInvokeHandler("knowledge_candidates", (args) => {
        asked.push(args);
        return [];
      });
      await useKnowledgeDigestStore.getState().run();

      expect(asked.length).toBeGreaterThan(0);
      for (const args of asked) {
        expect(args?.folders).toEqual([{ path: DIR }]);
        expect(args?.options).toEqual({ transcripts: false, pdfs: true, exclude: [], connection: "c1" });
      }
    });

    it("names the connection again with every document it reads and with the topic names it offers", async () => {
      const { waiting } = backend(2);
      const audiences: unknown[] = [];
      setMockInvokeHandler("knowledge_topic_names", (args) => {
        audiences.push(args?.audience);
        return [];
      });
      setMockInvokeHandler("knowledge_source_text", (args) => {
        audiences.push(args?.audience);
        const found = waiting.find((c) => c.path === args?.path) ?? candidate(0);
        return { id: found.id, path: found.path, title: found.title, url: null, kind: "html", text: TEXT, truncated: false, needsText: false };
      });

      await useKnowledgeDigestStore.getState().run();

      // Two documents: the text and the topic names of each.
      expect(audiences).toHaveLength(4);
      for (const audience of audiences) expect(audience).toEqual({ connection: "c1" });
    });

    it("leaves a document that was locked after it was listed, without a word to any model", async () => {
      const { waiting, saved } = backend(2);
      setMockInvokeHandler("knowledge_source_text", (args) => {
        if (args?.path === waiting[0]?.path && waiting[0]?.id === "hash-1") throw new Error("knowledge:locked");
        const found = waiting.find((c) => c.path === args?.path) ?? candidate(0);
        return { id: found.id, path: found.path, title: found.title, url: null, kind: "html", text: TEXT, truncated: false, needsText: false };
      });

      await useKnowledgeDigestStore.getState().run();

      expect(saved).toEqual(["hash-2"]);
      expect(completeOnce).toHaveBeenCalledTimes(1);
      expect(useKnowledgeDigestStore.getState().status).toBe("idle");
      expect(useKnowledgeDigestStore.getState().lastError).toBeNull();
    });

    it("adds the recordings and the library around the Inbox when switched on", () => {
      const everything = digestScope(DIR, { ...DEFAULT_SCOPE, includeTranscripts: true, includeLibrary: true, includePdfs: false }, "c1");
      expect(everything.folders).toEqual([
        { path: DIR },
        { path: "/lib/Recordings", onlyTranscripts: true, settleSecs: TRANSCRIPT_SETTLE_SECS },
        { path: "/lib", library: true, settleSecs: NOTE_SETTLE_SECS },
      ]);
      expect(everything.options).toEqual({ transcripts: true, pdfs: false, exclude: [], connection: "c1" });

      // Transcripts alone: the recordings folder, and nothing else of the library.
      const transcripts = digestScope(DIR, { ...DEFAULT_SCOPE, includeTranscripts: true }, null);
      expect(transcripts.folders.map((folder) => folder.path)).toEqual([DIR, "/lib/Recordings"]);
      expect(transcripts.options.connection).toBeNull();

      // A folder that is not an Inbox has no library to widen to.
      const odd = digestScope("/somewhere/else", { ...DEFAULT_SCOPE, includeTranscripts: true, includeLibrary: true, includePdfs: true }, "c1");
      expect(odd.folders).toEqual([{ path: "/somewhere/else" }]);
    });

    it("counts what is waiting in the scope that is switched on, as soon as it changes", async () => {
      const asked: unknown[] = [];
      setMockInvokeHandler("knowledge_candidates", (args) => {
        asked.push(args?.folders);
        return [candidate(1), candidate(2)];
      });
      useKnowledgeDigestStore.getState().setScope({ includeLibrary: true });
      await vi.waitFor(() => expect(useKnowledgeDigestStore.getState().pending).toBe(2));
      expect(asked[0]).toEqual([{ path: DIR }, { path: "/lib", library: true, settleSecs: NOTE_SETTLE_SECS }]);
      expect(useKnowledgeDigestStore.getState().includeLibrary).toBe(true);
    });

    it("reads a PDF's text in the app and hands it back with the digest", async () => {
      const pdf: KnowledgeCandidate = { path: `${DIR}/paper.pdf`, title: "paper", kind: "pdf", id: "hash-pdf", size: 9, modifiedMs: 1 };
      let waiting = [pdf];
      const saved: Array<Record<string, unknown> | undefined> = [];
      setMockInvokeHandler("knowledge_candidates", () => waiting);
      setMockInvokeHandler("knowledge_topic_names", () => []);
      setMockInvokeHandler("knowledge_source_text", (args) => ({
        id: pdf.id, path: pdf.path, title: "paper", url: null, kind: "pdf",
        text: typeof args?.text === "string" ? args.text : "", truncated: false, needsText: typeof args?.text !== "string",
      }));
      setMockInvokeHandler("knowledge_save_digest", (args) => {
        saved.push(args);
        waiting = [];
        return { id: pdf.id, kept: 1, dropped: 0 };
      });
      readPdfText.mockResolvedValue(TEXT);

      await useKnowledgeDigestStore.getState().run();

      expect(readPdfText).toHaveBeenCalledWith(pdf.path);
      expect(saved).toHaveLength(1);
      expect(saved[0]?.text).toBe(TEXT);
      expect(completeOnce.mock.calls[0][0]).toContain(QUOTE);
      // It had text of its own.
      expect(saved[0]?.recognized).toBe(false);
      expect(readScannedPdfText).not.toHaveBeenCalled();
    });
  });

  describe("scanned PDFs", () => {
    const scan: KnowledgeCandidate = { path: `${DIR}/scan.pdf`, title: "scan", kind: "pdf", id: "hash-scan", size: 9, modifiedMs: 1 };

    /** A backend with one scan waiting; `ocr` is what the system says it can do. */
    function scanBackend(ocr: boolean | "broken") {
      let waiting = [scan];
      const saved: Array<Record<string, unknown> | undefined> = [];
      const skipped: unknown[] = [];
      const asked: string[] = [];
      setMockInvokeHandler("ocr_available", () => {
        asked.push("ocr_available");
        if (ocr === "broken") throw new Error("no such command");
        return ocr;
      });
      setMockInvokeHandler("knowledge_health", () => {
        asked.push("knowledge_health");
        return { withoutClaims: [], skipped: [], duplicates: [], merges: [], disagreements: [] };
      });
      setMockInvokeHandler("knowledge_candidates", () => waiting);
      setMockInvokeHandler("knowledge_topic_names", () => []);
      setMockInvokeHandler("knowledge_source_text", (args) => ({
        id: scan.id, path: scan.path, title: "scan", url: null, kind: "pdf",
        text: typeof args?.text === "string" ? args.text.replace(/\f/g, "") : "",
        truncated: false, needsText: typeof args?.text !== "string",
      }));
      setMockInvokeHandler("knowledge_save_digest", (args) => {
        saved.push(args);
        waiting = [];
        return { id: scan.id, kept: 1, dropped: 0 };
      });
      setMockInvokeHandler("knowledge_mark_skipped", (args) => {
        skipped.push(args?.reason);
        waiting = [];
        return undefined;
      });
      // No text layer: page marks only.
      readPdfText.mockResolvedValue("\f\f");
      return { saved, skipped, asked };
    }

    it("reads a scan by text recognition where the system can, and says so with the digest", async () => {
      const { saved, skipped } = scanBackend(true);
      const recognised = `${TEXT}\f\n\nSecond page.`;
      readScannedPdfText.mockResolvedValue(recognised);

      await useKnowledgeDigestStore.getState().run();

      expect(readScannedPdfText).toHaveBeenCalledWith(scan.path);
      expect(skipped).toEqual([]);
      expect(saved).toHaveLength(1);
      expect(saved[0]).toMatchObject({ text: recognised, recognized: true });
      expect(completeOnce.mock.calls[0][0]).toContain(QUOTE);
      expect(useKnowledgeDigestStore.getState().ocrAvailable).toBe(true);
    });

    it("sets a scan aside where the system cannot recognise text, or cannot say", async () => {
      for (const ocr of [false, "broken"] as const) {
        useKnowledgeDigestStore.setState({ ocrAvailable: null });
        const { saved, skipped } = scanBackend(ocr);
        await useKnowledgeDigestStore.getState().run();
        expect(skipped).toEqual(["no-text"]);
        expect(saved).toEqual([]);
        expect(useKnowledgeDigestStore.getState().ocrAvailable).toBe(false);
      }
      expect(readScannedPdfText).not.toHaveBeenCalled();
      expect(completeOnce).not.toHaveBeenCalled();
    });

    it("leaves scans alone when they are switched off, without even asking the system", async () => {
      const { skipped, asked } = scanBackend(true);
      useKnowledgeDigestStore.setState({ includeScans: false });
      await useKnowledgeDigestStore.getState().run();
      expect(skipped).toEqual(["no-text"]);
      expect(asked).toEqual([]);
      expect(readScannedPdfText).not.toHaveBeenCalled();
    });

    it("leaves the next scan alone when scans are switched off while a pass is running", async () => {
      const { saved, skipped } = scanBackend(true);
      const second = { ...scan, path: `${DIR}/scan-2.pdf`, id: "hash-scan-2" };
      let waiting = [scan, second];
      setMockInvokeHandler("knowledge_candidates", () => waiting);
      setMockInvokeHandler("knowledge_source_text", (args) => {
        const which = args?.path === second.path ? second : scan;
        return {
          id: which.id, path: which.path, title: "scan", url: null, kind: "pdf",
          text: typeof args?.text === "string" ? args.text.replace(/\f/g, "") : "",
          truncated: false, needsText: typeof args?.text !== "string",
        };
      });
      setMockInvokeHandler("knowledge_save_digest", (args) => {
        saved.push(args);
        waiting = waiting.filter((c) => c.id !== args?.id);
        return { id: String(args?.id), kept: 1, dropped: 0 };
      });
      setMockInvokeHandler("knowledge_mark_skipped", (args) => {
        skipped.push(args?.reason);
        waiting = waiting.filter((c) => c.id !== args?.id);
        return undefined;
      });
      // The user switches scans off while the first one is being read.
      readScannedPdfText.mockImplementation(async () => {
        useKnowledgeDigestStore.setState({ includeScans: false });
        return TEXT;
      });

      await useKnowledgeDigestStore.getState().run();

      expect(readScannedPdfText).toHaveBeenCalledTimes(1);
      expect(saved).toHaveLength(1);
      expect(skipped).toEqual(["no-text"]);
    });

    it("asks the system once, not for every pass", async () => {
      const { asked } = scanBackend(true);
      readScannedPdfText.mockResolvedValue(TEXT);
      await useKnowledgeDigestStore.getState().run();
      await useKnowledgeDigestStore.getState().run();
      expect(asked.filter((command) => command === "ocr_available")).toHaveLength(1);
    });

    it("offers the scans that were set aside before again, once, and nothing set aside for another reason", async () => {
      const { asked } = scanBackend(true);
      const forgotten: unknown[] = [];
      setMockInvokeHandler("knowledge_candidates", () => []);
      setMockInvokeHandler("knowledge_health", () => {
        asked.push("knowledge_health");
        return {
          withoutClaims: [], duplicates: [], merges: [], disagreements: [],
          skipped: [
            { id: "a".repeat(64), title: "Old scan", reason: "no-text", skippedAt: "", path: null },
            { id: "b".repeat(64), title: "A stub", reason: "too-short", skippedAt: "", path: null },
            { id: "c".repeat(64), title: "Another scan", reason: "no-text", skippedAt: "", path: null },
          ],
        };
      });
      setMockInvokeHandler("knowledge_forget_source", (args) => {
        forgotten.push(args?.id);
        return undefined;
      });

      await useKnowledgeDigestStore.getState().run();
      expect(forgotten).toEqual(["a".repeat(64), "c".repeat(64)]);
      expect(useKnowledgeDigestStore.getState().scansRetried).toBe(true);

      // Done once: a scan with nothing to recognise is not offered for ever.
      await useKnowledgeDigestStore.getState().run();
      expect(asked.filter((command) => command === "knowledge_health")).toHaveLength(1);

      // Until scans are switched off and on again.
      useKnowledgeDigestStore.getState().setScope({ includeScans: false });
      expect(useKnowledgeDigestStore.getState().scansRetried).toBe(true);
      useKnowledgeDigestStore.getState().setScope({ includeScans: true });
      expect(useKnowledgeDigestStore.getState().scansRetried).toBe(false);
    });

    it("tries the offer again on the next pass when the list could not be read", async () => {
      scanBackend(true);
      setMockInvokeHandler("knowledge_candidates", () => []);
      setMockInvokeHandler("knowledge_health", () => {
        throw new Error("disk says no");
      });
      await useKnowledgeDigestStore.getState().run();
      expect(useKnowledgeDigestStore.getState().scansRetried).toBe(false);
      expect(useKnowledgeDigestStore.getState().status).toBe("idle");
    });

    it("remembers the switch and that the offer was made", () => {
      useKnowledgeDigestStore.setState({ includeScans: false, scansRetried: true, ocrAvailable: true });
      const stored = JSON.parse(localStorage.getItem(useKnowledgeDigestStore.persist.getOptions().name ?? "") ?? "{}");
      expect(stored.state).toMatchObject({ includeScans: false, scansRetried: true });
      // What the system can do is asked each launch, not remembered.
      expect(stored.state).not.toHaveProperty("ocrAvailable");
    });
  });

  describe("folders that are never read", () => {
    it("hands the left-out folders to the walk, for the count and for the pass", async () => {
      const asked: Array<{ exclude?: string[] }> = [];
      setMockInvokeHandler("knowledge_candidates", (args) => {
        asked.push(args?.options as { exclude?: string[] });
        return [];
      });
      useKnowledgeDigestStore.setState({ includeLibrary: true });

      expect(useKnowledgeDigestStore.getState().excludeFolder("/lib/Diary/")).toBeNull();
      await vi.waitFor(() => expect(asked).toHaveLength(1));
      expect(asked[0].exclude).toEqual(["/lib/Diary"]);

      await useKnowledgeDigestStore.getState().run();
      expect(asked.length).toBeGreaterThan(1);
      for (const options of asked) expect(options.exclude).toEqual(["/lib/Diary"]);
      expect(digestScope(DIR, DEFAULT_SCOPE, "c1").options.exclude).toEqual([]);
    });

    it("keeps one entry for a folder and what lies inside it", () => {
      const store = useKnowledgeDigestStore.getState();
      expect(store.excludeFolder("/lib/Clients/Acme")).toBeNull();
      expect(store.excludeFolder("/lib/Diary")).toBeNull();
      // Already covered, itself or from above.
      expect(store.excludeFolder("/lib/Diary")).toBe("listed");
      expect(store.excludeFolder("/lib/Diary/2026")).toBe("listed");
      // The folder above takes over from the one inside it.
      expect(store.excludeFolder("/lib/Clients")).toBeNull();
      expect(useKnowledgeDigestStore.getState().excludedFolders).toEqual(["/lib/Clients", "/lib/Diary"]);

      useKnowledgeDigestStore.getState().includeFolder("/lib/Clients/");
      expect(useKnowledgeDigestStore.getState().excludedFolders).toEqual(["/lib/Diary"]);
    });

    it("refuses a folder that would stop everything, or that is not read anyway", () => {
      expect(excludeProblem("/lib/Inbox", DIR, [])).toBe("everything");
      expect(excludeProblem("/lib", DIR, [])).toBe("everything");
      expect(excludeProblem("/", DIR, [])).toBe("everything");
      expect(excludeProblem("/elsewhere/Notes", DIR, [])).toBe("outside");
      expect(excludeProblem("/library/Notes", DIR, [])).toBe("outside");
      expect(excludeProblem("", DIR, [])).toBe("outside");
      expect(excludeProblem("Diary", DIR, [])).toBe("outside");
      // A folder inside the Inbox can be left out; so can one beside it.
      expect(excludeProblem("/lib/Inbox/Receipts", DIR, [])).toBeNull();
      expect(excludeProblem("/lib/Inbox-old", DIR, [])).toBeNull();
      const many = Array.from({ length: MAX_EXCLUDED_FOLDERS }, (_, i) => `/lib/f${i}`);
      expect(excludeProblem("/lib/one-more", DIR, many)).toBe("full");

      expect(useKnowledgeDigestStore.getState().excludeFolder("/lib")).toBe("everything");
      expect(useKnowledgeDigestStore.getState().excludedFolders).toEqual([]);
    });

    it("tells a folder from one whose name merely starts the same", () => {
      expect(isInsideFolder("/lib/app/notes", "/lib/app")).toBe(true);
      expect(isInsideFolder("/lib/app", "/lib/app/")).toBe(true);
      expect(isInsideFolder("/lib/app-notes", "/lib/app")).toBe(false);
      expect(isInsideFolder("/lib/app", "")).toBe(false);
    });
  });

  describe("a document one connection cannot read", () => {
    /** Three runs: the first has nothing to compare the failure with; the
     *  next two are failures while the connection answers for others. */
    async function failDocOne() {
      completeOnce.mockImplementation(async (prompt) => {
        if (prompt.includes("Doc 1")) throw new Error("context length exceeded");
        return ANSWER;
      });
      await useKnowledgeDigestStore.getState().run();
      await useKnowledgeDigestStore.getState().run();
      await useKnowledgeDigestStore.getState().run();
    }

    it("is left alone after failing while others succeed, and the screen is told", async () => {
      const { saved, waiting } = backend(3);
      await failDocOne();

      expect(saved).toEqual(["hash-2", "hash-3"]);
      expect(waiting.map((c) => c.id)).toEqual(["hash-1"]);
      const state = useKnowledgeDigestStore.getState();
      expect(state.gaveUp).toBe(1);
      // Not an outage: nothing to back off from.
      expect(state.status).toBe("idle");

      // And it really is left alone: no further call is spent on it.
      const calls = completeOnce.mock.calls.length;
      await useKnowledgeDigestStore.getState().run({ manual: true });
      expect(completeOnce.mock.calls.length).toBe(calls);
    });

    it("gets another chance when the model changes", async () => {
      const { saved } = backend(3);
      await failDocOne();
      expect(useKnowledgeDigestStore.getState().gaveUp).toBe(1);

      completeOnce.mockReset();
      completeOnce.mockResolvedValue(ANSWER);
      route(connection, "a-bigger-model");
      await useKnowledgeDigestStore.getState().run();

      expect(saved).toContain("hash-1");
      expect(useKnowledgeDigestStore.getState().gaveUp).toBe(0);
    });
  });

  describe("an answer that is not a digest", () => {
    it("is not written down as a document without content, and proves nothing about the connection", async () => {
      const { saved, skipped, waiting } = library([1, 2, 3, 4].map((n) => doc(`${DIR}/doc-${n}.html`)));
      completeOnce.mockResolvedValue("{}");
      await useKnowledgeDigestStore.getState().run();

      expect(skipped).toEqual([]);
      expect(saved).toEqual([]);
      expect(waiting()).toHaveLength(4);
      // Two in a row: the pass stops as it does for a connection that fails.
      expect(completeOnce).toHaveBeenCalledTimes(2);
      expect(useKnowledgeDigestStore.getState().status).toBe("failing");
    });

    it("still takes the empty reply the prompt asks for as a document without content", async () => {
      const { skipped } = library([doc(`${DIR}/wall.html`)]);
      completeOnce.mockResolvedValue('{"summary":"","topics":[],"claims":[]}');
      await useKnowledgeDigestStore.getState().run();
      expect(skipped).toEqual([{ id: "hash-wall", reason: "no-content" }]);
      expect(useKnowledgeDigestStore.getState().status).toBe("idle");
    });
  });

  describe("the day's allowance", () => {
    it("is not used up by calls that never got an answer", async () => {
      library([1, 2, 3].map((n) => doc(`${DIR}/doc-${n}.html`)));
      completeOnce.mockRejectedValue(new Error("ECONNREFUSED"));
      // An outage, retried again and again.
      for (let pass = 0; pass < 20; pass += 1) await useKnowledgeDigestStore.getState().run({ manual: true });
      expect(completeOnce.mock.calls.length).toBeGreaterThanOrEqual(40);
      expect(useKnowledgeDigestStore.getState().usedToday()).toBe(0);
      expect(useKnowledgeDigestStore.getState().status).toBe("failing");
    });

    it("counts a call while it is out, and keeps it counted once it is answered — usably or not", async () => {
      library([1, 2].map((n) => doc(`${DIR}/doc-${n}.html`)));
      const during: number[] = [];
      completeOnce.mockImplementation(async () => {
        during.push(useKnowledgeDigestStore.getState().usedToday());
        return "I would rather not.";
      });
      await useKnowledgeDigestStore.getState().run();
      expect(during).toEqual([1, 2]);
      expect(useKnowledgeDigestStore.getState().usedToday()).toBe(2);
    });

    it("gives back only the failed call, not the ones answered before it", async () => {
      library([1, 2, 3].map((n) => doc(`${DIR}/doc-${n}.html`)));
      completeOnce.mockResolvedValueOnce(ANSWER).mockRejectedValue(new Error("503"));
      await useKnowledgeDigestStore.getState().run();
      expect(completeOnce).toHaveBeenCalledTimes(3);
      expect(useKnowledgeDigestStore.getState().usedToday()).toBe(1);
    });
  });

  describe("what is read is narrowed while a pass is running", () => {
    it("sends nothing more from a folder that is left out, and does not save the answer that was on its way", async () => {
      const { saved, skipped } = library([
        doc(`${DIR}/a.html`),
        doc(`${DIR}/Private/p1.html`),
        doc(`${DIR}/Private/p2.html`),
        doc(`${DIR}/b.html`),
      ]);
      completeOnce.mockImplementation(async (prompt) => {
        // p1 is with the model when the user leaves its folder out (and
        // chooses Forget, which removes what was read there).
        if (prompt.includes("Title of p1")) {
          expect(useKnowledgeDigestStore.getState().excludeFolder(`${DIR}/Private`)).toBeNull();
        }
        return ANSWER;
      });

      await useKnowledgeDigestStore.getState().run();

      // p2 was listed in the same batch and is never sent.
      expect(sent()).toEqual(["a", "p1", "b"]);
      // The answer for p1 came back after the folder was left out: not saved.
      expect(saved).toEqual(["hash-a", "hash-b"]);
      expect(skipped).toEqual([]);
      const state = useKnowledgeDigestStore.getState();
      expect(state.savedThisSession).toBe(2);
      expect(state.status).toBe("idle");
      // Three calls were made and answered.
      expect(state.usedToday()).toBe(3);
    });

    it("stops reading the library the moment it is switched off, and goes on with the Inbox", async () => {
      useKnowledgeDigestStore.setState({ includeLibrary: true });
      const { saved, listings } = library([
        doc(`${DIR}/a.html`),
        doc("/lib/Notes/n1.md", "markdown"),
        doc("/lib/Notes/n2.md", "markdown"),
        doc(`${DIR}/b.html`),
      ]);
      completeOnce.mockImplementation(async (prompt) => {
        if (prompt.includes("Title of n1")) useKnowledgeDigestStore.getState().setScope({ includeLibrary: false });
        return ANSWER;
      });

      await useKnowledgeDigestStore.getState().run();

      expect(sent()).toEqual(["a", "n1", "b"]);
      expect(saved).toEqual(["hash-a", "hash-b"]);
      // Listed again under the narrower scope.
      expect(listings[listings.length - 1].folders).toEqual([{ path: DIR }]);
    });

    it("leaves the PDFs already listed alone once PDFs are switched off", async () => {
      const { saved, skipped } = library([doc(`${DIR}/a.html`), doc(`${DIR}/paper.pdf`, "pdf"), doc(`${DIR}/b.html`)]);
      readPdfText.mockResolvedValue(TEXT);
      completeOnce.mockImplementation(async () => {
        useKnowledgeDigestStore.getState().setScope({ includePdfs: false });
        return ANSWER;
      });

      await useKnowledgeDigestStore.getState().run();

      expect(readPdfText).not.toHaveBeenCalled();
      expect(saved).toEqual(["hash-a", "hash-b"]);
      expect(skipped).toEqual([]);
    });

    it("keeps the document in hand when what is read is widened instead", async () => {
      const { saved } = library([doc(`${DIR}/a.html`), doc(`${DIR}/b.html`)]);
      completeOnce.mockImplementation(async () => {
        useKnowledgeDigestStore.getState().setScope({ includeTranscripts: true, includeLibrary: true });
        return ANSWER;
      });
      await useKnowledgeDigestStore.getState().run();
      expect(saved).toEqual(["hash-a", "hash-b"]);
    });
  });

  describe("the connection changes while a pass is running", () => {
    const other = { ...connection, id: "c2", label: "Local" } as unknown as Connection;

    it("sends nothing more to the old one, and reads the rest over the new one", async () => {
      const { saved, listings } = library([1, 2, 3].map((n) => doc(`${DIR}/doc-${n}.html`)));
      completeOnce.mockImplementation(async (_prompt, to) => {
        // Agent Tasks is routed elsewhere while the first document is out,
        // and the library switched on — confirmed against the new name.
        if (to.id === "c1") {
          route(other);
          useKnowledgeDigestStore.getState().setScope({ includeLibrary: true });
        }
        return ANSWER;
      });

      await useKnowledgeDigestStore.getState().run();

      expect(completeOnce.mock.calls.map(([, to]) => to.id)).toEqual(["c1", "c2", "c2"]);
      expect(saved).toEqual(["hash-doc-1", "hash-doc-2", "hash-doc-3"]);
      // The wider scope was never listed for the old connection.
      for (const listing of listings) {
        if (listing.folders.length > 1) expect(listing.options.connection).toBe("c2");
      }
      expect(listings.some((listing) => listing.folders.length > 1)).toBe(true);
      expect(useKnowledgeDigestStore.getState().status).toBe("idle");
    });

    it("ends there when the model is changed, and goes on with the new one", async () => {
      library([1, 2].map((n) => doc(`${DIR}/doc-${n}.html`)));
      completeOnce.mockImplementation(async () => {
        route(connection, "a-bigger-model");
        return ANSWER;
      });
      await useKnowledgeDigestStore.getState().run();
      expect(completeOnce.mock.calls.map(([, , options]) => options.model)).toEqual([undefined, "a-bigger-model"]);
    });

    it("says so when there is no connection any more, or one that cannot do this", async () => {
      const { saved } = library([1, 2, 3].map((n) => doc(`${DIR}/doc-${n}.html`)));
      completeOnce.mockImplementation(async () => {
        route(null);
        return ANSWER;
      });
      await useKnowledgeDigestStore.getState().run();
      expect(saved).toEqual(["hash-doc-1"]);
      expect(completeOnce).toHaveBeenCalledTimes(1);
      expect(useKnowledgeDigestStore.getState().status).toBe("no-connection");
    });

    it("does not start again on its own when automatic reading was switched off meanwhile", async () => {
      const { saved } = library([1, 2, 3].map((n) => doc(`${DIR}/doc-${n}.html`)));
      completeOnce.mockImplementation(async () => {
        route(other);
        useKnowledgeDigestStore.setState({ autoProcess: false });
        return ANSWER;
      });
      await useKnowledgeDigestStore.getState().run();
      expect(saved).toEqual(["hash-doc-1"]);
      expect(useKnowledgeDigestStore.getState().status).toBe("idle");
    });

    it("carries a pass the user started by hand over to the new connection", async () => {
      const { saved } = library([1, 2].map((n) => doc(`${DIR}/doc-${n}.html`)));
      useKnowledgeDigestStore.setState({ autoProcess: false });
      completeOnce.mockImplementation(async (_prompt, to) => {
        if (to.id === "c1") route(other);
        return ANSWER;
      });
      await useKnowledgeDigestStore.getState().run({ manual: true });
      expect(completeOnce.mock.calls.map(([, to]) => to.id)).toEqual(["c1", "c2"]);
      expect(saved).toHaveLength(2);
    });

    it("does not start again after the user has stopped it", async () => {
      const { saved } = library([1, 2, 3].map((n) => doc(`${DIR}/doc-${n}.html`)));
      completeOnce.mockImplementation(async () => {
        useKnowledgeDigestStore.getState().stop();
        route(other);
        return ANSWER;
      });
      await useKnowledgeDigestStore.getState().run();
      expect(saved).toEqual(["hash-doc-1"]);
      expect(completeOnce).toHaveBeenCalledTimes(1);
    });

    it("does not hold the old connection's failures against the new one", async () => {
      const { saved } = library([1, 2, 3].map((n) => doc(`${DIR}/doc-${n}.html`)));
      completeOnce.mockImplementation(async (_prompt, to) => {
        if (to.id !== "c1") return ANSWER;
        // The user gives up on the connection that is not answering and
        // routes Agent Tasks to another, while its second call is still out.
        if (completeOnce.mock.calls.length === 2) route(other);
        throw new Error("no credit");
      });

      await useKnowledgeDigestStore.getState().run();

      // No ten-minute wait, and no "not answering" left on screen.
      expect(completeOnce.mock.calls.map(([, to]) => to.id)).toEqual(["c1", "c1", "c2", "c2", "c2"]);
      expect(saved).toHaveLength(3);
      const state = useKnowledgeDigestStore.getState();
      expect(state.status).toBe("idle");
      expect(state.retryAt).toBe(0);
      expect(state.lastError).toBeNull();
      // The two calls that got no answer were given back.
      expect(state.usedToday()).toBe(3);
    });

    it("tells one route from another by connection, model and whether it can be used", () => {
      const first = digestRouteKey();
      expect(first).not.toBe("");
      route(connection, "gpt-small");
      const second = digestRouteKey();
      expect(second).not.toBe(first);
      route(other, "gpt-small");
      expect(digestRouteKey()).not.toBe(second);
      route(null);
      expect(digestRouteKey()).toBe("");
    });
  });

  describe("what stood in the way is dealt with", () => {
    it("reads once a connection is there, without waiting for a new capture", async () => {
      const { saved } = library([doc(`${DIR}/a.html`)]);
      route(null);
      await useKnowledgeDigestStore.getState().run();
      expect(useKnowledgeDigestStore.getState().status).toBe("no-connection");

      route(connection);
      await useKnowledgeDigestStore.getState().reconsider({ rerouted: true });
      expect(saved).toEqual(["hash-a"]);
      expect(useKnowledgeDigestStore.getState().status).toBe("idle");
    });

    it("drops the stale status, and sends nothing, when automatic reading is off", async () => {
      library([doc(`${DIR}/a.html`)]);
      useKnowledgeDigestStore.setState({ autoProcess: false });
      route(null);
      await useKnowledgeDigestStore.getState().run({ manual: true });
      expect(useKnowledgeDigestStore.getState().status).toBe("no-connection");

      route(connection);
      await useKnowledgeDigestStore.getState().reconsider({ rerouted: true });
      expect(useKnowledgeDigestStore.getState().status).toBe("idle");
      expect(completeOnce).not.toHaveBeenCalled();

      // Routed to one that cannot do this: that is what it says, not "idle".
      useKnowledgeDigestStore.setState({ status: "no-connection" });
      route({ ...connection, authMethod: "agent_managed", credentials: { type: "agent_managed", agentBinary: "copilot-language-server" } } as unknown as Connection);
      await useKnowledgeDigestStore.getState().reconsider({ rerouted: true });
      expect(useKnowledgeDigestStore.getState().status).toBe("unsupported-connection");
    });

    it("goes on when the daily limit is raised", async () => {
      const { saved } = library([1, 2, 3, 4].map((n) => doc(`${DIR}/doc-${n}.html`)));
      useKnowledgeDigestStore.setState({ dailyLimit: 2 });
      await useKnowledgeDigestStore.getState().run();
      expect(useKnowledgeDigestStore.getState().status).toBe("limit");

      // Looked at again with nothing changed: still the limit.
      await useKnowledgeDigestStore.getState().reconsider();
      expect(saved).toHaveLength(2);
      expect(useKnowledgeDigestStore.getState().status).toBe("limit");

      useKnowledgeDigestStore.getState().setDailyLimit(10);
      await useKnowledgeDigestStore.getState().reconsider();
      expect(saved).toHaveLength(4);
      expect(useKnowledgeDigestStore.getState().status).toBe("idle");
    });

    it("drops the limit status when the limit is raised with automatic reading off", async () => {
      library([1, 2, 3].map((n) => doc(`${DIR}/doc-${n}.html`)));
      useKnowledgeDigestStore.setState({ dailyLimit: 1, autoProcess: false });
      await useKnowledgeDigestStore.getState().run({ manual: true });
      expect(useKnowledgeDigestStore.getState().status).toBe("limit");
      useKnowledgeDigestStore.getState().setDailyLimit(10);
      await useKnowledgeDigestStore.getState().reconsider();
      expect(useKnowledgeDigestStore.getState().status).toBe("idle");
      expect(completeOnce).toHaveBeenCalledTimes(1);
    });

    it("starts the new day's allowance and goes on", async () => {
      const { saved } = library([doc(`${DIR}/a.html`)]);
      useKnowledgeDigestStore.setState({ status: "limit", usage: { day: "2001-01-01", count: DEFAULT_DAILY_LIMIT } });
      await useKnowledgeDigestStore.getState().reconsider();
      expect(saved).toEqual(["hash-a"]);
      expect(useKnowledgeDigestStore.getState().usage).toEqual({ day: localDay(), count: 1 });
      expect(useKnowledgeDigestStore.getState().status).toBe("idle");
    });

    it("does not wait out the old connection's retry delay on a new one", async () => {
      const { saved } = library([1, 2].map((n) => doc(`${DIR}/doc-${n}.html`)));
      completeOnce.mockRejectedValue(new Error("no credit"));
      await useKnowledgeDigestStore.getState().run();
      expect(useKnowledgeDigestStore.getState().status).toBe("failing");

      completeOnce.mockResolvedValue(ANSWER);
      // Not a new route: the wait stands.
      await useKnowledgeDigestStore.getState().reconsider();
      expect(saved).toEqual([]);
      expect(useKnowledgeDigestStore.getState().status).toBe("failing");

      route({ ...connection, id: "c2" } as unknown as Connection);
      await useKnowledgeDigestStore.getState().reconsider({ rerouted: true });
      expect(saved).toHaveLength(2);
      expect(useKnowledgeDigestStore.getState().retryAt).toBe(0);
    });
  });

  describe("a folder that is left out is renamed or moved", () => {
    beforeEach(() => {
      useKnowledgeDigestStore.setState({ excludedFolders: ["/lib/Clients/Acme", "/lib/Diary"] });
    });
    const listed = () => useKnowledgeDigestStore.getState().excludedFolders;

    it("stays left out under its new name", () => {
      useKnowledgeDigestStore.getState().renameExcludedPath("/lib/Diary", "/lib/Journal");
      expect(listed()).toEqual(["/lib/Clients/Acme", "/lib/Journal"]);
    });

    it("stays left out when a folder above it is renamed or moved", () => {
      useKnowledgeDigestStore.getState().renameExcludedPath("/lib/Clients/", "/lib/Work/Customers");
      expect(listed()).toEqual(["/lib/Diary", "/lib/Work/Customers/Acme"]);
    });

    it("follows a library that moved", () => {
      useKnowledgeDigestStore.getState().renameExcludedPath("/lib", "/Users/p/Library/Mobile Documents/Notesage");
      expect(listed()).toEqual([
        "/Users/p/Library/Mobile Documents/Notesage/Clients/Acme",
        "/Users/p/Library/Mobile Documents/Notesage/Diary",
      ]);
    });

    it("leaves the list alone for a folder beside it, a file in it, or one whose name merely starts the same", () => {
      const before = listed();
      const store = useKnowledgeDigestStore.getState();
      store.renameExcludedPath("/lib/Diary-old", "/lib/Archive");
      store.renameExcludedPath("/lib/Diary/2026.md", "/lib/Diary/2027.md");
      store.renameExcludedPath("/lib/Notes", "/lib/Notes 2");
      store.renameExcludedPath("/lib/Diary", "/lib/Diary/");
      store.renameExcludedPath("", "/lib/x");
      expect(listed()).toBe(before);
    });

    it("keeps one entry when the folder is moved into one that is left out already", () => {
      useKnowledgeDigestStore.getState().renameExcludedPath("/lib/Clients/Acme", "/lib/Diary/Acme");
      expect(listed()).toEqual(["/lib/Diary"]);
    });

    it("remembers the new path, and hands it to the walk", async () => {
      useKnowledgeDigestStore.getState().renameExcludedPath("/lib/Diary", "/lib/Journal");
      const stored = JSON.parse(localStorage.getItem(useKnowledgeDigestStore.persist.getOptions().name ?? "") ?? "{}");
      expect(stored.state.excludedFolders).toEqual(["/lib/Clients/Acme", "/lib/Journal"]);

      const { listings } = library([]);
      await useKnowledgeDigestStore.getState().run();
      expect(listings[0].options.exclude).toEqual(["/lib/Clients/Acme", "/lib/Journal"]);
    });
  });

  describe("a PDF reader that is not working", () => {
    it("sets no PDF aside, stops trying them for the pass, and reads everything else", async () => {
      const { saved, skipped, listings } = library([
        doc(`${DIR}/one.pdf`, "pdf"),
        doc(`${DIR}/two.pdf`, "pdf"),
        doc(`${DIR}/three.pdf`, "pdf"),
        doc(`${DIR}/a.html`),
      ]);
      // The PDF engine's module does not load.
      readPdfText.mockRejectedValue(new TypeError("Failed to fetch dynamically imported module"));

      await useKnowledgeDigestStore.getState().run();
      await useKnowledgeDigestStore.getState().run();
      await useKnowledgeDigestStore.getState().run();

      expect(skipped).toEqual([]);
      expect(saved).toEqual(["hash-a"]);
      // Three passes, two PDFs tried in each at most — never all of them at once.
      expect(readPdfText.mock.calls.length).toBeLessThanOrEqual(6);
      expect(listings.some((listing) => listing.options.pdfs === false)).toBe(true);
      const state = useKnowledgeDigestStore.getState();
      expect(state.status).toBe("idle");
      expect(state.gaveUp).toBe(0);
      expect(state.pending).toBe(3);
    });
  });

  describe("the bytes of a scan", () => {
    const scan = doc(`${DIR}/scan.pdf`, "pdf");

    it("are brought over once: the scan is read from what was opened to look for text", async () => {
      library([scan]);
      useKnowledgeDigestStore.setState({ ocrAvailable: true, scansRetried: true });
      readPdfText.mockResolvedValue("\f");
      readScannedPdfText.mockResolvedValue(TEXT);

      await useKnowledgeDigestStore.getState().run();

      expect(pdfReads.map((read) => read.reader)).toEqual(["text", "scan"]);
      expect(pdfReads[1].options.bytes).toEqual(bytesOf(scan.path));
    });

    it("are never those of another PDF", async () => {
      const paper = doc(`${DIR}/paper.pdf`, "pdf");
      library([paper, scan]);
      useKnowledgeDigestStore.setState({ ocrAvailable: true, scansRetried: true });
      readPdfText.mockImplementation(async (path) => {
        // The paper has text; for the scan the bytes are not handed over.
        handsOverBytes = false;
        return path === paper.path ? TEXT : "\f";
      });
      readScannedPdfText.mockResolvedValue(TEXT);

      await useKnowledgeDigestStore.getState().run();

      const scanRead = pdfReads.find((read) => read.reader === "scan");
      expect(scanRead).toBeDefined();
      expect(scanRead?.options.bytes).toBeUndefined();
    });
  });
});
