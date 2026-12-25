import { useEffect, useRef, useCallback } from "react";
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, drawSelection, rectangularSelection, placeholder as cmPlaceholder } from "@codemirror/view";
import { EditorState, Compartment } from "@codemirror/state";
import { markdown } from "@codemirror/lang-markdown";
import { yamlFrontmatter } from "./codemirror-frontmatter";
import { defaultKeymap, indentWithTab, historyKeymap } from "@codemirror/commands";
import { searchKeymap, highlightSelectionMatches } from "@codemirror/search";
import { bracketMatching, foldGutter, foldKeymap, indentOnInput } from "@codemirror/language";
import { notesageExtensions } from "./codemirror-theme";
import { ghostTextExtensionCM } from "./codemirror-ghost-text";
import { resettableHistory } from "./codemirror-load";

interface SourceEditorProps {
  content: string;
  /** The document being shown. When it changes the undo history starts
   *  afresh, even if the new document happens to hold the same text. */
  documentId?: string;
  wordWrap?: boolean;
  onUpdate?: (content: string) => void;
  onSave?: () => void;
  onToggleViewMode?: () => void;
  onToggleWordWrap?: () => void;
  /** Called when the CodeMirror EditorView is created/destroyed. */
  onViewReady?: (view: EditorView | null) => void;
}

/** More than a burst of typing can leave waiting for its render. */
const MAX_UNECHOED_TEXTS = 64;

export function SourceEditor({ content, documentId, wordWrap = true, onUpdate, onSave, onToggleViewMode, onToggleWordWrap, onViewReady }: SourceEditorProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onUpdateRef = useRef(onUpdate);
  const onSaveRef = useRef(onSave);
  const onToggleViewModeRef = useRef(onToggleViewMode);
  const onToggleWordWrapRef = useRef(onToggleWordWrap);
  const wrapCompartment = useRef(new Compartment());
  // Undo history that a load can start afresh (see `codemirror-load.ts`).
  const undoHistory = useRef(resettableHistory());
  const shownDocumentId = useRef(documentId);

  // Keep refs in sync
  onUpdateRef.current = onUpdate;
  onSaveRef.current = onSave;
  onToggleViewModeRef.current = onToggleViewMode;
  onToggleWordWrapRef.current = onToggleWordWrap;

  // Track whether we're programmatically setting content (to avoid feedback loops)
  const settingContent = useRef(false);
  // Texts sent out through onUpdate that have not come back as `content` yet.
  // See the content effect below.
  const emittedNotEchoed = useRef<string[]>([]);

  const handleSave = useCallback(() => {
    onSaveRef.current?.();
  }, []);

  // Create editor
  useEffect(() => {
    if (!containerRef.current) return;

    const appKeymap = keymap.of([
      {
        key: "Mod-s",
        run: () => {
          handleSave();
          return true;
        },
      },
      {
        key: "Shift-Mod-/",
        run: () => {
          onToggleViewModeRef.current?.();
          return true;
        },
      },
      {
        key: "Alt-z",
        run: () => {
          onToggleWordWrapRef.current?.();
          return true;
        },
      },
    ]);

    const updateListener = EditorView.updateListener.of((update) => {
      if (update.docChanged && !settingContent.current) {
        const value = update.state.doc.toString();
        const pending = emittedNotEchoed.current;
        pending.push(value);
        if (pending.length > MAX_UNECHOED_TEXTS) pending.shift();
        onUpdateRef.current?.(value);
      }
    });

    const state = EditorState.create({
      doc: content,
      extensions: [
        appKeymap,
        ...ghostTextExtensionCM,
        ...notesageExtensions,
        lineNumbers(),
        highlightActiveLine(),
        highlightActiveLineGutter(),
        drawSelection(),
        rectangularSelection(),
        bracketMatching(),
        indentOnInput(),
        foldGutter(),
        undoHistory.current.extension,
        highlightSelectionMatches(),
        markdown({ extensions: [yamlFrontmatter] }),
        cmPlaceholder("Start typing markdown..."),
        keymap.of([
          indentWithTab,
          ...defaultKeymap,
          ...historyKeymap,
          ...foldKeymap,
          ...searchKeymap,
        ]),
        updateListener,
        wrapCompartment.current.of(wordWrap ? EditorView.lineWrapping : []),
      ],
    });

    const view = new EditorView({
      state,
      parent: containerRef.current,
    });

    viewRef.current = view;
    onViewReady?.(view);

    return () => {
      view.destroy();
      viewRef.current = null;
      onViewReady?.(null);
    };
    // Only create once — content updates handled separately
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Dynamically toggle word wrap via compartment
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: wrapCompartment.current.reconfigure(
        wordWrap ? EditorView.lineWrapping : []
      ),
    });
  }, [wordWrap]);

  // Update content when switching tabs (external content change)
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;

    const currentContent = view.state.doc.toString();
    // This editor's own text, coming back as a prop. When a keystroke lands
    // before this effect runs, the prop is that keystroke BEHIND the view;
    // it is an echo, not a document to load. Loading it put the older text
    // back, dropping the keystroke, and emptied the undo history.
    const pending = emittedNotEchoed.current;
    const echoAt = pending.lastIndexOf(content);
    if (echoAt >= 0) {
      pending.splice(0, echoAt + 1);
    } else {
      pending.length = 0;
    }
    if (echoAt >= 0 && shownDocumentId.current === documentId) {
      return;
    }
    if (currentContent !== content) {
      // A load, not an edit: ⌘Z must not go back past it.
      settingContent.current = true;
      undoHistory.current.load(view, content);
      settingContent.current = false;
    } else if (shownDocumentId.current !== documentId) {
      // Same text under another document: nothing to load, but the undo
      // steps still belong to the document that was open before.
      undoHistory.current.reset(view);
    }
    shownDocumentId.current = documentId;
  }, [content, documentId]);

  return (
    <div className="h-full">
      <div ref={containerRef} className="source-editor h-full" />
    </div>
  );
}
