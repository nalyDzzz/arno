// SPDX-License-Identifier: GPL-3.0-or-later
// Printing through the Windows print dialog (ARCHITECTURE "Printing").
// Progress and Cancel show in one toast; cancelling the dialog is quiet.
import { asAppError, cancelPrint, printChannel, printDocument } from "../lib/api";
import type { AppError, DocId, PrintEvent, PrintJobId } from "../lib/api/types";
import { handleDocumentError } from "../app/documentErrors";
import { editErrorText } from "../document/errorText";
import { dismissToast, updateToast } from "../stores/toasts";

export type PrintPhase =
  | { kind: "dialog" }
  | { kind: "printing"; pagesPrinted: number; pageCount?: number }
  | { kind: "done" }
  | { kind: "cancelled" }
  | { kind: "failed"; error: AppError };

/**
 * One print job's progress, from the events and the command's outcome in
 * whatever order they arrive (events can come before the promise resolves).
 */
export class PrintJob {
  phase: PrintPhase = { kind: "dialog" };
  jobId: PrintJobId | undefined;
  private cancelWanted = false;

  constructor(
    private cancel: (jobId: PrintJobId) => Promise<void>,
    private onChange: (phase: PrintPhase, job: PrintJob) => void,
  ) {}

  get finished() {
    return this.phase.kind === "done" || this.phase.kind === "cancelled" || this.phase.kind === "failed";
  }

  event(event: PrintEvent) {
    if (this.finished) return;
    switch (event.kind) {
      case "progress":
        this.set({ kind: "printing", pagesPrinted: event.pagesPrinted, pageCount: event.pageCount });
        break;
      case "done":
        this.set({ kind: "done" });
        break;
      case "cancelled":
        this.set({ kind: "cancelled" });
        break;
      case "error":
        this.set({ kind: "failed", error: event.error });
        break;
    }
  }

  started(jobId: PrintJobId) {
    this.jobId = jobId;
    if (this.cancelWanted) void this.cancel(jobId).catch(() => {});
    if (this.phase.kind === "dialog") this.set({ kind: "printing", pagesPrinted: 0 });
  }

  dialogCancelled() {
    if (!this.finished) this.set({ kind: "cancelled" });
  }

  failed(error: AppError) {
    if (!this.finished) this.set({ kind: "failed", error });
  }

  /** Cancel from the toast; before the job id is known, cancel once it is. */
  requestCancel() {
    if (this.finished) return;
    this.cancelWanted = true;
    if (this.jobId) void this.cancel(this.jobId).catch(() => {});
  }

  private set(phase: PrintPhase) {
    this.phase = phase;
    this.onChange(phase, this);
  }
}

const running = new Map<DocId, PrintJob>();

/** The toast text for a phase; null when nothing should show. */
export function printToast(title: string, phase: PrintPhase, hadJob: boolean) {
  switch (phase.kind) {
    case "dialog":
      return null;
    case "printing":
      return phase.pageCount
        ? `Printing ${title}: page ${Math.min(phase.pagesPrinted + 1, phase.pageCount)} of ${phase.pageCount}`
        : `Printing ${title}…`;
    case "done":
      return `${title} was sent to the printer`;
    case "cancelled":
      return hadJob ? "Printing cancelled" : null;
    case "failed":
      return editErrorText(phase.error, "print");
  }
}

export async function printDocumentFlow(docId: DocId, title: string, currentPageIndex: number) {
  if (running.get(docId) && !running.get(docId)!.finished) return;
  const key = `print-${docId}`;
  const job = new PrintJob(cancelPrint, (phase, current) => {
    const text = printToast(title, phase, current.jobId !== undefined);
    if (phase.kind === "failed" && handleDocumentError(docId, phase.error)) return;
    if (!text) {
      dismissToast(key);
      return;
    }
    const kind = phase.kind === "failed" ? "error" : phase.kind === "done" ? "success" : "info";
    updateToast({
      key,
      kind,
      text,
      sticky: phase.kind === "printing",
      action: phase.kind === "printing" ? { label: "Cancel", run: () => current.requestCancel() } : undefined,
    });
  });
  running.set(docId, job);
  // The handler must exist before the command runs: events can come first.
  const channel = printChannel((event) => job.event(event));
  try {
    const outcome = await printDocument(docId, { range: "all", currentPageIndex }, channel);
    if (outcome.kind === "cancelled") job.dialogCancelled();
    else job.started(outcome.jobId);
  } catch (error) {
    const appError = asAppError(error);
    if (appError.code === "cancelled") job.dialogCancelled();
    else job.failed(appError);
  }
}
