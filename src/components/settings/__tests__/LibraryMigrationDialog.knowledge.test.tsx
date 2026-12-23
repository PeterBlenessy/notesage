// @vitest-environment jsdom
//
// The folders left out of Knowledge's reading are absolute paths. The plan
// that rewrites them has its own tests (`library-migration-paths.test.ts`);
// this one checks that the dialog hands the list to that plan and applies the
// answer — a rewrite nobody asks for leaves every left-out folder readable
// in the moved library.

import "@/test/tauri-mock";
import { describe, it, expect, beforeEach } from "vitest";
import { renderWithProviders, screen, waitFor, fireEvent } from "@/test/component-harness";
import { setMockInvokeHandler } from "@/test/tauri-mock";
import { LibraryMigrationDialog } from "@/components/settings/LibraryMigrationDialog";
import { useKnowledgeDigestStore } from "@/stores/knowledge-digest-store";
import { useSettingsStore } from "@/stores/settings-store";

const OLD = "/lab/CloudDocs/Notesage";
const NEW = "/lab/Container/Documents";

describe("the library migration and the folders left out of Knowledge's reading", () => {
  beforeEach(() => {
    useSettingsStore.setState({
      notesRootPath: "/lab/Notesage",
      homeDir: "/lab/home",
      libraryRootKind: null,
      icloudNotesagePath: OLD,
    });
    setMockInvokeHandler("list_evicted_placeholders", () => []);
    setMockInvokeHandler("icloud_ensure_downloaded", () => "downloading");
    setMockInvokeHandler("path_exists", (args) => !(args as { path: string }).path.endsWith("/.notesage"));
    setMockInvokeHandler("list_directory", (args) => {
      const path = (args as { path: string }).path;
      if (path !== OLD) return [];
      return [
        { name: "Diary", path: `${OLD}/Diary`, is_directory: true, hidden: false, children: [] },
        { name: "Welcome.md", path: `${OLD}/Welcome.md`, is_directory: false, hidden: false },
      ];
    });
    setMockInvokeHandler("write_file", () => undefined);
    setMockInvokeHandler("create_directory", () => undefined);
    setMockInvokeHandler("migrate_library_entry", (args) => (args as { dst: string }).dst);
    setMockInvokeHandler("read_library_marker", () => null);
    setMockInvokeHandler("get_device_name", () => "A Mac");
    setMockInvokeHandler("knowledge_candidates", () => []);
  });

  it("keeps them left out where the library went", async () => {
    useKnowledgeDigestStore.setState({ excludedFolders: [`${OLD}/Diary`, "/lab/Elsewhere/Private"] });

    renderWithProviders(<LibraryMigrationDialog open onOpenChange={() => {}} oldRoot={OLD} newRoot={NEW} />);
    fireEvent.click(await screen.findByText("Move the library"));
    await waitFor(() => expect(screen.getByText("Library moved")).toBeTruthy());

    expect(useKnowledgeDigestStore.getState().excludedFolders).toEqual([`${NEW}/Diary`, "/lab/Elsewhere/Private"]);
  });
});
