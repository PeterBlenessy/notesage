/**
 * The save that runs before a document is left, and what a save may conclude
 * about the document it wrote.
 */
import "@/test/tauri-mock";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { setMockInvokeHandler } from "@/test/tauri-mock";
import { toast } from "sonner";
import { useEditorStore } from "@/stores/editor-store";
import { saveActiveDocumentBeforeLeaving, saveDocumentToDisk } from "@/hooks/useFileOperations";

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() }),
}));

let written: string[];
let failWrites: boolean;

function open(path: string, content: string): string {
  useEditorStore.getState().openTab(path, path.split("/").pop() as string, content, null, "markdown");
  return useEditorStore.getState().activeTabId as string;
}

function tab(id: string) {
  const found = useEditorStore.getState().openDocuments.find((d) => d.id === id);
  if (!found) throw new Error("document is not open");
  return found;
}

function type(id: string, content: string): void {
  useEditorStore.getState().updateTabContent(id, content, true);
}

beforeEach(() => {
  written = [];
  failWrites = false;
  vi.mocked(toast.error).mockClear();
  useEditorStore.setState({ openDocuments: [], activeTabId: null });
  setMockInvokeHandler("mark_self_write", () => undefined);
  setMockInvokeHandler("clear_self_write", () => undefined);
  setMockInvokeHandler("write_file", (args) => {
    if (failWrites) throw new Error("disk full");
    written.push((args as { content: string }).content);
    return undefined;
  });
});

describe("what a finished save concludes", () => {
  it("leaves the document unsaved when newer text arrived while it was being written", async () => {
    // The last words typed during the write are in the editor and not on
    // disk. Marking the document saved hid them from auto-save, from ⌘S, from
    // the save before leaving and from the copy held for a quit.
    const id = open("/p/a.md", "saved");
    type(id, "saved one");
    setMockInvokeHandler("write_file", (args) => {
      written.push((args as { content: string }).content);
      type(id, "saved one two");
      return undefined;
    });

    await saveDocumentToDisk("/p/a.md", "saved one", id);

    expect(written).toEqual(["saved one"]);
    expect(tab(id).content).toBe("saved one two");
    expect(tab(id).isDirty).toBe(true);
    expect(tab(id).lastSavedContent).toBe("saved one");
  });

  it("leaves the document unsaved when its properties changed while it was being written", async () => {
    const id = open("/p/a.md", "saved");
    type(id, "saved one");
    setMockInvokeHandler("write_file", () => {
      useEditorStore.getState().setFrontmatter(id, { title: "Changed during the write" });
      return undefined;
    });

    await saveDocumentToDisk("/p/a.md", "saved one", id);

    expect(tab(id).isDirty).toBe(true);
  });

  it("marks the document saved when nothing changed meanwhile", async () => {
    const id = open("/p/a.md", "saved");
    type(id, "saved one");

    await saveDocumentToDisk("/p/a.md", "saved one", id);

    expect(tab(id).isDirty).toBe(false);
  });

  it("the save before leaving writes the newer text too, and only then lets go", async () => {
    const id = open("/p/a.md", "saved");
    type(id, "saved one");
    let first = true;
    setMockInvokeHandler("write_file", (args) => {
      written.push((args as { content: string }).content);
      if (first) {
        first = false;
        type(id, "saved one two");
      }
      return undefined;
    });

    await expect(saveActiveDocumentBeforeLeaving()).resolves.toBe(true);

    expect(written).toEqual(["saved one", "saved one two"]);
    expect(tab(id).isDirty).toBe(false);
  });
});

describe("leaving a document that cannot be saved", () => {
  it("keeps it on the first attempt and says why", async () => {
    const id = open("/p/a.md", "saved");
    type(id, "unsaved");
    failWrites = true;

    await expect(saveActiveDocumentBeforeLeaving()).resolves.toBe(false);

    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(tab(id).isDirty).toBe(true);
  });

  it("keeps it when two attempts are made at once (a double-click)", async () => {
    // The second attempt used to count as "trying again", so one double-click
    // dropped the document while the toast said it had been kept.
    const id = open("/p/a.md", "saved");
    type(id, "unsaved");
    failWrites = true;

    const results = await Promise.all([saveActiveDocumentBeforeLeaving(), saveActiveDocumentBeforeLeaving()]);

    expect(results).toEqual([false, false]);
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it("lets it go on a second attempt made after the first has failed", async () => {
    const id = open("/p/a.md", "saved");
    type(id, "unsaved");
    failWrites = true;

    await expect(saveActiveDocumentBeforeLeaving()).resolves.toBe(false);
    await expect(saveActiveDocumentBeforeLeaving()).resolves.toBe(true);
  });

  it("starts over once the document has been saved in between", async () => {
    // A failure followed by a successful auto-save is history. The next
    // failure is a first failure again, not the one that lets go.
    const id = open("/p/a.md", "saved");
    type(id, "unsaved");
    failWrites = true;
    await expect(saveActiveDocumentBeforeLeaving()).resolves.toBe(false);

    failWrites = false;
    await saveDocumentToDisk("/p/a.md", "unsaved", id);
    type(id, "unsaved again");
    failWrites = true;

    await expect(saveActiveDocumentBeforeLeaving()).resolves.toBe(false);
    expect(tab(id).isDirty).toBe(true);
  });
});
