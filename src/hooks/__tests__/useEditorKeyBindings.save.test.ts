// @vitest-environment jsdom

/**
 * ⌘S must save what is in the editor, not what the store held at the last
 * render. The markdown serialize is debounced by 150 ms, so ⌘S pressed right
 * after typing used to write the text from before the last words — and then
 * ⌘Q discarded them.
 */

import "@/test/tauri-mock";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { Markdown } from "tiptap-markdown";
import { useEditorStore } from "@/stores/editor-store";
import { useEditorKeyBindings } from "@/hooks/useEditorKeyBindings";
import { scheduleSerialize, flushAllPendingSerializes } from "@/lib/pending-serialize";
import { applyEditorUpdate } from "@/lib/editor-update";

let editor: Editor;
let documentId: string;

function activeTab() {
  const { openDocuments, activeTabId } = useEditorStore.getState();
  const tab = openDocuments.find((d) => d.id === activeTabId);
  if (!tab) throw new Error("no open document");
  return tab;
}

function pressSave(): void {
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", code: "KeyS", metaKey: true, cancelable: true }));
}

beforeEach(() => {
  useEditorStore.setState({ openDocuments: [], activeTabId: null });
  useEditorStore.getState().openTab("/p/a.md", "a.md", "Saved", null, "markdown");
  documentId = useEditorStore.getState().activeTabId as string;
  const element = document.createElement("div");
  document.body.appendChild(element);
  editor = new Editor({
    element,
    extensions: [StarterKit, Markdown],
    content: "<p>Saved</p>",
    // Same wiring as `useEditor`'s onUpdate.
    onUpdate: ({ editor: e }) => scheduleSerialize(e, applyEditorUpdate, documentId),
  });
});

afterEach(() => {
  flushAllPendingSerializes();
  editor.destroy();
  document.body.innerHTML = "";
});

describe("⌘S", () => {
  it("saves text typed inside the serialize debounce", async () => {
    const saveFile = vi.fn(async () => true);
    renderHook(() =>
      useEditorKeyBindings({
        editor,
        activeTab: activeTab(),
        saveFile,
        updateTabContent: useEditorStore.getState().updateTabContent,
        toggleViewMode: vi.fn(),
      }),
    );

    // Typed, and still waiting for the debounced serialize: the store (and
    // the `activeTab` the hook rendered with) does not have it yet.
    act(() => {
      editor.commands.insertContentAt(editor.state.doc.content.size - 1, " and typed");
    });
    expect(activeTab().content).toBe("Saved");
    expect(activeTab().isDirty).toBe(false);

    await act(async () => {
      pressSave();
    });

    expect(saveFile).toHaveBeenCalledTimes(1);
    expect(saveFile).toHaveBeenCalledWith("/p/a.md", "Saved and typed", documentId);
  });

  it("saves nothing when nothing changed", async () => {
    const saveFile = vi.fn(async () => true);
    renderHook(() =>
      useEditorKeyBindings({
        editor,
        activeTab: activeTab(),
        saveFile,
        updateTabContent: useEditorStore.getState().updateTabContent,
        toggleViewMode: vi.fn(),
      }),
    );

    await act(async () => {
      pressSave();
    });

    expect(saveFile).not.toHaveBeenCalled();
  });
});

describe("switching to source mode", () => {
  it("keeps text typed inside the serialize debounce marked unsaved", () => {
    // The switch serializes the editor itself. It used to store the result
    // with the unsaved flag as it stood BEFORE those words, so a document
    // that was clean stayed "saved" with text that was not on disk, and the
    // debounced serialize that followed saw nothing new.
    const { result } = renderHook(() =>
      useEditorKeyBindings({
        editor,
        activeTab: activeTab(),
        saveFile: vi.fn(async () => true),
        updateTabContent: useEditorStore.getState().updateTabContent,
        toggleViewMode: useEditorStore.getState().toggleViewMode,
      }),
    );
    act(() => {
      editor.commands.insertContentAt(editor.state.doc.content.size - 1, " and typed");
    });
    expect(activeTab().isDirty).toBe(false);

    act(() => {
      result.current.handleToggleViewMode();
    });

    expect(activeTab().viewMode).toBe("source");
    expect(activeTab().content).toBe("Saved and typed");
    expect(activeTab().isDirty).toBe(true);
  });

  it("does not mark an unchanged document unsaved", () => {
    const { result } = renderHook(() =>
      useEditorKeyBindings({
        editor,
        activeTab: activeTab(),
        saveFile: vi.fn(async () => true),
        updateTabContent: useEditorStore.getState().updateTabContent,
        toggleViewMode: useEditorStore.getState().toggleViewMode,
      }),
    );

    act(() => {
      result.current.handleToggleViewMode();
    });

    expect(activeTab().viewMode).toBe("source");
    expect(activeTab().isDirty).toBe(false);
  });
});
