// @vitest-environment jsdom
/**
 * Leaving a note that is being edited saves it, whichever way it is left.
 *
 * The draft used to be saved by one function only — the Reader's own Back
 * action — and with the native navigation shell up nothing can reach it: the
 * web Back control is removed, the SYSTEM pops the screen, and the web layer
 * hears about it afterwards as `didPop`. So the Back button and the edge swipe
 * threw the draft away, and a brand-new note was never created at all. A
 * notification tap (`jumpToFolder`) lost it the same way.
 *
 * Driven through the real store, the real `useNativeNavShell` and the real
 * Reader, with the shell presented — the shape of a device build — because the
 * bug lived between the three and none of them is wrong on its own.
 */
import "@/test/tauri-mock";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { toast } from "sonner";
import {
  act,
  renderHook,
  renderWithProviders,
  screen,
  waitFor,
  fireEvent,
  setMockInvokeHandler,
} from "@/test/component-harness";
import { useMobileStore } from "@/stores/mobile-store";
import { LibraryBrowser } from "@/components/mobile/LibraryBrowser";
import { Reader } from "@/components/mobile/Reader";
import { useNativeNavShell } from "@/components/mobile/useNativeNavShell";
import { setNativeChromeAnswer } from "@/components/mobile/useNativeChrome";
import { setNavShellPresented } from "@/components/mobile/nav-shell-state";
import { clearArticleMetaCache } from "@/lib/article-meta-cache";
import { registerDraftFlush, resetDraftFlush } from "@/lib/mobile-draft-flush";

vi.mock("@/components/editor/viewers/PdfViewer", () => ({
  PdfViewer: ({ fileName }: { fileName: string }) => <div>pdf-viewer:{fileName}</div>,
}));

/** MobileApp's screen switch with the navigation shell mounted at the root,
 *  and the Reader keyed by path exactly as it is there. */
function Shell() {
  useNativeNavShell(true);
  const openDoc = useMobileStore((s) => s.openDoc);
  return openDoc ? <Reader key={openDoc.relPath} /> : <LibraryBrowser />;
}

const invokeMock = vi.mocked(invoke);
const callsTo = (command: string) => invokeMock.mock.calls.filter((c) => c[0] === command);

const NAV_SHELL_COMMANDS = [
  "ios_nav_shell_present",
  "ios_nav_shell_prepare",
  "ios_nav_shell_push",
  "ios_nav_shell_pop",
  "ios_nav_shell_pop_to_root",
  "ios_nav_shell_set_title",
  "ios_nav_shell_rendered",
  "ios_nav_shell_set_action",
  "ios_nav_shell_dismiss",
];

/** What the system does after its own pop: tell the web layer which screen is
 *  now on top. */
function systemPop(screenId: string) {
  act(() => {
    window.dispatchEvent(new CustomEvent("notesage:nav-shell", { detail: { type: "didPop", screenId } }));
  });
}

/** The native bar's ✓ — the only Save there is with the shell up. */
function tapNativeSave() {
  act(() => {
    window.dispatchEvent(new CustomEvent("notesage:chrome", { detail: { id: "save" } }));
  });
}

/** Wait until the shell has pushed the document, so a pop of it is a pop the
 *  tracked stack knows about. */
async function documentPushed(relPath: string) {
  await waitFor(() =>
    expect(
      callsTo("ios_nav_shell_rendered").some((c) => (c[1] as { screenId: string }).screenId === `doc:${relPath}`),
    ).toBe(true),
  );
}

/** "+" inside `Sub/`: a pending note, nothing on disk. */
async function openPendingNote() {
  act(() => {
    useMobileStore.getState().openDocument({ relPath: "Sub/Untitled.md", name: "Untitled.md", isNew: true });
  });
  const editor = await screen.findByRole("textbox", { name: "Note editor" });
  await documentPushed("Sub/Untitled.md");
  return editor as HTMLTextAreaElement;
}

/** An existing note, opened and put into edit mode with the native pencil. */
async function openAndEdit(relPath: string) {
  act(() => {
    useMobileStore.getState().openDocument({ relPath, name: relPath.split("/").pop() ?? relPath });
  });
  await screen.findByText("hello");
  await documentPushed(relPath);
  act(() => {
    window.dispatchEvent(new CustomEvent("notesage:chrome", { detail: { id: "edit" } }));
  });
  return (await screen.findByRole("textbox", { name: "Note editor" })) as HTMLTextAreaElement;
}

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  resetDraftFlush();
  useMobileStore.getState().reset();
  invokeMock.mockClear();
  vi.mocked(toast.error).mockClear();
  useMobileStore.setState({ grantState: "granted", libraryName: "Notesage", speech: null, speechRate: 1.0 });
  setMockInvokeHandler("ios_article_card_meta", () => null);
  clearArticleMetaCache();
  // A device build: the navigation bar and the glass chrome both answer.
  for (const command of NAV_SHELL_COMMANDS) setMockInvokeHandler(command, () => undefined);
  setMockInvokeHandler("ios_set_chrome", () => undefined);
  setMockInvokeHandler("ios_list_directory", () => []);
  setMockInvokeHandler("ios_reload_library_screens", () => undefined);
  setMockInvokeHandler("ios_read_file", () => "# hello");
  setMockInvokeHandler("render_markdown_fragment", () => "<h1>hello</h1>");
  useMobileStore.getState().enterFolder({ relPath: "Sub", name: "Sub" });
});

afterEach(() => {
  setNativeChromeAnswer();
  setNavShellPresented(false);
});

describe("leaving a note in edit mode saves the draft", () => {
  it("the system pop creates a new note from its draft, and the listing is re-read once the file exists", async () => {
    const log: string[] = [];
    const created: { relPath: string; content: string }[] = [];
    let finishCreate: () => void = () => {};
    setMockInvokeHandler("ios_list_directory", (args) => {
      log.push(`list:${(args as { relPath: string }).relPath}`);
      return [];
    });
    setMockInvokeHandler("ios_reload_library_screens", () => {
      log.push("reload");
    });
    setMockInvokeHandler("ios_create_file", (args) => {
      created.push(args as { relPath: string; content: string });
      return new Promise<string>((resolve) => {
        finishCreate = () => {
          log.push("created");
          resolve("Sub/Groceries.md");
        };
      });
    });

    renderWithProviders(<Shell />);
    const editor = await openPendingNote();
    fireEvent.change(editor, { target: { value: "# Groceries\n\n- milk" } });

    // The bar's Back button, or the edge swipe: UIKit has already popped.
    systemPop("Sub");

    expect(useMobileStore.getState().openDoc).toBeNull();
    await waitFor(() => expect(created).toHaveLength(1));
    expect(created[0]).toEqual({ relPath: "Sub/Groceries.md", content: "# Groceries\n\n- milk" });

    // The folder was read when it reappeared, which was before the write
    // finished — so it is read again afterwards, by both listings.
    await act(async () => finishCreate());
    await waitFor(() => {
      const after = log.slice(log.indexOf("created"));
      expect(after).toContain("list:Sub");
      expect(after).toContain("reload");
    });
    expect(created).toHaveLength(1);
  });

  it("the system pop writes an edit to an existing note", async () => {
    const written: { relPath: string; content: string }[] = [];
    setMockInvokeHandler("ios_write_file", (args) => {
      written.push(args as { relPath: string; content: string });
      return null;
    });

    renderWithProviders(<Shell />);
    const editor = await openAndEdit("Sub/hello.md");
    fireEvent.change(editor, { target: { value: "# hello\n\nqueued thought" } });
    systemPop("Sub");

    await waitFor(() => expect(written).toEqual([{ relPath: "Sub/hello.md", content: "# hello\n\nqueued thought" }]));
    expect(useMobileStore.getState().openDoc).toBeNull();
  });

  it("the system pop leaves an existing note alone when nothing was changed", async () => {
    // Opening the editor is not an edit. A write here would touch the file
    // (and sync it) on every Back, and the title rule would rename a note
    // whose first line differs from its file name, just for looking at it.
    const written: unknown[] = [];
    const renamed: unknown[] = [];
    setMockInvokeHandler("ios_write_file", (args) => {
      written.push(args);
      return null;
    });
    setMockInvokeHandler("ios_rename_file", (args) => {
      renamed.push(args);
      return "Sub/renamed.md";
    });

    renderWithProviders(<Shell />);
    await openAndEdit("Sub/hello.md");
    systemPop("Sub");

    await waitFor(() => expect(useMobileStore.getState().openDoc).toBeNull());
    await act(async () => {
      await Promise.resolve();
    });
    expect(written).toEqual([]);
    expect(renamed).toEqual([]);
  });

  it("a notification tap that jumps to the Inbox saves the draft it interrupts", async () => {
    const written: { relPath: string; content: string }[] = [];
    setMockInvokeHandler("ios_write_file", (args) => {
      written.push(args as { relPath: string; content: string });
      return null;
    });

    renderWithProviders(<Shell />);
    const editor = await openAndEdit("Sub/hello.md");
    fireEvent.change(editor, { target: { value: "# hello\n\nmid-sentence" } });
    act(() => useMobileStore.getState().jumpToFolder({ relPath: "Inbox", name: "Inbox" }));

    await waitFor(() => expect(written).toEqual([{ relPath: "Sub/hello.md", content: "# hello\n\nmid-sentence" }]));
  });

  it("the Reader going away for any other reason saves the draft too", async () => {
    const written: { relPath: string; content: string }[] = [];
    setMockInvokeHandler("ios_write_file", (args) => {
      written.push(args as { relPath: string; content: string });
      return null;
    });

    renderWithProviders(<Shell />);
    const editor = await openAndEdit("Sub/hello.md");
    fireEvent.change(editor, { target: { value: "# hello\n\nstill here" } });
    // No navigation action at all: the document is simply no longer open.
    act(() => useMobileStore.setState({ openDoc: null, docStack: [] }));

    await waitFor(() => expect(written).toEqual([{ relPath: "Sub/hello.md", content: "# hello\n\nstill here" }]));
  });

  it("the checkmark followed by a pop saves once, creates one note, and does not reopen it", async () => {
    const created: string[] = [];
    let finishCreate: () => void = () => {};
    setMockInvokeHandler("ios_create_file", (args) => {
      created.push((args as { relPath: string }).relPath);
      return new Promise<string>((resolve) => {
        finishCreate = () => resolve("Sub/Groceries.md");
      });
    });

    renderWithProviders(<Shell />);
    const editor = await openPendingNote();
    fireEvent.change(editor, { target: { value: "# Groceries" } });
    tapNativeSave();
    await waitFor(() => expect(created).toHaveLength(1));
    // …and Back before the coordinated write has answered.
    systemPop("Sub");
    await act(async () => finishCreate());

    // Give a second write, or a reopen, every chance to happen.
    await waitFor(() => expect(callsTo("ios_reload_library_screens").length).toBeGreaterThan(0));
    expect(created).toEqual(["Sub/Groceries.md"]);
    expect(useMobileStore.getState().openDoc).toBeNull();
  });

  it("a pop after the save has finished does not write the same draft again", async () => {
    const written: string[] = [];
    setMockInvokeHandler("ios_write_file", (args) => {
      written.push((args as { content: string }).content);
      return null;
    });

    renderWithProviders(<Shell />);
    const editor = await openAndEdit("Sub/hello.md");
    fireEvent.change(editor, { target: { value: "# hello\n\nonce" } });
    tapNativeSave();
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Note editor" })).toBeNull());
    systemPop("Sub");
    await waitFor(() => expect(useMobileStore.getState().openDoc).toBeNull());
    await act(async () => {});

    expect(written).toEqual(["# hello\n\nonce"]);
  });

  it("popping an untouched new note leaves no file behind", async () => {
    renderWithProviders(<Shell />);
    await openPendingNote();
    systemPop("Sub");

    await waitFor(() => expect(useMobileStore.getState().openDoc).toBeNull());
    await act(async () => {});
    expect(callsTo("ios_create_file")).toHaveLength(0);
    expect(callsTo("ios_write_file")).toHaveLength(0);
  });

  it("a save that fails after the pop is reported natively, and the text comes back when the note is opened again", async () => {
    setMockInvokeHandler("ios_write_file", () => {
      throw new Error("disk full");
    });
    const sheets: string[] = [];
    setMockInvokeHandler("ios_context_menu", (args) => {
      sheets.push((args as { title: string }).title);
      return null;
    });

    renderWithProviders(<Shell />);
    const editor = await openAndEdit("Sub/hello.md");
    fireEvent.change(editor, { target: { value: "# hello\n\nnot to be lost" } });
    systemPop("Sub");

    // A sheet, not a toast: the folder the user is back on is a native screen
    // and the web view that draws toasts is underneath it.
    await waitFor(() => expect(sheets).toHaveLength(1));
    expect(sheets[0]).toContain("disk full");
    expect(toast.error).not.toHaveBeenCalled();

    // The text was not thrown away with the screen.
    act(() => useMobileStore.getState().openDocument({ relPath: "Sub/hello.md", name: "hello.md" }));
    const again = (await screen.findByRole("textbox", { name: "Note editor" })) as HTMLTextAreaElement;
    expect(again.value).toBe("# hello\n\nnot to be lost");
  });

  it("a new note whose creation failed is offered again from the same folder's '+'", async () => {
    setMockInvokeHandler("ios_create_file", () => {
      throw new Error("offline");
    });
    setMockInvokeHandler("ios_context_menu", () => null);

    renderWithProviders(<Shell />);
    const editor = await openPendingNote();
    fireEvent.change(editor, { target: { value: "# Idea" } });
    systemPop("Sub");
    await waitFor(() => expect(callsTo("ios_context_menu")).toHaveLength(1));

    const again = await openPendingNote();
    expect(again.value).toBe("# Idea");
  });

  it("a draft whose ✓ failed is tried again when the note is left", async () => {
    const attempts: string[] = [];
    let failing = true;
    setMockInvokeHandler("ios_write_file", (args) => {
      attempts.push((args as { content: string }).content);
      if (failing) throw new Error("offline");
      return null;
    });

    renderWithProviders(<Shell />);
    const editor = await openAndEdit("Sub/hello.md");
    fireEvent.change(editor, { target: { value: "# hello\n\nsecond try" } });
    tapNativeSave();
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    // Still in the editor, with the text.
    expect((screen.getByRole("textbox", { name: "Note editor" }) as HTMLTextAreaElement).value).toBe(
      "# hello\n\nsecond try",
    );

    failing = false;
    systemPop("Sub");
    await waitFor(() => expect(attempts).toEqual(["# hello\n\nsecond try", "# hello\n\nsecond try"]));
    await act(async () => {});
    expect(attempts).toHaveLength(2);

    // Saved now, so nothing is waiting to be put back in the editor.
    act(() => useMobileStore.getState().openDocument({ relPath: "Sub/hello.md", name: "hello.md" }));
    await screen.findByText("hello");
    expect(screen.queryByRole("textbox", { name: "Note editor" })).toBeNull();
  });

  it("the web Back control reports a failed save once, does not write it again on the way out, and keeps the text", async () => {
    const attempts: string[] = [];
    setMockInvokeHandler("ios_write_file", (args) => {
      attempts.push((args as { content: string }).content);
      throw new Error("disk full");
    });
    setMockInvokeHandler("ios_context_menu", () => null);

    renderWithProviders(<Shell />);
    const editor = await openAndEdit("Sub/hello.md");
    fireEvent.change(editor, { target: { value: "# hello\n\nkept" } });
    act(() => {
      window.dispatchEvent(new CustomEvent("notesage:chrome", { detail: { id: "back" } }));
    });

    await waitFor(() => expect(useMobileStore.getState().openDoc).toBeNull());
    await act(async () => {});
    // Told while the note was still on screen, so the toast — and only once:
    // the Reader unmounting behind Back must not try, and fail, a second time.
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(callsTo("ios_context_menu")).toHaveLength(0);
    expect(attempts).toEqual(["# hello\n\nkept"]);

    act(() => useMobileStore.getState().openDocument({ relPath: "Sub/hello.md", name: "hello.md" }));
    const again = (await screen.findByRole("textbox", { name: "Note editor" })) as HTMLTextAreaElement;
    expect(again.value).toBe("# hello\n\nkept");
  });
});

describe("who asks for the open draft to be saved", () => {
  // The Reader's unmount is the backstop, and it would hide a missing call in
  // any of these — so each is checked against a registered flush directly,
  // including that it is asked while the document is still the open one.
  const openAtFlush: (string | undefined)[] = [];
  const spy = () => {
    openAtFlush.push(useMobileStore.getState().openDoc?.relPath);
  };

  beforeEach(() => {
    openAtFlush.length = 0;
    useMobileStore.getState().openDocument({ relPath: "Sub/hello.md", name: "hello.md" });
  });

  it("closeDocument, before it closes the document", () => {
    registerDraftFlush(spy);
    useMobileStore.getState().closeDocument();
    expect(openAtFlush).toEqual(["Sub/hello.md"]);
    expect(useMobileStore.getState().openDoc).toBeNull();
  });

  it("jumpToFolder, before it leaves the document", () => {
    registerDraftFlush(spy);
    useMobileStore.getState().jumpToFolder({ relPath: "Inbox", name: "Inbox" });
    expect(openAtFlush).toEqual(["Sub/hello.md"]);
    expect(useMobileStore.getState().openDoc).toBeNull();
  });

  it("the system pop, including one that only steps back along the link trail", async () => {
    useMobileStore.getState().openLinkedDocument({ relPath: "Sub/other.md", name: "other.md" });
    renderHook(() => useNativeNavShell(true));
    await documentPushed("Sub/other.md");
    registerDraftFlush(spy);

    // Back to the document the link was followed from: `goBack`, which no
    // store action above covers.
    systemPop("doc:Sub/hello.md");

    expect(openAtFlush).toEqual(["Sub/other.md"]);
    expect(useMobileStore.getState().openDoc?.relPath).toBe("Sub/hello.md");
  });

  it("a flush that throws does not stop the navigation", () => {
    registerDraftFlush(() => {
      throw new Error("boom");
    });
    useMobileStore.getState().closeDocument();
    expect(useMobileStore.getState().openDoc).toBeNull();
  });

  it("unregistering removes only the flush it registered", () => {
    const first = registerDraftFlush(() => openAtFlush.push("first"));
    registerDraftFlush(spy);
    // The previous Reader's cleanup, running after the next one registered.
    first();
    useMobileStore.getState().closeDocument();
    expect(openAtFlush).toEqual(["Sub/hello.md"]);
  });
});
