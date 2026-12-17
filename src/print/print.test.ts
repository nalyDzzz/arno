// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test, vi } from "vitest";
import { PrintJob, printToast, type PrintPhase } from "./print";

function job() {
  const phases: PrintPhase["kind"][] = [];
  const cancel = vi.fn(async () => {});
  const print = new PrintJob(cancel, (phase) => phases.push(phase.kind));
  return { print, phases, cancel };
}

describe("print jobs", () => {
  test("progress can arrive before the command resolves", () => {
    const { print, phases } = job();
    print.event({ kind: "progress", pagesPrinted: 1, pageCount: 3 });
    print.started("job-1");
    print.event({ kind: "done" });
    expect(phases).toEqual(["printing", "done"]);
    expect(print.finished).toBe(true);
  });

  test("cancelling the Windows dialog finishes quietly", () => {
    const { print, phases } = job();
    print.event({ kind: "cancelled" });
    print.dialogCancelled();
    expect(phases).toEqual(["cancelled"]);
    expect(printToast("Lease", print.phase, print.jobId !== undefined)).toBeNull();
  });

  test("cancel before the job id is known waits for it", () => {
    const { print, cancel } = job();
    print.event({ kind: "progress", pagesPrinted: 0, pageCount: 2 });
    print.requestCancel();
    expect(cancel).not.toHaveBeenCalled();
    print.started("job-2");
    expect(cancel).toHaveBeenCalledWith("job-2");
    print.event({ kind: "cancelled" });
    expect(printToast("Lease", print.phase, true)).toBe("Printing cancelled");
  });

  test("errors finish the job and later events are ignored", () => {
    const { print, phases } = job();
    print.started("job-3");
    print.event({ kind: "error", error: { code: "restricted", message: "no" } });
    print.event({ kind: "done" });
    expect(phases).toEqual(["printing", "failed"]);
    expect(printToast("Lease", print.phase, true)).toBe("The document's permissions don't allow printing.");
  });

  test("progress names the page being printed", () => {
    expect(printToast("Lease", { kind: "printing", pagesPrinted: 1, pageCount: 4 }, true)).toBe(
      "Printing Lease: page 2 of 4",
    );
    expect(printToast("Lease", { kind: "printing", pagesPrinted: 4, pageCount: 4 }, true)).toBe(
      "Printing Lease: page 4 of 4",
    );
  });
});
