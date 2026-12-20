import { describe, expect, it, vi } from "vitest";
import {
  addByMeaning,
  FIND_LIMIT,
  FIND_MIN_CHARS,
  FIND_WORD_SLOTS,
  findByWords,
  findQuery,
  type FindStatementsApi,
  type FoundStatement,
} from "../find-statements";
import type { ClaimHit, SourceRef } from "../types";

const SOURCE: SourceRef = {
  id: "s1", title: "Sleep notes", url: null, kind: "markdown",
  digestedAt: "2026-12-01T09:00:00Z", path: "/lib/Notes/sleep.md", stale: false, missing: false,
};

function hit(text: string, overrides: Partial<ClaimHit> = {}): ClaimHit {
  return { text, quote: `quote of ${text}`, start: text.length, topics: [], source: SOURCE, ...overrides };
}

function many(prefix: string, count: number): ClaimHit[] {
  return Array.from({ length: count }, (_, i) => hit(`${prefix} ${i}`, { start: i }));
}

function fakeApi(words: ClaimHit[], meaning: ClaimHit[]) {
  const knowledgeSearch = vi.fn<FindStatementsApi["knowledgeSearch"]>(async (_query, limit) => words.slice(0, limit));
  const knowledgeSearchMeaning = vi.fn<FindStatementsApi["knowledgeSearchMeaning"]>(async (_query, limit) =>
    meaning.slice(0, limit),
  );
  return { knowledgeSearch, knowledgeSearchMeaning };
}

describe("findQuery", () => {
  it("is the typed text, tidied, once it is long enough to mean something", () => {
    expect(findQuery("  does   caffeine\tkeep you awake ")).toBe("does caffeine keep you awake");
    expect(findQuery("te")).toBeNull();
    expect(findQuery("   ")).toBeNull();
    expect(findQuery("a  b")).toBe("a b");
    expect(findQuery("x".repeat(FIND_MIN_CHARS))).toBe("x".repeat(FIND_MIN_CHARS));
  });
});

describe("findByWords", () => {
  it("asks for claims with every word, for the screen and not for a model", async () => {
    const api = fakeApi([hit("Tea is warm.")], []);
    const found = await findByWords(api, "tea", false);
    expect(found).toEqual([{ hit: hit("Tea is warm."), byMeaning: false }]);
    // Every word, and no audience: nothing is held back from the user.
    expect(api.knowledgeSearch).toHaveBeenCalledWith("tea", FIND_LIMIT, false);
    expect(api.knowledgeSearchMeaning).not.toHaveBeenCalled();
  });

  it("leaves room for the search by meaning when that is in use", async () => {
    const api = fakeApi(many("word", 30), []);
    expect(await findByWords(api, "word", false)).toHaveLength(FIND_LIMIT);
    expect(await findByWords(api, "word", true)).toHaveLength(FIND_WORD_SLOTS);
    expect(api.knowledgeSearch).toHaveBeenLastCalledWith("word", FIND_WORD_SLOTS, false);
  });
});

describe("addByMeaning", () => {
  it("adds what means the same after what the words found, marked", async () => {
    const words: FoundStatement[] = [{ hit: hit("Coffee keeps people awake."), byMeaning: false }];
    const api = fakeApi([], [hit("Caffeine late in the day delays sleep."), hit("Coffee keeps people awake.")]);

    const all = await addByMeaning(api, "does caffeine keep you awake", words);

    expect(all.map((entry) => [entry.hit.text, entry.byMeaning])).toEqual([
      ["Coffee keeps people awake.", false],
      ["Caffeine late in the day delays sleep.", true],
    ]);
    // Asked for the whole list and then some: what the words found comes
    // back, and must not use up a place.
    expect(api.knowledgeSearchMeaning).toHaveBeenCalledWith("does caffeine keep you awake", FIND_LIMIT + 1);
    // The list it was given is not changed.
    expect(words).toHaveLength(1);
  });

  it("stops at the limit", async () => {
    const words = many("word", FIND_WORD_SLOTS).map((entry) => ({ hit: entry, byMeaning: false }));
    const api = fakeApi([], many("meaning", 30));
    const all = await addByMeaning(api, "anything", words);
    expect(all).toHaveLength(FIND_LIMIT);
    expect(all.filter((entry) => entry.byMeaning)).toHaveLength(FIND_LIMIT - FIND_WORD_SLOTS);
    expect(all.slice(0, FIND_WORD_SLOTS).every((entry) => !entry.byMeaning)).toBe(true);
  });

  it("keeps the same words from another place or another document apart", async () => {
    const first = hit("The rate was cut.", { start: 40 });
    const api = fakeApi([], [
      { ...first },
      hit("The rate was cut.", { start: 900 }),
      hit("The rate was cut.", { start: 40, source: { ...SOURCE, id: "s2" } }),
    ]);
    const all = await addByMeaning(api, "rate cut", [{ hit: first, byMeaning: false }]);
    expect(all.map((entry) => `${entry.hit.source.id}:${entry.hit.start}:${entry.byMeaning}`)).toEqual([
      "s1:40:false",
      "s1:900:true",
      "s2:40:true",
    ]);
  });

  it("finds by meaning alone when the words find nothing", async () => {
    const api = fakeApi([], [hit("Koffein sent på dagen försenar sömnen.")]);
    const all = await addByMeaning(api, "does caffeine keep you awake", []);
    expect(all).toEqual([{ hit: hit("Koffein sent på dagen försenar sömnen."), byMeaning: true }]);
  });
});
