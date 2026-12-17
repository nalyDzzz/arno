// SPDX-License-Identifier: GPL-3.0-or-later
// Organize output jobs: extract, split, merge, images to PDF, export as
// images, and inserting pages from files and images. Each runs in the
// engine with progress and Cancel in one toast; a new PDF opens in a new
// tab, files in a folder get "Show in folder". Closing a tab cancels the
// jobs that read or change its document (the engine only cancels them when
// the document reloads).
import { create } from "zustand";
import { asAppError, runOrganizeJob } from "../lib/api";
import { chooseSavePath } from "../lib/api/dialogs";
import { showInFolder } from "../lib/api/files";
import { insertTempPath, removeInsertTemp } from "../lib/api/organize";
import type { AppError, DocId, EditResult, JobProgress, OrganizeJob, SplitMode } from "../lib/api/types";
import { documentTitle, fileName, folderOf, pathKey } from "../lib/paths";
import { editErrorText } from "../document/errorText";
import { applyEditOutcome } from "../document/structure";
import { saveTab } from "../document/save";
import { dismissToast, showToast, updateToast, type ToastAction } from "../stores/toasts";
import { onTabClosed, useTabs, type DocTab } from "../stores/tabs";
import { confirmSignedChange, mayChangeSigned, pageIds, selectedPages, signatureConfirmed } from "./actions";
import {
  activeJobsFor,
  cancelledText,
  doneText,
  formatPageList,
  isActive,
  jobsReducer,
  progressText,
  type JobAction,
  type JobKind,
  type Jobs,
} from "./jobState";
import { organizeBlock } from "./permissions";
import { selectIds } from "./selection";
import { docTab, useOrganize } from "./store";

interface JobsStore {
  jobs: Jobs;
  dispatch(action: JobAction): void;
}

export const useJobs = create<JobsStore>()((set) => ({
  jobs: {},
  dispatch: (action) => set((state) => ({ jobs: jobsReducer(state.jobs, action) })),
}));

const controllers = new Map<string, AbortController>();
/** A progress toast only for jobs that take a moment. */
const PROGRESS_DELAY_MS = 400;
const PROGRESS_INTERVAL_MS = 100;

function dispatch(action: JobAction) {
  useJobs.getState().dispatch(action);
}

export function cancelJob(id: string) {
  const job = useJobs.getState().jobs[id];
  if (!job || !isActive(job)) return;
  dispatch({ type: "cancel", id });
  showProgress(id, true);
  controllers.get(id)?.abort();
}

/** Cancels every running job that reads or changes a document. */
export function cancelJobsFor(docId: string) {
  for (const job of activeJobsFor(useJobs.getState().jobs, docId)) cancelJob(job.id);
}

onTabClosed((tab) => {
  if (tab.kind === "doc" && tab.doc) cancelJobsFor(tab.doc.docId);
});

const shownAt = new Map<string, number>();

function showProgress(id: string, force = false) {
  const job = useJobs.getState().jobs[id];
  if (!job || !isActive(job)) return;
  const now = performance.now();
  const last = shownAt.get(id);
  if (last === undefined && !force) return; // not shown yet: the delay decides
  if (!force && last !== undefined && now - last < PROGRESS_INTERVAL_MS) return;
  shownAt.set(id, now);
  updateToast({
    key: `job-${id}`,
    kind: "info",
    text: progressText(job),
    sticky: true,
    action: job.phase === "running" ? { label: "Cancel", run: () => cancelJob(id) } : undefined,
  });
}

export interface JobContext {
  id: string;
  signal: AbortSignal;
  progress(progress: JobProgress): void;
  step(index: number, count: number): void;
  attach(docId: string): void;
  run(job: OrganizeJob): ReturnType<typeof runOrganizeJob>;
}

export interface JobOutcome {
  paths: string[];
  /** The finished toast; omitted for the default text. */
  text?: string;
  action?: ToastAction;
}

class Cancelled extends Error {}

/** A failure the flow has already put into words for the reader. */
class JobFailure extends Error {}

/** Thrown inside a job to stop it quietly (the user said no to a question). */
export function stopJob(): never {
  throw new Cancelled();
}

function failureText(kind: JobKind, error: AppError) {
  // These jobs read other files too, so a missing file may be one of them.
  if (error.code === "fileNotFound" && (kind === "merge" || kind === "imagesToPdf" || kind === "insertImages")) {
    return "Recto couldn't find one of the files. Check that they are still there and try again.";
  }
  const action = kind === "insertFile" || kind === "insertImages" ? "import" : "output";
  return editErrorText(error, action);
}

/** Runs a job with progress, Cancel and the outcome in one toast. */
export async function runJob(
  kind: JobKind,
  docId: DocId | undefined,
  body: (job: JobContext) => Promise<JobOutcome>,
): Promise<JobOutcome | null> {
  const id = crypto.randomUUID();
  const controller = new AbortController();
  controllers.set(id, controller);
  dispatch({ type: "start", id, kind, docId });
  const key = `job-${id}`;
  const timer = window.setTimeout(() => showProgress(id, true), PROGRESS_DELAY_MS);
  const context: JobContext = {
    id,
    signal: controller.signal,
    progress: (progress) => {
      dispatch({ type: "progress", id, ...progress });
      showProgress(id);
    },
    step: (index, count) => {
      dispatch({ type: "step", id, index, count });
      showProgress(id);
    },
    attach: (other) => dispatch({ type: "attach", id, docId: other }),
    run: (job) => runOrganizeJob(job, context.progress, controller.signal),
  };
  try {
    const outcome = await body(context);
    if (controller.signal.aborted) throw new Cancelled();
    dispatch({ type: "done", id, paths: outcome.paths });
    updateToast({ key, kind: "success", text: outcome.text ?? doneText(kind, outcome.paths), action: outcome.action });
    return outcome;
  } catch (error) {
    const appError = error instanceof Cancelled ? null : asAppError(error);
    if (!appError || appError.code === "cancelled" || controller.signal.aborted) {
      dispatch({ type: "cancelled", id });
      if (shownAt.has(id) || controller.signal.aborted) updateToast({ key, kind: "info", text: cancelledText(kind) });
      else dismissToast(key);
    } else {
      dispatch({ type: "failed", id, error: appError.message });
      const text = error instanceof JobFailure ? error.message : failureText(kind, appError);
      updateToast({ key, kind: "error", text });
    }
    return null;
  } finally {
    window.clearTimeout(timer);
    controllers.delete(id);
    shownAt.delete(id);
    // Finished jobs stay only in their toast.
    window.setTimeout(() => dispatch({ type: "remove", id }), 0);
  }
}

// ---------------------------------------------------------------- helpers

type ReadyTab = DocTab & { doc: NonNullable<DocTab["doc"]> };

/** Opens a PDF in a tab (or finds it) and waits until it is ready. */
export function openAndWait(path: string): Promise<ReadyTab | null> {
  const key = pathKey(path);
  useTabs.getState().openPaths([path]);
  const find = () =>
    useTabs.getState().tabs.find((tab): tab is DocTab => tab.kind === "doc" && pathKey(tab.path) === key);
  return new Promise((resolve) => {
    const settle = (): boolean => {
      const tab = find();
      if (!tab || tab.status === "error") {
        resolve(null);
        return true;
      }
      if (tab.status === "ready" && tab.doc) {
        resolve(tab as ReadyTab);
        return true;
      }
      return false;
    };
    if (settle()) return;
    const stop = useTabs.subscribe(() => {
      if (settle()) stop();
    });
  });
}

function openResult(path: string): ToastAction {
  return { label: "Open", run: () => useTabs.getState().openPaths([path]) };
}

function folderAction(path: string): ToastAction {
  return { label: "Show in folder", run: () => void showInFolder(path).catch(() => {}) };
}

/** The suggested file next to the document, "Report (pages 1-3).pdf". */
function besideDocument(doc: { path: string }, suffix: string) {
  const folder = folderOf(doc.path);
  const name = `${documentTitle(doc.path)}${suffix}.pdf`;
  return folder ? `${folder}\\${name}` : name;
}

function refuse(docId: DocId, text: string) {
  showToast({ kind: "error", key: `organize-${docId}`, text });
}

/** Asks for the password of a file being inserted; null when cancelled. */
export function askPassword(path: string, wrong: boolean) {
  return new Promise<string | null>((resolve) =>
    useOrganize.getState().openDialog({ kind: "password", fileName: fileName(path), wrong, resolve }),
  );
}

// ------------------------------------------------------------------- jobs

/** Extract…: the selected pages to a new PDF, opened in a new tab. */
export async function extractPages(tabId: string, pages = selectedPages(tabId)) {
  const tab = docTab(tabId);
  if (!tab || pages.length === 0) return;
  const { doc } = tab;
  const blocked = organizeBlock(doc, "output");
  if (blocked) return refuse(doc.docId, blocked);
  let path: string | null;
  try {
    path = await chooseSavePath(besideDocument(doc, ` (pages ${formatPageList(pages)})`));
  } catch (error) {
    return refuse(doc.docId, editErrorText(asAppError(error), "output"));
  }
  if (!path) return;
  const target = path;
  const outcome = await runJob("extract", doc.docId, async (job) => {
    const result = await job.run({ kind: "extract", docId: doc.docId, pages, path: target });
    return { paths: result.paths };
  });
  if (outcome?.paths[0]) useTabs.getState().openPaths([outcome.paths[0]]);
}

/** Split: parts in a folder, named by a pattern. */
export async function splitDocument(tabId: string, split: SplitMode, directory: string, pattern: string) {
  const tab = docTab(tabId);
  if (!tab) return;
  const { doc } = tab;
  const blocked = organizeBlock(doc, "output");
  if (blocked) return refuse(doc.docId, blocked);
  await runJob("split", doc.docId, async (job) => {
    const result = await job.run({ kind: "split", docId: doc.docId, split, directory, pattern });
    return { paths: result.paths, action: result.paths[0] ? folderAction(result.paths[0]) : undefined };
  });
}

/** Export as images: one file per page in a folder. */
export async function exportImages(
  tabId: string,
  options: { pages?: number[]; directory: string; pattern: string; format: "png" | "jpeg"; dpi: number },
) {
  const tab = docTab(tabId);
  if (!tab) return;
  const { doc } = tab;
  const blocked = organizeBlock(doc, "output");
  if (blocked) return refuse(doc.docId, blocked);
  await runJob("exportImages", doc.docId, async (job) => {
    const result = await job.run({ kind: "exportImages", docId: doc.docId, ...options });
    return { paths: result.paths, action: result.paths[0] ? folderAction(result.paths[0]) : undefined };
  });
}

export interface ImageLayout {
  size: "fit" | "a4" | "letter";
  margin: number;
  orientation: "auto" | "portrait" | "landscape";
}

/** Images to PDF: a new PDF, opened in a new tab. */
export async function imagesToPdf(paths: string[], path: string, layout: ImageLayout) {
  const outcome = await runJob("imagesToPdf", undefined, async (job) => {
    const result = await job.run({ kind: "imagesToPdf", paths, path, ...layout });
    return { paths: result.paths };
  });
  if (outcome?.paths[0]) useTabs.getState().openPaths([outcome.paths[0]]);
}

/**
 * Inserts pages from a PDF into a document, asking for its password when
 * it has one and about the document's signature. Returns the result or
 * null; throws for the job to report.
 */
async function insertFileStep(
  job: JobContext,
  docId: DocId,
  docName: string,
  source: { path: string; pages?: number[]; target: number; askedName?: string },
): Promise<EditResult> {
  let password: string | undefined;
  let wrong = false;
  let allow = signatureConfirmed(docId);
  for (;;) {
    try {
      const result = await job.run({
        kind: "insertFile",
        docId,
        path: source.path,
        password,
        pages: source.pages,
        target: source.target,
        allowInvalidatingSignatures: allow || undefined,
      });
      if (!result.edit) throw asAppError({ code: "internal", message: "The engine returned no edit." });
      return result.edit;
    } catch (error) {
      const appError = asAppError(error);
      if (appError.code === "passwordRequired" || appError.code === "invalidPassword") {
        const answer = await askPassword(source.path, wrong || appError.code === "invalidPassword");
        if (answer === null) stopJob();
        password = answer;
        wrong = true;
        continue;
      }
      if (appError.code === "signedDocument" && !allow) {
        if (!(await confirmSignedChange({ fileName: docName }))) stopJob();
        allow = true;
        continue;
      }
      // The file being added is checked first, so a missing file is it.
      if (appError.code === "fileNotFound") {
        throw new JobFailure(`Recto couldn't find ${fileName(source.path)}. Check that it is still there and try again.`);
      }
      throw appError;
    }
  }
}

/** Applies an insert's result and selects the new pages. */
function applyInsert(tabId: string, docId: DocId, edit: EditResult) {
  const before = new Set(pageIds(tabId));
  applyEditOutcome(docId, edit, { step: "edit", hint: { kind: "other" }, reliable: false });
  const added = (edit.pages ?? []).map((page) => page.id).filter((id) => !before.has(id));
  if (added.length) useOrganize.getState().setSelection(tabId, selectIds(added));
  return added.length;
}

/** Insert pages from a PDF at `target`. */
export async function insertFromFile(tabId: string, path: string, target: number, pages?: number[]) {
  const tab = docTab(tabId);
  if (!tab) return;
  const { doc } = tab;
  const blocked = organizeBlock(doc, "pages");
  if (blocked) return refuse(doc.docId, blocked);
  if (!(await mayChangeSigned(doc))) return;
  let count = 0;
  await runJob("insertFile", doc.docId, async (job) => {
    const edit = await insertFileStep(job, doc.docId, doc.fileName, { path, pages, target });
    count = applyInsert(tabId, doc.docId, edit);
    return { paths: [path], text: doneText("insertFile", [path], count) };
  });
}

/** Insert images: made into a PDF in the temp folder, inserted, then removed. */
export async function insertImages(tabId: string, paths: string[], target: number, layout: ImageLayout) {
  const tab = docTab(tabId);
  if (!tab || paths.length === 0) return;
  const { doc } = tab;
  const blocked = organizeBlock(doc, "pages");
  if (blocked) return refuse(doc.docId, blocked);
  if (!(await mayChangeSigned(doc))) return;
  await runJob("insertImages", doc.docId, async (job) => {
    const temp = await insertTempPath();
    try {
      await job.run({ kind: "imagesToPdf", paths, path: temp, ...layout });
      const edit = await insertFileStep(job, doc.docId, doc.fileName, { path: temp, target });
      const count = applyInsert(tabId, doc.docId, edit);
      return { paths, text: doneText("insertImages", paths, count) };
    } finally {
      void removeInsertTemp(temp);
    }
  });
}

/**
 * Merge: this document, then the other files in order, into a new PDF.
 * There is no single merge job in the engine (a contract gap): the document
 * is extracted to the new file, which opens in a new tab; each file is
 * inserted at its end; then it is saved.
 */
export async function mergeFiles(tabId: string, files: string[], output: string) {
  const tab = docTab(tabId);
  if (!tab) return;
  const { doc } = tab;
  const blocked = organizeBlock(doc, "output");
  if (blocked) return refuse(doc.docId, blocked);
  const all = Array.from({ length: doc.pageCount }, (_, index) => index);
  await runJob("merge", doc.docId, async (job) => {
    const count = files.length + 1;
    job.step(0, count);
    const extracted = await job.run({ kind: "extract", docId: doc.docId, pages: all, path: output });
    const path = extracted.paths[0] ?? output;
    const merged = await openAndWait(path);
    if (!merged) throw asAppError({ code: "io", message: `Recto couldn't open ${fileName(path)}.` });
    if (job.signal.aborted) stopJob();
    job.attach(merged.doc.docId);
    for (const [index, file] of files.entries()) {
      job.step(index + 1, count);
      const current = docTab(merged.id);
      if (!current) stopJob(); // the new tab was closed
      const edit = await insertFileStep(job, current.doc.docId, current.doc.fileName, {
        path: file,
        target: current.doc.pageCount,
      });
      applyEditOutcome(current.doc.docId, edit, { step: "edit", hint: { kind: "other" }, reliable: false });
    }
    if (files.length > 0) {
      if (!(await saveTab(merged.id))) {
        return { paths: [path], text: `Files merged into ${fileName(path)}, but not saved yet. Save it with Ctrl+S.` };
      }
      // The merge's own toast says it; one is enough.
      dismissToast(`save-${merged.id}`);
    }
    return { paths: [path], action: folderAction(path) };
  });
}

/** Choosing where a new PDF goes, for dialogs. */
export async function chooseOutput(suggested: string) {
  try {
    return await chooseSavePath(suggested);
  } catch (error) {
    showToast({ kind: "error", text: editErrorText(asAppError(error), "output") });
    return null;
  }
}

export { besideDocument, openResult };
