import { describe, it, expect, beforeEach } from "vitest";
import { useEditorStore } from "@/stores/editor-store";
import { applyEditorUpdate } from "@/lib/editor-update";

function openDoc(content: string): string {
  useEditorStore.getState().openTab("/notes/a.md", "a.md", content, null, "markdown");
  return useEditorStore.getState().activeTabId as string;
}

function doc(id: string) {
  const found = useEditorStore.getState().openDocuments.find((d) => d.id === id);
  if (!found) throw new Error(`document ${id} is not open`);
  return found;
}

describe("applyEditorUpdate", () => {
  beforeEach(() => {
    useEditorStore.setState({ openDocuments: [], activeTabId: null });
  });

  it("marks a clean document unsaved when its markdown changes", () => {
    const id = openDoc("Saved text");

    applyEditorUpdate("Saved text and more", id);

    expect(doc(id).content).toBe("Saved text and more");
    expect(doc(id).isDirty).toBe(true);
  });

  it("leaves a clean document clean when the markdown is unchanged", () => {
    const id = openDoc("Saved text");

    applyEditorUpdate("Saved text", id);

    expect(doc(id).isDirty).toBe(false);
  });

  // The bug: a sentence is typed (serialized, unsaved), then Enter adds an
  // empty paragraph, which serializes to the SAME markdown. Comparing against
  // the last serialized text called that "no change" and cleared the unsaved
  // flag of a sentence that was never written — so auto-save, ⌘S and
  // save-before-leaving all skipped it.
  it("keeps unsaved text unsaved when a later edit leaves the markdown unchanged", () => {
    const id = openDoc("Saved text");
    applyEditorUpdate("Saved text\n\nA new sentence", id);
    expect(doc(id).isDirty).toBe(true);

    applyEditorUpdate("Saved text\n\nA new sentence", id);

    expect(doc(id).isDirty).toBe(true);
    // What is on disk is still the text from before the sentence.
    expect(doc(id).lastSavedContent).toBe("Saved text");
  });

  it("ignores an update for a document that is no longer open", () => {
    const id = openDoc("Saved text");

    applyEditorUpdate("Other text", "not-open");

    expect(doc(id).content).toBe("Saved text");
    expect(doc(id).isDirty).toBe(false);
  });

  it("ignores an update that names no document", () => {
    const id = openDoc("Saved text");

    applyEditorUpdate("Other text", null);

    expect(doc(id).content).toBe("Saved text");
  });
});
