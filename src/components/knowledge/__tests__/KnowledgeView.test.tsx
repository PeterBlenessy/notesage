// @vitest-environment jsdom
import "@/test/tauri-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, renderWithProviders, screen, waitFor } from "@/test/component-harness";
import { setMockInvokeHandler } from "@/test/tauri-mock";
import { KnowledgeView } from "@/components/knowledge/KnowledgeView";
import { useKnowledgeStore } from "@/stores/knowledge-store";
import { localDay, resetKnowledgeDigestForTests, useKnowledgeDigestStore } from "@/stores/knowledge-digest-store";
import { useFlagStore } from "@/stores/flag-store";
import { useKnowledgeMeaningStore } from "@/stores/knowledge-meaning-store";
import { useInboxStore } from "@/stores/inbox-store";
import type { SourceRef, TopicPage, TopicSummary } from "@/lib/knowledge/types";
import { toast } from "sonner";

const openFileMock = vi.fn(async (_path: string, _name: string, _tag?: unknown, _text?: string) => undefined);
vi.mock("@/hooks/useFileOperations", () => ({
  useFileOperations: () => ({ openFile: openFileMock }),
}));

const TOPICS: TopicSummary[] = [
  { name: "Solar power", kind: "concept", claimCount: 3, sourceCount: 2, lastSeen: "2026-12-01T10:00:00Z" },
  { name: "Ada Lovelace", kind: "person", claimCount: 1, sourceCount: 1, lastSeen: "2026-11-30T08:00:00Z" },
];

const ARTICLE: SourceRef = {
  id: "h1", title: "Panels in winter", url: "https://www.example.org/panels", kind: "html",
  digestedAt: "2026-12-10T09:00:00Z", path: "/lib/Inbox/panels.html", stale: false, missing: false,
};
const MOVED: SourceRef = {
  id: "h2", title: "Grid notes", url: null, kind: "markdown",
  digestedAt: "2026-12-11T09:00:00Z", path: null, stale: false, missing: true,
};
const EDITED: SourceRef = { ...ARTICLE, id: "h3", title: "Roof survey", url: null, path: "/lib/Projects/roof.md", stale: true };

const PAGE: TopicPage = {
  name: "Solar power",
  kind: "concept",
  claims: [
    { text: "Output halves in December.", quote: "production fell by half in December", start: 120, source: ARTICLE },
    { text: "Snow cover stops output entirely.", quote: "nothing at all under snow", start: 480, source: ARTICLE },
    { text: "The grid tariff changed in 2025.", quote: "the tariff was revised in 2025", start: 12, source: MOVED },
  ],
  sources: [ARTICLE, MOVED, EDITED],
  related: [{ name: "Ada Lovelace", kind: "person", shared: 1 }],
  merged: [],
  fingerprint: "fp",
  check: null,
};

function setup({ overview = { sources: 2, topics: 2, claims: 4 }, waiting = 0 } = {}) {
  setMockInvokeHandler("knowledge_sync", () => overview);
  setMockInvokeHandler("knowledge_overview", () => overview);
  setMockInvokeHandler("knowledge_topics", (args) =>
    args?.query ? TOPICS.filter((t) => t.name.toLowerCase().includes(String(args.query).toLowerCase())) : TOPICS,
  );
  setMockInvokeHandler("knowledge_topic", (args) => (args?.name === PAGE.name ? PAGE : { ...PAGE, name: String(args?.name), claims: [], sources: [], related: [] }));
  setMockInvokeHandler("knowledge_candidates", () =>
    Array.from({ length: waiting }, (_, i) => ({ path: `/lib/Inbox/${i}.html`, title: `Doc ${i}`, kind: "html", id: `w${i}`, size: 1, modifiedMs: i })),
  );
}

describe("KnowledgeView", () => {
  beforeEach(() => {
    resetKnowledgeDigestForTests();
    openFileMock.mockReset();
    openFileMock.mockResolvedValue(undefined);
    vi.mocked(toast.error).mockClear();
    useFlagStore.setState({ enabled: ["knowledge"] });
    useKnowledgeMeaningStore.setState({ status: null, download: null, error: null, removing: false });
    useInboxStore.setState({ dir: "/lib/Inbox", open: false });
    useKnowledgeStore.setState({
      open: true, topic: null, filter: "", topics: [], page: null, error: null, loading: false, briefs: {},
      overview: { sources: 0, topics: 0, claims: 0 },
      view: "topics", health: null, healthLoading: false, checking: null,
    });
    useKnowledgeDigestStore.setState({
      autoProcess: true, dailyLimit: 30, usage: { day: localDay(), count: 0 },
      status: "idle", current: null, pending: 0, savedThisSession: 0, lastError: null, retryAt: 0,
      gaveUp: 0, includeTranscripts: false, includeLibrary: false, includePdfs: true,
    });
  });

  it("lists the topics with what is known about each", async () => {
    setup();
    renderWithProviders(<KnowledgeView />);

    const rows = await screen.findAllByTestId("knowledge-topic-row");
    expect(rows.map((row) => row.textContent)).toEqual([
      "Solar powerIdea · 2 documents · 3 claims",
      "Ada LovelacePerson · 1 document · 1 claim",
    ]);
    expect(screen.getByTestId("knowledge-counts").textContent).toBe("2 topics · 2 documents · 4 claims");
  });

  it("explains itself when nothing has been read yet, and says what is waiting", async () => {
    setup({ overview: { sources: 0, topics: 0, claims: 0 }, waiting: 3 });
    renderWithProviders(<KnowledgeView />);

    expect(await screen.findByTestId("knowledge-empty")).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByTestId("knowledge-status-line").textContent).toBe("3 documents in the Inbox not read yet"),
    );
    expect(screen.queryByTestId("knowledge-filter")).toBeNull();
  });

  it("filters the list, and says so when nothing matches", async () => {
    setup();
    renderWithProviders(<KnowledgeView />);
    await screen.findAllByTestId("knowledge-topic-row");

    fireEvent.change(screen.getByTestId("knowledge-filter"), { target: { value: "ada" } });
    await waitFor(() => expect(screen.getAllByTestId("knowledge-topic-row")).toHaveLength(1));

    fireEvent.change(screen.getByTestId("knowledge-filter"), { target: { value: "zzz" } });
    expect((await screen.findByTestId("knowledge-no-match")).textContent).toContain("zzz");
  });

  it("finds claims as well as topics, and by meaning once the model is there", async () => {
    setup();
    const found = {
      text: "Panels give half as much in December.", quote: "production fell by half in December", start: 120,
      topics: ["Solar power"], source: ARTICLE,
    };
    const alike = { ...found, text: "Winter output is low.", quote: "little is produced in the dark months", start: 900 };
    setMockInvokeHandler("knowledge_search", () => [found]);
    setMockInvokeHandler("knowledge_search_meaning", () => [found, alike]);
    setMockInvokeHandler("knowledge_meaning_status", () => ({
      model: { id: "m", name: "Test model", sizeBytes: 120_000_000, licence: "Apache-2.0", source: "https://example.org" },
      installed: true, downloading: false, preparing: false, prepared: 4, total: 4,
    }));
    renderWithProviders(<KnowledgeView />);
    await screen.findAllByTestId("knowledge-topic-row");
    // The block that offers (and here reports on) the model is on the screen.
    await waitFor(() =>
      expect(screen.getByTestId("knowledge-meaning-line").textContent).toBe("Ready. 4 claims can be found by meaning."),
    );
    expect(screen.queryByTestId("knowledge-found-list")).toBeNull();

    fireEvent.change(screen.getByTestId("knowledge-filter"), { target: { value: "december" } });
    const rows = await screen.findAllByTestId("knowledge-found");
    await waitFor(() => expect(screen.getAllByTestId("knowledge-found")).toHaveLength(2));
    expect(rows[0].textContent).toContain("Panels give half as much in December.");
    expect(screen.getAllByTestId("knowledge-found")[1].getAttribute("data-by-meaning")).toBe("true");
    // No topic is called that, and the claims are found all the same.
    expect(screen.getByTestId("knowledge-no-match").textContent).toContain("december");

    fireEvent.click(screen.getAllByTestId("knowledge-found")[1]);
    expect(openFileMock).toHaveBeenCalledWith(
      "/lib/Inbox/panels.html", "panels.html", undefined, "little is produced in the dark months",
    );
  });

  it("opens a topic: statements under the document each came from", async () => {
    setup();
    renderWithProviders(<KnowledgeView />);
    fireEvent.click((await screen.findAllByTestId("knowledge-topic-row"))[0]);

    const article = await screen.findByTestId("knowledge-topic");
    expect(article.querySelector("h1")?.textContent).toBe("Solar power");
    const groups = screen.getAllByTestId("knowledge-source-group");
    // Three documents: two with statements, one that is about the topic only.
    expect(groups).toHaveLength(3);
    expect(groups[0].querySelectorAll('[data-testid="knowledge-claim"]')).toHaveLength(2);
    expect(groups[0].textContent).toContain("example.org");
    expect(groups[1].textContent).toContain("The original is no longer in the library.");
    expect(groups[2].textContent).toContain("This document has changed since it was read.");
    expect(groups[2].querySelectorAll('[data-testid="knowledge-claim"]')).toHaveLength(0);
  });

  it("a claim opens its document at the quoted passage", async () => {
    setup();
    useKnowledgeStore.getState().showTopic("Solar power");
    renderWithProviders(<KnowledgeView />);
    const claims = await screen.findAllByTestId("knowledge-claim");

    fireEvent.click(claims[1]);
    expect(openFileMock).toHaveBeenCalledWith("/lib/Inbox/panels.html", "panels.html", undefined, "nothing at all under snow");

    // A document that cannot be found is not a link that silently does
    // nothing: it is disabled, and the heading says why.
    expect((claims[2] as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(claims[2]);
    expect(openFileMock).toHaveBeenCalledTimes(1);

    // The heading opens the document without a passage.
    fireEvent.click(screen.getAllByTestId("knowledge-source")[0]);
    expect(openFileMock).toHaveBeenLastCalledWith("/lib/Inbox/panels.html", "panels.html", undefined, undefined);
  });

  it("says so when the document cannot be opened, and asks again where it is", async () => {
    setup();
    let overviews = 0;
    setMockInvokeHandler("knowledge_overview", () => {
      overviews += 1;
      return { sources: 2, topics: 2, claims: 4 };
    });
    openFileMock.mockRejectedValueOnce(new Error("Failed to read file: not downloaded"));
    useKnowledgeStore.getState().showTopic("Solar power");
    renderWithProviders(<KnowledgeView />);
    const claims = await screen.findAllByTestId("knowledge-claim");
    await waitFor(() => expect(overviews).toBeGreaterThan(0));
    const before = overviews;

    fireEvent.click(claims[0]);

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Could not open “Panels in winter”."));
    await waitFor(() => expect(overviews).toBeGreaterThan(before));
    // Still on the screen it failed from.
    expect(useKnowledgeStore.getState().open).toBe(true);
  });

  it("moves between related topics, and back to the list", async () => {
    setup();
    useKnowledgeStore.getState().showTopic("Solar power");
    renderWithProviders(<KnowledgeView />);

    fireEvent.click(await screen.findByTestId("knowledge-related"));
    await waitFor(() => expect(screen.getByTestId("knowledge-topic").querySelector("h1")?.textContent).toBe("Ada Lovelace"));

    fireEvent.click(screen.getByTestId("knowledge-back"));
    expect(await screen.findByTestId("knowledge-topics")).toBeTruthy();
  });

  it("Escape goes up a level, then leaves — but clears a typed filter first", async () => {
    setup();
    useKnowledgeStore.getState().showTopic("Solar power");
    renderWithProviders(<KnowledgeView />);
    await screen.findByTestId("knowledge-topic");

    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(useKnowledgeStore.getState().topic).toBeNull();
    expect(useKnowledgeStore.getState().open).toBe(true);

    const filter = (await screen.findByTestId("knowledge-filter")) as HTMLInputElement;
    fireEvent.change(filter, { target: { value: "ada" } });
    fireEvent.keyDown(filter, { key: "Escape" });
    expect(useKnowledgeStore.getState().open).toBe(true);
    expect(useKnowledgeStore.getState().filter).toBe("");

    fireEvent.keyDown(filter, { key: "Escape" });
    expect(useKnowledgeStore.getState().open).toBe(false);
  });

  it("leaves Escape alone when it was meant for something else", async () => {
    setup();
    renderWithProviders(<KnowledgeView />);
    await screen.findAllByTestId("knowledge-topic-row");

    // Pressed in the command bar, outside this screen.
    const elsewhere = document.createElement("textarea");
    document.body.appendChild(elsewhere);
    fireEvent.keyDown(elsewhere, { key: "Escape" });
    expect(useKnowledgeStore.getState().open).toBe(true);

    // A menu or dialog on top closes first.
    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    document.body.appendChild(menu);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(useKnowledgeStore.getState().open).toBe(true);
    menu.remove();
    elsewhere.remove();

    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(useKnowledgeStore.getState().open).toBe(false);
  });

  it("shows a failed load as an error, not as an empty library", async () => {
    setup();
    setMockInvokeHandler("knowledge_overview", () => {
      throw new Error("database is locked");
    });
    renderWithProviders(<KnowledgeView />);
    expect((await screen.findByTestId("knowledge-error")).textContent).toContain("database is locked");
    expect(screen.queryByTestId("knowledge-empty")).toBeNull();
  });

  describe("the reading status", () => {
    it("says what is being read and offers to stop", async () => {
      setup();
      renderWithProviders(<KnowledgeView />);
      act(() => useKnowledgeDigestStore.setState({ status: "running", current: "Panels in winter" }));
      expect(screen.getByTestId("knowledge-status-line").textContent).toBe("Reading “Panels in winter”…");
      expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
      expect(screen.queryByTestId("knowledge-read-now")).toBeNull();
    });

    it("names the reason when it cannot read: no connection, the limit, a failing provider", async () => {
      setup({ waiting: 2 });
      renderWithProviders(<KnowledgeView />);
      const line = () => screen.getByTestId("knowledge-status-line").textContent ?? "";
      const readNow = () => screen.getByTestId("knowledge-read-now") as HTMLButtonElement;
      await waitFor(() => expect(readNow().disabled).toBe(false));

      act(() => useKnowledgeDigestStore.setState({ status: "no-connection" }));
      expect(line()).toContain("AI connection");
      // Not disabled: the status is from the last attempt, and pressing this
      // is how a connection that has been added since gets tried.
      expect(readNow().disabled).toBe(false);
      act(() => useKnowledgeDigestStore.setState({ status: "unsupported-connection" }));
      expect(readNow().disabled).toBe(false);

      act(() => useKnowledgeDigestStore.setState({ status: "limit", usage: { day: localDay(), count: 30 } }));
      expect(line()).toContain("limit");
      expect(readNow().disabled).toBe(true);
      expect(screen.getByTestId("knowledge-used-today").textContent).toBe("30 of 30 read today");

      act(() =>
        useKnowledgeDigestStore.setState({ status: "failing", lastError: "429 rate limited", usage: { day: localDay(), count: 1 } }),
      );
      expect(line()).toContain("429 rate limited");
      // Trying again is the person's call.
      expect(readNow().disabled).toBe(false);
    });

    it("turning automatic reading off stops it; the limit is editable in place", async () => {
      setup();
      renderWithProviders(<KnowledgeView />);
      fireEvent.click(screen.getByTestId("knowledge-auto"));
      expect(useKnowledgeDigestStore.getState().autoProcess).toBe(false);

      fireEvent.change(screen.getByTestId("knowledge-daily-limit"), { target: { value: "5" } });
      expect(useKnowledgeDigestStore.getState().dailyLimit).toBe(5);
      // A cleared field is mid-edit, not "zero".
      fireEvent.change(screen.getByTestId("knowledge-daily-limit"), { target: { value: "" } });
      expect(useKnowledgeDigestStore.getState().dailyLimit).toBe(5);
    });

    it("“Read now” starts a pass", async () => {
      setup({ waiting: 1 });
      const run = vi.spyOn(useKnowledgeDigestStore.getState(), "run").mockResolvedValue();
      useKnowledgeDigestStore.setState({ run: useKnowledgeDigestStore.getState().run });
      renderWithProviders(<KnowledgeView />);
      await waitFor(() => expect((screen.getByTestId("knowledge-read-now") as HTMLButtonElement).disabled).toBe(false));
      fireEvent.click(screen.getByTestId("knowledge-read-now"));
      expect(run).toHaveBeenCalledWith({ manual: true });
      run.mockRestore();
    });

    it("“Read now” is the way out of a status that says there is no connection", async () => {
      setup({ waiting: 1 });
      const run = vi.spyOn(useKnowledgeDigestStore.getState(), "run").mockResolvedValue();
      useKnowledgeDigestStore.setState({ run: useKnowledgeDigestStore.getState().run, status: "no-connection" });
      renderWithProviders(<KnowledgeView />);
      await waitFor(() => expect((screen.getByTestId("knowledge-read-now") as HTMLButtonElement).disabled).toBe(false));
      expect(useKnowledgeDigestStore.getState().status).toBe("no-connection");
      fireEvent.click(screen.getByTestId("knowledge-read-now"));
      expect(run).toHaveBeenCalledWith({ manual: true });
      run.mockRestore();
    });
  });
});
