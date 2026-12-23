import { describe, expect, it, vi } from "vitest";
import {
  digestOne,
  MAX_PDF_ATTEMPTS,
  MAX_READER_FAILURES,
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
import { PdfTextError } from "../pdf-text";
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

/** The reply the prompt asks for when a document has no content. */
const EMPTY_ANSWER = '{"summary":"","topics":[],"claims":[]}';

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
    const outcome = await digestOne(candidate("wall"), deps(api, async () => EMPTY_ANSWER));
    expect(outcome).toEqual({ status: "skipped", reason: "no-content" });
    expect(api.saved).toEqual([]);
  });

  it("does not record a document as having no content on an answer that is not a digest", async () => {
    for (const answer of [
      "{}",
      '{"error":"context length exceeded"}',
      `{"result":${GOOD_ANSWER}}`,
      '{"Summary":"s","Topics":[],"Claims":[]}',
      '{"refusal":"I cannot help with that."}',
      '{"summary":["a"],"topics":"x","claims":{}}',
    ]) {
      const api = fakeApi();
      const shared = deps(api, async () => answer);
      // An answer that could not be read: asked for once more, and nothing
      // is written down about the document meanwhile.
      expect(await digestOne(candidate("a"), shared), answer).toEqual({
        status: "failed",
        error: "The model's answer could not be read.",
      });
      expect(api.skipped, answer).toEqual([]);
      expect(api.saved, answer).toEqual([]);
    }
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
    expect(await digestOne(c, deps(api, async () => EMPTY_ANSWER))).toEqual({ status: "deferred", reason: "changed" });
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
    expect(await digestOne(short, deps(skip, async () => EMPTY_ANSWER))).toEqual({ status: "deferred", reason: "not-downloaded" });
  });

  it("lets any other failure to mark a skip surface as the store failing", async () => {
    const c = candidate("short");
    const api = fakeApi({
      knowledgeSourceText: async () => sourceFor(c, "too short"),
      knowledgeMarkSkipped: async () => {
        throw new Error("records folder is read-only");
      },
    });
    await expect(digestOne(c, deps(api, async () => EMPTY_ANSWER))).rejects.toThrow("read-only");
  });

  it("gives a call back when it failed without an answer, and keeps one that was answered", async () => {
    const counted = { made: 0, givenBack: 0 };
    const count = {
      onModelCall: () => {
        counted.made += 1;
      },
      onModelCallFailed: () => {
        counted.givenBack += 1;
      },
    };
    const refused = deps(fakeApi(), async () => {
      throw new Error("ECONNREFUSED");
    });
    expect((await digestOne(candidate("a"), { ...refused, ...count })).status).toBe("failed");
    expect(counted).toEqual({ made: 1, givenBack: 1 });

    // Answered, though with nothing usable: the call was spent.
    expect((await digestOne(candidate("a"), { ...deps(fakeApi(), async () => "Sorry."), ...count })).status).toBe("failed");
    expect(counted).toEqual({ made: 2, givenBack: 1 });

    expect((await digestOne(candidate("a"), { ...deps(fakeApi(), async () => GOOD_ANSWER), ...count })).status).toBe("saved");
    expect(counted).toEqual({ made: 3, givenBack: 1 });
  });

  describe("a document taken out of the reading after it was listed", () => {
    it("is not sent, and costs nothing", async () => {
      const api = fakeApi();
      const complete = vi.fn(async () => GOOD_ANSWER);
      const onModelCall = vi.fn();
      const outcome = await digestOne(candidate("a"), { ...deps(api, complete), onModelCall, wanted: () => false });
      expect(outcome).toEqual({ status: "deferred", reason: "left-out" });
      expect(complete).not.toHaveBeenCalled();
      expect(onModelCall).not.toHaveBeenCalled();
      expect(api.saved).toEqual([]);
      expect(api.skipped).toEqual([]);
    });

    it("has its answer dropped when it was taken out while the model was answering", async () => {
      for (const answer of [GOOD_ANSWER, EMPTY_ANSWER, "nonsense"]) {
        const api = fakeApi();
        let wanted = true;
        const shared = {
          ...deps(api, async () => {
            // The folder is left out, and forgotten, while the call is out.
            wanted = false;
            return answer;
          }),
          wanted: () => wanted,
        };
        expect(await digestOne(candidate("a"), shared), answer).toEqual({ status: "deferred", reason: "left-out" });
        // Neither a digest nor a note that it was set aside: either would
        // bring back a record for what was just forgotten.
        expect(api.saved, answer).toEqual([]);
        expect(api.skipped, answer).toEqual([]);
        expect(shared.unreadable.size, answer).toBe(0);
      }
    });

    it("is not written down as set aside either", async () => {
      const c = candidate("short");
      const api = fakeApi({ knowledgeSourceText: async () => sourceFor(c, "too short") });
      const outcome = await digestOne(c, { ...deps(api, async () => GOOD_ANSWER), wanted: () => false });
      expect(outcome).toEqual({ status: "deferred", reason: "left-out" });
      expect(api.skipped).toEqual([]);
    });
  });

  it("sends nothing once the pass has been stopped, however far the document had come", async () => {
    const api = fakeApi();
    const complete = vi.fn(async () => GOOD_ANSWER);
    const onModelCall = vi.fn();
    const outcome = await digestOne(candidate("a"), { ...deps(api, complete), onModelCall, stopped: () => true });
    expect(outcome.status).toBe("deferred");
    expect(complete).not.toHaveBeenCalled();
    expect(onModelCall).not.toHaveBeenCalled();
    expect(api.skipped).toEqual([]);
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
        throw new PdfTextError("timeout", "The PDF took longer than 240000 ms to read");
      },
    };
    for (let attempt = 1; attempt < MAX_PDF_ATTEMPTS; attempt += 1) {
      expect(await digestOne(pdf, shared)).toEqual({ status: "deferred", reason: "changed" });
    }
    expect(api.skipped).toEqual([]);
    expect(await digestOne(pdf, shared)).toEqual({ status: "skipped", reason: "no-text" });
    expect(complete).not.toHaveBeenCalled();
  });

  it("never sets a scan aside because text recognition itself failed", async () => {
    for (const failure of [
      new PdfTextError("unreadable", "No page of the scan could be read: ocr_recognize_image failed"),
      new Error("Failed to fetch dynamically imported module"),
      "no such command",
    ]) {
      const { api } = pdfApi();
      const shared = {
        ...deps(api, async () => GOOD_ANSWER),
        readPdfText: async () => "",
        readScannedPdfText: async (): Promise<string> => {
          throw failure;
        },
      };
      for (let attempt = 0; attempt < MAX_PDF_ATTEMPTS + 2; attempt += 1) {
        expect(await digestOne(pdf, shared)).toEqual({ status: "deferred", reason: "reader" });
      }
      expect(api.skipped).toEqual([]);
      expect(shared.unreadable.size).toBe(0);
    }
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
        if (fail) throw new PdfTextError("timeout", "The PDF took longer than 240000 ms to read");
        return LONG;
      },
    };
    expect((await digestOne(pdf, shared)).status).toBe("deferred");
    expect(shared.unreadable.size).toBe(1);
    fail = false;
    expect((await digestOne(pdf, shared)).status).toBe("saved");
    expect(shared.unreadable.size).toBe(0);
  });

  it("tries a PDF that will not open once more, then sets it aside", async () => {
    // What is wrong with the document itself: damaged, protected, too slow.
    for (const reason of ["damaged", "encrypted", "timeout"] as const) {
      const { api } = pdfApi();
      const complete = vi.fn(async () => GOOD_ANSWER);
      const readPdfText = vi.fn(async (): Promise<string> => {
        throw new PdfTextError(reason, "The PDF could not be opened");
      });
      const shared = { ...deps(api, complete), readPdfText };

      for (let attempt = 1; attempt < MAX_PDF_ATTEMPTS; attempt += 1) {
        expect(await digestOne(pdf, shared)).toEqual({ status: "deferred", reason: "changed" });
      }
      expect(api.skipped).toEqual([]);
      expect(await digestOne(pdf, shared)).toEqual({ status: "skipped", reason: "unreadable-document" });
      expect(api.skipped).toEqual([{ id: pdf.id, reason: "unreadable-document" }]);
      expect(complete).not.toHaveBeenCalled();
    }
  });

  it("never sets a PDF aside because the reader failed, or the file could not be read", async () => {
    for (const failure of [
      // `read_binary_file` refused, or pdf.js threw something of its own.
      new PdfTextError("unreadable", "The PDF could not be read: Permission denied (os error 13)"),
      // The PDF engine, or its worker, did not load.
      new TypeError("Failed to fetch dynamically imported module"),
      "Setting up fake worker failed",
    ]) {
      const { api } = pdfApi();
      const complete = vi.fn(async () => GOOD_ANSWER);
      const shared = {
        ...deps(api, complete),
        readPdfText: async (): Promise<string> => {
          throw failure;
        },
      };
      // However many passes it fails in.
      for (let attempt = 0; attempt < MAX_PDF_ATTEMPTS + 2; attempt += 1) {
        expect(await digestOne(pdf, shared)).toEqual({ status: "deferred", reason: "reader" });
      }
      expect(api.skipped).toEqual([]);
      expect(shared.unreadable.size).toBe(0);
      expect(complete).not.toHaveBeenCalled();
    }
  });

  it("forgets earlier failures once the PDF opens", async () => {
    const { api } = pdfApi();
    let fail = true;
    const shared = {
      ...deps(api, async () => GOOD_ANSWER),
      readPdfText: async () => {
        if (fail) throw new PdfTextError("timeout", "The PDF took longer than 60000 ms to read");
        return LONG;
      },
    };
    expect((await digestOne(pdf, shared)).status).toBe("deferred");
    expect(shared.unreadable.size).toBe(1);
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

  it("does not take a model that answers {} to everything for a connection that works", async () => {
    const complete = vi.fn(async () => "{}");
    const { queueDeps, pending } = queue(["a", "b", "c", "d"], complete);
    // Two unusable answers in a row end the pass, as two errors would.
    expect(await runDigestQueue(queueDeps)).toMatchObject({ end: "failing", saved: 0, skipped: 0 });
    expect(complete).toHaveBeenCalledTimes(2);
    // Nothing was written down as having no content, and nobody is blamed.
    expect(pending).toHaveLength(4);
    expect([...queueDeps.failures.values()].every((f) => f.blamed === 0)).toBe(true);
  });

  describe("what is read is narrowed while a pass is running", () => {
    /** Documents in two folders; `leftOut` is what the user has taken out. */
    function narrowing(complete: (prompt: string, started: string[]) => Promise<string>) {
      const leftOut = new Set<string>();
      const started: string[] = [];
      const listings: number[] = [];
      const made = queue(["a", "p1", "p2", "b"], (prompt) => complete(prompt, started), {
        stillWanted: (c) => !leftOut.has(c.id),
        onStart: (c) => started.push(c.id),
      });
      const list = made.queueDeps.candidates;
      // The backend lists what the settings offer at that moment.
      made.queueDeps.candidates = async (limit, options) => {
        listings.push(limit);
        return (await list(limit, options)).filter((c) => !leftOut.has(c.id));
      };
      return { ...made, leftOut, started, listings };
    }

    it("sends no further document that is no longer offered, and reads the rest", async () => {
      const { queueDeps, leftOut, started, pending, calls } = narrowing(async (_prompt, begun) => {
        // While "a" is with the model, the folder holding p1 and p2 is left out.
        if (begun.length === 1) {
          leftOut.add("id-p1");
          leftOut.add("id-p2");
        }
        return GOOD_ANSWER;
      });

      expect(await runDigestQueue(queueDeps)).toEqual({ end: "done", saved: 2, skipped: 0 });
      // p1 and p2 were listed with the rest, and never started.
      expect(started).toEqual(["id-a", "id-b"]);
      expect(pending.map((c) => c.id)).toEqual(["id-p1", "id-p2"]);
      // Only what was sent was counted.
      expect(calls()).toBe(2);
      expect(queueDeps.failures.size).toBe(0);
    });

    it("does not save the answer for the document that was with the model", async () => {
      const { queueDeps, leftOut, started, pending, calls } = narrowing(async (_prompt, begun) => {
        // p1 is with the model when its folder is left out (and forgotten).
        if (begun[begun.length - 1] === "id-p1") {
          leftOut.add("id-p1");
          leftOut.add("id-p2");
        }
        return GOOD_ANSWER;
      });
      const api = queueDeps.api as FakeApi;
      const saved: string[] = [];
      const save = api.knowledgeSaveDigest;
      queueDeps.api = {
        ...api,
        knowledgeSaveDigest: async (path, id, digest, text, recognized) => {
          saved.push(id);
          return save(path, id, digest, text, recognized);
        },
      };

      expect(await runDigestQueue(queueDeps)).toEqual({ end: "done", saved: 2, skipped: 0 });
      expect(started).toEqual(["id-a", "id-p1", "id-b"]);
      expect(saved).toEqual(["id-a", "id-b"]);
      expect(pending.map((c) => c.id)).toEqual(["id-p1", "id-p2"]);
      // The call for p1 was made and answered: it stays counted.
      expect(calls()).toBe(3);
    });

    it("keeps the count of failures in a row across the batch it abandons", async () => {
      const { queueDeps, leftOut, started } = narrowing(async (_prompt, begun) => {
        if (begun.length === 1) leftOut.add("id-p1");
        throw new Error("no credit");
      });
      // a fails, p1 is passed over, p2 fails: two in a row, as without p1.
      expect(await runDigestQueue(queueDeps)).toMatchObject({ end: "failing", saved: 0 });
      expect(started).toEqual(["id-a", "id-p2"]);
    });

    it("does not go round on a document that is listed again and again but not wanted", async () => {
      const started: string[] = [];
      const { queueDeps, pending } = queue(["odd", "a"], async () => GOOD_ANSWER, {
        // The listing and the question disagree about "odd", for good.
        stillWanted: (c) => c.id !== "id-odd",
        onStart: (c) => started.push(c.id),
      });
      expect(await runDigestQueue(queueDeps)).toEqual({ end: "done", saved: 1, skipped: 0 });
      expect(started).toEqual(["id-a"]);
      expect(pending.map((c) => c.id)).toEqual(["id-odd"]);
    });

    it("says done, not limit, when what is left is no longer offered", async () => {
      let calls = 0;
      const leftOut = new Set<string>();
      const { queueDeps } = queue(["a", "p1"], async () => {
        leftOut.add("id-p1");
        return GOOD_ANSWER;
      }, {
        callsLeft: () => 1 - calls,
        onModelCall: () => {
          calls += 1;
        },
        stillWanted: (c) => !leftOut.has(c.id),
      });
      const list = queueDeps.candidates;
      queueDeps.candidates = async (limit) => (await list(limit)).filter((c) => !leftOut.has(c.id));
      expect(await runDigestQueue(queueDeps)).toEqual({ end: "done", saved: 1, skipped: 0 });
    });
  });

  describe("a PDF reader that is not working", () => {
    function pdfCandidate(name: string): KnowledgeCandidate {
      return { path: `/lib/Inbox/${name}.pdf`, title: name, kind: "pdf", id: `id-${name}`, size: 10, modifiedMs: 1 };
    }

    /** A queue of PDFs and pages; `readPdfText` is what the reader does. */
    function withPdfs(names: string[], readPdfText: (path: string) => Promise<string>) {
      const pending = names.map((name) => (name.startsWith("pdf") ? pdfCandidate(name) : candidate(name)));
      const started: string[] = [];
      const listedWithoutPdfs: boolean[] = [];
      const api = fakeApi({
        knowledgeSourceText: async (path, _audience, text) => {
          const found = pending.find((c) => c.path === path) ?? candidate("gone");
          if (found.kind !== "pdf") return sourceFor(found);
          return {
            id: found.id, path, title: found.title, url: null, kind: "pdf",
            text: text ?? "", truncated: false, needsText: text === undefined,
          };
        },
        knowledgeSaveDigest: async (_path, id, digest) => {
          pending.splice(pending.findIndex((c) => c.id === id), 1);
          return { id, kept: digest.claims.length, dropped: 0 };
        },
        knowledgeMarkSkipped: async (_path, id, reason) => {
          api.skipped.push({ id, reason });
          pending.splice(pending.findIndex((c) => c.id === id), 1);
        },
      });
      const queueDeps: QueueDeps = {
        ...deps(api, async () => GOOD_ANSWER),
        failures: new Map(),
        candidates: async (limit, options) => {
          listedWithoutPdfs.push(options?.withoutPdfs === true);
          return pending.filter((c) => !(options?.withoutPdfs && c.kind === "pdf")).slice(0, limit);
        },
        callsLeft: () => 100,
        shouldContinue: () => true,
        onStart: (c) => started.push(c.id),
        readPdfText,
      };
      return { queueDeps, pending, started, api, listedWithoutPdfs };
    }

    it("stops trying PDFs for the pass, marks none of them, and reads everything else", async () => {
      const readPdfText = vi.fn(async (): Promise<string> => {
        throw new TypeError("Failed to fetch dynamically imported module");
      });
      const { queueDeps, pending, started, api, listedWithoutPdfs } = withPdfs(
        ["pdf1", "pdf2", "pdf3", "a", "pdf4", "b"],
        readPdfText,
      );

      expect(await runDigestQueue(queueDeps)).toEqual({ end: "done", saved: 2, skipped: 0 });

      // Two PDFs were enough to know; the other two were not even opened.
      expect(readPdfText).toHaveBeenCalledTimes(MAX_READER_FAILURES);
      expect(started).toEqual(["id-pdf1", "id-pdf2", "id-a", "id-b"]);
      expect(api.skipped).toEqual([]);
      expect(pending.map((c) => c.id)).toEqual(["id-pdf1", "id-pdf2", "id-pdf3", "id-pdf4"]);
      // From then on the pass lists without PDFs.
      expect(listedWithoutPdfs[0]).toBe(false);
      expect(listedWithoutPdfs[listedWithoutPdfs.length - 1]).toBe(true);
      // Not the connection's fault, and not the documents'.
      expect([...queueDeps.failures.values()].every((f) => f.blamed === 0)).toBe(true);
    });

    it("marks no PDF however many passes the reader stays broken for", async () => {
      const { queueDeps, pending, api } = withPdfs(["pdf1", "pdf2", "pdf3"], async () => {
        throw new Error("The PDF engine did not load");
      });
      for (let pass = 0; pass < 5; pass += 1) expect((await runDigestQueue(queueDeps)).end).toBe("done");
      expect(api.skipped).toEqual([]);
      expect(pending).toHaveLength(3);
      expect(queueDeps.unreadable.size).toBe(0);
    });

    it("lets the PDFs behind two that cannot be read have their turn on the next pass", async () => {
      const cannot = new Set(["/lib/Inbox/pdf1.pdf", "/lib/Inbox/pdf2.pdf"]);
      const { queueDeps, pending, started } = withPdfs(["pdf1", "pdf2", "pdf3", "pdf4"], async (path) => {
        if (cannot.has(path)) throw new PdfTextError("unreadable", "The PDF could not be read: Permission denied");
        return LONG;
      });

      await runDigestQueue(queueDeps);
      expect(started).toEqual(["id-pdf1", "id-pdf2"]);

      // The two go to the back; the readable ones are read first.
      started.length = 0;
      expect(await runDigestQueue(queueDeps)).toMatchObject({ saved: 2 });
      expect(started.slice(0, 2)).toEqual(["id-pdf3", "id-pdf4"]);
      expect(pending.map((c) => c.id)).toEqual(["id-pdf1", "id-pdf2"]);
    });

    it("does not give up on PDFs for one file that could not be read", async () => {
      const { queueDeps, pending } = withPdfs(["pdf1", "pdf2", "pdf3"], async (path) => {
        if (path.endsWith("pdf1.pdf")) throw new PdfTextError("unreadable", "The PDF could not be read: Permission denied");
        return LONG;
      });
      expect(await runDigestQueue(queueDeps)).toEqual({ end: "done", saved: 2, skipped: 0 });
      expect(pending.map((c) => c.id)).toEqual(["id-pdf1"]);
    });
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
