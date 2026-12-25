import { Compartment, Transaction, type Extension } from "@codemirror/state";
import { history } from "@codemirror/commands";
import type { EditorView } from "@codemirror/view";

/**
 * Undo history that the app can start afresh.
 *
 * Both CodeMirror editors load a document by replacing everything in the
 * view. Dispatched as an ordinary change, that replace is an undo step like
 * typing: ⌘Z in source mode went back to the empty document the editor was
 * created with, and ⌘Z in the code editor (one instance, reused for every
 * code file) brought back the previous file's text — and auto-save wrote the
 * result to disk a second later.
 *
 * The history lives in a compartment so a load can throw it away: steps
 * recorded against text that is no longer there cannot be replayed onto the
 * new text without splicing pieces of the old document into it.
 */
export interface ResettableHistory {
  /** Put this in the editor's extensions in place of `history()`. */
  extension: Extension;
  /** Forget every undo and redo step. */
  reset: (view: EditorView) => void;
  /** Replace the whole document with `text`, as a load: not undoable. */
  load: (view: EditorView, text: string) => void;
}

export function resettableHistory(): ResettableHistory {
  const compartment = new Compartment();

  const reset = (view: EditorView) => {
    // Taking the extension out drops its state; putting it back starts empty.
    view.dispatch({ effects: compartment.reconfigure([]) });
    view.dispatch({ effects: compartment.reconfigure(history()) });
  };

  const load = (view: EditorView, text: string) => {
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: text },
      annotations: Transaction.addToHistory.of(false),
    });
    reset(view);
  };

  return { extension: compartment.of(history()), reset, load };
}
