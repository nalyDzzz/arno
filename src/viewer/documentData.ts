// SPDX-License-Identifier: GPL-3.0-or-later
// Text and links per open document, shared by every view of it and dropped
// when the document closes.
import { useEffect, useSyncExternalStore } from "react";
import { handleDocumentError } from "../app/documentErrors";
import { getPageLinks, getPageText } from "../lib/api";
import type { PageLink } from "../lib/api/types";
import { onPagesChanged } from "../stores/edits";
import { newIndexOf } from "../document/pageList";
import { onPageListChange } from "../document/pageListEvents";
import { generationFor, onForgetDocument } from "./engine";
import { structuralGuard } from "./structuralWindow";
import { PageDataSource } from "./pageData";
import { prepareText, type PreparedText } from "./textMeasure";

export interface DocumentData {
  text: PageDataSource<PreparedText>;
  links: PageDataSource<PageLink[]>;
}

const registry = new Map<string, DocumentData>();

export function documentData(docId: string): DocumentData {
  let data = registry.get(docId);
  if (data) return data;
  const generations = generationFor(docId, "main");
  const guard = structuralGuard(docId);
  const onError = (pageIndex: number, error: unknown) => {
    if (!handleDocumentError(docId, error, pageIndex)) {
      console.warn(`Page ${pageIndex + 1}: text or links unavailable`, error);
    }
  };
  data = {
    text: new PageDataSource({
      generations,
      guard,
      onError,
      fetch: (pageIndex, generation) =>
        getPageText(docId, pageIndex, "main", generation).then((page) => prepareText(page.runs)),
      // Most edits (annotations, form values) leave the text as it was; keep
      // the spans, and with them the reader's selection.
      equals: (a, b) => JSON.stringify(a.runs) === JSON.stringify(b.runs),
    }),
    links: new PageDataSource({
      generations,
      guard,
      onError,
      fetch: (pageIndex, generation) => getPageLinks(docId, pageIndex, "main", generation),
      equals: (a, b) => JSON.stringify(a) === JSON.stringify(b),
    }),
  };
  registry.set(docId, data);
  return data;
}

// Edited pages: flattening paints into page content, so text can change.
onPagesChanged((docId, pages) => {
  const data = registry.get(docId);
  if (!data) return;
  for (const page of pages) {
    data.text.refresh(page);
    data.links.refresh(page);
  }
});

// Text follows its page. Links name destination pages by index, so they are
// read again.
onPageListChange(({ docId, change, reliable }) => {
  const data = registry.get(docId);
  if (!data) return;
  if (reliable) data.text.remap((index) => newIndexOf(change, index));
  else data.text.reset();
  data.links.reset();
});

onForgetDocument((docId) => {
  const data = registry.get(docId);
  if (!data) return;
  data.text.dispose();
  data.links.dispose();
  registry.delete(docId);
});

/** The page's data while it is mounted; undefined until it arrives. */
export function usePageData<T>(source: PageDataSource<T>, pageIndex: number): T | undefined {
  useEffect(() => source.want(pageIndex), [source, pageIndex]);
  return useSyncExternalStore(source.subscribe, () => source.get(pageIndex));
}
