import { Suspense, lazy, useState, useCallback, useEffect } from "react";
import { PlainTextViewer } from "./viewers/PlainTextViewer";
import { SidebarStatusBar } from "./StatusBar";
import { toast } from "sonner";
import { isHtmlViewerFile } from "@/lib/codemirror-languages";
import { useEditorStore } from "@/stores/editor-store";

// Lazy-load heavy viewers — their libraries (pdfjs-dist, docx-preview, foliate-js)
// are only fetched when the user actually opens that file type.
const ImageViewer = lazy(() => import("./viewers/ImageViewer").then(m => ({ default: m.ImageViewer })));
const PdfViewer = lazy(() => import("./viewers/PdfViewer").then(m => ({ default: m.PdfViewer })));
const DocxViewer = lazy(() => import("./viewers/DocxViewer").then(m => ({ default: m.DocxViewer })));
const EpubViewer = lazy(() => import("./viewers/EpubViewer").then(m => ({ default: m.EpubViewer })));
const PptxViewer = lazy(() => import("./viewers/PptxViewer").then(m => ({ default: m.PptxViewer })));

interface ViewerTab {
  id: string;
  filePath: string;
  fileName: string;
  fileType: string;
  content: string;
  isDirty: boolean;
}

interface EditorViewerContainerProps {
  activeTab: ViewerTab;
  focusMode: boolean;
  onOpenFile?: (path: string, name: string) => void;
  onShortcutsOpen?: () => void;
  onOpenActions?: () => void;
  /** Update tab content (for code file editing) */
  updateTabContent?: (tabId: string, content: string, isDirty: boolean) => void;
  /** Save file to disk (for code file editing) */
  saveFile?: (filePath: string, content: string, tabId: string) => Promise<boolean>;
}

export function EditorViewerContainer({ activeTab, focusMode, onOpenFile, onShortcutsOpen, onOpenActions, updateTabContent, saveFile }: EditorViewerContainerProps) {
  const isHtml = isHtmlViewerFile(activeTab.fileName);
  const [htmlSourceMode, setHtmlSourceMode] = useState(false);
  const toggleHtmlSourceMode = useCallback(() => setHtmlSourceMode((v) => !v), []);

  // Reset source mode when the active tab changes so it doesn't leak across files.
  useEffect(() => {
    setHtmlSourceMode(false);
  }, [activeTab.id]);

  // A document opened "at a text" carries it as `scrollToText` until a viewer
  // has taken it. The HTML viewer reads the store itself; the PDF viewer is
  // also the mobile Reader's, where there is no editor store, so it gets the
  // pending text and the way to clear it as props.
  const jumpToText = useEditorStore(
    (s) => s.openDocuments.find((d) => d.id === activeTab.id)?.scrollToText,
  );
  const consumeJumpToText = useCallback(() => {
    useEditorStore.getState().setScrollToText(activeTab.id, undefined);
  }, [activeTab.id]);

  let viewer: React.ReactNode = null;
  switch (activeTab.fileType) {
    case "image":
      viewer = <ImageViewer filePath={activeTab.filePath} />;
      break;
    case "pdf":
      viewer = (
        <PdfViewer
          filePath={activeTab.filePath}
          fileName={activeTab.fileName}
          jumpToText={jumpToText}
          onJumpToTextConsumed={consumeJumpToText}
        />
      );
      break;
    case "docx":
      viewer = (
        <DocxViewer
          filePath={activeTab.filePath}
          fileName={activeTab.fileName}
          onConvertToMarkdown={async (name) => {
            try {
              const { docxToMarkdown } = await import("@/lib/import-utils");
              const { getBinaryData } = await import("@/lib/binary-cache");
              const data = getBinaryData(activeTab.filePath);
              if (!data) { toast.error("No DOCX data available"); return; }
              const md = await docxToMarkdown(data);
              const mdName = name.replace(/\.docx$/i, ".md");
              const dir = activeTab.filePath.slice(0, activeTab.filePath.lastIndexOf("/"));
              const mdPath = `${dir}/${mdName}`;
              const { tauriApi } = await import("@/lib/tauri");
              await tauriApi.writeFile(mdPath, md);
              onOpenFile?.(mdPath, mdName);
              toast.success(`Saved ${mdName}`);
            } catch (err) {
              toast.error(`Import failed: ${err}`);
            }
          }}
        />
      );
      break;
    case "epub":
      viewer = <EpubViewer filePath={activeTab.filePath} fileName={activeTab.fileName} />;
      break;
    case "pptx":
      // Keyed by file: per-file state (slide index, search, zoom) must not carry over between tabs.
      viewer = <PptxViewer key={activeTab.filePath} filePath={activeTab.filePath} fileName={activeTab.fileName} />;
      break;
    case "other":
      viewer = (
        <PlainTextViewer
          content={activeTab.content}
          fileName={activeTab.fileName}
          filePath={activeTab.filePath}
          tabId={activeTab.id}
          isDirty={activeTab.isDirty}
          updateTabContent={
            updateTabContent
              ? (content: string) => updateTabContent(activeTab.id, content, true)
              : undefined
          }
          saveFileWithContent={
            saveFile
              ? (content: string) => { saveFile(activeTab.filePath, content, activeTab.id); }
              : undefined
          }
          sourceMode={isHtml ? htmlSourceMode : undefined}
          onToggleSourceMode={isHtml ? toggleHtmlSourceMode : undefined}
        />
      );
      break;
  }

  return (
    <div className="h-full flex flex-col overflow-hidden">
      <div className="flex-1 min-h-0 overflow-hidden">
        <Suspense fallback={<div className="flex items-center justify-center h-full text-muted-foreground text-sm">Loading viewer...</div>}>
          {viewer}
        </Suspense>
      </div>
      {!focusMode && (
        <SidebarStatusBar
          editor={null}
          onShortcutsOpen={onShortcutsOpen}
          onOpenActions={onOpenActions}
          viewMode={isHtml ? (htmlSourceMode ? "source" : "wysiwyg") : undefined}
          onToggleViewMode={isHtml ? toggleHtmlSourceMode : undefined}
        />
      )}
    </div>
  );
}
