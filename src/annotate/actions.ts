// SPDX-License-Identifier: GPL-3.0-or-later
// Annotation edits: create, update, delete and flatten through runEdit, so
// revisions, dirty state and undo labels update the same way everywhere, and
// a refused change says why.
import {
  createAnnotation,
  deleteAnnotation,
  flattenAnnotation,
  getSelection,
  updateAnnotation,
} from "../lib/api";
import type { Annotation, AnnotationPatch, AppError, DocId, NewAnnotation, Quad, Rect } from "../lib/api/types";
import { runEdit } from "../document/edit";
import { existingPageEdits } from "../document/pageEdits";
import { showToast } from "../stores/toasts";
import { markupAnnotation } from "./build";
import { selectedPageRanges, type PageRange } from "./textRange";
import { useAnnotate, type AnnotationRef } from "./store";
import type { MarkupTool } from "./tools";

/** Why an annotation can't be changed, in the reader's words; null if it can. */
export function lockedText(annotation: Pick<Annotation, "readOnly" | "subtype">, styleLocked = false): string | null {
  const supported = [
    "Highlight",
    "Underline",
    "StrikeOut",
    "Squiggly",
    "Text",
    "Ink",
    "Square",
    "Circle",
    "Line",
    "FreeText",
    "Stamp",
  ];
  if (annotation.readOnly) {
    return supported.includes(annotation.subtype)
      ? "This annotation is locked in the file, so Recto can't change, move or delete it."
      : `Recto can't change this kind of annotation (${annotation.subtype}) yet. It stays in the file as it is.`;
  }
  if (styleLocked) {
    return "This annotation was made in another app. Recto can move, resize or delete it and edit its comment, but its look stays as that app drew it.";
  }
  return null;
}

function refusal(docId: DocId, id: string | undefined) {
  return (error: AppError) => {
    if (error.code !== "unsupportedAnnotation") return false;
    if (id) useAnnotate.getState().markLocked(docId, id);
    showToast({
      kind: "error",
      key: `edit-${docId}`,
      text: "This annotation was made in another app, so Recto can't restyle it. You can still move, resize or delete it.",
    });
    return true;
  };
}

/**
 * Resolves once a mounted page's list includes a new annotation, so selecting
 * it then doesn't look like a selection that went away. Gives up after
 * `timeout`; an unmounted page resolves at once.
 */
export function whenListed(docId: DocId, page: number, id: string, timeout = 2000): Promise<void> {
  const source = existingPageEdits(docId)?.annotations;
  if (!source) return Promise.resolve();
  const listed = () => {
    const list = source.get(page);
    return list === undefined || list.some((annotation) => annotation.id === id);
  };
  if (listed()) return Promise.resolve();
  return new Promise((resolve) => {
    // Both callbacks run later, after `timer` and `stop` are set.
    const finish = () => {
      window.clearTimeout(timer);
      stop();
      resolve();
    };
    const timer = window.setTimeout(finish, timeout);
    const stop = source.subscribe(() => {
      if (listed()) finish();
    });
  });
}

/** Selects an annotation once its page lists it. */
export async function selectWhenListed(tabId: string, ref: AnnotationRef & { docId: DocId }, properties?: boolean) {
  await whenListed(ref.docId, ref.page, ref.id);
  useAnnotate.getState().select(tabId, { page: ref.page, id: ref.id }, properties);
}

/** Adds an annotation; selects it in `tabId` when asked. */
export async function addAnnotation(
  docId: DocId,
  page: number,
  annotation: NewAnnotation,
  select?: { tabId: string; properties?: boolean },
) {
  const result = await runEdit(docId, () => createAnnotation(docId, page, annotation), { action: "annotate" });
  if (result?.annotationId && select) {
    await selectWhenListed(select.tabId, { docId, page, id: result.annotationId }, select.properties);
  }
  return result;
}

export function changeAnnotation(docId: DocId, page: number, id: string, patch: AnnotationPatch) {
  return runEdit(docId, () => updateAnnotation(docId, page, id, patch), {
    action: "annotate",
    onError: refusal(docId, id),
  });
}

export async function removeAnnotation(docId: DocId, page: number, id: string, tabId?: string) {
  const result = await runEdit(docId, () => deleteAnnotation(docId, page, id), { action: "annotate" });
  if (result && tabId) {
    const selected = useAnnotate.getState().tabs[tabId]?.selected;
    if (selected?.id === id) useAnnotate.getState().select(tabId, null);
  }
  return result;
}

export async function flattenOne(docId: DocId, page: number, id: string, tabId?: string) {
  const result = await runEdit(docId, () => flattenAnnotation(docId, page, id), { action: "flatten" });
  if (result && tabId) useAnnotate.getState().select(tabId, null);
  return result;
}

/** The engine's quads for a span of text on one page. */
export async function quadsFor(docId: DocId, range: PageRange): Promise<Quad[]> {
  const selection = await getSelection(docId, range.pageIndex, range.from, range.to);
  return selection.quads;
}

/**
 * Marks up the text selected in the viewer (Annotate tools, the quick bar and
 * the selection menu): one annotation per page the selection touches.
 * Returns what it made; nothing when no text was selected.
 */
export async function markupSelection(docId: DocId, tool: MarkupTool): Promise<(AnnotationRef & { rect: Rect })[]> {
  const ranges = selectedPageRanges();
  const made: (AnnotationRef & { rect: Rect })[] = [];
  if (ranges.length === 0) return made;
  const style = useAnnotate.getState().styles[tool];
  for (const range of ranges) {
    let quads: Quad[];
    try {
      quads = await quadsFor(docId, range);
    } catch {
      continue;
    }
    const annotation = markupAnnotation(tool, quads, style);
    if (!annotation) continue;
    const result = await addAnnotation(docId, range.pageIndex, annotation);
    if (!result) break;
    if (result.annotationId) made.push({ page: range.pageIndex, id: result.annotationId, rect: annotation.rect });
  }
  if (made.length) window.getSelection()?.removeAllRanges();
  return made;
}

/**
 * Highlights the selected text and opens a comment on it (Add note on a
 * selection, as in the quick-annotate bar).
 */
export async function noteOnSelection(tabId: string, docId: DocId) {
  const [first] = await markupSelection(docId, "highlight");
  if (!first) return;
  useAnnotate.getState().setEditing(tabId, {
    kind: "note",
    page: first.page,
    at: { x: first.rect.x + first.rect.width / 2, y: first.rect.y },
    id: first.id,
  });
}

/** The cached annotation, if its page is loaded. */
export function cachedAnnotation(docId: DocId, page: number, id: string): Annotation | undefined {
  return existingPageEdits(docId)?.annotations.get(page)?.find((annotation) => annotation.id === id);
}

let measureContext: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null | undefined;

/**
 * Width of a line at font size 1 in the engine's text box font (Helvetica;
 * Arial has the same metrics).
 */
export function measureHelvetica(line: string): number {
  if (measureContext === undefined) {
    const canvas = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(1, 1) : document.createElement("canvas");
    measureContext = canvas.getContext("2d") as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
    if (measureContext) measureContext.font = '100px Arial, "Liberation Sans", Helvetica, sans-serif';
  }
  if (!measureContext) return line.length * 0.55;
  return measureContext.measureText(line).width / 100;
}
