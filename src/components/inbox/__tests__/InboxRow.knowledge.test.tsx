// @vitest-environment jsdom
import "@/test/tauri-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, renderWithProviders, screen, waitFor } from "@/test/component-harness";
import { setMockInvokeHandler } from "@/test/tauri-mock";
import { InboxView } from "@/components/inbox/InboxView";
import { useInboxStore, resetInboxCaches } from "@/stores/inbox-store";
import { useKnowledgeStore } from "@/stores/knowledge-store";
import { useSettingsStore } from "@/stores/settings-store";
import { useWorkspaceStore } from "@/stores/workspace-store";

const openFileMock = vi.fn(async () => undefined);
vi.mock("@/hooks/useFileOperations", () => ({
  useFileOperations: () => ({ openFile: openFileMock, renamePath: vi.fn(async () => true) }),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn(async () => undefined) }));
vi.mock("@/lib/desktop-thumbnails", () => ({
  getDesktopThumbnail: async () => ({ kind: "icon" }),
  evictDesktopThumbnail: () => undefined,
}));

const INBOX = "/Users/peter/Notesage/Inbox";
const PATH = `${INBOX}/Riksbanken.html`;
const now = Math.floor(Date.now() / 1000);

describe("Inbox rows — what was learned from an item", () => {
  beforeEach(() => {
    resetInboxCaches();
    openFileMock.mockClear();
    useInboxStore.setState({
      open: true, dir: null, items: [], loading: false, error: null, progress: { version: 1, items: {} },
      meta: {}, filter: "", selection: [], cursor: null, anchor: null, lastDestination: null, activeItem: null,
    });
    useKnowledgeStore.setState({ open: false, topic: null, briefs: {} });
    useSettingsStore.setState({ notesRootPath: "~/Notesage", homeDir: "/Users/peter", inboxLayout: "list", inboxCondensed: false, inboxGallerySize: "medium" });
    useWorkspaceStore.setState({ pinnedFiles: [], projects: [] });
    setMockInvokeHandler("list_files_shallow", () => [
      { name: "Riksbanken.html", path: PATH, is_directory: false, hidden: false, modified: now },
    ]);
    setMockInvokeHandler("read_file", () => {
      throw new Error("no sidecar");
    });
    setMockInvokeHandler("inbox_card_meta", () => ({
      title: "Riksbanken lämnar räntan oförändrad", excerpt: "Beskedet var väntat av marknaden.", minutes: 4, site: "di.se", sourceUrl: null,
    }));
    setMockInvokeHandler("write_file", () => undefined);
    setMockInvokeHandler("create_directory", () => undefined);
    setMockInvokeHandler("mark_self_write", () => undefined);
    setMockInvokeHandler("path_exists", () => false);
    setMockInvokeHandler("knowledge_overview", () => ({ sources: 1, topics: 5, claims: 9 }));
    setMockInvokeHandler("knowledge_topics", () => []);
    setMockInvokeHandler("knowledge_topic", (args) => ({
      name: String(args?.name), kind: "organization", claims: [], sources: [], related: [],
    }));
  });

  it("shows the page's own excerpt until the item has been read", async () => {
    renderWithProviders(<InboxView />);
    expect((await screen.findByTestId("inbox-row-summary")).textContent).toBe("Beskedet var väntat av marknaden.");
    expect(screen.queryByTestId("inbox-row-topics")).toBeNull();
  });

  it("then shows the summary and a few of its topics", async () => {
    renderWithProviders(<InboxView />);
    await screen.findByTestId("inbox-row-summary");
    act(() =>
      useKnowledgeStore.setState({
        briefs: {
          [PATH]: {
            summary: "Riksbanken höll styrräntan på 2 procent och väntar sig oförändrad ränta under 2027.",
            topics: ["Riksbanken", "Styrränta", "Inflation", "Kronan", "Bolåneräntor"],
            claimCount: 9,
          },
        },
      }),
    );
    expect(screen.getByTestId("inbox-row-summary").textContent).toContain("höll styrräntan");
    const topics = screen.getByTestId("inbox-row-topics");
    // Four at most; the rest are on the topic pages.
    expect([...topics.querySelectorAll("button")].map((b) => b.textContent)).toEqual([
      "Riksbanken", "Styrränta", "Inflation", "Kronan",
    ]);
  });

  it("a topic opens Knowledge at that topic without selecting or opening the row", async () => {
    useKnowledgeStore.setState({ briefs: { [PATH]: { summary: "S.", topics: ["Riksbanken"], claimCount: 1 } } });
    renderWithProviders(<InboxView />);
    const topics = await screen.findByTestId("inbox-row-topics");

    fireEvent.click(topics.querySelector("button")!);

    await waitFor(() => expect(useKnowledgeStore.getState().open).toBe(true));
    expect(useKnowledgeStore.getState().topic).toBe("Riksbanken");
    expect(useInboxStore.getState().open).toBe(false);
    expect(useInboxStore.getState().selection).toEqual([]);
    expect(openFileMock).not.toHaveBeenCalled();
  });

  it("stays compact in the condensed list", async () => {
    useSettingsStore.setState({ inboxCondensed: true });
    useKnowledgeStore.setState({ briefs: { [PATH]: { summary: "S.", topics: ["Riksbanken"], claimCount: 1 } } });
    renderWithProviders(<InboxView />);
    await screen.findAllByTestId("inbox-row");
    expect(screen.queryByTestId("inbox-row-summary")).toBeNull();
    expect(screen.queryByTestId("inbox-row-topics")).toBeNull();
  });
});
