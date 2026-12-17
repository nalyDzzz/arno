// SPDX-License-Identifier: GPL-3.0-or-later
// What each step of a document's undo history did, as far as the UI needs
// to know: which pages a rotation turned. The engine's history (ARCHITECTURE
// "Editing and saving") says only "Rotate pages"; the page list it returns
// shows the new order but not which pages turned. Keeping the same stack on
// this side lets undo and redo turn the right thumbnails at once instead of
// redrawing every page.

export type StepHint =
  | { kind: "rotate"; ids: readonly string[]; degrees: number }
  | { kind: "other" };

/** The engine label of a rotation (edit/organize.rs). */
export const ROTATE_LABEL = "Rotate pages";

/** Engine history keeps at most 100 steps; keep a few more, only the top matters. */
const LIMIT = 128;

export class HistoryMirror {
  private undoStack: StepHint[] = [];
  private redoStack: StepHint[] = [];

  /** A new edit: it can be undone, and nothing can be redone any more. */
  edit(hint: StepHint) {
    this.undoStack.push(hint);
    if (this.undoStack.length > LIMIT) this.undoStack.splice(0, this.undoStack.length - LIMIT);
    this.redoStack = [];
  }

  /**
   * An undo happened; returns what it reversed. `label` is the engine's
   * label of the step that moved to the redo stack: when it does not match,
   * the mirror lost track (history from before it existed) and says so.
   */
  undone(label: string | undefined): StepHint | undefined {
    const step = this.undoStack.pop();
    if (step) this.redoStack.push(step);
    return matches(step, label) ? step : undefined;
  }

  /** A redo happened; returns what it applied again. */
  redone(label: string | undefined): StepHint | undefined {
    const step = this.redoStack.pop();
    if (step) this.undoStack.push(step);
    return matches(step, label) ? step : undefined;
  }

  clear() {
    this.undoStack = [];
    this.redoStack = [];
  }
}

function matches(step: StepHint | undefined, label: string | undefined) {
  if (!step) return false;
  return (step.kind === "rotate") === (label === ROTATE_LABEL);
}

const mirrors = new Map<string, HistoryMirror>();

export function mirrorFor(docId: string) {
  let mirror = mirrors.get(docId);
  if (!mirror) mirrors.set(docId, (mirror = new HistoryMirror()));
  return mirror;
}

export function forgetMirror(docId: string) {
  mirrors.delete(docId);
}
