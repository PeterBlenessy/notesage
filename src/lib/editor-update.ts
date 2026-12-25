import { useEditorStore } from "@/stores/editor-store";

/**
 * Store the markdown the editor just serialized for `documentId`.
 *
 * `documentId` is the document the edit was typed into, captured at keystroke
 * time: the serialize is debounced and one editor instance serves every
 * document, so writing under whatever document is active by now is what once
 * let document A receive document B's text.
 *
 * The unsaved flag is sticky: once a document has unsaved text it stays
 * unsaved until a save clears it. An edit that leaves the markdown as it was
 * (Enter after a sentence — an empty paragraph serializes to nothing — or a
 * character typed and deleted) used to be read as "no change" and cleared the
 * flag, although the text before it had never reached the file; auto-save,
 * ⌘S and save-before-leaving then all skipped it.
 */
export function applyEditorUpdate(content: string, documentId: string | null): void {
  if (!documentId) return;
  const { openDocuments, updateTabContent } = useEditorStore.getState();
  const tab = openDocuments.find((t) => t.id === documentId);
  if (!tab) return;
  updateTabContent(tab.id, content, tab.isDirty || content !== tab.content);
}
