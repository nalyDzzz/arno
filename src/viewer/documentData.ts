// SPDX-License-Identifier: GPL-3.0-or-later
// Text and links per open document, shared by every view of it and dropped
// when the document closes.
import { useEffect, useSyncExternalStore } from "react";
import { handleDocumentError } from "../app/documentErrors";
import { getPageLinks, getPageText } from "../lib/api";
import type { PageLink } from "../lib/api/types";
import { generationFor, onForgetDocument } from "./engine";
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
  const onError = (pageIndex: number, error: unknown) => {
    if (!handleDocumentError(docId, error, pageIndex)) {
      console.warn(`Page ${pageIndex + 1}: text or links unavailable`, error);
    }
  };
  data = {
    text: new PageDataSource({
      generations,
      onError,
      fetch: (pageIndex, generation) =>
        getPageText(docId, pageIndex, "main", generation).then((page) => prepareText(page.runs)),
    }),
    links: new PageDataSource({
      generations,
      onError,
      fetch: (pageIndex, generation) => getPageLinks(docId, pageIndex, "main", generation),
    }),
  };
  registry.set(docId, data);
  return data;
}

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
