import { tauriApi } from "@/lib/tauri";
import { useEditorStore, type ScrollToTag } from "@/stores/editor-store";
import { useInboxStore } from "@/stores/inbox-store";
import { useRecordingsStore } from "@/stores/recordings-store";
import { useKnowledgeStore } from "@/stores/knowledge-store";
import { parseFrontmatter, type Frontmatter } from "@/lib/frontmatter";
import { getFileType, isBinaryFileType } from "@/lib/file-utils";
import { setBinaryData } from "@/lib/binary-cache";
import { saveActiveDocumentBeforeLeaving } from "@/hooks/useFileOperations";

/**
 * The Inbox is a mode of the document column, so showing a document means
 * leaving it — including re-opening the file that was already active behind
 * the list, which changes no store state the Inbox could watch.
 */
function leaveDocumentModes(): void {
  const inbox = useInboxStore.getState();
  if (inbox.open) inbox.closeInbox();
  // The Recordings list is the same kind of mode, and was a trap without this.
  useRecordingsStore.getState().closeRecordings();
  useKnowledgeStore.getState().closeKnowledge();
}

/**
 * Make room for the document at `nextPath`: save the open document if it is
 * another file with unsaved changes. Call it as the LAST thing before
 * `openTab`, after the new file has been read, so typing done while it was
 * loading is included.
 *
 * Resolves `false` when the open document could not be saved: it stays open
 * (a toast said why) and the caller must not call `openTab`.
 */
export async function saveBeforeOpening(nextPath: string): Promise<boolean> {
  const editor = useEditorStore.getState();
  const active = editor.openDocuments.find((d) => d.id === editor.activeTabId);
  if (!active || active.filePath === nextPath) return true;
  return saveActiveDocumentBeforeLeaving();
}

/**
 * Read a file and show it in the editor. THE way to open a document.
 *
 * Opening a different document evicts the current one from the store (see
 * `openTab`), before the editor's switch pipeline gets to flush it, so the
 * outgoing document is flushed and saved here first. Callers that went to
 * `openTab` directly — the project tree, the folder peek, links, chat cards —
 * skipped that and dropped whatever auto-save had not written yet.
 *
 * Rejects when the file cannot be read.
 */
export async function openDocument(
  filePath: string,
  fileName: string,
  scrollToTag?: ScrollToTag,
  scrollToText?: string,
): Promise<void> {
  try {
    const fileType = getFileType(fileName);

    const show = async (content: string, frontmatter: Frontmatter | null) => {
      // Could not be saved: the open document stays (a toast said why).
      if (!(await saveBeforeOpening(filePath))) return;
      useEditorStore.getState().openTab(filePath, fileName, content, frontmatter, fileType, scrollToTag, scrollToText);
      leaveDocumentModes();
    };

    if (fileType === "image") {
      await show("", null);
      return;
    }

    if (isBinaryFileType(fileType)) {
      const bytes = await tauriApi.readBinaryFile(filePath);
      setBinaryData(filePath, new Uint8Array(bytes));
      await show("", null);
      return;
    }

    // Text files (markdown, other): read as UTF-8
    const raw = await tauriApi.readFile(filePath);
    if (fileType === "markdown") {
      const { frontmatter, content } = parseFrontmatter(raw);
      await show(content, frontmatter);
    } else {
      await show(raw, null);
    }
  } catch (error) {
    console.error("Failed to read file:", error);
    throw error;
  }
}
