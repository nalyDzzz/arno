// SPDX-License-Identifier: GPL-3.0-or-later
// Edit state per open document (ARCHITECTURE "Editing and saving"). Every
// engine EditResult goes through apply(): it records the new per-page
// revisions, which key the bitmap cache so only changed pages render again,
// and the dirty, undo and redo state the chrome shows.
import { create } from "zustand";
import type { DocId, EditResult } from "../lib/api/types";

export interface DocEditState {
  dirty: boolean;
  canUndo: boolean;
  canRedo: boolean;
  undoLabel?: string;
  redoLabel?: string;
  /** Page index to revision; pages never edited are absent (revision 0). */
  revisions: Readonly<Record<number, number>>;
  /** Increases with every applied result, so views can tell something changed. */
  version: number;
  /** A save is running; a second one waits for it. */
  saving: boolean;
  /**
   * Pages, annotations or stamps were removed this session: earlier
   * revisions in the file can still hold them (ARCHITECTURE "Page graph").
   */
  removedContentRecoverable: boolean;
}

export const CLEAN: DocEditState = {
  dirty: false,
  canUndo: false,
  canRedo: false,
  revisions: {},
  version: 0,
  saving: false,
  removedContentRecoverable: false,
};

export function initialEditState(dirty = false, removedContentRecoverable = false): DocEditState {
  return { ...CLEAN, dirty, removedContentRecoverable };
}

/**
 * Applies one engine result. Revisions only move forward: results arrive in
 * engine order, but a page's revision must never go back even if a stale
 * result were applied late, or the cache would show an older bitmap again.
 */
export function applyEditResult(state: DocEditState | undefined, result: EditResult): DocEditState {
  const previous = state ?? CLEAN;
  let revisions = previous.revisions;
  for (const { pageIndex, revision } of result.changedPages) {
    if ((revisions[pageIndex] ?? 0) >= revision) continue;
    if (revisions === previous.revisions) revisions = { ...revisions };
    (revisions as Record<number, number>)[pageIndex] = revision;
  }
  return {
    ...previous,
    dirty: result.dirty,
    canUndo: result.canUndo,
    canRedo: result.canRedo,
    undoLabel: result.canUndo ? result.undoLabel : undefined,
    redoLabel: result.canRedo ? result.redoLabel : undefined,
    revisions,
    version: previous.version + 1,
    removedContentRecoverable: Boolean(result.removedContentRecoverable),
  };
}

/** Pages whose revision differs between two states. */
export function changedPages(before: DocEditState | undefined, after: DocEditState): number[] {
  const old = before?.revisions ?? {};
  const pages: number[] = [];
  for (const key of Object.keys(after.revisions)) {
    const page = Number(key);
    if ((old[page] ?? 0) !== after.revisions[page]) pages.push(page);
  }
  return pages;
}

/** "Undo add highlight" and friends for tooltips and menus. */
export function undoText(state: DocEditState | undefined, which: "undo" | "redo") {
  const verb = which === "undo" ? "Undo" : "Redo";
  const label = which === "undo" ? state?.undoLabel : state?.redoLabel;
  return label ? `${verb} ${lowerFirst(friendlyLabel(label))}` : verb;
}

/** The engine names annotations by PDF subtype; say what the tools call them. */
const SUBTYPE_WORDS: Record<string, string> = {
  square: "rectangle",
  circle: "ellipse",
  ink: "drawing",
  freetext: "text box",
};

export function friendlyLabel(label: string) {
  return label.replace(/\b(square|circle|ink|freetext)$/i, (word) => SUBTYPE_WORDS[word.toLowerCase()] ?? word);
}

function lowerFirst(text: string) {
  return text ? text[0]!.toLowerCase() + text.slice(1) : text;
}

interface EditsState {
  docs: Record<DocId, DocEditState>;
  /** A document opened: start clean (or dirty, if the engine says so). */
  open(docId: DocId, dirty: boolean, removedContentRecoverable?: boolean): void;
  /**
   * Applies a result. `announce` names the pages to report to
   * `onPagesChanged` instead of those whose revision moved: after a change
   * of page order every revision moves, but only pages that now show
   * something else need their data read again.
   */
  apply(docId: DocId, result: EditResult, announce?: number[]): DocEditState;
  setSaving(docId: DocId, saving: boolean): void;
  forget(docId: DocId): void;
}

type PagesListener = (docId: DocId, pages: number[]) => void;
const pageListeners = new Set<PagesListener>();

/** Called after a result changed page revisions (text and annotation caches refresh). */
export function onPagesChanged(listener: PagesListener) {
  pageListeners.add(listener);
  return () => pageListeners.delete(listener);
}

export const useEdits = create<EditsState>()((set, get) => ({
  docs: {},
  open(docId, dirty, removedContentRecoverable = false) {
    set((state) => ({ docs: { ...state.docs, [docId]: initialEditState(dirty, removedContentRecoverable) } }));
  },
  apply(docId, result, announce) {
    const before = get().docs[docId];
    const after = applyEditResult(before, result);
    set((state) => ({ docs: { ...state.docs, [docId]: after } }));
    const pages = announce ?? changedPages(before, after);
    if (pages.length) pageListeners.forEach((listener) => listener(docId, pages));
    return after;
  },
  setSaving(docId, saving) {
    const current = get().docs[docId];
    if (!current || current.saving === saving) return;
    set((state) => ({ docs: { ...state.docs, [docId]: { ...current, saving } } }));
  },
  forget(docId) {
    set((state) => {
      if (!(docId in state.docs)) return state;
      const docs = { ...state.docs };
      delete docs[docId];
      return { docs };
    });
  },
}));

/** The current revision of a page, for render keys. Read outside React. */
export function pageRevision(docId: DocId, pageIndex: number) {
  return useEdits.getState().docs[docId]?.revisions[pageIndex] ?? 0;
}

export function editState(docId: DocId | undefined): DocEditState | undefined {
  return docId ? useEdits.getState().docs[docId] : undefined;
}

export function isDirty(docId: DocId | undefined) {
  return Boolean(editState(docId)?.dirty);
}
