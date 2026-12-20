import { describe, expect, it, vi } from "vitest";
import {
  digestOne,
  MAX_PDF_ATTEMPTS,
  MAX_SOURCE_FAILURES,
  MAX_UNREADABLE_ATTEMPTS,
  MIN_SOURCE_CHARS,
  runDigestQueue,
  type DigestApi,
  type DigestDeps,
  type DigestOutcome,
  type QueueDeps,
  type SourceFailure,
} from "../digest-runner";
import { KNOWLEDGE_ERRORS, type DigestInput, type KnowledgeCandidate, type SourceText } from "../types";

const LONG = "Riksbanken lämnar räntan oförändrad. ".repeat(40);

function candidate(name: string): KnowledgeCandidate {
  return { path: `/lib/Inbox/${name}.html`, title: name, kind: "html", id: `id-${name}`, size: 10, modifiedMs: 1 };
}

function sourceFor(c: KnowledgeCandidate, text = LONG): SourceText {
  return { id: c.id, path: c.path, title: c.title, url: "https://example.com", kind: "html", text, truncated: false, needsText: false };
}

const GOOD_ANSWER = JSON.stringify({
  summary: "The rate is unchanged.",
  topics: [{ name: "Riksbanken", kind: "organization" }],
  claims: [{ text: "The rate was left unchanged.", quote: "lämnar räntan oförändrad", topics: ["Riksbanken"] }],
});

/** Who the prompts of these tests are sent to. */
const AUDIENCE = { connection: "conn-test" };

interface FakeApi extends DigestApi {
  saved: Array<{ path: string; id: string; digest: DigestInput; text?: string; recognized?: boolean }>;
  skipped: Array<{ id: string; reason: string }>;
}

function fakeApi(overrides: Partial<DigestApi> = {}): FakeApi {
  const api: FakeApi = {
    saved: [],
    skipped: [],
    knowledgeSourceText: async (path) =>
      sourceFor(candidate(path.replace("/lib/Inbox/", "").replace(".html", ""))),
    knowledgeTopicNames: async () => ["Riksbanken"],
    knowledgeSaveDigest: async (path, id, digest, text, recognized) => {
      api.saved.push({ path, id, digest, text, recognized });
      return { id, kept: digest.claims.length, dropped: 0 };
    },
    knowledgeMarkSkipped: async (_path, id, reason) => {
      api.skipped.push({ id, reason });
    },
    ...overrides,
  };
  return api;
}

function deps(api: DigestApi, complete: (prompt: string) => Promise<string>): DigestDeps {
  return { api, complete, modelLabel: "Test / model", audience: AUDIENCE, unreadable: new Map() };
}

describe("digestOne", () => {
  it("saves a digest with the model label and reports what was kept", async () => {
    const api = fakeApi();
    const complete = vi.fn(async (_prompt: string) => GOOD_ANSWER);
    const outcome = await digestOne(candidate("a"), deps(api, complete));

    expect(outcome).toEqual({ status: "saved", kept: 1, dropped: 0 });
    expect(api.saved).toHaveLength(1);
    expect(api.saved[0]).toMatchObject({ path: "/lib/Inbox/a.html", id: "id-a" });
    expect(api.saved[0].digest.model).toBe("Test / model");
    // The model was shown the document and the topics that already exist.
    expect(complete.mock.calls[0][0]).toContain(LONG.trim());
    expect(complete.mock.calls[0][0]).toContain("Riksbanken");
  });

  it("tells the backend who the text and the topic names are for", async () => {
    const asked: unknown[] = [];
    const c = candidate("a");
    const api = fakeApi({
      knowledgeSourceText: async (_path, audience) => {
        asked.push(audience);
        return sourceFor(c);
      },
      knowledgeTopicNames: async (_limit, audience) => {
        asked.push(audience);
        return [];
      },
    });
    await digestOne(c, deps(api, async () => GOOD_ANSWER));
    expect(asked).toEqual([AUDIENCE, AUDIENCE]);
  });

  it("leaves a document alone whose project was locked to another connection after it was listed", async () => {
    const api = fakeApi({
      knowledgeSourceText: async () => {
        throw new Error("knowledge:locked");
      },
    });
    const complete = vi.fn(async () => GOOD_ANSWER);
    const onModelCall = vi.fn();

    expect(await digestOne(candidate("secret"), { ...deps(api, complete), onModelCall })).toEqual({
      status: "deferred",
      reason: "locked",
    });
    // Nothing was sent, nothing was spent, and nothing was written down: the
    // lock may go, and tomorrow's connection may be the one it names.
    expect(complete).not.toHaveBeenCalled();
    expect(onModelCall).not.toHaveBeenCalled();
    expect(api.skipped).toEqual([]);
    expect(api.saved).toEqual([]);
  });

  it("records a source with too little text without asking the model", async () => {
    const c = candidate("short");
    const api = fakeApi({ knowledgeSourceText: async () => sourceFor(c, "x".repeat(MIN_SOURCE_CHARS - 1)) });
    const complete = vi.fn(async () => GOOD_ANSWER);
    const onModelCall = vi.fn();

    expect(await digestOne(c, { ...deps(api, complete), onModelCall })).toEqual({ status: "skipped", reason: "too-short" });
    expect(complete).not.toHaveBeenCalled();
    expect(onModelCall).not.toHaveBeenCalled();
    expect(api.skipped).toEqual([{ id: "id-short", reason: "too-short" }]);
  });

  it("records an unsupported file, and only waits for one that is not downloaded", async () => {
    const unsupported = fakeApi({
      knowledgeSourceText: async () => {
        throw new Error("knowledge:unsupported: pdf");
      },
    });
    expect(await digestOne(candidate("p"), deps(unsupported, async () => GOOD_ANSWER))).toEqual({
      status: "skipped",
      reason: "unsupported",
    });

    const evicted = fakeApi({
      knowledgeSourceText: async () => {
        throw new Error("knowledge:not-downloaded");
      },
    });
    expect(await digestOne(candidate("e"), deps(evicted, async () => GOOD_ANSWER))).toEqual({
      status: "deferred",
      reason: "not-downloaded",
    });
    expect(evicted.skipped).toEqual([]);
  });

  it("records a document the model found no content in", async () => {
    const api = fakeApi();
    const outcome = await digestOne(candidate("wall"), deps(api, async () => '{"summary":"","topics":[],"claims":[]}'));
    expect(outcome).toEqual({ status: "skipped", reason: "no-content" });
    expect(api.saved).toEqual([]);
  });

  it("fails on a model error and leaves no record", async () => {
    const api = fakeApi();
    const outcome = await digestOne(
      candidate("a"),
      deps(api, async () => {
        throw new Error("401 invalid key");
      }),
    );
    expect(outcome).toEqual({ status: "failed", error: "401 invalid key" });
    expect(api.saved).toEqual([]);
    expect(api.skipped).toEqual([]);
  });

  it("asks again after an unreadable answer, then gives the document up", async () => {
    const api = fakeApi();
    const shared = deps(api, async () => "Sorry, I cannot do that.");
    const first = await digestOne(candidate("a"), shared);
    expect(first.status).toBe("failed");
    expect(api.skipped).toEqual([]);

    let last: DigestOutcome = first;
    for (let attempt = 2; attempt <= MAX_UNREADABLE_ATTEMPTS; attempt++) last = await digestOne(candidate("a"), shared);
    expect(last).toEqual({ status: "skipped", reason: "unreadable-answer" });
    expect(api.skipped).toEqual([{ id: "id-a", reason: "unreadable-answer" }]);
  });

  it("forgets earlier unreadable answers once one can be read", async () => {
    const api = fakeApi();
    const answers = ["nonsense", GOOD_ANSWER];
    const shared = deps(api, async () => answers.shift() ?? GOOD_ANSWER);
    await digestOne(candidate("a"), shared);
    expect(shared.unreadable.get("id-a")).toBe(1);
    await digestOne(candidate("a"), shared);
    expect(shared.unreadable.has("id-a")).toBe(false);
  });

  it("defers when the file changed between reading and saving", async () => {
    const api = fakeApi({
      knowledgeSaveDigest: async () => {
        throw new Error("knowledge:changed");
      },
    });
    expect(await digestOne(candidate("a"), deps(api, async () => GOOD_ANSWER))).toEqual({
      status: "deferred",
      reason: "changed",
    });
  });

  it("counts a model call at the moment it is made", async () => {
    const api = fakeApi();
    const onModelCall = vi.fn();
    await digestOne(candidate("a"), { ...deps(api, async () => GOOD_ANSWER), onModelCall });
    expect(onModelCall).toHaveBeenCalledTimes(1);
  });
  it("defers, rather than fails, when the file changed before it could be marked skipped", async () => {
    const c = candidate("short");
    const api = fakeApi({
      knowledgeSourceText: async () => sourceFor(c, "too short"),
      knowledgeMarkSkipped: async () => {
        throw new Error(KNOWLEDGE_ERRORS.changed);
      },
    });
    expect(await digestOne(c, deps(api, async () => "{}"))).toEqual({ status: "deferred", reason: "changed" });
  });

  it("waits when another Mac's record for the source has not been downloaded yet", async () => {
    // Writing would replace that Mac's digest with this one — or with a skip marker.
    const c = candidate("a");
    const save = fakeApi({
      knowledgeSaveDigest: async () => {
        throw new Error(KNOWLEDGE_ERRORS.notDownloaded);
      },
    });
    expect(await digestOne(c, deps(save, async () => GOOD_ANSWER))).toEqual({ status: "deferred", reason: "not-downloaded" });

    const short = candidate("short");
    const skip = fakeApi({
      knowledgeSourceText: async () => sourceFor(short, "too short"),
      knowledgeMarkSkipped: async () => {
        throw new Error(KNOWLEDGE_ERRORS.notDownloaded);
      },
    });
    expect(await digestOne(short, deps(skip, async () => "{}"))).toEqual({ status: "deferred", reason: "not-downloaded" });
  });

  it("lets any other failure to mark a skip surface as the store failing", async () => {
    const c = candidate("short");
    const api = fakeApi({
      knowledgeSourceText: async () => sourceFor(c, "too short"),
      knowledgeMarkSkipped: async () => {
        throw new Error("records folder is read-only");
      },
    });
    await expect(digestOne(c, deps(api, async () => "{}"))).rejects.toThrow("read-only");
  });
});

describe("digestOne with a PDF", () => {
  const pdf: KnowledgeCandidate = {
    path: "/lib/Inbox/paper.pdf", title: "paper", kind: "pdf", id: "id-pdf", size: 10, modifiedMs: 1,
  };
  /** What the backend says about a PDF: nothing until it is handed the text. */
  function pdfApi(overrides: Partial<DigestApi> = {}) {
    const asked: Array<string | undefined> = [];
    const api = fakeApi({
      knowledgeSourceText: async (path, _audience, text) => {
        asked.push(text);
        return {
          id: pdf.id, path, title: "paper", url: null, kind: "pdf",
          // The backend tidies what it is given; quotes are verified against this.
          text: text === undefined ? "" : text.trim(),
          truncated: false,
          needsText: text === undefined,
        };
      },
      ...overrides,
    });
    return { api, asked };
  }

  it("reads the text in the app, shows the model the backend's copy, and hands the text back with the digest", async () => {
    const { api, asked } = pdfApi();
    const complete = vi.fn(async (_prompt: string) => GOOD_ANSWER);
    const readPdfText = vi.fn(async () => `  ${LONG}  `);

    const outcome = await digestOne(pdf, { ...deps(api, complete), readPdfText });

    expect(outcome).toEqual({ status: "saved", kept: 1, dropped: 0 });
    expect(readPdfText).toHaveBeenCalledWith(pdf.path);
    // Asked once without text, once with exactly what was read.
    expect(asked).toEqual([undefined, `  ${LONG}  `]);
    expect(complete.mock.calls[0][0]).toContain(LONG.trim());
    // The very text the model saw goes back, so quotes are checked against it.
    expect(api.saved[0].text).toBe(`  ${LONG}  `);
  });

  it("sets a scan aside as having no text, without asking the model", async () => {
    const { api } = pdfApi();
    const complete = vi.fn(async () => GOOD_ANSWER);
    const outcome = await digestOne(pdf, { ...deps(api, complete), readPdfText: async () => "  \n " });
    expect(outcome).toEqual({ status: "skipped", reason: "no-text" });
    expect(api.skipped).toEqual([{ id: pdf.id, reason: "no-text" }]);
    expect(complete).not.toHaveBeenCalled();
  });

  it("does not take page marks for text: forty empty pages are still a scan", async () => {
    const { api } = pdfApi();
    const complete = vi.fn(async () => GOOD_ANSWER);
    const marks = "\f".repeat(MIN_SOURCE_CHARS + 50);
    const outcome = await digestOne(pdf, { ...deps(api, complete), readPdfText: async () => marks });
    expect(outcome).toEqual({ status: "skipped", reason: "no-text" });
    expect(complete).not.toHaveBeenCalled();
  });

  it("reads a scan with text recognition where that can be done, and says so with the digest", async () => {
    const { api, asked } = pdfApi();
    const complete = vi.fn(async (_prompt: string) => GOOD_ANSWER);
    const recognised = `${LONG}\f\n\nA second page.`;
    const readScannedPdfText = vi.fn(async () => recognised);

    const outcome = await digestOne(pdf, {
      ...deps(api, complete),
      readPdfText: async () => "\f",
      readScannedPdfText,
    });

    expect(outcome).toEqual({ status: "saved", kept: 1, dropped: 0 });
    expect(readScannedPdfText).toHaveBeenCalledWith(pdf.path, expect.any(Function));
    // The backend is asked with what was recognised, and gets it back with the digest.
    expect(asked).toEqual([undefined, recognised]);
    expect(api.saved[0]).toMatchObject({ text: recognised, recognized: true });
  });

  it("leaves text recognition alone for a PDF with text of its own", async () => {
    const { api } = pdfApi();
    const readScannedPdfText = vi.fn(async () => LONG);
    const outcome = await digestOne(pdf, {
      ...deps(api, async () => GOOD_ANSWER),
      readPdfText: async () => LONG,
      readScannedPdfText,
    });
    expect(outcome.status).toBe("saved");
    expect(readScannedPdfText).not.toHaveBeenCalled();
    expect(api.saved[0].recognized).toBeUndefined();
  });

  it("sets a scan aside when nothing is recognised in it", async () => {
    const { api } = pdfApi();
    const complete = vi.fn(async () => GOOD_ANSWER);
    const outcome = await digestOne(pdf, {
      ...deps(api, complete),
      readPdfText: async () => "",
      readScannedPdfText: async () => "\f \f",
    });
    expect(outcome).toEqual({ status: "skipped", reason: "no-text" });
    expect(api.skipped).toEqual([{ id: pdf.id, reason: "no-text" }]);
    expect(complete).not.toHaveBeenCalled();
  });

  it("tries a scan whose recognition fails once more, then sets it aside", async () => {
    const { api } = pdfApi();
    const complete = vi.fn(async () => GOOD_ANSWER);
    const shared = {
      ...deps(api, complete),
      readPdfText: async () => "",
      readScannedPdfText: async (): Promise<string> => {
        throw new Error("The PDF took too long to read");
      },
    };
    for (let attempt = 1; attempt < MAX_PDF_ATTEMPTS; attempt += 1) {
      expect(await digestOne(pdf, shared)).toEqual({ status: "deferred", reason: "changed" });
    }
    expect(api.skipped).toEqual([]);
    expect(await digestOne(pdf, shared)).toEqual({ status: "skipped", reason: "no-text" });
    expect(complete).not.toHaveBeenCalled();
  });

  it("asks before every scan whether scans are still wanted", async () => {
    const { api } = pdfApi();
    let wanted = false;
    const readScannedPdfText = vi.fn(async () => LONG);
    const shared = {
      ...deps(api, async () => GOOD_ANSWER),
      readPdfText: async () => "",
      readScannedPdfText,
      scansWanted: () => wanted,
    };
    // Switched off (perhaps a moment ago, mid-pass): set aside, not read.
    expect(await digestOne(pdf, shared)).toEqual({ status: "skipped", reason: "no-text" });
    expect(readScannedPdfText).not.toHaveBeenCalled();
    wanted = true;
    expect((await digestOne(pdf, shared)).status).toBe("saved");
    expect(readScannedPdfText).toHaveBeenCalledTimes(1);
  });

  it("does not count a scan the user stopped half-way as one that could not be read", async () => {
    const { api } = pdfApi();
    const complete = vi.fn(async () => GOOD_ANSWER);
    let stopped = false;
    const shared = {
      ...deps(api, complete),
      readPdfText: async () => "",
      readScannedPdfText: async (_path: string, isStopped: () => boolean): Promise<string> => {
        stopped = true;
        if (isStopped()) throw new Error("Reading the scan was stopped");
        return LONG;
      },
      stopped: () => stopped,
    };
    // However often it is stopped, it is never set aside for it.
    for (let attempt = 0; attempt < MAX_PDF_ATTEMPTS + 1; attempt += 1) {
      expect(await digestOne(pdf, shared)).toEqual({ status: "deferred", reason: "changed" });
    }
    expect(shared.unreadable.size).toBe(0);
    expect(api.skipped).toEqual([]);
    expect(complete).not.toHaveBeenCalled();
  });

  it("forgets a scan's earlier failures once it is read", async () => {
    const { api } = pdfApi();
    let fail = true;
    const shared = {
      ...deps(api, async () => GOOD_ANSWER),
      readPdfText: async () => "",
      readScannedPdfText: async () => {
        if (fail) throw new Error("not now");
        return LONG;
      },
    };
    expect((await digestOne(pdf, shared)).status).toBe("deferred");
    fail = false;
    expect((await digestOne(pdf, shared)).status).toBe("saved");
    expect(shared.unreadable.size).toBe(0);
  });

  it("tries a PDF that will not open once more, then sets it aside", async () => {
    const { api } = pdfApi();
    const complete = vi.fn(async () => GOOD_ANSWER);
    const readPdfText = vi.fn(async (): Promise<string> => {
      throw new Error("Invalid PDF structure");
    });
    const shared = { ...deps(api, complete), readPdfText };

    for (let attempt = 1; attempt < MAX_PDF_ATTEMPTS; attempt += 1) {
      expect(await digestOne(pdf, shared)).toEqual({ status: "deferred", reason: "changed" });
    }
    expect(api.skipped).toEqual([]);
    expect(await digestOne(pdf, shared)).toEqual({ status: "skipped", reason: "unreadable-document" });
    expect(api.skipped).toEqual([{ id: pdf.id, reason: "unreadable-document" }]);
    expect(complete).not.toHaveBeenCalled();
  });

  it("forgets earlier failures once the PDF opens", async () => {
    const { api } = pdfApi();
    let fail = true;
    const shared = {
      ...deps(api, async () => GOOD_ANSWER),
      readPdfText: async () => {
        if (fail) throw new Error("not ready");
        return LONG;
      },
    };
    expect((await digestOne(pdf, shared)).status).toBe("deferred");
    fail = false;
    expect((await digestOne(pdf, shared)).status).toBe("saved");
    expect(shared.unreadable.size).toBe(0);
  });

  it("names the audience both times it asks about a PDF, and stops if it is locked in between", async () => {
    const audiences: unknown[] = [];
    const { api } = pdfApi({
      knowledgeSourceText: async (path, audience, text) => {
        audiences.push(audience);
        if (text !== undefined) throw new Error("knowledge:locked");
        return { id: pdf.id, path, title: "paper", url: null, kind: "pdf", text: "", truncated: false, needsText: true };
      },
    });
    const complete = vi.fn(async () => GOOD_ANSWER);

    const outcome = await digestOne(pdf, { ...deps(api, complete), readPdfText: async () => LONG });

    expect(outcome).toEqual({ status: "deferred", reason: "locked" });
    expect(audiences).toEqual([AUDIENCE, AUDIENCE]);
    expect(complete).not.toHaveBeenCalled();
    expect(api.skipped).toEqual([]);
  });

  it("waits when there is no way to read PDFs, and when the file changes between the two questions", async () => {
    const { api } = pdfApi();
    expect(await digestOne(pdf, deps(api, async () => GOOD_ANSWER))).toEqual({ status: "deferred", reason: "changed" });

    let calls = 0;
    const replaced = pdfApi({
      knowledgeSourceText: async (path, _audience, text) => {
        calls += 1;
        return {
          id: calls === 1 ? pdf.id : "another-file", path, title: "paper", url: null, kind: "pdf",
          text: text ?? "", truncated: false, needsText: text === undefined,
        };
      },
    });
    const outcome = await digestOne(pdf, { ...deps(replaced.api, async () => GOOD_ANSWER), readPdfText: async () => LONG });
    expect(outcome).toEqual({ status: "deferred", reason: "changed" });
    expect(replaced.api.saved).toEqual([]);
  });
});

describe("runDigestQueue", () => {
  /** A queue over `names`; a source leaves it once saved or skipped. */
  function queue(names: string[], complete: (prompt: string) => Promise<string>, options: Partial<QueueDeps> = {}) {
    const pending = names.map(candidate);
    let calls = 0;
    const api = fakeApi({
      knowledgeSaveDigest: async (_path, id, digest) => {
        pending.splice(pending.findIndex((c) => c.id === id), 1);
        return { id, kept: digest.claims.length, dropped: 0 };
      },
      knowledgeMarkSkipped: async (_path, id) => {
        pending.splice(pending.findIndex((c) => c.id === id), 1);
      },
    });
    const queueDeps: QueueDeps = {
      ...deps(api, complete),
      failures: new Map(),
      candidates: async (limit) => pending.slice(0, limit),
      callsLeft: () => 100 - calls,
      shouldContinue: () => true,
      onModelCall: () => {
        calls += 1;
      },
      ...options,
    };
    return { queueDeps, pending, calls: () => calls };
  }

  it("digests everything, one at a time, and reports done", async () => {
    let running = 0;
    let overlapped = false;
    const { queueDeps, pending } = queue(["a", "b", "c"], async () => {
      running += 1;
      if (running > 1) overlapped = true;
      await Promise.resolve();
      running -= 1;
      return GOOD_ANSWER;
    });
    expect(await runDigestQueue(queueDeps)).toEqual({ end: "done", saved: 3, skipped: 0 });
    expect(pending).toEqual([]);
    expect(overlapped).toBe(false);
  });

  it("stops at the day's allowance and leaves the rest", async () => {
    let calls = 0;
    const { queueDeps, pending } = queue(["a", "b", "c"], async () => GOOD_ANSWER, {
      callsLeft: () => 2 - calls,
      onModelCall: () => {
        calls += 1;
      },
    });
    expect(await runDigestQueue(queueDeps)).toEqual({ end: "limit", saved: 2, skipped: 0 });
    expect(pending.map((c) => c.id)).toEqual(["id-c"]);
  });

  it("stops when told to, before starting the next document", async () => {
    let go = true;
    const { queueDeps } = queue(["a", "b"], async () => GOOD_ANSWER, {
      shouldContinue: () => go,
      onOutcome: () => {
        go = false;
      },
    });
    expect(await runDigestQueue(queueDeps)).toEqual({ end: "stopped", saved: 1, skipped: 0 });
  });

  it("tells a scan being read that the user has stopped", async () => {
    const scan: KnowledgeCandidate = {
      path: "/lib/Inbox/scan.pdf", title: "scan", kind: "pdf", id: "id-scan", size: 10, modifiedMs: 1,
    };
    let go = true;
    const seen: boolean[] = [];
    const api = fakeApi({
      knowledgeSourceText: async (path) => ({
        id: scan.id, path, title: "scan", url: null, kind: "pdf", text: "", truncated: false, needsText: true,
      }),
    });
    const result = await runDigestQueue({
      ...deps(api, async () => GOOD_ANSWER),
      failures: new Map(),
      candidates: async () => [scan],
      callsLeft: () => 10,
      shouldContinue: () => go,
      readPdfText: async () => "",
      readScannedPdfText: async (_path, stopped) => {
        seen.push(stopped());
        go = false;
        seen.push(stopped());
        throw new Error("Reading the scan was stopped");
      },
    });
    expect(seen).toEqual([false, true]);
    // Left waiting: neither saved nor set aside.
    expect(result).toMatchObject({ saved: 0, skipped: 0 });
    expect(api.skipped).toEqual([]);
  });

  it("gives up for now after two failures in a row", async () => {
    const complete = vi.fn(async () => {
      throw new Error("no credit");
    });
    const { queueDeps } = queue(["a", "b", "c"], complete);
    expect(await runDigestQueue(queueDeps)).toEqual({ end: "failing", saved: 0, skipped: 0, error: "no credit" });
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it("does not count failures that have a success between them", async () => {
    const answers: Array<string | Error> = [new Error("blip"), GOOD_ANSWER, new Error("blip"), GOOD_ANSWER];
    const { queueDeps } = queue(["a", "b", "c", "d"], async () => {
      const next = answers.shift();
      if (next instanceof Error) throw next;
      return next ?? GOOD_ANSWER;
    });
    // a and c fail once each and are set aside for this pass; b and d are saved.
    expect(await runDigestQueue(queueDeps)).toEqual({ end: "done", saved: 2, skipped: 0 });
  });

  it("does not offer a deferred source again in the same pass", async () => {
    const started: string[] = [];
    const { queueDeps } = queue(["a"], async () => GOOD_ANSWER, {
      onStart: (c) => started.push(c.id),
    });
    queueDeps.api = {
      ...queueDeps.api,
      knowledgeSourceText: async () => {
        throw new Error("knowledge:not-downloaded");
      },
    };
    expect(await runDigestQueue(queueDeps)).toEqual({ end: "done", saved: 0, skipped: 0 });
    expect(started).toEqual(["id-a"]);
  });

  it("passes over a locked document without blaming it or the connection, and reads the rest", async () => {
    const { queueDeps, pending } = queue(["a", "secret", "b", "c"], async () => GOOD_ANSWER);
    const read = queueDeps.api.knowledgeSourceText;
    queueDeps.api = {
      ...queueDeps.api,
      knowledgeSourceText: async (path, audience, text) => {
        if (path.includes("secret")) throw new Error("knowledge:locked");
        return read(path, audience, text);
      },
    };

    expect(await runDigestQueue(queueDeps)).toEqual({ end: "done", saved: 3, skipped: 0 });
    expect(pending.map((c) => c.id)).toEqual(["id-secret"]);
    expect(queueDeps.failures.size).toBe(0);
  });

  describe("documents that keep failing", () => {
    /** A queue where the documents in `poison` always fail and the rest are
     *  read fine. `failures` is shared by every pass, as the store's is. */
    function poisoned(names: string[], poison: string[], failures = new Map<string, SourceFailure>()) {
      const started: string[] = [];
      let current = "";
      const made = queue(
        names,
        async () => {
          if (poison.includes(current)) throw new Error("too long for this model");
          return GOOD_ANSWER;
        },
        {
          failures,
          onStart: (c) => {
            current = c.id;
            started.push(c.id);
          },
        },
      );
      return { ...made, started, failures };
    }

    it("reads what is behind them on the next pass instead of stopping at the head again", async () => {
      const { queueDeps, started, pending } = poisoned(["bad1", "bad2", "c", "d"], ["id-bad1", "id-bad2"]);

      // First pass: nothing to tell these from an outage, so it stops.
      expect((await runDigestQueue(queueDeps)).end).toBe("failing");
      expect(started).toEqual(["id-bad1", "id-bad2"]);

      // Second pass: the two go to the back, and the rest is read.
      started.length = 0;
      const second = await runDigestQueue(queueDeps);
      expect(started).toEqual(["id-c", "id-d", "id-bad1", "id-bad2"]);
      expect(second).toMatchObject({ end: "failing", saved: 2 });
      expect(pending.map((c) => c.id)).toEqual(["id-bad1", "id-bad2"]);
    });

    it("stops asking for them once the connection is known to work", async () => {
      const { queueDeps, calls } = poisoned(["bad1", "bad2", "c"], ["id-bad1", "id-bad2"]);
      const ends: string[] = [];
      for (let pass = 0; pass < 6; pass += 1) ends.push((await runDigestQueue(queueDeps)).end);

      // Each failing document: once before anything was known, then
      // MAX_SOURCE_FAILURES times with the connection proven. Plus the good one.
      expect(calls()).toBe(2 * (1 + MAX_SOURCE_FAILURES) + 1);
      expect(ends.slice(-2)).toEqual(["done", "done"]);
    });

    it("gives up on none of them while nothing is being answered", async () => {
      const { queueDeps, failures, started } = poisoned(["a", "b", "c"], ["id-a", "id-b", "id-c"]);
      for (let pass = 0; pass < 8; pass += 1) expect((await runDigestQueue(queueDeps)).end).toBe("failing");

      // An outage: every pass still tries, and no document is blamed.
      expect([...failures.values()].every((f) => f.blamed === 0)).toBe(true);
      expect(new Set(started)).toEqual(new Set(["id-a", "id-b", "id-c"]));
    });

    it("clears a document's failures when it is read after all", async () => {
      const failures = new Map<string, SourceFailure>([["id-a", { suspect: true, blamed: 1 }]]);
      const { queueDeps } = poisoned(["a"], [], failures);
      expect(await runDigestQueue(queueDeps)).toEqual({ end: "done", saved: 1, skipped: 0 });
      expect(failures.has("id-a")).toBe(false);
    });

    it("blames a document that fails right after another was read", async () => {
      const { queueDeps, failures } = poisoned(["c", "bad"], ["id-bad"]);
      expect(await runDigestQueue(queueDeps)).toEqual({ end: "done", saved: 1, skipped: 0 });
      expect(failures.get("id-bad")).toEqual({ suspect: true, blamed: 1 });
    });
  });
});
