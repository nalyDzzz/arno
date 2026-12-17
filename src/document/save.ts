// SPDX-License-Identifier: GPL-3.0-or-later
// Save and Save as (ARCHITECTURE "IPC contract (phase 2)"). Both append an
// incremental update; Save as also moves the open document to the new path.
import { asAppError, saveDocument, saveDocumentAs, saveFlattenedCopy } from "../lib/api";
import { chooseSavePath } from "../lib/api/dialogs";
import { showInFolder } from "../lib/api/files";
import type { AppError, SaveResult } from "../lib/api/types";
import { documentTitle, fileName, folderOf, pathKey } from "../lib/paths";
import { handleDocumentError } from "../app/documentErrors";
import { useEdits } from "../stores/edits";
import { useRecents } from "../stores/recents";
import { useTabs, type DocTab } from "../stores/tabs";
import { showToast } from "../stores/toasts";
import { editErrorText } from "./errorText";

function findTab(tabId: string): DocTab | undefined {
  const tab = useTabs.getState().tabs.find((item) => item.id === tabId);
  return tab?.kind === "doc" && tab.status === "ready" && tab.doc ? tab : undefined;
}

type SavedListener = (tab: DocTab, previousPath: string) => void;
const savedAsListeners = new Set<SavedListener>();

/** Called after Save as moved a tab to a new file (recovery cleans up). */
export function onSavedAs(listener: SavedListener) {
  savedAsListeners.add(listener);
  return () => savedAsListeners.delete(listener);
}

/** Where Save as starts: the original's place for a recovered copy, else the file itself. */
export function suggestedSavePath(tab: DocTab): string | undefined {
  if (tab.recovered) return tab.recovered.originalPath ?? `${tab.title}.pdf`;
  return tab.path;
}

function reportSaveError(tab: DocTab, error: AppError) {
  if (error.code === "cancelled") return;
  if (tab.doc && handleDocumentError(tab.doc.docId, error)) return;
  showToast({
    kind: "error",
    key: `save-${tab.id}`,
    text: editErrorText(error, "save"),
    action:
      error.code === "readOnlyFile" || error.code === "saveFailed"
        ? { label: "Save as…", run: () => void saveTab(tab.id, { as: true }) }
        : undefined,
  });
}

/**
 * Saves a tab. Returns true when its changes are on disk afterwards (also
 * when there was nothing to save), false when the user cancelled or saving
 * failed (the failure has been reported).
 */
export async function saveTab(tabId: string, { as = false }: { as?: boolean } = {}): Promise<boolean> {
  const tab = findTab(tabId);
  if (!tab?.doc) return false;
  const docId = tab.doc.docId;
  const edits = useEdits.getState();
  const state = edits.docs[docId];
  if (state?.saving) return false;
  // A recovery copy lives in app data; keeping it means saving it elsewhere.
  const saveAs = as || Boolean(tab.recovered);
  if (!saveAs && state && !state.dirty) return true;

  let target: string | null = null;
  if (saveAs) {
    try {
      target = await chooseSavePath(suggestedSavePath(tab));
    } catch (error) {
      reportSaveError(tab, asAppError(error));
      return false;
    }
    if (!target) return false;
    if (pathKey(target) === pathKey(tab.path) && !tab.recovered) target = null;
    else if (target && !(await releaseOtherTab(tab, target))) return false;
  }

  edits.setSaving(docId, true);
  try {
    const result: SaveResult = target
      ? await saveDocumentAs(docId, target, { incremental: true })
      : await saveDocument(docId);
    useEdits.getState().apply(docId, result);
    const current = findTab(tabId);
    if (target && current) {
      const previousPath = current.path;
      useTabs.getState().updateDoc(tabId, {
        path: result.path,
        fileName: result.fileName,
        fileSize: result.fileSize,
      });
      useRecents.getState().recordOpen(result.path, current.doc?.pageCount ?? 0);
      const moved = findTab(tabId);
      if (moved) savedAsListeners.forEach((listener) => listener(moved, previousPath));
      showToast({
        kind: "success",
        key: `save-${tabId}`,
        text: `Saved as ${fileName(result.path)}`,
        action: { label: "Show in folder", run: () => void showInFolder(result.path) },
      });
    } else if (current) {
      showToast({ kind: "success", key: `save-${tabId}`, text: `Saved ${documentTitle(current.path)}` });
    }
    return true;
  } catch (reason) {
    const current = findTab(tabId);
    if (current) reportSaveError(current, asAppError(reason));
    return false;
  } finally {
    useEdits.getState().setSaving(docId, false);
  }
}

/**
 * Saving over a file that is open in another tab: Recto holds that file
 * open, so the other tab closes first. One with unsaved changes stays, and
 * the save does not happen.
 */
async function releaseOtherTab(tab: DocTab, target: string): Promise<boolean> {
  const other = useTabs
    .getState()
    .tabs.find((item): item is DocTab => item.kind === "doc" && item.id !== tab.id && pathKey(item.path) === pathKey(target));
  if (!other) return true;
  const docId = other.doc?.docId;
  if (docId && useEdits.getState().docs[docId]?.dirty) {
    showToast({
      kind: "error",
      key: `save-${tab.id}`,
      text: `${fileName(target)} is open in another tab with unsaved changes. Save or close that tab first.`,
    });
    return false;
  }
  await useTabs.getState().closeTab(other.id);
  return true;
}

/** The folder shown under a recovered document's name. */
export function recoveredFrom(tab: DocTab) {
  return tab.recovered?.originalPath ? folderOf(tab.recovered.originalPath) : undefined;
}

export async function exportFlattened(tabId: string) {
  const tab = findTab(tabId);
  if (!tab?.doc) return;
  const { docId } = tab.doc;
  try {
    const path = await chooseSavePath(suggestedSavePath(tab)?.replace(/\.pdf$/i, " - flattened.pdf"));
    if (!path) return;
    await saveFlattenedCopy(docId, path);
    showToast({ kind: "success", text: `Saved flattened copy as ${fileName(path)}` });
  } catch (cause) {
    const error = asAppError(cause);
    if (error.code !== "cancelled") {
      showToast({ kind: "error", text: error.code === "pathExists"
        ? "Choose a new filename for the flattened copy."
        : editErrorText(error, "flatten") });
    }
  }
}
