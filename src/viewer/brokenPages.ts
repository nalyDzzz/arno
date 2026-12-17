// SPDX-License-Identifier: GPL-3.0-or-later
// Pages that cannot be shown. The engine marks pages whose size it could not
// read as `broken` when the document opens; others fail later with the
// `brokenPage` error code. Either way the page shows a placeholder, and no
// render, text or link request is sent for it again.
import { create } from "zustand";
import type { DocumentInfo } from "../lib/api/types";
import { onForgetDocument } from "./engine";

interface BrokenPagesState {
  /** Pages found broken after opening, per document. */
  byDoc: Record<string, readonly number[]>;
  mark(docId: string, pageIndex: number): void;
  forget(docId: string): void;
}

export const useBrokenPages = create<BrokenPagesState>()((set) => ({
  byDoc: {},
  mark(docId, pageIndex) {
    set((state) => {
      const pages = state.byDoc[docId] ?? [];
      if (pages.includes(pageIndex)) return state;
      return { byDoc: { ...state.byDoc, [docId]: [...pages, pageIndex] } };
    });
  },
  forget(docId) {
    set((state) => {
      if (!(docId in state.byDoc)) return state;
      const byDoc = { ...state.byDoc };
      delete byDoc[docId];
      return { byDoc };
    });
  },
}));

export function isPageBroken(
  doc: Pick<DocumentInfo, "docId" | "pages">,
  pageIndex: number,
  found: readonly number[] | undefined = useBrokenPages.getState().byDoc[doc.docId],
) {
  return Boolean(doc.pages[pageIndex]?.broken) || Boolean(found?.includes(pageIndex));
}

onForgetDocument((docId) => useBrokenPages.getState().forget(docId));
