import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import "@/test/tauri-mock";
import { setMockInvokeHandler } from "@/test/tauri-mock";
import { useEditorStore } from "@/stores/editor-store";
import { lockLibraryRoots, unlockLibraryRoots } from "@/lib/library-lock";
import {
  startUnsavedStash,
  recoverUnsavedFromBeforeReload,
  resetUnsavedRecovery,
  UNSAVED_STASH_DELAY_MS,
} from "@/lib/unsaved-stash";

type Message =
  | { kind: "stash"; path: string; content: string; seq: number }
  | { kind: "clear"; seq: number }
  | { kind: "recover"; seq: 0 };

let messages: Message[];
let stop: (() => void) | null;

function open(path: string, content: string, frontmatter: Record<string, unknown> | null = null): string {
  useEditorStore.getState().openTab(path, path.split("/").pop() as string, content, frontmatter, "markdown");
  return useEditorStore.getState().activeTabId as string;
}

function type(id: string, content: string): void {
  useEditorStore.getState().updateTabContent(id, content, true);
}

async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(UNSAVED_STASH_DELAY_MS);
}

/** Start watching, and let the start-up recovery answer. */
async function start(): Promise<void> {
  stop = startUnsavedStash();
  await vi.advanceTimersByTimeAsync(0);
}

const stashes = () => messages.filter((m): m is Extract<Message, { kind: "stash" }> => m.kind === "stash");
const last = () => messages[messages.length - 1];

beforeEach(() => {
  vi.useFakeTimers();
  messages = [];
  useEditorStore.setState({ openDocuments: [], activeTabId: null });
  setMockInvokeHandler("stash_unsaved_document", (args) => {
    const a = args as { path: string; content: string; seq: number };
    messages.push({ kind: "stash", path: a.path, content: a.content, seq: a.seq });
  });
  setMockInvokeHandler("clear_unsaved_document", (args) => {
    messages.push({ kind: "clear", seq: (args as { seq: number }).seq });
  });
  setMockInvokeHandler("recover_unsaved_document", () => {
    messages.push({ kind: "recover", seq: 0 });
    return null;
  });
  resetUnsavedRecovery();
  stop = null;
});

afterEach(() => {
  stop?.();
  unlockLibraryRoots();
  vi.useRealTimers();
});

describe("unsaved stash", () => {
  it("hands the backend the unsaved text, as a save would write it", async () => {
    await start();
    const id = open("/p/a.md", "saved", { title: "A" });
    type(id, "saved\n\nmore");
    await settle();

    expect(stashes()).toHaveLength(1);
    expect(stashes()[0].path).toBe("/p/a.md");
    // Frontmatter included: the backend writes this text to the file verbatim.
    expect(stashes()[0].content).toMatch(/^---\ntitle: A\n---\n/);
    expect(stashes()[0].content).toMatch(/saved\n\nmore$/);
  });

  it("sends nothing for a document without unsaved changes", async () => {
    await start();
    open("/p/a.md", "saved");
    await settle();

    expect(stashes()).toHaveLength(0);
  });

  it("has the backend write text held from before a reload, and discards none of it", async () => {
    // What a reloaded WebView finds held is text whose save never happened:
    // the only copy. It used to be cleared here.
    await start();

    expect(messages.map((m) => m.kind)).toEqual(["recover"]);
  });

  it("sends nothing until that recovery has answered", async () => {
    // A stash sent ahead of it would be what the recovery writes and empties.
    let answer: (value: null) => void = () => {};
    setMockInvokeHandler("recover_unsaved_document", () => {
      messages.push({ kind: "recover", seq: 0 });
      return new Promise<null>((resolve) => {
        answer = resolve;
      });
    });
    stop = startUnsavedStash();
    const id = open("/p/a.md", "saved");
    type(id, "typed while starting");
    await settle();
    expect(stashes()).toHaveLength(0);

    answer(null);
    await vi.advanceTimersByTimeAsync(0);

    expect(stashes()).toHaveLength(1);
    expect(stashes()[0].content).toBe("typed while starting");
  });

  it("asks for the recovery once, however many callers wait for it", async () => {
    await Promise.all([recoverUnsavedFromBeforeReload(), recoverUnsavedFromBeforeReload()]);
    await start();

    expect(messages.filter((m) => m.kind === "recover")).toHaveLength(1);
  });

  it("does not let a recovery that fails or never answers hold the start up", async () => {
    setMockInvokeHandler("recover_unsaved_document", () => new Promise(() => {}));
    let done = false;
    void recoverUnsavedFromBeforeReload().then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(10_000);

    expect(done).toBe(true);
  });

  it("does not reject when the recovery cannot even be asked for", async () => {
    // The start-up document restore awaits this.
    setMockInvokeHandler("recover_unsaved_document", () => {
      throw new Error("bridge is gone");
    });

    await expect(recoverUnsavedFromBeforeReload()).resolves.toBeUndefined();
  });

  it("names the new file at once when the document is renamed", async () => {
    // For the length of the delay the backend would still hold the OLD name,
    // and a quit then would re-create that file beside the renamed note.
    await start();
    const id = open("/p/a.md", "saved");
    type(id, "unsaved");
    await settle();
    useEditorStore.setState((s) => ({
      openDocuments: s.openDocuments.map((d) => (d.id === id ? { ...d, filePath: "/p/b.md", fileName: "b.md" } : d)),
    }));

    expect(stashes()).toHaveLength(2);
    expect(stashes()[1].path).toBe("/p/b.md");
  });

  it("sends the text again after a save that did not cover it", async () => {
    // The save wrote older text than the store now holds. The backend drops
    // what it held when a save of the file completes, so it has to be told
    // again or a quit in the next second would lose the difference.
    await start();
    const id = open("/p/a.md", "saved");
    type(id, "one two");
    await settle();
    expect(stashes()).toHaveLength(1);

    useEditorStore.getState().markTabClean(id, "one");
    expect(useEditorStore.getState().openDocuments[0].isDirty).toBe(true);
    await settle();

    expect(stashes()).toHaveLength(2);
    expect(stashes()[1].content).toBe("one two");
  });

  it("sends one message for a burst of typing, with the latest text", async () => {
    await start();
    const id = open("/p/a.md", "saved");
    type(id, "a");
    type(id, "ab");
    type(id, "abc");
    await settle();

    expect(stashes()).toHaveLength(1);
    expect(stashes()[0].content).toBe("abc");
  });

  it("takes the text back as soon as the document is saved", async () => {
    await start();
    const id = open("/p/a.md", "saved");
    type(id, "unsaved");
    await settle();
    useEditorStore.getState().markTabClean(id, "unsaved");

    // Immediately, not after the delay: a stale stash would be written on exit.
    expect(last().kind).toBe("clear");
  });

  it("does not send text that was saved before the delay ran out", async () => {
    await start();
    const id = open("/p/a.md", "saved");
    type(id, "unsaved");
    useEditorStore.getState().markTabClean(id, "unsaved");
    await settle();

    expect(stashes()).toHaveLength(0);
  });

  it("takes the text back when the document is closed or deleted", async () => {
    await start();
    const id = open("/p/a.md", "saved");
    type(id, "unsaved");
    await settle();
    useEditorStore.getState().closeTab(id);

    expect(last().kind).toBe("clear");
  });

  it("does not hold a document that was deleted on disk", async () => {
    await start();
    const id = open("/p/a.md", "saved");
    useEditorStore.setState((s) => ({
      openDocuments: s.openDocuments.map((d) => (d.id === id ? { ...d, deleted: true } : d)),
    }));
    type(id, "typed into a deleted note");
    await settle();

    expect(stashes()).toHaveLength(0);
  });

  it("does not hold a document inside a library that is being moved", async () => {
    await start();
    lockLibraryRoots(["/p"]);
    const id = open("/p/a.md", "saved");
    type(id, "unsaved");
    await settle();

    // A save is refused there for the same reason.
    expect(stashes()).toHaveLength(0);
  });

  it("numbers messages so that a later one always wins", async () => {
    await start();
    const id = open("/p/a.md", "saved");
    type(id, "one");
    await settle();
    useEditorStore.getState().markTabClean(id, "one");
    type(id, "two");
    await settle();

    const seqs = messages.filter((m) => m.kind !== "recover").map((m) => m.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
  });

  it("stops watching when stopped", async () => {
    await start();
    const id = open("/p/a.md", "saved");
    stop?.();
    stop = null;
    messages = [];
    type(id, "unsaved");
    await settle();

    expect(messages).toHaveLength(0);
  });

  it("does not reject when the backend refuses a message", async () => {
    setMockInvokeHandler("stash_unsaved_document", () => {
      throw new Error("backend busy");
    });
    await start();
    const id = open("/p/a.md", "saved");
    type(id, "unsaved");
    await settle();
    await vi.runAllTimersAsync();
    // Reaching here without an unhandled rejection is the assertion.
    expect(true).toBe(true);
  });
});
