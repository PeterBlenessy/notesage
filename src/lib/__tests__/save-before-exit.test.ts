import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import "@/test/tauri-mock";
import { setMockInvokeHandler } from "@/test/tauri-mock";
import { useEditorStore } from "@/stores/editor-store";
import { useSettingsStore } from "@/stores/settings-store";
import { saveBeforeExit, saveThenReload } from "@/lib/save-before-exit";

vi.mock("@/lib/refresh-notes-tree", () => ({
  refreshNotesTree: vi.fn(async () => {}),
}));

let writes: Array<{ path: string; content: string }>;

function openDirty(): string {
  useEditorStore.getState().openTab("/p/a.md", "a.md", "saved", null, "markdown");
  const id = useEditorStore.getState().activeTabId as string;
  useEditorStore.getState().updateTabContent(id, "typed and not yet saved", true);
  return id;
}

beforeEach(() => {
  writes = [];
  useEditorStore.setState({ openDocuments: [], activeTabId: null });
  useSettingsStore.setState({ gitEnabled: false });
  setMockInvokeHandler("mark_self_write", () => undefined);
  setMockInvokeHandler("clear_self_write", () => undefined);
  setMockInvokeHandler("write_file", (args) => {
    const a = args as { path: string; content: string };
    writes.push({ path: a.path, content: a.content });
    return undefined;
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("saveBeforeExit", () => {
  it("writes the open document's unsaved text", async () => {
    const id = openDirty();

    expect(await saveBeforeExit()).toBe("saved");

    expect(writes).toEqual([{ path: "/p/a.md", content: "typed and not yet saved" }]);
    expect(useEditorStore.getState().openDocuments.find((d) => d.id === id)?.isDirty).toBe(false);
  });

  it("writes nothing when nothing is unsaved", async () => {
    useEditorStore.getState().openTab("/p/a.md", "a.md", "saved", null, "markdown");

    expect(await saveBeforeExit()).toBe("saved");
    expect(writes).toEqual([]);
  });

  it("reports a failed write and leaves the document unsaved", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    setMockInvokeHandler("write_file", () => {
      throw new Error("disk full");
    });
    const id = openDirty();

    expect(await saveBeforeExit()).toBe("failed");
    expect(useEditorStore.getState().openDocuments.find((d) => d.id === id)?.isDirty).toBe(true);
  });

  it("gives up after the timeout when the backend does not answer", async () => {
    vi.useFakeTimers();
    setMockInvokeHandler("write_file", () => new Promise(() => {}));
    openDirty();

    const outcome = saveBeforeExit(2000);
    await vi.advanceTimersByTimeAsync(2000);

    expect(await outcome).toBe("timeout");
  });
});

describe("saveThenReload", () => {
  it("writes the unsaved text before the reload", async () => {
    openDirty();
    const order: string[] = [];
    setMockInvokeHandler("write_file", () => {
      order.push("write");
      return undefined;
    });

    await saveThenReload(() => order.push("reload"));

    expect(order).toEqual(["write", "reload"]);
  });

  it("reloads even when the save fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    setMockInvokeHandler("write_file", () => {
      throw new Error("disk full");
    });
    openDirty();
    const reload = vi.fn();

    await saveThenReload(reload);

    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("reloads after two seconds when the backend does not answer", async () => {
    vi.useFakeTimers();
    setMockInvokeHandler("write_file", () => new Promise(() => {}));
    openDirty();
    const reload = vi.fn();

    const done = saveThenReload(reload);
    await vi.advanceTimersByTimeAsync(1999);
    expect(reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await done;

    expect(reload).toHaveBeenCalledTimes(1);
  });
});
