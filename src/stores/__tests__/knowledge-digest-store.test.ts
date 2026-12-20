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

const readPdfText = vi.fn<(path: string) => Promise<string>>();
vi.mock("@/lib/knowledge/pdf-text", () => ({
  readPdfText: (path: string) => readPdfText(path),
}));

const readScannedPdfText = vi.fn<(path: string) => Promise<string>>();
vi.mock("@/lib/knowledge/pdf-ocr", () => ({
  readScannedPdfText: (path: string) => readScannedPdfText(path),
}));

import {
  DEFAULT_DAILY_LIMIT,
  DEFAULT_SCOPE,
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
});
