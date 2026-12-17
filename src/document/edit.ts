// SPDX-License-Identifier: GPL-3.0-or-later
// Runs one engine edit and applies its result, so every edit (annotations,
// form values, undo, redo) updates revisions, dirty and undo state the same
// way, and every failure is explained the same way.
import { asAppError, redo, undo } from "../lib/api";
import type { AppError, DocId, EditResult } from "../lib/api/types";
import { handleDocumentError } from "../app/documentErrors";
import { useEdits } from "../stores/edits";
import { showToast } from "../stores/toasts";
import { editErrorText, type EditAction } from "./errorText";

export interface EditOptions {
  action?: EditAction;
  /** Handles an error itself; return true to skip the default toast. */
  onError?: (error: AppError) => boolean;
}

export async function runEdit(
  docId: DocId,
  operation: () => Promise<EditResult>,
  options: EditOptions = {},
): Promise<EditResult | null> {
  try {
    const result = await operation();
    useEdits.getState().apply(docId, result);
    return result;
  } catch (reason) {
    reportEditError(docId, asAppError(reason), options);
    return null;
  }
}

export function reportEditError(docId: DocId, error: AppError, options: EditOptions = {}) {
  if (error.code === "cancelled") return;
  if (options.onError?.(error)) return;
  if (handleDocumentError(docId, error)) return;
  showToast({ kind: "error", key: `edit-${docId}`, text: editErrorText(error, options.action) });
}

export function undoEdit(docId: DocId) {
  const state = useEdits.getState().docs[docId];
  if (state && !state.canUndo) return Promise.resolve(null);
  return runEdit(docId, () => undo(docId), { action: "undo" });
}

export function redoEdit(docId: DocId) {
  const state = useEdits.getState().docs[docId];
  if (state && !state.canRedo) return Promise.resolve(null);
  return runEdit(docId, () => redo(docId), { action: "undo" });
}
