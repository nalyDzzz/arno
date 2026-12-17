// SPDX-License-Identifier: GPL-3.0-or-later
import {
  Channel,
  convertFileSrc,
  invoke as tauriInvoke,
} from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { errorCodes } from "./types";
import type {
  AppError,
  OrganizeEdit,
  OrganizeJob,
  JobProgress,
  RewriteOptions,
  JobResult,
  Annotation,
  AnnotationPatch,
  NewAnnotation,
  EditResult,
  FormField,
  SaveResult,
  SaveOptions,
  DocId,
  CloseRequest,
  RecoveryFile,
  OpenedDocument,
  OcrEvent,
  OcrJobId,
  OcrLanguages,
  OcrOptions,
  SearchableEvent,
  RemovalResult,
  SearchableOptions,
  OutlineItem,
  PageLink,
  PageText,
  Point,
  PrintEvent,
  PrintJobId,
  PrintOptions,
  PrintOutcome,
  Selection,
  RenderRequest,
  SearchId,
  SearchOptions,
  SearchEvent,
} from "./types";

export function asAppError(error: unknown): AppError {
  if (typeof error === "object" && error !== null) {
    const { code, message, name } = error as Record<string, unknown>;
    if (typeof message === "string") {
      const known = errorCodes.find((value) => value === code);
      return {
        code: known ?? (name === "AbortError" ? "cancelled" : "internal"),
        message,
      };
    }
  }
  return {
    code: "internal",
    message: typeof error === "string" ? error : "Unexpected application error",
  };
}

async function normalized<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw asAppError(error);
  }
}

function invoke<T>(command: string, args: Record<string, unknown>) {
  return normalized(() => tauriInvoke<T>(command, args));
}

export function choosePdf() {
  return normalized(() =>
    open({
      multiple: false,
      filters: [{ name: "PDF", extensions: ["pdf"] }],
    }),
  );
}

export function openDocument(path: string, password?: string) {
  return invoke<OpenedDocument>("openDocument", { path, password });
}

/** Cancel by ignoring the request. Confirm only after the user has decided. */
export function onCloseRequested(handle: (request: CloseRequest) => void) {
  return normalized(() =>
    listen<CloseRequest>("close-requested", (event) => handle(event.payload)),
  );
}

export function confirmWindowClose(requestId: string) {
  return invoke<void>("confirmWindowClose", { requestId });
}

export function defaultCommentAuthor() {
  return invoke<string>("defaultCommentAuthor", {});
}

/** Open a selected recovery copy via openDocument, then Save As. */
export function listRecoveryFiles() {
  return invoke<RecoveryFile[]>("listRecoveryFiles", {});
}

export function deleteRecoveryFile(path: string) {
  return invoke<void>("deleteRecoveryFile", { path });
}

export function closeDocument(docId: DocId, force = false) {
  return invoke<void>("closeDocument", { docId, force });
}

export function renderUrl({
  docId,
  pageIndex,
  scale,
  generation,
  view,
  tile,
  hideAnnotations,
  revision,
}: RenderRequest) {
  const params = new URLSearchParams({
    scale: String(scale),
    gen: String(generation),
  });
  if (view) params.set("view", view);
  if (hideAnnotations) params.set("hideAnnotations", "true");
  if (revision !== undefined) params.set("revision", String(revision));
  if (tile) {
    params.set("x", String(tile.x));
    params.set("y", String(tile.y));
    params.set("w", String(tile.width));
    params.set("h", String(tile.height));
  }
  return `${convertFileSrc("render", "recto")}/${encodeURIComponent(docId)}/${pageIndex}?${params}`;
}

export function renderPage(request: RenderRequest, signal?: AbortSignal) {
  return normalized(async () => {
    const response = await fetch(renderUrl(request), { signal });
    if (!response.ok) throw await response.json();
    return createImageBitmap(await response.blob());
  });
}

export function getOutline(docId: DocId) {
  return invoke<OutlineItem[]>("getOutline", { docId });
}

export function getPageLinks(
  docId: DocId,
  pageIndex: number,
  view?: RenderRequest["view"],
  generation?: number,
) {
  return invoke<PageLink[]>("getPageLinks", {
    docId,
    pageIndex,
    view,
    generation,
  });
}

export function getPageText(
  docId: DocId,
  pageIndex: number,
  view?: RenderRequest["view"],
  generation?: number,
) {
  return invoke<PageText>("getPageText", {
    docId,
    pageIndex,
    view,
    generation,
  });
}

export function ocrLanguages() {
  return invoke<OcrLanguages>("ocrLanguages", {});
}

export function pageNeedsOcr(docId: DocId, pageIndex: number) {
  return invoke<boolean>("pageNeedsOcr", { docId, pageIndex });
}

export function ocrChannel(handle: (event: OcrEvent) => void) {
  return new Channel<OcrEvent>(handle);
}

export function recognizePages(
  docId: DocId,
  pages: readonly number[] | "all",
  options: OcrOptions,
  onEvent: Channel<OcrEvent>,
) {
  return invoke<OcrJobId>("recognizePages", { docId, pages, options, onEvent });
}

export function searchableChannel(handle: (event: SearchableEvent) => void) {
  return new Channel<SearchableEvent>(handle);
}

export function makeSearchable(
  docId: DocId,
  pages: readonly number[] | "all",
  options: SearchableOptions,
  onEvent: Channel<SearchableEvent>,
) {
  return invoke<OcrJobId>("makeSearchable", { docId, pages, options, onEvent });
}

export function ocrLayerPages(docId: DocId) {
  return invoke<number[]>("ocrLayerPages", { docId });
}

export function removeOcrLayer(docId: DocId, pages: readonly number[] | "all") {
  return invoke<RemovalResult>("removeOcrLayer", { docId, pages });
}

export function cancelOcr(jobId: OcrJobId) {
  return invoke<void>("cancelOcr", { jobId });
}

export function printChannel(handle: (event: PrintEvent) => void) {
  return new Channel<PrintEvent>(handle);
}

export function printDocument(
  docId: DocId,
  options: PrintOptions,
  onEvent: Channel<PrintEvent>,
) {
  return invoke<PrintOutcome>("printDocument", { docId, options, onEvent });
}

export function cancelPrint(jobId: PrintJobId) {
  return invoke<void>("cancelPrint", { jobId });
}

export function searchDocument(
  docId: DocId,
  query: string,
  opts: SearchOptions,
  onEvent: Channel<SearchEvent>,
) {
  return invoke<SearchId>("searchDocument", { docId, query, opts, onEvent });
}

export function cancelSearch(searchId: SearchId) {
  return invoke<void>("cancelSearch", { searchId });
}

// Return a cleanup function synchronously, even if the user types another
// query before the first invocation has returned its search id.
export function startSearch(
  docId: DocId,
  query: string,
  opts: SearchOptions,
  onEvent: (event: SearchEvent) => void,
  onError: (error: AppError) => void,
) {
  let active = true;
  const channel = new Channel<SearchEvent>((event) => {
    if (!active) return;
    if (event.kind === "done" || event.kind === "cancelled") active = false;
    onEvent(event);
  });
  const pending = searchDocument(docId, query, opts, channel);
  void pending.catch((error: unknown) => {
    if (active) onError(asAppError(error));
    active = false;
  });
  return () => {
    if (!active) return;
    active = false;
    void pending.then(cancelSearch, () => {}).catch(onError);
  };
}

export function getSelection(
  docId: DocId,
  pageIndex: number,
  from: Point,
  to: Point,
) {
  return invoke<Selection>("getSelection", { docId, pageIndex, from, to });
}

export function getEditState(docId: DocId) {
  return invoke<EditResult>("getEditState", { docId });
}

export function undo(docId: DocId) {
  return invoke<EditResult>("undo", { docId });
}

export function redo(docId: DocId) {
  return invoke<EditResult>("redo", { docId });
}

export function saveFlattenedCopy(docId: DocId, path: string) {
  return invoke<void>("saveFlattenedCopy", { docId, path });
}

export function saveDocument(docId: DocId) {
  return invoke<SaveResult>("saveDocument", { docId });
}

export function saveDocumentAs(
  docId: DocId,
  path: string,
  options?: SaveOptions,
) {
  return invoke<SaveResult>("saveDocumentAs", { docId, path, options });
}

export function listAnnotations(docId: DocId, pageIndex: number) {
  return invoke<Annotation[]>("listAnnotations", { docId, pageIndex });
}

export function createAnnotation(
  docId: DocId,
  pageIndex: number,
  annotation: NewAnnotation,
) {
  return invoke<EditResult>("createAnnotation", {
    docId,
    pageIndex,
    annotation,
  });
}

export function updateAnnotation(
  docId: DocId,
  pageIndex: number,
  id: string,
  patch: AnnotationPatch,
) {
  return invoke<EditResult>("updateAnnotation", {
    docId,
    pageIndex,
    id,
    patch,
  });
}

export function deleteAnnotation(docId: DocId, pageIndex: number, id: string) {
  return invoke<EditResult>("deleteAnnotation", { docId, pageIndex, id });
}

export function flattenAnnotation(docId: DocId, pageIndex: number, id: string) {
  return invoke<EditResult>("flattenAnnotation", { docId, pageIndex, id });
}

export function listFormFields(docId: DocId, pageIndex: number) {
  return invoke<FormField[]>("listFormFields", { docId, pageIndex });
}

export function setFormValue(
  docId: DocId,
  pageIndex: number,
  id: string,
  value: string,
) {
  return invoke<EditResult>("setFormValue", { docId, pageIndex, id, value });
}

export function resetForm(docId: DocId) {
  return invoke<EditResult>("resetForm", { docId });
}

export function flattenForm(docId: DocId, pageIndex?: number) {
  return invoke<EditResult>("flattenForm", { docId, pageIndex });
}

export function organize(docId: DocId, edit: OrganizeEdit) {
  return invoke<EditResult>("organize", { docId, edit });
}

/** Omit path for in-place publication. Repair stays dirty until Save. */
export function rewriteDocument(
  docId: DocId,
  options: RewriteOptions,
  onProgress?: (progress: JobProgress) => void,
  signal?: AbortSignal,
) {
  return runOrganizeJob({ kind: "rewrite", docId, options }, onProgress, signal);
}

export function cancelOrganizeJob(jobId: string) {
  return invoke<void>("cancelOrganizeJob", { jobId });
}

export function runOrganizeJob(
  job: OrganizeJob,
  onProgress?: (progress: JobProgress) => void,
  signal?: AbortSignal,
) {
  return normalized(async () => {
    if (signal?.aborted) throw new DOMException("Job cancelled", "AbortError");
    const jobId = crypto.randomUUID();
    const progress = new Channel<JobProgress>();
    const cancel = () => void cancelOrganizeJob(jobId).catch(() => {});
    let active = true;
    progress.onmessage = (event) => {
      if (!active) return;
      // An early abort can reach Rust before the job has registered.
      if (signal?.aborted) cancel();
      else onProgress?.(event);
    };
    signal?.addEventListener("abort", cancel);
    try {
      return await invoke<JobResult>("runOrganizeJob", {
        jobId,
        job,
        onProgress: progress,
      });
    } finally {
      active = false;
      signal?.removeEventListener("abort", cancel);
    }
  });
}
