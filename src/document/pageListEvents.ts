// SPDX-License-Identifier: GPL-3.0-or-later
// Who hears about a changed page list. Listeners run synchronously, after
// the page bitmaps moved and before the tab shows the new list, so a view can
// still read its old layout (structure.ts applies the change).
import { create } from "zustand";
import type { PageListChange } from "./pageList";

export interface PageListEvent {
  docId: string;
  change: PageListChange;
  /**
   * False when data read by page index may already show the new order
   * under an old index (a long job committed the change): drop such data
   * instead of moving it.
   */
  reliable: boolean;
}

type Listener = (event: PageListEvent) => void;
const listeners = new Set<Listener>();

export function onPageListChange(listener: Listener) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function emitPageListChange(event: PageListEvent) {
  for (const listener of [...listeners]) listener(event);
}

/**
 * Increases with every change of a document's page list, for views that
 * read whole-document data naming pages by index (the outline).
 */
export const usePageListVersion = create<{ byDoc: Record<string, number> }>()(() => ({ byDoc: {} }));

export function bumpPageListVersion(docId: string) {
  usePageListVersion.setState((state) => ({
    byDoc: { ...state.byDoc, [docId]: (state.byDoc[docId] ?? 0) + 1 },
  }));
}

export function forgetPageListVersion(docId: string) {
  usePageListVersion.setState((state) => {
    if (!(docId in state.byDoc)) return state;
    const byDoc = { ...state.byDoc };
    delete byDoc[docId];
    return { byDoc };
  });
}
