// @vitest-environment jsdom
/**
 * A folder left out of Knowledge's reading is listed by its absolute path,
 * and the backend matches that path as text. Every route by which the app
 * moves a folder — or hears that one moved — therefore has to carry the entry
 * along; one that does not leaves an entry that matches nothing, and the
 * folder is read and sent to an AI connection without anyone having asked.
 *
 * `useFileOperations.renamePath` (the sidebar's rename and "Move to…", drag
 * and drop, "File to…") and the library migration's plan are covered beside
 * their own tests. These are the other routes.
 */
import "@/test/tauri-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { emitMockEvent, setMockInvokeHandler } from "@/test/tauri-mock";

vi.mock("@/hooks/useFileOperations", () => ({
  useFileOperations: () => ({ refreshFileTree: vi.fn(async () => {}), saveFile: vi.fn(async () => true) }),
  refreshGitForPath: vi.fn(),
}));
vi.mock("@/lib/notifications", () => ({ toastExternalRename: vi.fn() }));

import { useFileRenameSync } from "@/hooks/useFileRenameSync";
import { followLibraryMove } from "@/lib/library-follow-apply";
import { applyProjectMoved } from "@/lib/project-moved";
import { trackSelfRename } from "@/lib/self-rename-filter";
import { useEditorStore } from "@/stores/editor-store";
import { useKnowledgeDigestStore } from "@/stores/knowledge-digest-store";
import { useProjectMetadataStore } from "@/stores/project-metadata-store";
import { useSettingsStore } from "@/stores/settings-store";
import { useWorkspaceStore } from "@/stores/workspace-store";

const listed = () => useKnowledgeDigestStore.getState().excludedFolders;

beforeEach(() => {
  useEditorStore.setState({ openDocuments: [], persistedTabs: [], recentFiles: [], scrollPositions: {} });
  useProjectMetadataStore.setState({ metadataMap: {} });
  useSettingsStore.setState({ notesRootPath: undefined, showHiddenFiles: false });
  useWorkspaceStore.setState({
    projects: [], explorerFolders: [], pinnedFiles: [], recentProjects: [], dismissedLibraryProjects: [],
  });
  setMockInvokeHandler("knowledge_candidates", () => []);
});

describe("a project that is renamed or moved", () => {
  // Settings → the project's name, and its iCloud switch: `rename_path` and
  // then `migrateProjectPath`, which is `applyProjectMoved`.
  it("takes the folders left out inside it along, and the project itself when that is what is left out", async () => {
    useWorkspaceStore.setState({ projects: [{ path: "/lib/Clients", fileTree: [] }] });
    useKnowledgeDigestStore.setState({ excludedFolders: ["/lib/Clients/Acme/Contracts", "/lib/Diary"] });
    const deps = { listDirectory: vi.fn(async () => []), writeFile: vi.fn(async () => {}) };

    await applyProjectMoved("/lib/Clients", "/lib/Customers", deps);
    expect(listed()).toEqual(["/lib/Customers/Acme/Contracts", "/lib/Diary"]);

    useKnowledgeDigestStore.setState({ excludedFolders: ["/lib/Customers"] });
    await applyProjectMoved("/lib/Customers", "/Users/p/Library/Mobile Documents/Notesage/Customers", deps);
    expect(listed()).toEqual(["/Users/p/Library/Mobile Documents/Notesage/Customers"]);
  });
});

describe("a library another Mac moved", () => {
  const OLD = "/old/Notesage";
  const NEW = "/new/Documents";

  it("is followed by the folders left out on this Mac, also when nothing else here points into it", async () => {
    useKnowledgeDigestStore.setState({ excludedFolders: [`${OLD}/Diary/Private`, "/elsewhere/Kept"] });
    // Gone from the old root, present in the new one: that is a move.
    setMockInvokeHandler("path_exists", (args) => String(args?.path) === `${NEW}/Diary`);

    await followLibraryMove(OLD, NEW);

    expect(listed()).toEqual(["/elsewhere/Kept", `${NEW}/Diary/Private`]);
  });

  it("leaves alone a left-out folder that stayed behind in the old root", async () => {
    useKnowledgeDigestStore.setState({ excludedFolders: [`${OLD}/Diary`] });
    setMockInvokeHandler("path_exists", (args) => String(args?.path) === `${OLD}/Diary`);
    await followLibraryMove(OLD, NEW);
    expect(listed()).toEqual([`${OLD}/Diary`]);
  });
});

describe("a rename the file watcher reports", () => {
  beforeEach(() => {
    useKnowledgeDigestStore.setState({ excludedFolders: ["/lib/Diary/Private"] });
  });

  it("carries a left-out folder along when it, or a folder above it, is renamed in Finder", () => {
    renderHook(() => useFileRenameSync());
    act(() => emitMockEvent("file-renamed", { old_path: "/lib/Diary", new_path: "/lib/Journal", is_directory: true }));
    expect(listed()).toEqual(["/lib/Journal/Private"]);

    act(() =>
      emitMockEvent("file-renamed", { old_path: "/lib/Journal/Private", new_path: "/lib/Journal/Mine", is_directory: true }),
    );
    expect(listed()).toEqual(["/lib/Journal/Mine"]);
  });

  it("does not apply a rename twice that the app made itself", () => {
    renderHook(() => useFileRenameSync());
    // `renamePath` has rewritten the entry already and announced the rename.
    trackSelfRename("/lib/Diary", "/lib/Diary/Diary");
    act(() => emitMockEvent("file-renamed", { old_path: "/lib/Diary", new_path: "/lib/Diary/Diary", is_directory: true }));
    expect(listed()).toEqual(["/lib/Diary/Private"]);
  });
});
