// @vitest-environment jsdom

/**
 * Text that the app loads into a CodeMirror editor must not be undoable.
 *
 * Both CodeMirror editors load a document by replacing everything in the
 * view. That replace was recorded in the undo history like typing, so ⌘Z went
 * back past it:
 *  - source mode was created empty and then given the note, so one ⌘Z emptied
 *    the note (and auto-save wrote the empty file a second later);
 *  - the code editor is one instance reused for every code file, so ⌘Z in
 *    file B brought back file A's text and auto-save wrote it into B.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { useState } from "react";
import { EditorView } from "@codemirror/view";
import { undo, undoDepth } from "@codemirror/commands";
import { renderWithProviders, act } from "@/test/component-harness";
import { SourceEditor } from "@/components/editor/SourceEditor";
import { SourceModeEditor } from "@/components/editor/SourceModeEditor";
import { CodeEditor } from "@/components/editor/viewers/CodeEditor";

function viewIn(container: HTMLElement): EditorView {
  const dom = container.querySelector<HTMLElement>(".cm-editor");
  if (!dom) throw new Error("no CodeMirror editor rendered");
  const view = EditorView.findFromDOM(dom);
  if (!view) throw new Error("no EditorView for the rendered editor");
  return view;
}

/** Type `text` at the end of the document, as the user would. */
function typeAtEnd(view: EditorView, text: string): void {
  act(() => {
    view.dispatch({
      changes: { from: view.state.doc.length, insert: text },
      userEvent: "input.type",
    });
  });
}

function pressUndo(view: EditorView): void {
  act(() => {
    undo(view);
  });
}

beforeEach(() => {
  document.body.innerHTML = "";
});

describe("source mode", () => {
  function renderSourceMode(updateTabContent = vi.fn(), setFrontmatter = vi.fn()) {
    const utils = renderWithProviders(
      <SourceModeEditor
        tabId="a"
        content="Body of the note"
        frontmatter={{ title: "A" }}
        isDirty={false}
        filePath="/p/a.md"
        sourceWordWrap
        showFloatingToolbar={false}
        updateTabContent={updateTabContent}
        setFrontmatter={setFrontmatter}
        saveFile={vi.fn(async () => true)}
        onToggleViewMode={vi.fn()}
        onToggleWordWrap={vi.fn()}
        onCmViewChange={vi.fn()}
      />,
    );
    return { ...utils, updateTabContent, setFrontmatter };
  }

  it("⌘Z with nothing typed leaves the note as it is", () => {
    const { container, updateTabContent, setFrontmatter } = renderSourceMode();
    const view = viewIn(container);
    const loaded = view.state.doc.toString();
    expect(loaded).toContain("Body of the note");

    pressUndo(view);

    expect(view.state.doc.toString()).toBe(loaded);
    expect(updateTabContent).not.toHaveBeenCalled();
    expect(setFrontmatter).not.toHaveBeenCalled();
  });

  it("⌘Z more times than there are edits stops at the loaded note", () => {
    const { container, updateTabContent } = renderSourceMode();
    const view = viewIn(container);
    const loaded = view.state.doc.toString();

    typeAtEnd(view, "x");
    pressUndo(view);
    pressUndo(view);
    pressUndo(view);

    expect(view.state.doc.toString()).toBe(loaded);
    // Never handed the store an empty note.
    for (const call of updateTabContent.mock.calls) expect(call[1]).not.toBe("");
  });
});

describe("SourceEditor", () => {
  /** One mounted SourceEditor whose `content` prop the test can change. */
  function renderSource(first: string, onUpdate: (content: string) => void) {
    let setContent: (content: string) => void = () => {};
    function Host() {
      const [content, set] = useState(first);
      setContent = set;
      return <SourceEditor content={content} onUpdate={onUpdate} />;
    }
    const utils = renderWithProviders(<Host />);
    return { ...utils, load: (content: string) => act(() => setContent(content)) };
  }

  it("text that replaces the document from outside cannot be undone", () => {
    const onUpdate = vi.fn();
    const { container, load } = renderSource("first", onUpdate);
    const view = viewIn(container);

    load("reloaded from disk");
    expect(view.state.doc.toString()).toBe("reloaded from disk");

    pressUndo(view);

    expect(view.state.doc.toString()).toBe("reloaded from disk");
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("an outside replace also drops the edits made before it", () => {
    const onUpdate = vi.fn();
    const { container, load } = renderSource("first", onUpdate);
    const view = viewIn(container);
    typeAtEnd(view, " typed");
    expect(undoDepth(view.state)).toBe(1);

    load("reloaded from disk");
    onUpdate.mockClear();
    pressUndo(view);

    // Undoing an edit made to text that is no longer there would splice
    // pieces of the old document into the new one.
    expect(undoDepth(view.state)).toBe(0);
    expect(view.state.doc.toString()).toBe("reloaded from disk");
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("another document with the same text still starts a fresh history", () => {
    const onUpdate = vi.fn();
    let setDocumentId: (id: string) => void = () => {};
    function Host() {
      const [documentId, set] = useState("a");
      setDocumentId = set;
      return <SourceEditor content="same text typed" documentId={documentId} onUpdate={onUpdate} />;
    }
    const { container } = renderWithProviders(<Host />);
    const view = viewIn(container);
    // An edit in document A that ends on the text document B also holds.
    act(() => {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "same text" }, userEvent: "input.type" });
      view.dispatch({ changes: { from: view.state.doc.length, insert: " typed" }, userEvent: "input.type" });
    });
    expect(undoDepth(view.state)).toBeGreaterThan(0);

    act(() => setDocumentId("b"));
    onUpdate.mockClear();
    pressUndo(view);

    expect(view.state.doc.toString()).toBe("same text typed");
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("typing after a load can still be undone", () => {
    const onUpdate = vi.fn();
    const { container, load } = renderSource("first", onUpdate);
    const view = viewIn(container);
    load("reloaded");

    typeAtEnd(view, " and typed");
    expect(view.state.doc.toString()).toBe("reloaded and typed");
    pressUndo(view);

    expect(view.state.doc.toString()).toBe("reloaded");
  });
});

describe("CodeEditor", () => {
  interface OpenFile {
    tabId: string;
    fileName: string;
    content: string;
  }
  const A: OpenFile = { tabId: "a", fileName: "a.py", content: "print('a')" };
  const B: OpenFile = { tabId: "b", fileName: "b.py", content: "print('b')" };

  /** The single, unkeyed CodeEditor that EditorViewerContainer reuses. */
  function renderCode(first: OpenFile, updates: Array<{ tabId: string; content: string }>) {
    let show: (file: OpenFile) => void = () => {};
    function Host() {
      const [file, setFile] = useState(first);
      show = setFile;
      return (
        <CodeEditor
          content={file.content}
          fileName={file.fileName}
          filePath={`/p/${file.fileName}`}
          tabId={file.tabId}
          isDirty={false}
          updateTabContent={(content) => updates.push({ tabId: file.tabId, content })}
          saveFileWithContent={vi.fn()}
        />
      );
    }
    const utils = renderWithProviders(<Host />);
    return { ...utils, show: (file: OpenFile) => act(() => show(file)) };
  }

  it("⌘Z in the second file does not bring back the first file's text", () => {
    const updates: Array<{ tabId: string; content: string }> = [];
    const { container, show } = renderCode(A, updates);
    const view = viewIn(container);

    show(B);
    expect(view.state.doc.toString()).toBe(B.content);
    pressUndo(view);

    expect(view.state.doc.toString()).toBe(B.content);
    expect(updates).toEqual([]);
  });

  it("edits made in the first file cannot be undone into the second", () => {
    const updates: Array<{ tabId: string; content: string }> = [];
    const { container, show } = renderCode(A, updates);
    const view = viewIn(container);
    typeAtEnd(view, "\n# edited");

    show(B);
    updates.length = 0;
    pressUndo(view);

    expect(view.state.doc.toString()).toBe(B.content);
    expect(updates).toEqual([]);
  });

  it("switching to a file with the same text still starts a fresh history", () => {
    const updates: Array<{ tabId: string; content: string }> = [];
    const { container, show } = renderCode(A, updates);
    const view = viewIn(container);
    typeAtEnd(view, "\n# edited");
    const edited = view.state.doc.toString();

    // The same text under another file: nothing to load, but the history
    // still belongs to the first file.
    show({ tabId: "c", fileName: "c.py", content: edited });
    updates.length = 0;
    pressUndo(view);

    expect(view.state.doc.toString()).toBe(edited);
    expect(updates).toEqual([]);
  });

  it("typing in the second file can still be undone", () => {
    const updates: Array<{ tabId: string; content: string }> = [];
    const { container, show } = renderCode(A, updates);
    const view = viewIn(container);
    show(B);

    typeAtEnd(view, "\n# more");
    pressUndo(view);

    expect(view.state.doc.toString()).toBe(B.content);
  });
});

describe("source editor: its own text coming back as a prop", () => {
  it("is not a load, even when the view is already a keystroke ahead", () => {
    // Typing goes out through onUpdate and comes back as `content`. If a
    // keystroke lands before that render's effect runs, the prop is one
    // keystroke behind the view. Treating that as a load put the older text
    // back (dropping the keystroke) and, since loads reset it, emptied the
    // undo history.
    let setContent: (text: string) => void = () => {};
    const emitted: string[] = [];
    function Host() {
      const [content, set] = useState("x");
      setContent = set;
      // Deliberately does NOT feed onUpdate back: the test decides when the
      // echo arrives.
      return <SourceEditor content={content} documentId="a" onUpdate={(text) => emitted.push(text)} />;
    }
    const { container } = renderWithProviders(<Host />);
    const view = viewIn(container);

    typeAtEnd(view, "a");
    typeAtEnd(view, "b");
    expect(emitted).toEqual(["xa", "xab"]);
    // The echo of the FIRST keystroke arrives after the second was typed.
    act(() => setContent("xa"));

    expect(view.state.doc.toString()).toBe("xab");
    expect(undoDepth(view.state)).toBeGreaterThan(0);

    act(() => setContent("xab"));
    expect(view.state.doc.toString()).toBe("xab");
    pressUndo(view);
    expect(view.state.doc.toString()).not.toBe("xab");
  });

  it("still loads text that did not come from the editor", () => {
    let setContent: (text: string) => void = () => {};
    function Host() {
      const [content, set] = useState("x");
      setContent = set;
      return <SourceEditor content={content} documentId="a" onUpdate={set} />;
    }
    const { container } = renderWithProviders(<Host />);
    const view = viewIn(container);
    typeAtEnd(view, "a");

    act(() => setContent("reloaded from disk"));

    expect(view.state.doc.toString()).toBe("reloaded from disk");
    expect(undoDepth(view.state)).toBe(0);
  });
});
