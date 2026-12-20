import { describe, expect, it } from "vitest";
import {
  buildKnowledge,
  confinedPath,
  parseAlias,
  parseRecord,
  topicKey,
  type PhoneAlias,
  type PhoneSource,
} from "../phone-knowledge";

const ID = "a".repeat(64);

function record(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    version: 1,
    id: ID,
    path: "Inbox/sun.html",
    title: "The sun",
    url: "https://example.com/sun",
    kind: "html",
    digestedAt: "2026-12-01T10:00:00Z",
    model: "local",
    summary: "About the sun.",
    topics: [{ name: "Solar power", kind: "concept" }],
    claims: [{ text: "Panels got cheaper.", quote: "Prices fell by half.", start: 12, topics: ["Solar power"] }],
    dropped: 0,
    ...over,
  });
}

function source(id: string, over: Partial<PhoneSource> = {}): PhoneSource {
  return {
    id: id.repeat(64).slice(0, 64),
    relPath: `Inbox/${id}.html`,
    title: `Document ${id}`,
    url: null,
    kind: "html",
    digestedAt: "2026-12-01T10:00:00Z",
    summary: "",
    topics: [],
    claims: [],
    ...over,
  };
}

describe("a record file, as the phone reads it", () => {
  it("is taken as the Mac wrote it", () => {
    const parsed = parseRecord(record(), ID);
    expect(parsed).toEqual({
      ok: true,
      source: {
        id: ID,
        relPath: "Inbox/sun.html",
        title: "The sun",
        url: "https://example.com/sun",
        kind: "html",
        digestedAt: "2026-12-01T10:00:00Z",
        summary: "About the sun.",
        topics: [{ name: "Solar power", kind: "concept" }],
        claims: [{ text: "Panels got cheaper.", quote: "Prices fell by half.", topics: ["Solar power"] }],
      },
    });
  });

  it("is left out when it is not a record, or is about another document", () => {
    expect(parseRecord("{ not json", ID)).toEqual({ ok: false, problem: "malformed" });
    expect(parseRecord("[]", ID)).toEqual({ ok: false, problem: "malformed" });
    expect(parseRecord(JSON.stringify({ id: ID, path: "a.md" }), ID)).toEqual({ ok: false, problem: "malformed" });
    expect(parseRecord(record(), "b".repeat(64))).toEqual({ ok: false, problem: "malformed" });
    expect(parseRecord(record({ topics: ["Solar power"] }), ID)).toEqual({ ok: false, problem: "malformed" });
  });

  it("is left alone when a newer version of the app wrote it, whatever its shape", () => {
    expect(parseRecord(JSON.stringify({ version: 2, id: ID, sources: { shape: "changed" } }), ID)).toEqual({
      ok: false,
      problem: "newer",
    });
  });

  it("is nothing to show when it only says a document was set aside", () => {
    expect(parseRecord(record({ skipped: "no text", topics: [], claims: [] }), ID)).toEqual({ ok: true, source: null });
  });

  it("keeps the page a PDF's claim is on, and nothing that is not a page", () => {
    const parsed = parseRecord(
      record({
        kind: "pdf",
        claims: [
          { text: "On page seven.", quote: "q7", topics: ["Solar power"], page: 7 },
          { text: "No page.", quote: "q", topics: ["Solar power"] },
          { text: "Page zero.", quote: "q0", topics: ["Solar power"], page: 0 },
          { text: "Half a page.", quote: "qh", topics: ["Solar power"], page: 1.5 },
          { text: "A word.", quote: "qw", topics: ["Solar power"], page: "7" },
        ],
      }),
      ID,
    );
    if (!parsed.ok || !parsed.source) throw new Error("expected a source");
    expect(parsed.source.claims.map((claim) => claim.page)).toEqual([7, undefined, undefined, undefined, undefined]);
    const knowledge = buildKnowledge([parsed.source], []);
    expect(knowledge.page("Solar power")?.claims.map((claim) => claim.page)).toEqual([7, undefined, undefined, undefined, undefined]);
  });

  it("is held to the limits of a digest, because it came from another device", () => {
    const parsed = parseRecord(
      record({
        title: `  ${"t".repeat(400)}  `,
        topics: [
          { name: "  Solar   power ", kind: "CONCEPT" },
          { name: "solar power", kind: "place" },
          { name: "x".repeat(81), kind: "concept" },
          { name: "Mystery", kind: "starship" },
          ...Array.from({ length: 20 }, (_, i) => ({ name: `Topic ${i}`, kind: "other" })),
        ],
        claims: [
          { text: "", quote: "q" },
          { text: "kept", quote: "q", topics: ["A", "a", "B", "C", "D", "E", "F", "G"] },
          { text: "c".repeat(401), quote: "q" },
          { text: "no quote", quote: "" },
          { text: "long quote", quote: "q".repeat(2401) },
          ...Array.from({ length: 60 }, (_, i) => ({ text: `claim ${i}`, quote: "q" })),
        ],
      }),
      ID,
    );
    if (!parsed.ok || !parsed.source) throw new Error("expected a source");
    expect(parsed.source.title).toHaveLength(300);
    expect(parsed.source.topics).toHaveLength(12);
    expect(parsed.source.topics.slice(0, 2)).toEqual([
      { name: "Solar power", kind: "concept" },
      { name: "Mystery", kind: "other" },
    ]);
    expect(parsed.source.claims).toHaveLength(40);
    expect(parsed.source.claims[0]).toEqual({ text: "kept", quote: "q", topics: ["A", "B", "C", "D", "E", "F"] });
  });

  it("follows a recorded path only inside the library", () => {
    expect(confinedPath("Inbox/a.html")).toBe("Inbox/a.html");
    expect(confinedPath("./Inbox/a.html")).toBe("Inbox/a.html");
    expect(confinedPath("/Users/me/secret.md")).toBeNull();
    expect(confinedPath("\\\\server\\share")).toBeNull();
    expect(confinedPath("Inbox/../../etc/passwd")).toBeNull();
    expect(confinedPath("   ")).toBeNull();
    const outside = parseRecord(record({ path: "/Users/me/Projects/plan.md" }), ID);
    expect(outside.ok && outside.source?.relPath).toBeNull();
  });
});

describe("a merge file, as the phone reads it", () => {
  it("is a name and the topic it is part of", () => {
    expect(parseAlias(JSON.stringify({ version: 1, name: " The  Riksbank ", into: "Riksbanken", mergedAt: "x" }))).toEqual(
      { name: "The Riksbank", into: "Riksbanken" },
    );
  });

  it("is ignored when it is not one, or is newer than this build", () => {
    expect(parseAlias("nope")).toBeNull();
    expect(parseAlias(JSON.stringify({ version: 2, name: "A", into: "B" }))).toBeNull();
    expect(parseAlias(JSON.stringify({ version: 1, name: "", into: "B" }))).toBeNull();
    expect(parseAlias(JSON.stringify({ version: 1, name: "A", into: "x".repeat(81) }))).toBeNull();
  });
});

describe("the topics, built from the records", () => {
  const sun = source("a", {
    digestedAt: "2026-12-01T10:00:00Z",
    topics: [
      { name: "Solar power", kind: "concept" },
      { name: "Sverige", kind: "place" },
    ],
    claims: [
      { text: "Panels got cheaper.", quote: "Prices fell.", topics: ["solar  POWER"] },
      { text: "Winters are dark.", quote: "Little light.", topics: ["Sverige", "Winter"] },
    ],
  });
  const grid = source("b", {
    digestedAt: "2026-12-05T10:00:00Z",
    topics: [{ name: "solar power", kind: "other" }],
    claims: [{ text: "The grid needs storage.", quote: "Batteries.", topics: ["Solar power", "Battery storage"] }],
  });

  it("are one topic per name, whatever the case and spacing, most used first", () => {
    const knowledge = buildKnowledge([grid, sun], []);
    expect(knowledge.sources).toBe(2);
    expect(knowledge.claims).toBe(3);
    expect(knowledge.topics).toEqual([
      // The older document's spelling: records are taken oldest first.
      { name: "Solar power", kind: "concept", claimCount: 2, sourceCount: 2, lastSeen: "2026-12-05T10:00:00Z" },
      { name: "Battery storage", kind: "other", claimCount: 1, sourceCount: 1, lastSeen: "2026-12-05T10:00:00Z" },
      { name: "Sverige", kind: "place", claimCount: 1, sourceCount: 1, lastSeen: "2026-12-01T10:00:00Z" },
      { name: "Winter", kind: "other", claimCount: 1, sourceCount: 1, lastSeen: "2026-12-01T10:00:00Z" },
    ]);
  });

  it("do not depend on the order the files were read in", () => {
    expect(buildKnowledge([sun, grid], []).topics).toEqual(buildKnowledge([grid, sun], []).topics);
  });

  it("give a topic its first specific kind, whichever document said it", () => {
    const early = source("a", { digestedAt: "2026-11-01T00:00:00Z", claims: [{ text: "t", quote: "q", topics: ["Ada"] }] });
    const late = source("b", { digestedAt: "2026-11-02T00:00:00Z", topics: [{ name: "Ada", kind: "person" }] });
    expect(buildKnowledge([early, late], []).topics[0]).toMatchObject({ name: "Ada", kind: "person" });
  });

  it("show a topic's claims newest document first, its documents and what it shares them with", () => {
    const page = buildKnowledge([sun, grid], []).page("SOLAR power");
    expect(page?.name).toBe("Solar power");
    expect(page?.claims.map((claim) => [claim.text, claim.quote, claim.source.id[0]])).toEqual([
      ["The grid needs storage.", "Batteries.", "b"],
      ["Panels got cheaper.", "Prices fell.", "a"],
    ]);
    expect(page?.sources.map((s) => s.id[0])).toEqual(["b", "a"]);
    expect(page?.related).toEqual([
      { name: "Battery storage", kind: "other", shared: 1 },
      { name: "Sverige", kind: "place", shared: 1 },
      { name: "Winter", kind: "other", shared: 1 },
    ]);
    expect(page?.merged).toEqual([]);
  });

  it("have no page for a name nothing was filed under", () => {
    expect(buildKnowledge([sun], []).page("Wind power")).toBeNull();
  });

  describe("after the user said two names are one topic", () => {
    const a = source("a", { topics: [{ name: "The Riksbank", kind: "organization" }] });
    const b = source("b", {
      digestedAt: "2026-12-02T10:00:00Z",
      topics: [{ name: "Riksbanken", kind: "organization" }],
      claims: [{ text: "It set the rate.", quote: "2 percent.", topics: ["the riksbank"] }],
    });
    const merge: PhoneAlias = { name: "The Riksbank", into: "Riksbanken" };

    it("files both under the one that was kept, and remembers the other name", () => {
      const knowledge = buildKnowledge([a, b], [merge]);
      expect(knowledge.topics).toEqual([
        { name: "Riksbanken", kind: "organization", claimCount: 1, sourceCount: 2, lastSeen: "2026-12-02T10:00:00Z" },
      ]);
      // The merged name opens the topic it is part of.
      expect(knowledge.page("the riksbank")?.name).toBe("Riksbanken");
      expect(knowledge.page("Riksbanken")?.merged).toEqual(["The Riksbank"]);
    });

    it("follows a chain of merges to its end", () => {
      const knowledge = buildKnowledge(
        [a, b],
        [merge, { name: "Riksbanken", into: "Sveriges riksbank" }],
      );
      expect(knowledge.topics.map((t) => t.name)).toEqual(["Sveriges riksbank"]);
      expect(knowledge.page("Sveriges Riksbank")?.merged).toEqual(["Riksbanken", "The Riksbank"]);
    });

    it("resolves two merges that point at each other to the same name from either side", () => {
      const ring: PhoneAlias[] = [merge, { name: "Riksbanken", into: "The Riksbank" }];
      const knowledge = buildKnowledge([a, b], ring);
      expect(knowledge.topics).toHaveLength(1);
      // The one whose key sorts first.
      expect(topicKey(knowledge.topics[0].name)).toBe("riksbanken");
      expect(buildKnowledge([a, b], [...ring].reverse()).topics).toEqual(knowledge.topics);
    });

    it("shows a topic the way the user spelled it", () => {
      const knowledge = buildKnowledge([a, b], [merge, { name: "riksbanken", into: "RIKSBANKEN" }]);
      expect(knowledge.topics[0].name).toBe("RIKSBANKEN");
    });
  });
});
