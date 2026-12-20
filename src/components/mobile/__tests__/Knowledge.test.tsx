// @vitest-environment jsdom
import "@/test/tauri-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import {
  renderWithProviders,
  screen,
  waitFor,
  fireEvent,
  within,
  setMockInvokeHandler,
} from "@/test/component-harness";
import { useMobileStore } from "@/stores/mobile-store";
import {
  KNOWLEDGE_ALIASES_DIR,
  KNOWLEDGE_SOURCES_DIR,
  usePhoneKnowledgeStore,
} from "@/stores/phone-knowledge-store";
import { clearArticleMetaCache } from "@/lib/article-meta-cache";
import { HomeFolders } from "@/components/mobile/HomeFolders";
import { KnowledgeTopicPage } from "@/components/mobile/KnowledgeTopicPage";
import { KnowledgeTopics } from "@/components/mobile/KnowledgeTopics";
import { LibraryBrowser } from "@/components/mobile/LibraryBrowser";
import { Reader } from "@/components/mobile/Reader";

vi.mock("@/components/editor/viewers/PdfViewer", () => ({
  PdfViewer: ({ fileName }: { fileName: string }) => <div>pdf-viewer:{fileName}</div>,
}));

/** Mirrors MobileApp's screen switch without ThemeProvider (avoids matchMedia). */
function Shell() {
  const openDoc = useMobileStore((s) => s.openDoc);
  const homeEditorOpen = useMobileStore((s) => s.homeEditorOpen);
  const knowledgeOpen = useMobileStore((s) => s.knowledgeOpen);
  const knowledgeTopic = useMobileStore((s) => s.knowledgeTopic);
  if (homeEditorOpen) return <HomeFolders />;
  if (openDoc) return <Reader key={openDoc.relPath} />;
  if (knowledgeOpen) {
    return knowledgeTopic !== null ? <KnowledgeTopicPage key={knowledgeTopic} name={knowledgeTopic} /> : <KnowledgeTopics />;
  }
  return <LibraryBrowser />;
}

const invokeMock = vi.mocked(invoke);
const id = (letter: string) => letter.repeat(64);

const RECORDS: Record<string, unknown> = {
  [id("a")]: {
    version: 1,
    id: id("a"),
    path: "Inbox/sun.md",
    title: "The sun and the grid",
    kind: "markdown",
    digestedAt: "2026-12-01T10:00:00Z",
    topics: [
      { name: "Solar power", kind: "concept" },
      { name: "Sverige", kind: "place" },
    ],
    claims: [
      { text: "Panels got cheaper.", quote: "Prices fell by half in ten years.", start: 0, topics: ["Solar power"] },
      { text: "Winters are dark.", quote: "There is little light in December.", start: 40, topics: ["Sverige"] },
    ],
  },
  [id("b")]: {
    version: 1,
    id: id("b"),
    path: "/Users/someone/Projects/plan.md",
    title: "A plan kept elsewhere",
    kind: "markdown",
    digestedAt: "2026-12-05T10:00:00Z",
    topics: [{ name: "Solar power", kind: "concept" }],
    claims: [{ text: "Storage is the hard part.", quote: "Batteries cost more than panels.", start: 0, topics: ["Solar power"] }],
  },
};

function mountLibrary(records: Record<string, unknown> = RECORDS, inCloud: string[] = []): void {
  setMockInvokeHandler("ios_list_directory", (args) => {
    const dir = (args as { relPath: string }).relPath;
    if (dir === KNOWLEDGE_SOURCES_DIR) {
      return Object.keys(records).map((name) => ({
        name: `${name}.json`,
        path: `${dir}/${name}.json`,
        is_directory: false,
        hidden: false,
        modified: 1,
      }));
    }
    if (dir === KNOWLEDGE_ALIASES_DIR) throw new Error("No such folder");
    if (dir === "") return [{ name: "Inbox", path: "Inbox", is_directory: true, hidden: false }];
    return [];
  });
  setMockInvokeHandler("ios_read_file", (args) => {
    const path = (args as { relPath: string }).relPath;
    if (path === "Inbox/sun.md") return "# The sun and the grid\n\nPrices fell by half in ten years.";
    const name = path.slice(KNOWLEDGE_SOURCES_DIR.length + 1, -".json".length);
    if (inCloud.includes(name) || !(name in records)) throw new Error("not readable");
    return JSON.stringify(records[name]);
  });
  setMockInvokeHandler("ios_ensure_downloaded", () => "downloading");
  setMockInvokeHandler("ios_stat_file", () => ({ size: 100, modified: 1 }));
  setMockInvokeHandler("render_markdown_fragment", () => "<h1>The sun and the grid</h1><p>Prices fell by half in ten years.</p>");
}

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  useMobileStore.getState().reset();
  usePhoneKnowledgeStore.getState().reset();
  invokeMock.mockClear();
  useMobileStore.setState({ grantState: "granted", libraryName: "Notesage", libraryKind: "container" });
  setMockInvokeHandler("ios_article_card_meta", () => null);
  clearArticleMetaCache();
  mountLibrary();
});

describe("Knowledge on the phone", () => {
  it("is offered on Home when the library holds some", async () => {
    renderWithProviders(<Shell />);
    fireEvent.click(await screen.findByRole("button", { name: "Knowledge" }));
    expect(await screen.findByTestId("phone-knowledge")).toBeTruthy();
    expect(useMobileStore.getState().knowledgeOpen).toBe(true);
  });

  it("is not offered in a library the Mac never read in, or inside a folder", async () => {
    mountLibrary({});
    const first = renderWithProviders(<Shell />);
    await waitFor(() => expect(usePhoneKnowledgeStore.getState().available).toBe(false));
    expect(screen.queryByRole("button", { name: "Knowledge" })).toBeNull();
    first.unmount();

    mountLibrary();
    useMobileStore.setState({ folderStack: [{ relPath: "Inbox", name: "Inbox" }] });
    usePhoneKnowledgeStore.setState({ available: true });
    renderWithProviders(<Shell />);
    await screen.findByRole("button", { name: /back/i });
    expect(screen.queryByRole("button", { name: "Knowledge" })).toBeNull();
  });

  it("lists the topics, most used first, with what kind of thing each is and how much is known", async () => {
    useMobileStore.setState({ knowledgeOpen: true });
    renderWithProviders(<Shell />);
    const rows = await screen.findAllByTestId("phone-knowledge-topic");
    expect(rows.map((row) => row.textContent)).toEqual([
      "Solar powerIdea · 2 documents · 2 claims",
      "SverigePlace · 1 document · 1 claim",
    ]);
    expect(screen.getByText("From 2 documents read on your Mac.")).toBeTruthy();
  });

  it("narrows the list to the topics whose name matches", async () => {
    useMobileStore.setState({ knowledgeOpen: true });
    renderWithProviders(<Shell />);
    await screen.findAllByTestId("phone-knowledge-topic");
    fireEvent.click(screen.getByRole("button", { name: /search/i }));
    const input = screen.getByRole("searchbox");
    fireEvent.change(input, { target: { value: "  SVER " } });
    expect(screen.getAllByTestId("phone-knowledge-topic").map((row) => row.textContent)).toEqual([
      "SverigePlace · 1 document · 1 claim",
    ]);
    fireEvent.change(input, { target: { value: "wind" } });
    expect(screen.queryAllByTestId("phone-knowledge-topic")).toHaveLength(0);
    expect(screen.getByText("No topic matches “wind”.")).toBeTruthy();
  });

  it("says when some of the Mac's notes have not reached the phone yet", async () => {
    mountLibrary(RECORDS, [id("b")]);
    useMobileStore.setState({ knowledgeOpen: true });
    renderWithProviders(<Shell />);
    expect((await screen.findByTestId("phone-knowledge-partial")).textContent).toBe(
      "The notes on 1 document are still downloading from iCloud.",
    );
    expect(screen.getByText("From 1 document read on your Mac.")).toBeTruthy();
  });

  it("says there is nothing yet when every record is one that set a document aside", async () => {
    mountLibrary({ [id("c")]: { version: 1, id: id("c"), path: "Inbox/scan.pdf", skipped: "no text" } });
    useMobileStore.setState({ knowledgeOpen: true });
    renderWithProviders(<Shell />);
    expect(await screen.findByText("Nothing here yet")).toBeTruthy();
  });

  it("offers to try again when the records cannot be listed", async () => {
    setMockInvokeHandler("ios_list_directory", () => {
      throw new Error("iCloud is unavailable");
    });
    useMobileStore.setState({ knowledgeOpen: true });
    renderWithProviders(<Shell />);
    expect(await screen.findByText(/iCloud is unavailable/)).toBeTruthy();
    mountLibrary();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findAllByTestId("phone-knowledge-topic")).toHaveLength(2);
  });

  it("shows a topic: each claim with the passage it rests on and the document it came from", async () => {
    useMobileStore.setState({ knowledgeOpen: true });
    renderWithProviders(<Shell />);
    fireEvent.click((await screen.findAllByTestId("phone-knowledge-topic"))[0]);

    const page = await screen.findByTestId("phone-knowledge-page");
    expect(within(page).getByRole("heading", { level: 1 }).textContent).toBe("Solar power");
    expect(within(page).getByText("Idea · 2 documents · 2 claims")).toBeTruthy();
    const claims = within(page).getAllByTestId("phone-knowledge-claim");
    // Newest document first.
    expect(claims.map((claim) => claim.querySelector("p")?.textContent)).toEqual([
      "Storage is the hard part.",
      "Panels got cheaper.",
    ]);
    expect(claims.map((claim) => claim.querySelector("blockquote")?.textContent)).toEqual([
      "Batteries cost more than panels.",
      "Prices fell by half in ten years.",
    ]);
    // A document outside the library is named, and is not something to tap.
    expect(within(claims[0]).queryByRole("button")).toBeNull();
    expect(within(claims[0]).getByText("A plan kept elsewhere")).toBeTruthy();
    expect(within(claims[1]).getByRole("button", { name: "Open “The sun and the grid”" })).toBeTruthy();
    const sources = within(page).getAllByTestId("phone-knowledge-source");
    expect(sources).toHaveLength(2);
    expect(sources[0].textContent).toContain("Not in this library");
    expect(within(sources[0]).queryByRole("button")).toBeNull();
  });

  it("opens the document a claim came from, and comes back to the topic, the list and Home", async () => {
    renderWithProviders(<Shell />);
    fireEvent.click(await screen.findByRole("button", { name: "Knowledge" }));
    fireEvent.click((await screen.findAllByTestId("phone-knowledge-topic"))[0]);
    fireEvent.click(await screen.findByRole("button", { name: "Open “The sun and the grid”" }));

    expect(useMobileStore.getState().openDoc).toEqual({
      relPath: "Inbox/sun.md",
      name: "sun.md",
      title: "The sun and the grid",
    });
    expect(await screen.findByText("Prices fell by half in ten years.")).toBeTruthy();
    expect(screen.queryByTestId("phone-knowledge-page")).toBeNull();

    expect(useMobileStore.getState().goBack()).toBe(true);
    expect(await screen.findByTestId("phone-knowledge-page")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "All topics" }));
    expect(await screen.findByTestId("phone-knowledge")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /back/i }));
    await waitFor(() => expect(screen.queryByTestId("phone-knowledge")).toBeNull());
    expect(useMobileStore.getState().knowledgeOpen).toBe(false);
    expect(useMobileStore.getState().goBack()).toBe(false);
  });

  it("goes from a topic to one found in the same documents, and back to the list in one step", async () => {
    useMobileStore.setState({ knowledgeOpen: true, knowledgeTopic: "Solar power" });
    renderWithProviders(<Shell />);
    const related = await screen.findAllByTestId("phone-knowledge-related");
    expect(related.map((chip) => chip.textContent)).toEqual(["Sverige1"]);
    fireEvent.click(related[0]);
    expect(useMobileStore.getState().knowledgeTopic).toBe("Sverige");
    expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("Sverige");
    expect(useMobileStore.getState().goBack()).toBe(true);
    expect(useMobileStore.getState().knowledgeTopic).toBeNull();
    expect(useMobileStore.getState().knowledgeOpen).toBe(true);
  });

  it("says so when the topic it was asked for is not there", async () => {
    useMobileStore.setState({ knowledgeOpen: true, knowledgeTopic: "Wind power" });
    renderWithProviders(<Shell />);
    expect(await screen.findByTestId("phone-knowledge-gone")).toBeTruthy();
  });

  it("leaves Knowledge when a folder is gone to from somewhere else", () => {
    useMobileStore.setState({ knowledgeOpen: true, knowledgeTopic: "Solar power" });
    useMobileStore.getState().jumpToFolder({ relPath: "Inbox", name: "Inbox" });
    expect(useMobileStore.getState()).toMatchObject({ knowledgeOpen: false, knowledgeTopic: null });
  });

  it("only reads: nothing under the library is written, moved or deleted", async () => {
    renderWithProviders(<Shell />);
    fireEvent.click(await screen.findByRole("button", { name: "Knowledge" }));
    fireEvent.click((await screen.findAllByTestId("phone-knowledge-topic"))[0]);
    await screen.findByTestId("phone-knowledge-page");
    const called = new Set(invokeMock.mock.calls.map((call) => call[0] as string));
    for (const command of called) {
      expect(command).not.toMatch(/write|create|delete|rename|move|ensure_directory|ai_/);
    }
    expect(called.has("ios_read_file")).toBe(true);
  });
});
