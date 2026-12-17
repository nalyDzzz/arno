// SPDX-License-Identifier: GPL-3.0-or-later
// While an edit that can reorder pages is on its way, a render or a page
// read answered by the engine may already show the new order although the UI
// still asks by the old indices. Every such answer is dropped and asked for
// again. A window opens when the edit is sent and closes once its result
// (and the new page list) has been applied; anything that started before a
// window closed, or finished while one was open, is suspect.

interface Window {
  epoch: number;
  open: number;
}

const windows = new Map<string, Window>();

function windowFor(docId: string) {
  let window = windows.get(docId);
  if (!window) windows.set(docId, (window = { epoch: 0, open: 0 }));
  return window;
}

/** The current epoch; pass it to `isStable` when the answer arrives. */
export function structuralEpoch(docId: string) {
  return windows.get(docId)?.epoch ?? 0;
}

/** Whether an answer to a request made at `epoch` can be trusted. */
export function isStable(docId: string, epoch: number) {
  const window = windows.get(docId);
  return !window || (window.open === 0 && window.epoch === epoch);
}

/** Opens a window; call the returned function exactly once to close it. */
export function openStructuralWindow(docId: string) {
  const window = windowFor(docId);
  window.epoch++;
  window.open++;
  let closed = false;
  return () => {
    if (closed) return;
    closed = true;
    window.epoch++;
    window.open = Math.max(0, window.open - 1);
  };
}

/**
 * The page list changed without a window around the request (a long job
 * committed it): answers from before now are suspect.
 */
export function bumpStructuralEpoch(docId: string) {
  windowFor(docId).epoch++;
}

export function forgetStructuralWindow(docId: string) {
  windows.delete(docId);
}

/** For PageDataSource: answers to trust (pageData.ts `guard`). */
export function structuralGuard(docId: string) {
  return {
    epoch: () => structuralEpoch(docId),
    stable: (epoch: number) => isStable(docId, epoch),
  };
}

/** The error a dropped answer is reported with; render queues retry it. */
export function staleOrderError() {
  return { code: "cancelled" as const, message: "The page order changed while this was loading" };
}
