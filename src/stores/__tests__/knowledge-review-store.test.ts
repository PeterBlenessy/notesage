// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { MAX_DISMISSED_PAIRS, pairKey, useKnowledgeReviewStore } from "@/stores/knowledge-review-store";

describe("knowledge-review-store", () => {
  beforeEach(() => {
    useKnowledgeReviewStore.setState({ dismissed: [] });
  });

  it("remembers a pair whichever way round it is named, in any case and spacing", () => {
    const store = useKnowledgeReviewStore.getState();
    store.dismissPair("Java SE", "Java");
    expect(useKnowledgeReviewStore.getState().isDismissed("java", "JAVA   se")).toBe(true);
    expect(useKnowledgeReviewStore.getState().isDismissed("Java", "JavaScript")).toBe(false);
    expect(pairKey("B", "a")).toBe(pairKey(" A ", "b"));
  });

  it("keeps one entry per pair", () => {
    const store = useKnowledgeReviewStore.getState();
    store.dismissPair("A", "B");
    store.dismissPair("b", "a");
    expect(useKnowledgeReviewStore.getState().dismissed).toHaveLength(1);
  });

  it("drops the oldest answers rather than grow without end", () => {
    const store = useKnowledgeReviewStore.getState();
    for (let i = 0; i < MAX_DISMISSED_PAIRS + 3; i += 1) store.dismissPair(`a${i}`, `b${i}`);
    const state = useKnowledgeReviewStore.getState();
    expect(state.dismissed).toHaveLength(MAX_DISMISSED_PAIRS);
    expect(state.isDismissed("a0", "b0")).toBe(false);
    expect(state.isDismissed(`a${MAX_DISMISSED_PAIRS + 2}`, `b${MAX_DISMISSED_PAIRS + 2}`)).toBe(true);
  });
});
