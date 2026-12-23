// @vitest-environment jsdom
import "@/test/tauri-mock";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, renderWithProviders, screen, waitFor, within } from "@/test/component-harness";
import { setMockInvokeHandler } from "@/test/tauri-mock";
import type { Connection } from "@/lib/ai/connections";

type Options = { workDir: string; model?: string; system?: string };
const completeOnce = vi.fn<(prompt: string, connection: Connection, options: Options) => Promise<string>>();
vi.mock("@/lib/knowledge/complete", async (original) => ({
  ...(await original<typeof import("@/lib/knowledge/complete")>()),
  completeOnce: (prompt: string, connection: Connection, options: Options) =>
    completeOnce(prompt, connection, options),
}));

const openFileMock = vi.fn(async (_path: string, _name: string, _tag?: unknown, _text?: string) => undefined);
vi.mock("@/hooks/useFileOperations", () => ({
  useFileOperations: () => ({ openFile: openFileMock }),
}));

const openUrlMock = vi.fn(async (_url: string) => undefined);
vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: (url: string) => openUrlMock(url),
}));

const saveMock = vi.fn<(options: { defaultPath?: string }) => Promise<string | null>>();
vi.mock("@tauri-apps/plugin-dialog", () => ({
  save: (options: { defaultPath?: string }) => saveMock(options),
}));

import { KnowledgeView } from "@/components/knowledge/KnowledgeView";
import { useKnowledgeStore } from "@/stores/knowledge-store";
import { localDay, resetKnowledgeDigestForTests, useKnowledgeDigestStore } from "@/stores/knowledge-digest-store";
import { useKnowledgeReviewStore } from "@/stores/knowledge-review-store";
import { useFlagStore } from "@/stores/flag-store";
import { useInboxStore } from "@/stores/inbox-store";
import { useRoutingStore } from "@/stores/routing-store";
import type { HealthReport, SourceRef, TopicPage, TopicSummary } from "@/lib/knowledge/types";
import { toast } from "sonner";

const TOPICS: TopicSummary[] = [
  { name: "Solar power", kind: "concept", claimCount: 3, sourceCount: 2, lastSeen: "2026-12-01T10:00:00Z" },
  { name: "Solar energy", kind: "concept", claimCount: 5, sourceCount: 3, lastSeen: "2026-12-02T10:00:00Z" },
  { name: "Ada Lovelace", kind: "person", claimCount: 1, sourceCount: 1, lastSeen: "2026-11-30T08:00:00Z" },
];

const ARTICLE: SourceRef = {
  id: "h1", title: "Panels in winter", url: "https://www.example.org/panels", kind: "html",
  digestedAt: "2026-12-10T09:00:00Z", path: "/lib/Inbox/panels.html", stale: false, missing: false,
};
const NOTE: SourceRef = {
  id: "h2", title: "Roof survey", url: null, kind: "markdown",
  digestedAt: "2026-12-11T09:00:00Z", path: "/lib/Projects/roof.md", stale: false, missing: false,
};

const PAGE: TopicPage = {
  name: "Solar power",
  kind: "concept",
  claims: [
    { text: "Output halves in December.", quote: "production fell by half in December", start: 120, source: ARTICLE },
    { text: "Output is unchanged in December.", quote: "no drop was measured in December", start: 12, source: NOTE },
  ],
  sources: [ARTICLE, NOTE],
  related: [],
  merged: [],
  fingerprint: "fp-1",
  check: null,
};

const connection = {
  id: "c1", provider: "openai", authMethod: "api_key", label: "OpenAI",
  credentials: { type: "api_key" }, config: { model: "gpt-x" },
} as unknown as Connection;

const NO_HEALTH: HealthReport = {
  counts: { sources: 2, missing: 0, stale: 0, withoutClaims: 0, skipped: 0, unreadable: 0, newer: 0, notDownloaded: 0, rejected: 0 },
  missing: [], stale: [], withoutClaims: [], skipped: [], duplicates: [], merges: [], disagreements: [],
};

/** The page the backend serves; tests replace it to play a change. */
let served: TopicPage;
let invoked: Array<{ command: string; args: Record<string, unknown> | undefined }>;

function record(command: string, result: (args: Record<string, unknown> | undefined) => unknown) {
  setMockInvokeHandler(command, (args) => {
    invoked.push({ command, args });
    return result(args);
  });
}

function calls(command: string) {
  return invoked.filter((call) => call.command === command).map((call) => call.args);
}

function openMenu(trigger: HTMLElement) {
  act(() => {
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.pointerUp(trigger, { button: 0 });
    fireEvent.click(trigger);
  });
}

async function pick(testId: string) {
  openMenu(await screen.findByTestId("knowledge-topic-menu"));
  const item = await screen.findByTestId(testId);
  act(() => {
    fireEvent.click(item);
  });
}

async function mountTopic(page: TopicPage = PAGE) {
  served = page;
  useKnowledgeStore.getState().showTopic(page.name);
  renderWithProviders(<KnowledgeView />);
  await screen.findByTestId("knowledge-topic");
}

beforeEach(() => {
  resetKnowledgeDigestForTests();
  invoked = [];
  served = PAGE;
  completeOnce.mockReset();
  openFileMock.mockReset();
  openFileMock.mockResolvedValue(undefined);
  openUrlMock.mockReset();
  openUrlMock.mockResolvedValue(undefined);
  saveMock.mockReset();
  for (const kind of ["success", "error", "info"] as const) vi.mocked(toast[kind]).mockClear();

  useFlagStore.setState({ enabled: ["knowledge"] });
  useInboxStore.setState({ dir: "/lib/Inbox", open: false });
  useRoutingStore.setState({
    getConnectionForUseCase: () => connection,
    getModelForUseCase: () => undefined,
  } as unknown as Partial<ReturnType<typeof useRoutingStore.getState>>);
  useKnowledgeReviewStore.setState({ dismissed: [] });
  useKnowledgeStore.setState({
    open: true, topic: null, filter: "", topics: [], page: null, error: null, loading: false, briefs: {},
    overview: { sources: 0, topics: 0, claims: 0 },
    view: "topics", health: null, healthLoading: false, checking: null,
  });
  useKnowledgeDigestStore.setState({
    autoProcess: false, dailyLimit: 30, usage: { day: localDay(), count: 0 },
    status: "idle", current: null, pending: 0, savedThisSession: 0, lastError: null, retryAt: 0,
    gaveUp: 0, includeTranscripts: false, includeLibrary: false, includePdfs: true, excludedFolders: [],
    includeScans: true, scansRetried: false, ocrAvailable: null,
  });

  const overview = { sources: 2, topics: 3, claims: 9 };
  setMockInvokeHandler("knowledge_sync", () => overview);
  setMockInvokeHandler("knowledge_overview", () => overview);
  setMockInvokeHandler("knowledge_topics", (args) =>
    args?.query ? TOPICS.filter((t) => t.name.toLowerCase().includes(String(args.query).toLowerCase())) : TOPICS,
  );
  setMockInvokeHandler("knowledge_topic", (args) => ({ ...served, name: String(args?.name) }));
  record("knowledge_candidates", () => []);
  setMockInvokeHandler("knowledge_health", () => NO_HEALTH);
});

describe("a topic's actions", () => {
  it("renames the topic and stays on it", async () => {
    record("knowledge_rename_topic", (args) => String(args?.newName));
    await mountTopic();
    await pick("knowledge-action-rename");

    const input = (await screen.findByTestId("knowledge-rename-input")) as HTMLInputElement;
    expect(input.value).toBe("Solar power");
    // Nothing to do until the name is different.
    expect((screen.getByTestId("knowledge-rename-save") as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(input, { target: { value: "  Solar   electricity " } });
    fireEvent.click(screen.getByTestId("knowledge-rename-save"));

    await waitFor(() => expect(screen.queryByTestId("knowledge-rename-dialog")).toBeNull());
    expect(calls("knowledge_rename_topic")).toEqual([{ name: "Solar power", newName: "Solar electricity" }]);
    await waitFor(() => expect(screen.getByTestId("knowledge-topic").querySelector("h1")?.textContent).toBe("Solar electricity"));
  });

  it("offers a merge when the new name is another topic, and does it only when asked", async () => {
    record("knowledge_rename_topic", () => {
      throw new Error("knowledge:topic-exists");
    });
    record("knowledge_merge_topics", () => "Solar energy");
    await mountTopic();
    await pick("knowledge-action-rename");

    fireEvent.change(await screen.findByTestId("knowledge-rename-input"), { target: { value: "Solar energy" } });
    fireEvent.click(screen.getByTestId("knowledge-rename-save"));

    expect((await screen.findByTestId("knowledge-rename-exists")).textContent).toBe(
      "“Solar energy” is already a topic. Merge the two instead?",
    );
    expect(calls("knowledge_merge_topics")).toEqual([]);

    fireEvent.click(screen.getByTestId("knowledge-rename-merge"));
    await waitFor(() => expect(calls("knowledge_merge_topics")).toEqual([{ from: "Solar power", into: "Solar energy" }]));
    await waitFor(() => expect(screen.getByTestId("knowledge-topic").querySelector("h1")?.textContent).toBe("Solar energy"));
  });

  it("merges into a topic picked from all topics, never into itself", async () => {
    record("knowledge_merge_topics", () => "Solar energy");
    await mountTopic();
    await pick("knowledge-action-merge");

    const options = await screen.findAllByTestId("knowledge-merge-option");
    expect(options.map((option) => option.textContent)).toEqual(["Solar energy5 claims", "Ada Lovelace1 claim"]);
    expect((screen.getByTestId("knowledge-merge-confirm") as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(screen.getByTestId("knowledge-merge-filter"), { target: { value: "solar" } });
    await waitFor(() => expect(screen.getAllByTestId("knowledge-merge-option")).toHaveLength(1));
    fireEvent.click(screen.getByTestId("knowledge-merge-option"));
    expect(screen.getByTestId("knowledge-merge-summary").textContent).toBe(
      "Everything under “Solar power” will appear under “Solar energy”.",
    );

    fireEvent.click(screen.getByTestId("knowledge-merge-confirm"));
    await waitFor(() => expect(calls("knowledge_merge_topics")).toEqual([{ from: "Solar power", into: "Solar energy" }]));
    await waitFor(() => expect(screen.queryByTestId("knowledge-merge-dialog")).toBeNull());
  });

  it("shows a refused merge in the dialog and keeps it open", async () => {
    record("knowledge_merge_topics", () => {
      throw new Error("The records folder is read-only");
    });
    await mountTopic();
    await pick("knowledge-action-merge");
    fireEvent.click((await screen.findAllByTestId("knowledge-merge-option"))[0]);
    fireEvent.click(screen.getByTestId("knowledge-merge-confirm"));

    // In the app's words: the backend's own text is for the log.
    expect((await screen.findByRole("alert")).textContent).toBe("Could not merge “Solar power”.");
    expect(screen.getByTestId("knowledge-merge-dialog")).toBeTruthy();
  });

  it("lists the names merged into the topic, each with the way back out", async () => {
    record("knowledge_unmerge_topic", () => true);
    await mountTopic({ ...PAGE, merged: ["Photovoltaics", "PV"] });

    const merged = screen.getByTestId("knowledge-merged");
    expect(merged.textContent).toContain("Also known as:");
    const separate = within(merged).getAllByTestId("knowledge-unmerge");
    expect(separate.map((button) => button.getAttribute("aria-label"))).toEqual([
      "Separate “Photovoltaics” into a topic of its own",
      "Separate “PV” into a topic of its own",
    ]);
    // The spoken name starts with what the button shows.
    for (const button of separate) expect(button.getAttribute("aria-label")).toContain(button.textContent);

    fireEvent.click(separate[1]);
    await waitFor(() => expect(calls("knowledge_unmerge_topic")).toEqual([{ name: "PV" }]));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("“PV” is a topic of its own again."));
  });

  it("leads to the original page, and to the quoted passage on it", async () => {
    await mountTopic();

    fireEvent.click(screen.getByTestId("knowledge-source-original"));
    expect(openUrlMock).toHaveBeenLastCalledWith("https://www.example.org/panels");

    // Only a claim from the web has a passage to open there.
    const passages = screen.getAllByTestId("knowledge-claim-original");
    expect(passages).toHaveLength(1);
    fireEvent.click(passages[0]);
    expect(openUrlMock).toHaveBeenLastCalledWith(
      "https://www.example.org/panels#:~:text=production%20fell%20by%20half%20in%20December",
    );
    // The row itself still opens the copy in the library.
    expect(openFileMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getAllByTestId("knowledge-claim")[0]);
    expect(openFileMock).toHaveBeenCalledTimes(1);
  });
});

describe("where the documents disagree", () => {
  const CHECKED: TopicPage = {
    ...PAGE,
    check: {
      checkedAt: "2026-12-15T08:00:00Z",
      model: "OpenAI / gpt-x",
      claims: 2,
      outdated: false,
      contradictions: [{ a: PAGE.claims[0], b: PAGE.claims[1], why: "It cannot both halve and stay the same." }],
    },
  };

  it("asks once, stores the answer and shows the two claims side by side", async () => {
    record("knowledge_topic_withheld", () => 0);
    record("knowledge_save_topic_check", () => {
      served = CHECKED;
      return 1;
    });
    completeOnce.mockResolvedValue('{"contradictions":[{"a":1,"b":2,"why":"It cannot both halve and stay the same."}]}');
    await mountTopic();
    await pick("knowledge-action-check");

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("1 possible contradiction found."));
    expect(calls("knowledge_topic_withheld")).toEqual([{ name: "Solar power", audience: { connection: "c1" } }]);
    expect(calls("knowledge_save_topic_check")).toEqual([
      {
        name: "Solar power",
        fingerprint: "fp-1",
        check: { model: "OpenAI / gpt-x", pairs: [{ a: 0, b: 1, why: "It cannot both halve and stay the same." }] },
      },
    ]);

    const section = await screen.findByTestId("knowledge-disagreements");
    expect(within(section).getByRole("heading").textContent).toBe("Where the documents disagree");
    expect(section.textContent).toContain("An AI model's reading, not a verdict.");
    expect(section.textContent).toContain("with OpenAI / gpt-x.");
    const sides = within(section).getAllByTestId("knowledge-disagreement-side");
    expect(sides.map((side) => side.textContent)).toEqual([
      "Output halves in December.Panels in winter",
      "Output is unchanged in December.Roof survey",
    ]);
    expect(section.textContent).toContain("It cannot both halve and stay the same.");

    // Each side opens its own document at its own passage.
    fireEvent.click(sides[1]);
    expect(openFileMock).toHaveBeenCalledWith("/lib/Projects/roof.md", "roof.md", undefined, "no drop was measured in December");
  });

  it("refuses, with the reason, when a document is in a project locked to another connection", async () => {
    record("knowledge_topic_withheld", () => 1);
    await mountTopic();
    await pick("knowledge-action-check");

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Not checked: 1 of this topic's documents may not be sent to this AI connection. It is in a project locked to another connection, or it can no longer be found.",
      ),
    );
    expect(completeOnce).not.toHaveBeenCalled();
  });

  it("says when nothing was found, and when the answer could not be read", async () => {
    record("knowledge_topic_withheld", () => 0);
    record("knowledge_save_topic_check", () => 0);
    completeOnce.mockResolvedValueOnce('{"contradictions":[]}');
    await mountTopic();
    await pick("knowledge-action-check");
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("No contradictions found."));

    completeOnce.mockResolvedValueOnce("They look fine to me!");
    await pick("knowledge-action-check");
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("The model's answer could not be read. Nothing was changed."),
    );
    expect(calls("knowledge_save_topic_check")).toHaveLength(1);
  });

  it("cannot be asked of a topic with a single claim", async () => {
    await mountTopic({ ...PAGE, claims: PAGE.claims.slice(0, 1) });
    openMenu(screen.getByTestId("knowledge-topic-menu"));
    const item = await screen.findByTestId("knowledge-action-check");
    expect(item.getAttribute("aria-disabled")).toBe("true");
    expect(screen.queryByTestId("knowledge-action-clear-check")).toBeNull();
  });

  it("says a check is out of date and offers to run it again; a clean check is one quiet line", async () => {
    record("knowledge_topic_withheld", () => 0);
    record("knowledge_save_topic_check", () => 0);
    completeOnce.mockResolvedValue('{"contradictions":[]}');
    await mountTopic({ ...CHECKED, check: { ...CHECKED.check!, outdated: true } });

    expect(screen.getByTestId("knowledge-check-outdated").textContent).toContain(
      "The claims have changed since this was checked.",
    );
    served = { ...PAGE, check: { ...CHECKED.check!, contradictions: [] } };
    fireEvent.click(screen.getByTestId("knowledge-check-again"));

    await waitFor(() => expect(calls("knowledge_save_topic_check")).toHaveLength(1));
    const none = await screen.findByTestId("knowledge-check-none");
    expect(none.textContent).toContain("No contradictions found.");
    expect(screen.queryByTestId("knowledge-disagreements")).toBeNull();
  });

  it("removes a stored check", async () => {
    record("knowledge_clear_topic_check", () => {
      served = PAGE;
      return true;
    });
    await mountTopic(CHECKED);
    await pick("knowledge-action-clear-check");
    await waitFor(() => expect(calls("knowledge_clear_topic_check")).toEqual([{ name: "Solar power" }]));
    await waitFor(() => expect(screen.queryByTestId("knowledge-disagreements")).toBeNull());
  });
});

describe("exporting a topic", () => {
  it("writes one HTML file where the user says, with places given relative to the library", async () => {
    record("write_file", () => undefined);
    saveMock.mockResolvedValue("/Users/peter/Desktop/Solar power.html");
    await mountTopic();
    await pick("knowledge-action-export");

    await waitFor(() => expect(calls("write_file")).toHaveLength(1));
    expect(saveMock.mock.calls[0][0].defaultPath).toBe("Solar power.html");
    const written = calls("write_file")[0] as { path: string; content: string };
    expect(written.path).toBe("/Users/peter/Desktop/Solar power.html");
    expect(written.content.startsWith("<!doctype html>")).toBe(true);
    expect(written.content).toContain("<h1>Solar power</h1>");
    expect(written.content).toContain('<span class="place">Inbox/panels.html</span>');
    expect(written.content).not.toContain("/lib/");
    expect(toast.success).toHaveBeenCalledWith("Exported “Solar power.html”", expect.anything());
  });

  it("writes nothing when the dialog is cancelled, and says so when the file cannot be written", async () => {
    record("write_file", () => {
      throw new Error("Permission denied");
    });
    saveMock.mockResolvedValueOnce(null);
    await mountTopic();
    await pick("knowledge-action-export");
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1));
    expect(calls("write_file")).toEqual([]);

    saveMock.mockResolvedValueOnce("/tmp/x.html");
    await pick("knowledge-action-export");
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Could not export the topic: Permission denied"));
  });
});

describe("the review list", () => {
  const src = (id: string, title: string, extra: Partial<SourceRef> = {}): SourceRef => ({
    id, title, url: null, kind: "markdown", digestedAt: "2026-12-01T10:00:00Z", path: `/lib/Inbox/${id}.md`,
    stale: false, missing: false, ...extra,
  });
  const HEALTH: HealthReport = {
    counts: { sources: 12, missing: 2, stale: 1, withoutClaims: 1, skipped: 250, unreadable: 0, newer: 3, notDownloaded: 1, rejected: 0 },
    missing: [
      { source: src("m1", "Deleted capture", { path: null, missing: true }), claims: 4 },
      { source: src("m2", "Another one gone", { path: null, missing: true }), claims: 0 },
    ],
    stale: [{ source: src("s1", "Roof survey", { stale: true }), claims: 2 }],
    withoutClaims: [{ source: src("w1", "A poem"), claims: 0 }],
    skipped: [
      { id: "k1", title: "Scan of a letter", reason: "no-text", skippedAt: "2026-12-02T10:00:00Z", path: "/lib/Inbox/letter.pdf" },
      { id: "k2", title: "Cookie wall", reason: "something-new", skippedAt: "2026-12-02T10:00:00Z", path: null },
    ],
    duplicates: [
      { keep: "Solar energy", merge: "Solar energies", reason: "plural" },
      { keep: "United Nations", merge: "UN", reason: "acronym" },
    ],
    merges: [{ name: "Photovoltaics", into: "Solar power" }],
    disagreements: [{ topic: "Solar power", count: 2, checkedAt: "2026-12-15T08:00:00Z", outdated: true }],
  };

  async function mountReview(health: HealthReport = HEALTH) {
    let current = health;
    record("knowledge_health", () => current);
    renderWithProviders(<KnowledgeView />);
    fireEvent.click(await screen.findByTestId("knowledge-view-review"));
    await screen.findByTestId("knowledge-review");
    return {
      serve: (next: HealthReport) => {
        current = next;
      },
    };
  }

  it("says so when nothing needs a look", async () => {
    await mountReview(NO_HEALTH);
    expect(screen.getByTestId("knowledge-review-empty").textContent).toContain("Nothing needs a look");
    // The reading controls belong to the topics; this list is about what was read.
    expect(screen.queryByTestId("knowledge-digest-status")).toBeNull();
  });

  it("lists each kind of thing with how many there are, also beyond the rows it shows", async () => {
    await mountReview();

    expect(screen.queryByTestId("knowledge-review-empty")).toBeNull();
    const heading = (testId: string) => within(screen.getByTestId(testId)).getByRole("heading").textContent;
    expect(heading("knowledge-review-duplicates")).toBe("Possibly the same topic 2");
    expect(heading("knowledge-review-disagreements")).toBe("Documents that disagree 1");
    expect(heading("knowledge-review-stale")).toBe("Changed since they were read 1");
    expect(heading("knowledge-review-missing")).toBe("No longer in the library 2");
    expect(heading("knowledge-review-without-claims")).toBe("Read, with nothing kept 1");
    expect(heading("knowledge-review-skipped")).toBe("Set aside 250");
    expect(heading("knowledge-review-merges")).toBe("Merged topics 1");

    const skipped = screen.getByTestId("knowledge-review-skipped");
    expect(skipped.textContent).toContain("A scan or pictures: no text in the PDF");
    // A reason this build does not know is shown as stored, not hidden.
    expect(skipped.textContent).toContain("something-new");
    expect(skipped.textContent).toContain("and 248 more");

    expect(screen.getByTestId("knowledge-review-disagreements").textContent).toContain(
      "2 contradictions · claims changed since the check",
    );
    const records = screen.getByTestId("knowledge-review-records");
    expect(records.textContent).toContain("1 record has not been downloaded from iCloud yet.");
    expect(records.textContent).toContain("3 records were written by a newer version of Notesage and are not shown.");
  });

  it("merges a suggested pair into the more used name", async () => {
    record("knowledge_merge_topics", () => "Solar energy");
    await mountReview();
    const merge = within(screen.getByTestId("knowledge-review-duplicates")).getAllByTestId("knowledge-review-merge");
    expect(merge[0].textContent).toBe("Merge into “Solar energy”");

    fireEvent.click(merge[0]);
    await waitFor(() => expect(calls("knowledge_merge_topics")).toEqual([{ from: "Solar energies", into: "Solar energy" }]));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("“Solar energies” is now part of “Solar energy”."));
    // The list is asked for again: the pair is gone at the source.
    await waitFor(() => expect(calls("knowledge_health").length).toBeGreaterThan(1));
  });

  it("remembers “not the same”, so the suggestion does not come back", async () => {
    await mountReview();
    const section = () => screen.queryByTestId("knowledge-review-duplicates");
    fireEvent.click(within(section()!).getAllByTestId("knowledge-review-not-same")[1]);

    expect(within(section()!).getAllByTestId("knowledge-review-merge")).toHaveLength(1);
    expect(useKnowledgeReviewStore.getState().isDismissed("UN", "United Nations")).toBe(true);
    expect(calls("knowledge_merge_topics")).toEqual([]);

    fireEvent.click(within(section()!).getByTestId("knowledge-review-not-same"));
    expect(section()).toBeNull();
  });

  it("forgets a missing document only after asking: what it said cannot be read again", async () => {
    record("knowledge_forget_source", () => undefined);
    await mountReview();
    const missing = screen.getByTestId("knowledge-review-missing");
    // Nothing to open: the document is gone.
    expect(within(missing).queryByTestId("knowledge-review-document")).toBeNull();

    const forget = within(missing).getAllByTestId("knowledge-review-forget")[0];
    fireEvent.click(forget);
    const dialog = await screen.findByRole("alertdialog");
    expect(calls("knowledge_forget_source")).toEqual([]);
    expect(dialog.textContent).toContain("Forget what “");
    expect(dialog.textContent).toContain("cannot be read from it again");

    // Cancelled: nothing is forgotten.
    fireEvent.click(within(dialog).getByText("Cancel"));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(calls("knowledge_forget_source")).toEqual([]);

    fireEvent.click(forget);
    await screen.findByRole("alertdialog");
    fireEvent.click(screen.getByTestId("knowledge-review-forget-all-confirm"));
    await waitFor(() => expect(calls("knowledge_forget_source")).toEqual([{ id: "m1" }]));
  });

  it("forgets all the missing documents after one question", async () => {
    record("knowledge_forget_source", () => undefined);
    await mountReview();
    const missing = screen.getByTestId("knowledge-review-missing");

    const all = within(missing).getByTestId("knowledge-review-forget-all");
    expect(all.textContent).toBe("Forget all");
    fireEvent.click(all);
    expect(calls("knowledge_forget_source")).toEqual([]);
    expect((await screen.findByRole("alertdialog")).textContent).toContain("Forget 2 missing documents?");
    fireEvent.click(screen.getByTestId("knowledge-review-forget-all-confirm"));
    await waitFor(() => expect(calls("knowledge_forget_source")).toEqual([{ id: "m1" }, { id: "m2" }]));
  });

  it("does not say \"all\" when only some of the missing documents are listed", async () => {
    record("knowledge_forget_source", () => undefined);
    await mountReview({ ...HEALTH, counts: { ...HEALTH.counts, missing: 340 } });

    const all = within(screen.getByTestId("knowledge-review-missing")).getByTestId("knowledge-review-forget-all");
    expect(all.textContent).toBe("Forget the 2 listed");
    fireEvent.click(all);
    expect((await screen.findByRole("alertdialog")).textContent).toContain("Forget 2 missing documents?");
  });

  it("names each action so that saying what the button shows finds it", async () => {
    await mountReview();
    const review = screen.getByTestId("knowledge-review");
    const buttons = within(review)
      .getAllByRole("button")
      .filter((button) => button.hasAttribute("aria-label") && button.getAttribute("data-testid") !== "knowledge-review-document");
    expect(buttons.length).toBeGreaterThan(5);
    for (const button of buttons) {
      // Speech input matches without regard to case.
      expect(button.getAttribute("aria-label")?.toLowerCase()).toContain(button.textContent?.toLowerCase());
    }
  });

  it("offers a set-aside document to the model again", async () => {
    record("knowledge_forget_source", () => undefined);
    await mountReview();

    fireEvent.click(within(screen.getByTestId("knowledge-review-skipped")).getAllByTestId("knowledge-review-try-again")[0]);
    await waitFor(() => expect(calls("knowledge_forget_source")).toEqual([{ id: "k1" }]));
    // Nothing was kept from it, so there was nothing to ask about.
    expect(screen.queryByRole("alertdialog")).toBeNull();

    // A document that is still there can be opened from the list.
    fireEvent.click(within(screen.getByTestId("knowledge-review-skipped")).getByTestId("knowledge-review-document"));
    expect(openFileMock).toHaveBeenCalledWith("/lib/Inbox/letter.pdf", "letter.pdf");
  });

  // "Read again" forgets the record, and the deletion syncs. The list also
  // holds documents the reading scope will never offer again (a folder left
  // out and kept, the whole-library switch now off, a project locked to
  // another connection), and for those the claims do not come back.
  describe("Read again", () => {
    const realRun = useKnowledgeDigestStore.getState().run;
    const run = vi.fn<(options?: { manual?: boolean }) => Promise<void>>();

    beforeEach(() => {
      run.mockReset();
      run.mockResolvedValue(undefined);
      useKnowledgeDigestStore.setState({ run });
    });
    afterEach(() => {
      useKnowledgeDigestStore.setState({ run: realRun });
    });

    const readAgainIn = (section: string) => within(screen.getByTestId(section)).getByTestId("knowledge-review-readAgain");

    it("asks first for a document with claims, in words that say what goes and what comes back", async () => {
      record("knowledge_forget_source", () => undefined);
      await mountReview();

      fireEvent.click(readAgainIn("knowledge-review-stale"));
      const dialog = await screen.findByRole("alertdialog");

      expect(calls("knowledge_forget_source")).toEqual([]);
      expect(run).not.toHaveBeenCalled();
      expect(dialog.textContent).toContain("Read “Roof survey” again?");
      expect(dialog.textContent).toContain("The summary, the topics and the 2 claims learned from this document are removed first");
      expect(dialog.textContent).toContain("on all your devices");
      expect(dialog.textContent).toContain("read again only if it is still among the documents Knowledge reads");
      // The button that forgets is not the one Return presses.
      const cancel = within(dialog).getByText("Cancel");
      const confirm = within(dialog).getByTestId("knowledge-review-read-again-confirm");
      expect(confirm.textContent).toBe("Forget and read again");
      await waitFor(() => expect(document.activeElement).toBe(cancel));
      expect(document.activeElement).not.toBe(confirm);
    });

    it("says one claim in the singular", async () => {
      await mountReview({ ...HEALTH, stale: [{ source: src("s1", "Roof survey", { stale: true }), claims: 1 }] });

      fireEvent.click(readAgainIn("knowledge-review-stale"));

      expect((await screen.findByRole("alertdialog")).textContent).toContain("the 1 claim learned from this document");
    });

    it("forgets nothing, and reads nothing, when the answer is Cancel", async () => {
      record("knowledge_forget_source", () => undefined);
      await mountReview();

      fireEvent.click(readAgainIn("knowledge-review-stale"));
      const dialog = await screen.findByRole("alertdialog");
      fireEvent.click(within(dialog).getByText("Cancel"));

      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      expect(calls("knowledge_forget_source")).toEqual([]);
      expect(run).not.toHaveBeenCalled();
    });

    it("on a yes, forgets the record and starts a reading pass the way Read now does", async () => {
      record("knowledge_forget_source", () => undefined);
      await mountReview();

      fireEvent.click(readAgainIn("knowledge-review-stale"));
      await screen.findByRole("alertdialog");
      fireEvent.click(screen.getByTestId("knowledge-review-read-again-confirm"));

      await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
      expect(calls("knowledge_forget_source")).toEqual([{ id: "s1" }]);
      // Started by hand: it runs with automatic reading off, as Read now does.
      expect(run).toHaveBeenCalledWith({ manual: true });
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    });

    it("reads a document with no claims again at one click: there is only a summary to lose", async () => {
      record("knowledge_forget_source", () => undefined);
      await mountReview();

      fireEvent.click(readAgainIn("knowledge-review-without-claims"));

      await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
      expect(screen.queryByRole("alertdialog")).toBeNull();
      expect(calls("knowledge_forget_source")).toEqual([{ id: "w1" }]);
      expect(run).toHaveBeenCalledWith({ manual: true });
    });

    it("starts no pass when the record could not be forgotten, and says so", async () => {
      record("knowledge_forget_source", () => {
        throw new Error("Knowledge DB: disk I/O error");
      });
      await mountReview();

      fireEvent.click(readAgainIn("knowledge-review-without-claims"));

      await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Could not forget “A poem”."));
      expect(run).not.toHaveBeenCalled();
    });

    it("does not let a pass that fails to start go unhandled", async () => {
      // An unhandled rejection fails the whole run, so passing is the check.
      record("knowledge_forget_source", () => undefined);
      run.mockRejectedValue(new Error("localStorage quota"));
      await mountReview();

      fireEvent.click(readAgainIn("knowledge-review-without-claims"));

      await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(toast.error).not.toHaveBeenCalled();
    });
  });

  it("separates a merged name, and opens a topic from the list and comes back to it", async () => {
    record("knowledge_unmerge_topic", () => true);
    await mountReview();

    fireEvent.click(within(screen.getByTestId("knowledge-review-merges")).getByTestId("knowledge-review-unmerge"));
    await waitFor(() => expect(calls("knowledge_unmerge_topic")).toEqual([{ name: "Photovoltaics" }]));

    fireEvent.click(within(screen.getByTestId("knowledge-review-disagreements")).getByTestId("knowledge-review-topic"));
    await screen.findByTestId("knowledge-topic");
    expect(screen.getByTestId("knowledge-back").textContent).toBe("Back to review");
    fireEvent.click(screen.getByTestId("knowledge-back"));
    expect(await screen.findByTestId("knowledge-review")).toBeTruthy();

    // Escape: review → topics → out.
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(useKnowledgeStore.getState().view).toBe("topics");
    expect(useKnowledgeStore.getState().open).toBe(true);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(useKnowledgeStore.getState().open).toBe(false);
  });

  it("is reachable when nothing has been learned yet, which is when “why not?” is asked", async () => {
    setMockInvokeHandler("knowledge_overview", () => ({ sources: 0, topics: 0, claims: 0 }));
    setMockInvokeHandler("knowledge_sync", () => ({ sources: 0, topics: 0, claims: 0 }));
    await mountReview({ ...NO_HEALTH, counts: { ...NO_HEALTH.counts, sources: 0, skipped: 1 }, skipped: [HEALTH.skipped[0]] });
    expect(screen.getByTestId("knowledge-review-skipped").textContent).toContain("Scan of a letter");
    expect(screen.queryByTestId("knowledge-empty")).toBeNull();
  });
});

describe("what is read", () => {
  async function mountList() {
    renderWithProviders(<KnowledgeView />);
    await screen.findByTestId("knowledge-scope");
  }
  const toggle = (testId: string) => screen.getByTestId(testId);

  it("is the Inbox and its PDFs until switched wider", async () => {
    await mountList();
    expect(toggle("knowledge-scope-transcripts").getAttribute("aria-checked")).toBe("false");
    expect(toggle("knowledge-scope-library").getAttribute("aria-checked")).toBe("false");
    expect(toggle("knowledge-scope-pdfs").getAttribute("aria-checked")).toBe("true");
  });

  it("asks before reading the whole library, naming where the text goes; cancelling changes nothing", async () => {
    await mountList();

    fireEvent.click(toggle("knowledge-scope-library"));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("Read every document in the library?");
    expect(dialog.textContent).toContain("It goes to “OpenAI”, the connection used for Agent Tasks.");
    expect(useKnowledgeDigestStore.getState().includeLibrary).toBe(false);

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(useKnowledgeDigestStore.getState().includeLibrary).toBe(false);

    fireEvent.click(toggle("knowledge-scope-library"));
    fireEvent.click(await screen.findByTestId("knowledge-scope-confirm"));
    await waitFor(() => expect(useKnowledgeDigestStore.getState().includeLibrary).toBe(true));
    // What is waiting is counted again, now across the library.
    await waitFor(() =>
      expect(calls("knowledge_candidates").some((args) => (args?.folders as unknown[]).length === 2)).toBe(true),
    );
  });

  it("asks before reading transcripts, and says that other people's words are in them", async () => {
    await mountList();
    fireEvent.click(toggle("knowledge-scope-transcripts"));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("including what other people said in them");
    fireEvent.click(within(dialog).getByTestId("knowledge-scope-confirm"));
    await waitFor(() => expect(useKnowledgeDigestStore.getState().includeTranscripts).toBe(true));
  });

  it("narrows without asking", async () => {
    useKnowledgeDigestStore.setState({ includeLibrary: true, includeTranscripts: true });
    await mountList();

    fireEvent.click(toggle("knowledge-scope-library"));
    fireEvent.click(toggle("knowledge-scope-pdfs"));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    const state = useKnowledgeDigestStore.getState();
    expect(state.includeLibrary).toBe(false);
    expect(state.includePdfs).toBe(false);
    expect(state.includeTranscripts).toBe(true);
  });

  it("has no switch for scanned PDFs where the system cannot recognise text", async () => {
    record("ocr_available", () => false);
    await mountList();
    await waitFor(() => expect(calls("ocr_available")).toHaveLength(1));
    expect(screen.queryByTestId("knowledge-scope-scans")).toBeNull();
  });

  it("offers scanned PDFs where it can, on to begin with, and only while PDFs are read at all", async () => {
    record("ocr_available", () => true);
    await mountList();

    const scans = await screen.findByTestId("knowledge-scope-scans");
    expect(scans.getAttribute("aria-checked")).toBe("true");
    // It says where the reading happens and what it costs.
    expect(screen.getByTestId("knowledge-scope").textContent).toContain("turned into text on this Mac, up to 40 pages");
    // Where the recognised text goes next is said where the switch is.
    expect(screen.getByTestId("knowledge-scope").textContent).toContain("That text then goes to your AI connection");

    fireEvent.click(scans);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(useKnowledgeDigestStore.getState().includeScans).toBe(false);
    expect(toggle("knowledge-scope-scans").getAttribute("aria-checked")).toBe("false");

    fireEvent.click(toggle("knowledge-scope-pdfs"));
    expect(screen.queryByTestId("knowledge-scope-scans")).toBeNull();
  });

  it("leaves a folder out of the reading, and reads it again when asked", async () => {
    setMockInvokeHandler("open_folder_dialog", () => "/lib/Diary");
    record("knowledge_folder_sources", () => 0);
    await mountList();
    expect(screen.queryByTestId("knowledge-excluded-folder")).toBeNull();

    fireEvent.click(screen.getByTestId("knowledge-exclude-add"));

    const row = await screen.findByTestId("knowledge-excluded-folder");
    // Named by its place in the library, not on the disk.
    expect(row.textContent).toContain("Diary");
    expect(row.textContent).not.toContain("/lib");
    expect(useKnowledgeDigestStore.getState().excludedFolders).toEqual(["/lib/Diary"]);
    await waitFor(() => expect(vi.mocked(toast.success)).toHaveBeenCalledWith("“Diary” is no longer read."));
    // Nothing was read there, so there is nothing to ask about.
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await waitFor(() =>
      expect(calls("knowledge_candidates").some((args) => (args?.options as { exclude: string[] }).exclude[0] === "/lib/Diary")).toBe(true),
    );

    fireEvent.click(within(row).getByRole("button", { name: "Read “Diary” again" }));
    await waitFor(() => expect(screen.queryByTestId("knowledge-excluded-folder")).toBeNull());
    expect(useKnowledgeDigestStore.getState().excludedFolders).toEqual([]);
  });

  it("offers to forget what was already read in a folder that is left out", async () => {
    setMockInvokeHandler("open_folder_dialog", () => "/lib/Clients/Acme/");
    record("knowledge_folder_sources", () => 4);
    record("knowledge_forget_folder", () => 4);
    await mountList();

    fireEvent.click(screen.getByTestId("knowledge-exclude-add"));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("Forget what was read in “Clients/Acme”?");
    expect(dialog.textContent).toContain("4 documents in this folder were read before.");
    // Left out already: the question is only about what was learned.
    expect(useKnowledgeDigestStore.getState().excludedFolders).toEqual(["/lib/Clients/Acme"]);

    fireEvent.click(within(dialog).getByRole("button", { name: "Keep" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(calls("knowledge_forget_folder")).toHaveLength(0);
    expect(useKnowledgeDigestStore.getState().excludedFolders).toEqual(["/lib/Clients/Acme"]);
  });

  it("forgets a left-out folder's documents when told to", async () => {
    setMockInvokeHandler("open_folder_dialog", () => "/lib/Diary");
    record("knowledge_folder_sources", () => 1);
    record("knowledge_forget_folder", () => 1);
    await mountList();

    fireEvent.click(screen.getByTestId("knowledge-exclude-add"));
    fireEvent.click(await screen.findByTestId("knowledge-exclude-forget"));

    await waitFor(() => expect(calls("knowledge_forget_folder")).toEqual([{ folder: "/lib/Diary" }]));
    await waitFor(() => expect(vi.mocked(toast.success)).toHaveBeenCalledWith("Forgot 1 document."));
  });

  it("says why a folder cannot be left out, and lists nothing", async () => {
    let chosen: string | null = "/lib";
    setMockInvokeHandler("open_folder_dialog", () => chosen);
    record("knowledge_folder_sources", () => 0);
    await mountList();
    const add = screen.getByTestId("knowledge-exclude-add");

    fireEvent.click(add);
    await waitFor(() => expect(vi.mocked(toast.info)).toHaveBeenCalledTimes(1));
    expect(vi.mocked(toast.info).mock.calls[0][0]).toContain("holds the Inbox");

    chosen = "/elsewhere";
    await waitFor(() => expect((add as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(add);
    await waitFor(() => expect(vi.mocked(toast.info)).toHaveBeenCalledTimes(2));
    expect(vi.mocked(toast.info).mock.calls[1][0]).toContain("not in the library");

    // Closing the folder dialog is not an answer.
    chosen = null;
    await waitFor(() => expect((add as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(add);
    await waitFor(() => expect((add as HTMLButtonElement).disabled).toBe(false));

    expect(useKnowledgeDigestStore.getState().excludedFolders).toEqual([]);
    expect(calls("knowledge_folder_sources")).toHaveLength(0);
    expect(screen.queryByTestId("knowledge-excluded-folder")).toBeNull();
  });

  it("words the status for more than the Inbox, and says when documents were left alone", async () => {
    useKnowledgeDigestStore.setState({ includeLibrary: true, autoProcess: true });
    record("knowledge_candidates", () =>
      Array.from({ length: 3 }, (_, i) => ({ path: `/lib/Notes/${i}.md`, title: `Note ${i}`, kind: "markdown", id: `n${i}`, size: 1, modifiedMs: i })),
    );
    // No model call in this test: only the wording is under test.
    useRoutingStore.setState({
      getConnectionForUseCase: () => null,
      getModelForUseCase: () => undefined,
    } as unknown as Partial<ReturnType<typeof useRoutingStore.getState>>);
    await mountList();

    await waitFor(() => expect(useKnowledgeDigestStore.getState().pending).toBe(3));
    act(() => useKnowledgeDigestStore.setState({ status: "idle", gaveUp: 2 }));
    const line = screen.getByTestId("knowledge-status-line");
    expect(line.textContent).toContain("3 documents not read yet");
    expect(line.textContent).not.toContain("Inbox");
    expect(screen.getByTestId("knowledge-gave-up").textContent).toBe(
      "2 documents keep failing with this AI connection and are left for now.",
    );
  });
});

describe("a claim from a PDF", () => {
  const SCAN: SourceRef = {
    id: "h3", title: "Annual report 1998", url: null, kind: "pdf",
    digestedAt: "2026-12-12T09:00:00Z", path: "/lib/Inbox/report-1998.pdf", stale: false, missing: false,
    recognized: true,
  };
  const SCANNED: TopicPage = {
    ...PAGE,
    claims: [
      { text: "A dividend of 4 kronor was proposed.", quote: "proposes a dividend of 4 kronor", start: 900, page: 7, source: SCAN },
      PAGE.claims[1],
    ],
    sources: [SCAN, NOTE],
  };

  it("says which page the quote is on, and that a scan was read by text recognition", async () => {
    await mountTopic(SCANNED);
    const claims = screen.getAllByTestId("knowledge-claim");
    expect(within(claims[0]).getByTestId("knowledge-claim-page").textContent).toBe(" · p. 7");
    // A note has no pages.
    expect(within(claims[1]).queryByTestId("knowledge-claim-page")).toBeNull();

    const topic = screen.getByTestId("knowledge-topic");
    expect(topic.textContent).toContain("Read with text recognition");
    // Said once, for the scan — not for the note beside it.
    expect(topic.textContent?.split("Read with text recognition")).toHaveLength(2);
  });

  it("opens the PDF with the quote and the page, so a scan can be opened at the page", async () => {
    await mountTopic(SCANNED);
    fireEvent.click(screen.getAllByTestId("knowledge-claim")[0]);
    expect(openFileMock).toHaveBeenCalledWith(
      "/lib/Inbox/report-1998.pdf",
      "report-1998.pdf",
      undefined,
      "proposes a dividend of 4 kronor\0p7",
    );
    // A claim without a page travels as before.
    fireEvent.click(screen.getAllByTestId("knowledge-claim")[1]);
    expect(openFileMock).toHaveBeenLastCalledWith("/lib/Projects/roof.md", "roof.md", undefined, "no drop was measured in December");
  });
});
