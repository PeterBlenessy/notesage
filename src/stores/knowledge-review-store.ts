import { create } from "zustand";
import { persist } from "zustand/middleware";
import { handleRehydrateResult } from "@/lib/persist-rehydrate";

/**
 * Suggestions the user has answered "not the same" to.
 *
 * Two topics whose names look alike are offered for merging. When they are
 * in fact two things ("Mercury" the planet, "Mercury" the element would not
 * even be offered — but "Java" and "Java SE" might), saying so once has to
 * stick, or the review list becomes a place where the same wrong suggestion
 * waits forever. Kept on this Mac only: it is an answer about a suggestion,
 * not knowledge.
 */

/** Dismissals kept at most; the oldest go first. */
export const MAX_DISMISSED_PAIRS = 500;

/** One key for a pair of topic names, whichever way round they are given. */
export function pairKey(a: string, b: string): string {
  const key = (name: string) => name.replace(/\s+/g, " ").trim().toLowerCase();
  return [key(a), key(b)].sort().join("\n");
}

interface KnowledgeReviewStore {
  dismissed: string[];
  dismissPair: (a: string, b: string) => void;
  isDismissed: (a: string, b: string) => boolean;
}

export const useKnowledgeReviewStore = create<KnowledgeReviewStore>()(
  persist(
    (set, get) => ({
      dismissed: [],
      dismissPair: (a, b) => {
        const key = pairKey(a, b);
        if (get().dismissed.includes(key)) return;
        set({ dismissed: [...get().dismissed, key].slice(-MAX_DISMISSED_PAIRS) });
      },
      isDismissed: (a, b) => get().dismissed.includes(pairKey(a, b)),
    }),
    {
      name: "notesage-knowledge-review",
      onRehydrateStorage: () => (_state, error) => handleRehydrateResult("notesage-knowledge-review", error),
    },
  ),
);
