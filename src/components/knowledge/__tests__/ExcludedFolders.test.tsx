// @vitest-environment jsdom
import "@/test/tauri-mock";
import { beforeEach, describe, expect, it } from "vitest";
import { act, renderWithProviders, screen, waitFor, within } from "@/test/component-harness";
import { setMockInvokeHandler } from "@/test/tauri-mock";
import { ExcludedFolders } from "@/components/knowledge/ExcludedFolders";
import { useInboxStore } from "@/stores/inbox-store";
import { useKnowledgeDigestStore } from "@/stores/knowledge-digest-store";

const NOTE = "This folder was not found. If it was renamed or moved, leave the new one out too.";

describe("the folders that are never read", () => {
  /** Folders that are on the disk; anything else is not found. */
  let onDisk: Set<string>;

  beforeEach(() => {
    onDisk = new Set(["/lib/Diary", "/lib/Clients/Acme"]);
    setMockInvokeHandler("path_exists", (args) => onDisk.has(String(args?.path)));
    setMockInvokeHandler("knowledge_candidates", () => []);
    useInboxStore.setState({ dir: "/lib/Inbox" });
    useKnowledgeDigestStore.setState({ excludedFolders: ["/lib/Clients/Acme", "/lib/Diary"] });
  });

  const rows = () => screen.getAllByTestId("knowledge-excluded-folder");
  const row = (name: string) => {
    const found = rows().find((item) => item.textContent?.includes(name));
    if (!found) throw new Error(`no row for ${name}`);
    return found;
  };

  it("says nothing about a folder that is where it was listed", async () => {
    renderWithProviders(<ExcludedFolders />);
    // Give the check time to answer.
    await act(async () => {
      await Promise.resolve();
    });
    expect(rows()).toHaveLength(2);
    expect(screen.queryByTestId("knowledge-excluded-missing")).toBeNull();
  });

  it("says so when a listed folder is not there any more, and keeps it in the list", async () => {
    // Renamed in Finder: the app was not told, and reads it under its new name.
    onDisk.delete("/lib/Diary");
    renderWithProviders(<ExcludedFolders />);

    const note = await screen.findByTestId("knowledge-excluded-missing");
    expect(note.textContent).toBe(NOTE);
    expect(within(row("Diary")).getByTestId("knowledge-excluded-missing")).toBe(note);
    expect(within(row("Acme")).queryByTestId("knowledge-excluded-missing")).toBeNull();
    // Nothing is dropped behind the user's back, and "Read again" is still theirs to press.
    expect(useKnowledgeDigestStore.getState().excludedFolders).toEqual(["/lib/Clients/Acme", "/lib/Diary"]);
    expect(within(row("Diary")).getByRole("button", { name: "Read “Diary” again" })).toBeTruthy();
  });

  it("looks again when the window comes back to the front", async () => {
    renderWithProviders(<ExcludedFolders />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByTestId("knowledge-excluded-missing")).toBeNull();

    // The user goes to Finder, renames the folder, and comes back.
    onDisk.delete("/lib/Clients/Acme");
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(within(row("Acme")).getByTestId("knowledge-excluded-missing")).toBeTruthy());

    // And back again once it is where the list says.
    onDisk.add("/lib/Clients/Acme");
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(screen.queryByTestId("knowledge-excluded-missing")).toBeNull());
  });

  it("drops the note with the entry, and follows a rename the app made itself", async () => {
    onDisk.delete("/lib/Diary");
    renderWithProviders(<ExcludedFolders />);
    await screen.findByTestId("knowledge-excluded-missing");

    // Renamed in the app: the entry moves with the folder, which is there.
    onDisk.add("/lib/Journal");
    act(() => useKnowledgeDigestStore.getState().renameExcludedPath("/lib/Diary", "/lib/Journal"));
    await waitFor(() => expect(screen.queryByTestId("knowledge-excluded-missing")).toBeNull());
    expect(row("Journal")).toBeTruthy();
  });
});
