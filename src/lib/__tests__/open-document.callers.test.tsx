// @vitest-environment jsdom

/**
 * Every way of opening a file must save the open document first.
 *
 * The store keeps ONE document and `openTab` evicts the previous one without
 * saving it. `useFileOperations().openFile` saved first; the project tree,
 * the folder peek, links and the chat's file cards called `openTab` directly
 * and dropped whatever auto-save (1 s after the last keystroke) had not
 * written yet. These tests drive each of those entry points with a document
 * that has unsaved text and assert the text reaches `write_file`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  renderWithProviders,
  screen,
  fireEvent,
  waitFor,
  act,
  setMockInvokeHandler,
} from "@/test/component-harness";
import { toast } from "sonner";
import { useEditorStore } from "@/stores/editor-store";
import { useWorkspaceStore } from "@/stores/workspace-store";
import { useSettingsStore } from "@/stores/settings-store";
import type { FileEntry } from "@/lib/tauri";
import { tryOpenFile } from "@/lib/link-utils";
import { openDocument } from "@/lib/open-document";
import { ProjectsSection } from "@/components/sidebar/quiet/ProjectsSection";
import { FolderPeek } from "@/components/sidebar/quiet/FolderPeek";
import { DiffContentView } from "@/components/chat/segments/DiffContentView";
import { ToolCallSegmentView } from "@/components/chat/segments/ToolCallSegmentView";

vi.mock("@/lib/refresh-notes-tree", () => ({
  refreshNotesTree: vi.fn(async () => {}),
}));

const UNSAVED = "typed and not yet saved";

let writes: Array<{ path: string; content: string }>;
let failWrites: boolean;

function makeFile(name: string, path: string): FileEntry {
  return { name, path, is_directory: false, hidden: false };
}

/** Open A and leave it with text that exists only in the store. */
function openDirtyA(): void {
  useEditorStore.getState().openTab("/p/a.md", "a.md", "saved", null, "markdown");
  const id = useEditorStore.getState().activeTabId as string;
  useEditorStore.getState().updateTabContent(id, UNSAVED, true);
}

function activePath(): string | undefined {
  const { openDocuments, activeTabId } = useEditorStore.getState();
  return openDocuments.find((d) => d.id === activeTabId)?.filePath;
}

/** A's unsaved text was written, and only then was `next` shown. */
async function expectSavedThenOpened(next: string): Promise<void> {
  await waitFor(() => expect(activePath()).toBe(next));
  expect(writes).toEqual([{ path: "/p/a.md", content: UNSAVED }]);
}

beforeEach(() => {
  writes = [];
  failWrites = false;
  useEditorStore.setState({
    openDocuments: [],
    activeTabId: null,
    recentFiles: [],
    persistedTabs: [],
    persistedActiveFilePath: null,
  });
  useWorkspaceStore.setState({ explorerFolders: [], projects: [], recentProjects: [], notesTree: [] });
  useSettingsStore.setState({ gitEnabled: false, showHiddenFiles: false });
  setMockInvokeHandler("mark_self_write", () => undefined);
  setMockInvokeHandler("clear_self_write", () => undefined);
  setMockInvokeHandler("write_file", (args) => {
    if (failWrites) throw new Error("disk full");
    const a = args as { path: string; content: string };
    writes.push({ path: a.path, content: a.content });
    return undefined;
  });
  setMockInvokeHandler("read_file", (args) => `# ${(args as { path: string }).path}`);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("opening a file saves the open document first", () => {
  it("openDocument", async () => {
    openDirtyA();
    await openDocument("/p/b.md", "b.md");
    await expectSavedThenOpened("/p/b.md");
  });

  it("a file row in the project tree", async () => {
    useWorkspaceStore.setState({
      projects: [{ path: "/p", fileTree: [makeFile("a.md", "/p/a.md"), makeFile("b.md", "/p/b.md")] }],
    });
    openDirtyA();
    renderWithProviders(<ProjectsSection />);

    const project = screen.getByRole("treeitem", { name: /open project p/i });
    fireEvent.keyDown(project, { key: "ArrowRight" });
    fireEvent.click(screen.getByRole("treeitem", { name: /open file b\.md/i }));

    await expectSavedThenOpened("/p/b.md");
  });

  it("a file in the folder peek", async () => {
    vi.useFakeTimers();
    openDirtyA();
    renderWithProviders(
      <FolderPeek projectPath="/p" fileTree={[makeFile("b.md", "/p/b.md")]}>
        <button type="button" data-testid="trigger">p</button>
      </FolderPeek>,
    );
    fireEvent.mouseEnter(screen.getByTestId("trigger").parentElement as HTMLElement);
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    const row = screen.getByRole("button", { name: /b\.md/ });
    vi.useRealTimers();
    fireEvent.click(row);

    await expectSavedThenOpened("/p/b.md");
  });

  it("a link to another note", async () => {
    openDirtyA();
    const opened = await tryOpenFile("/p/b.md", useEditorStore.getState().openTab);
    expect(opened).toBe(true);
    await expectSavedThenOpened("/p/b.md");
  });

  it("the file name on a chat diff card", async () => {
    openDirtyA();
    renderWithProviders(<DiffContentView path="/p/b.md" oldText="one" newText="two" />);
    fireEvent.click(screen.getByRole("button"));
    fireEvent.click(screen.getByTitle("/p/b.md"));

    await expectSavedThenOpened("/p/b.md");
  });

  it("a file location on a chat tool card", async () => {
    openDirtyA();
    renderWithProviders(
      <ToolCallSegmentView
        segment={{
          type: "tool_call",
          timestamp: 0,
          label: "Read b.md",
          kind: "read",
          status: "done",
          locations: [{ path: "/p/b.md" }],
        }}
      />,
    );
    fireEvent.click(screen.getByTitle("/p/b.md"));

    await expectSavedThenOpened("/p/b.md");
  });
});

describe("when the open document cannot be saved", () => {
  beforeEach(() => {
    failWrites = true;
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(toast.error).mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("a link keeps it open, says why, and does not fall through to another target", async () => {
    openDirtyA();
    const handled = await tryOpenFile("/p/b.md", useEditorStore.getState().openTab);

    // Handled: the caller must not go on to try other roots or the system opener.
    expect(handled).toBe(true);
    expect(activePath()).toBe("/p/a.md");
    expect(useEditorStore.getState().openDocuments[0].content).toBe(UNSAVED);
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it("a chat card keeps it open", async () => {
    openDirtyA();
    renderWithProviders(<DiffContentView path="/p/b.md" oldText="one" newText="two" />);
    fireEvent.click(screen.getByRole("button"));
    fireEvent.click(screen.getByTitle("/p/b.md"));

    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(activePath()).toBe("/p/a.md");
  });
});

describe("chat cards open a note the way the sidebar does", () => {
  it("parses frontmatter instead of showing it as text", async () => {
    setMockInvokeHandler("read_file", () => "---\ntitle: B\n---\nBody of B");
    renderWithProviders(<DiffContentView path="/p/b.md" oldText="one" newText="two" />);
    fireEvent.click(screen.getByRole("button"));
    fireEvent.click(screen.getByTitle("/p/b.md"));

    await waitFor(() => expect(activePath()).toBe("/p/b.md"));
    const doc = useEditorStore.getState().openDocuments[0];
    expect(doc.content.trim()).toBe("Body of B");
    expect(doc.frontmatter).toMatchObject({ title: "B" });
  });
});
