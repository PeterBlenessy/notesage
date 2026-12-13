import { describe, expect, it } from "vitest";

import { activeTurnIndex, formatPlayhead, groupTurns, talkTimes } from "@/lib/transcription/turns";
import type { Segment } from "@/lib/transcription/segments";

const seg = (start: number, end: number, text: string, speaker?: string): Segment => ({ start, end, text, speaker });

describe("groupTurns", () => {
  it("starts a new turn when the speaker changes and joins what one speaker says", () => {
    const turns = groupTurns(
      [seg(0, 2, "Hello.", "me"), seg(2, 4, "How are you?", "me"), seg(5, 7, "Fine.", "others"), seg(8, 9, "Good.", "me")],
      { others: "Anna" },
      { defaultNames: { me: "Me", others: "Others" } },
    );
    expect(turns.map((t) => [t.start, t.end, t.name, t.text])).toEqual([
      [0, 4, "Me", "Hello. How are you?"],
      [5, 7, "Anna", "Fine."],
      [8, 9, "Me", "Good."],
    ]);
  });

  it("without speakers, a pause starts a new turn and nobody is named", () => {
    const turns = groupTurns([seg(0, 2, "One."), seg(2.5, 4, "Two."), seg(9, 10, "Three.")]);
    expect(turns.map((t) => [t.start, t.name, t.text])).toEqual([
      [0, null, "One. Two."],
      [9, null, "Three."],
    ]);
  });

  it("breaks a long stretch of one voice about once a minute, at a segment boundary", () => {
    const segments = Array.from({ length: 30 }, (_, i) => seg(i * 5, i * 5 + 5, `s${i}`, "me"));
    const turns = groupTurns(segments);
    expect(turns.map((t) => t.start)).toEqual([0, 60, 120]);
    expect(turns[0].text.split(" ")).toHaveLength(12);
  });

  it("drops segments with no text", () => {
    expect(groupTurns([seg(0, 1, "  "), seg(1, 2, "Hi", "me")])).toHaveLength(1);
  });

  it("a stretch nobody is credited with is its own unnamed turn", () => {
    const turns = groupTurns([seg(0, 1, "A", "Anna"), seg(1, 2, "B"), seg(2, 3, "C", "Anna")]);
    expect(turns.map((t) => t.name)).toEqual(["Anna", null, "Anna"]);
  });
});

describe("activeTurnIndex", () => {
  const turns = groupTurns([seg(5, 7, "A", "a"), seg(10, 12, "B", "b"), seg(20, 22, "C", "a")]);
  it("is the last turn that has started", () => {
    expect(activeTurnIndex(turns, 0)).toBe(-1);
    expect(activeTurnIndex(turns, 5)).toBe(0);
    expect(activeTurnIndex(turns, 9.9)).toBe(0);
    expect(activeTurnIndex(turns, 10)).toBe(1);
    // A silence still belongs to the turn before it.
    expect(activeTurnIndex(turns, 15)).toBe(1);
    expect(activeTurnIndex(turns, 500)).toBe(2);
  });
  it("is -1 for an empty transcript", () => {
    expect(activeTurnIndex([], 3)).toBe(-1);
  });
});

describe("talkTimes", () => {
  it("adds up each credited speaker, longest first, and leaves out the uncredited", () => {
    const turns = groupTurns(
      [seg(0, 10, "A", "a"), seg(10, 40, "B", "b"), seg(40, 45, "C", "a"), seg(45, 50, "D")],
      { a: "Anna", b: "Erik" },
    );
    expect(talkTimes(turns).map((t) => [t.name, t.secs])).toEqual([
      ["Erik", 30],
      ["Anna", 15],
    ]);
  });
});

describe("formatPlayhead", () => {
  it("is m:ss under an hour and h:mm:ss over", () => {
    expect(formatPlayhead(0)).toBe("0:00");
    expect(formatPlayhead(65.9)).toBe("1:05");
    expect(formatPlayhead(3600 + 125)).toBe("1:02:05");
    expect(formatPlayhead(Number.NaN)).toBe("0:00");
    expect(formatPlayhead(-4)).toBe("0:00");
  });
});
