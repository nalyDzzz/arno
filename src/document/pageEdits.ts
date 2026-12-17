// SPDX-License-Identifier: GPL-3.0-or-later
// Annotations and form fields per page of an open document, fetched for
// mounted pages (and the comments panel), cached, and refreshed when an edit
// changes a page. Also document-wide facts found along the way: an XFA form,
// and signature fields.
import { create } from "zustand";
import { asAppError, listAnnotations, listFormFields } from "../lib/api";
import type { Annotation, DocId, DocumentInfo, FormField } from "../lib/api/types";
import { handleDocumentError } from "../app/documentErrors";
import { onPagesChanged } from "../stores/edits";
import { generationFor, onForgetDocument } from "../viewer/engine";
import { PageDataSource } from "../viewer/pageData";
import { structuralGuard } from "../viewer/structuralWindow";
import { newIndexOf } from "./pageList";
import { onPageListChange } from "./pageListEvents";

export interface PageEdits {
  annotations: PageDataSource<Annotation[]>;
  fields: PageDataSource<FormField[]>;
}

interface DocFacts {
  /** The form is XFA: the engine can't list or fill its fields. */
  xfa: Record<DocId, boolean>;
  /** Signature fields found by the scan (signed or not). */
  signatureFields: Record<DocId, number>;
}

export const useDocFacts = create<DocFacts>()(() => ({ xfa: {}, signatureFields: {} }));

const registry = new Map<DocId, PageEdits>();
const same = <T,>(a: T, b: T) => JSON.stringify(a) === JSON.stringify(b);

/** Subtypes that belong to other layers: links, form widgets, note popups. */
const NOT_COMMENTS = new Set(["Link", "Widget", "Popup"]);

export function isComment(annotation: Pick<Annotation, "subtype">) {
  return !NOT_COMMENTS.has(annotation.subtype);
}

export function pageEdits(doc: Pick<DocumentInfo, "docId" | "hasForm">): PageEdits {
  const docId = doc.docId;
  let data = registry.get(docId);
  if (data) return data;
  const generations = generationFor(docId, "main");
  const guard = structuralGuard(docId);
  const onError = (pageIndex: number, error: unknown) => {
    const appError = asAppError(error);
    if (appError.code === "unsupportedXfa") {
      useDocFacts.setState((state) => ({ xfa: { ...state.xfa, [docId]: true } }));
      return;
    }
    if (!handleDocumentError(docId, appError, pageIndex)) {
      console.warn(`Page ${pageIndex + 1}: annotations or fields unavailable`, appError);
    }
  };
  data = {
    annotations: new PageDataSource({
      generations,
      guard,
      onError,
      limit: 400,
      equals: same,
      fetch: (pageIndex) => listAnnotations(docId, pageIndex).then((list) => list.filter(isComment)),
    }),
    fields: new PageDataSource({
      generations,
      guard,
      onError,
      equals: same,
      fetch: (pageIndex) => (doc.hasForm ? listFormFields(docId, pageIndex) : Promise.resolve([])),
    }),
  };
  registry.set(docId, data);
  return data;
}

/** The cache if it exists, without creating one. */
export function existingPageEdits(docId: DocId) {
  return registry.get(docId);
}

onPagesChanged((docId, pages) => {
  const data = registry.get(docId);
  if (!data) return;
  for (const page of pages) {
    data.annotations.refresh(page);
    data.fields.refresh(page);
  }
});

// Annotations and fields follow their page.
onPageListChange(({ docId, change, reliable }) => {
  const data = registry.get(docId);
  if (!data) return;
  for (const source of [data.annotations, data.fields]) {
    if (reliable) source.remap((index) => newIndexOf(change, index));
    else source.reset();
  }
});

onForgetDocument((docId) => {
  const data = registry.get(docId);
  if (data) {
    data.annotations.dispose();
    data.fields.dispose();
    registry.delete(docId);
  }
  useDocFacts.setState((state) => {
    const xfa = { ...state.xfa };
    const signatureFields = { ...state.signatureFields };
    delete xfa[docId];
    delete signatureFields[docId];
    return { xfa, signatureFields };
  });
});

const scanned = new Set<DocId>();
/** Pages checked for signature fields; forms with signatures are short. */
export const SIGNATURE_SCAN_PAGES = 50;

/**
 * Looks for signature fields on the first pages of a form, in the
 * background, once per open document. DocumentInfo does not say whether a
 * document is signed (see docs: contract gaps), so fields are the signal.
 */
export async function scanSignatureFields(doc: Pick<DocumentInfo, "docId" | "hasForm" | "pageCount">) {
  if (!doc.hasForm || scanned.has(doc.docId)) return;
  scanned.add(doc.docId);
  const data = pageEdits(doc);
  let count = 0;
  for (let page = 0; page < Math.min(doc.pageCount, SIGNATURE_SCAN_PAGES); page++) {
    if (!registry.has(doc.docId)) return;
    try {
      const fields = await data.fields.load(page);
      count += fields.filter((field) => field.kind === "signature").length;
    } catch {
      // XFA or an unreadable page: nothing to learn here.
      if (useDocFacts.getState().xfa[doc.docId]) return;
    }
  }
  if (count > 0) {
    useDocFacts.setState((state) => ({ signatureFields: { ...state.signatureFields, [doc.docId]: count } }));
  }
}

onForgetDocument((docId) => scanned.delete(docId));
