// @vitest-environment jsdom
import "@/test/tauri-mock";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, renderWithProviders, screen } from "@/test/component-harness";
import { setMockInvokeHandler } from "@/test/tauri-mock";
import { FIND_DEBOUNCE_MS, FoundStatements } from "@/components/knowledge/FoundStatements";
import { quoteHint } from "@/lib/knowledge/locate-quote";
import { useKnowledgeMeaningStore } from "@/stores/knowledge-meaning-store";
import { useKnowledgeStore } from "@/stores/knowledge-store";
import type { ClaimHit, MeaningStatus, SourceRef } from "@/lib/knowledge/types";

const openFileMock = vi.fn(async (_path: string, _name: string, _tag?: unknown, _text?: string) => undefined);
vi.mock("@/hooks/useFileOperations", () => ({
  useFileOperations: () => ({ openFile: openFileMock }),
}));

const NOTES: SourceRef = {
  id: "s1", title: "Sleep notes", url: null, kind: "markdown",
  digestedAt: "2026-12-01T09:00:00Z", path: "/lib/Notes/sleep.md", stale: false, missing: false,
};
const REPORT: SourceRef = { ...NOTES, id: "s2", title: "Sleep report", kind: "pdf", path: "/lib/Inbox/report.pdf" };
const GONE: SourceRef = { ...NOTES, id: "s3", title: "Old capture", path: null, missing: true };

const BY_WORDS: ClaimHit = {
  text: "Coffee keeps people awake.", quote: "coffee kept them awake", start: 10, topics: ["Sleep"], source: NOTES,
};
const BY_MEANING: ClaimHit = {
  text: "Caffeine late in the day delays sleep.", quote: "caffeine after noon delayed sleep onset", start: 300,
  page: 4, topics: ["Sleep"], source: REPORT,
};
const UNOPENABLE: ClaimHit = { text: "Tea has less caffeine.", quote: "tea has less", start: 5, topics: [], source: GONE };

function status(installed: boolean): MeaningStatus {
  return {
    model: { id: "m", name: "M", sizeBytes: 1, licence: "L", source: "https://example.org" },
    installed, downloading: false, preparing: false, prepared: 0, total: 0,
  };
}

describe("FoundStatements", () => {
  const calls: { command: string; args: Record<string, unknown> | undefined }[] = [];
  let words: ClaimHit[];
  let meaning: ClaimHit[] | Error;

  beforeEach(() => {
    vi.useFakeTimers();
    calls.length = 0;
    words = [BY_WORDS];
    meaning = [BY_WORDS, BY_MEANING];
    openFileMock.mockClear();
    useKnowledgeMeaningStore.setState({ status: status(false), download: null, error: null, removing: false });
    useKnowledgeStore.setState({ overview: { sources: 2, topics: 1, claims: 3 } });
    setMockInvokeHandler("knowledge_search", (args) => {
      calls.push({ command: "words", args });
      return words;
    });
    setMockInvokeHandler("knowledge_search_meaning", (args) => {
      calls.push({ command: "meaning", args });
      if (meaning instanceof Error) throw meaning;
      return meaning;
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const settle = async () => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(FIND_DEBOUNCE_MS + 10);
    });
  };
  const rows = () => screen.queryAllByTestId("knowledge-found");

  it("shows nothing for an empty box or a letter or two, and asks nothing", async () => {
    const { rerender } = renderWithProviders(<FoundStatements query="" />);
    await settle();
    rerender(<FoundStatements query="co" />);
    await settle();
    expect(screen.queryByTestId("knowledge-found-list")).toBeNull();
    expect(calls).toEqual([]);
  });

  it("waits for the typing to stop, then lists the claims that have the words", async () => {
    const { rerender } = renderWithProviders(<FoundStatements query="cof" />);
    rerender(<FoundStatements query="coff" />);
    rerender(<FoundStatements query="coffee" />);
    expect(calls).toEqual([]);
    await settle();

    // One search, for what was typed last; every word, nothing held back.
    expect(calls).toEqual([{ command: "words", args: { query: "coffee", limit: 10, matchAny: false, audience: null } }]);
    expect(rows()).toHaveLength(1);
    expect(rows()[0].textContent).toBe("Coffee keeps people awake.coffee kept them awakeSleep notes");
    expect(rows()[0].getAttribute("data-by-meaning")).toBe("false");
    expect(screen.queryByTestId("knowledge-found-by-meaning")).toBeNull();
  });

  it("adds the claims that mean the same, marked, when the model is there", async () => {
    useKnowledgeMeaningStore.setState({ status: status(true) });
    renderWithProviders(<FoundStatements query="does caffeine keep you awake" />);
    await settle();

    expect(calls.map((call) => call.command)).toEqual(["words", "meaning"]);
    // Fewer by words, so the others have room.
    expect(calls[0].args?.limit).toBe(6);
    expect(calls[1].args).toEqual({ query: "does caffeine keep you awake", limit: 11, audience: null });
    expect(rows().map((row) => row.getAttribute("data-by-meaning"))).toEqual(["false", "true"]);
    expect(rows()[1].textContent).toBe(
      "Caffeine late in the day delays sleep.caffeine after noon delayed sleep onsetSleep report · p. 4 · similar in meaning",
    );
    expect(screen.getByTestId("knowledge-found-pending").textContent).toBe("");
  });

  it("shows the words' results at once and says it is still looking", async () => {
    useKnowledgeMeaningStore.setState({ status: status(true) });
    let answer!: (hits: ClaimHit[]) => void;
    setMockInvokeHandler("knowledge_search_meaning", () => new Promise<ClaimHit[]>((resolve) => (answer = resolve)));
    renderWithProviders(<FoundStatements query="caffeine and sleep" />);
    await settle();

    expect(rows()).toHaveLength(1);
    expect(screen.getByTestId("knowledge-found-pending").textContent).toBe(
      "Looking for claims that say something similar…",
    );
    await act(async () => answer([BY_MEANING]));
    expect(rows()).toHaveLength(2);
    expect(screen.getByTestId("knowledge-found-pending").textContent).toBe("");
  });

  it("keeps what the words found when the search by meaning fails", async () => {
    useKnowledgeMeaningStore.setState({ status: status(true) });
    meaning = new Error("Could not load the model");
    renderWithProviders(<FoundStatements query="coffee" />);
    await settle();
    expect(rows()).toHaveLength(1);
    expect(screen.getByTestId("knowledge-found-pending").textContent).toBe("");
  });

  it("does not let a slow answer for the previous question land on the next", async () => {
    useKnowledgeMeaningStore.setState({ status: status(true) });
    const answers: ((hits: ClaimHit[]) => void)[] = [];
    setMockInvokeHandler("knowledge_search_meaning", () => new Promise<ClaimHit[]>((resolve) => answers.push(resolve)));
    const { rerender } = renderWithProviders(<FoundStatements query="first question" />);
    await settle();
    words = [];
    rerender(<FoundStatements query="second question" />);
    await settle();
    expect(answers).toHaveLength(2);

    await act(async () => answers[0]([BY_MEANING]));
    expect(rows()).toHaveLength(0);
    await act(async () => answers[1]([UNOPENABLE]));
    expect(rows().map((row) => row.textContent)).toEqual(["Tea has less caffeine.tea has lessOld capture · similar in meaning"]);
  });

  it("opens the document at the passage, with the page for one that has pages", async () => {
    useKnowledgeMeaningStore.setState({ status: status(true) });
    meaning = [BY_MEANING, UNOPENABLE];
    renderWithProviders(<FoundStatements query="caffeine" />);
    await settle();

    fireEvent.click(rows()[1]);
    expect(openFileMock).toHaveBeenCalledWith(
      "/lib/Inbox/report.pdf",
      "report.pdf",
      undefined,
      quoteHint("caffeine after noon delayed sleep onset", 4),
    );
    // What a screen reader is told is what the row shows: the page, and that
    // this one was found by what it means.
    expect(rows()[1].getAttribute("aria-label")).toBe(
      "Caffeine late in the day delays sleep. — Open “Sleep report” at this passage — p. 4 — similar in meaning",
    );
    expect(rows()[0].getAttribute("aria-label")).toBe(
      "Coffee keeps people awake. — Open “Sleep notes” at this passage",
    );

    // A document that cannot be found is listed and cannot be opened.
    expect((rows()[2] as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(rows()[2]);
    expect(openFileMock).toHaveBeenCalledTimes(1);
  });

  it("looks again when more has been read, and goes away when the box is cleared", async () => {
    const { rerender } = renderWithProviders(<FoundStatements query="coffee" />);
    await settle();
    expect(calls).toHaveLength(1);

    act(() => useKnowledgeStore.setState({ overview: { sources: 3, topics: 1, claims: 5 } }));
    await settle();
    expect(calls).toHaveLength(2);

    rerender(<FoundStatements query="" />);
    expect(screen.queryByTestId("knowledge-found-list")).toBeNull();
  });
});
