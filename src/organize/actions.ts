// SPDX-License-Identifier: GPL-3.0-or-later
// Page operations of Organize mode (DESIGN.md 2.3, 2.12): rotate, delete,
// duplicate, move, insert a blank page, stamps. Each is one engine edit and
// one undo step, through runEdit, so the page list and everything keyed by
// it follow (structure.ts). A signed document asks first: changing its pages
// makes the signature report a change after signing.
import { organize } from "../lib/api";
import type { DocumentInfo, OrganizeEdit, PageSize } from "../lib/api/types";
import { runEdit, undoEdit } from "../document/edit";
import { withIds } from "../document/pageList";
import { showToast } from "../stores/toasts";
import { onForgetDocument } from "../viewer/engine";
import { organizeBlock, type OrganizeAction } from "./permissions";
import { docTab, selectionFor, useOrganize } from "./store";
import { selectIds, selectedIndices, stepMoveTarget } from "./selection";

/** Documents whose signature the reader agreed to break, until they close. */
const confirmedSigned = new Set<string>();
onForgetDocument((docId) => confirmedSigned.delete(docId));

/** Asks before the first page change of a signed document. */
export function confirmSignedChange(doc: Pick<DocumentInfo, "fileName">) {
  return new Promise<boolean>((resolve) =>
    useOrganize.getState().openDialog({ kind: "signed", title: doc.fileName, certified: false, resolve }),
  );
}

/** Whether a page change may go ahead, asking once per document session. */
export async function mayChangeSigned(doc: Pick<DocumentInfo, "docId" | "fileName" | "signed">) {
  if (!doc.signed || confirmedSigned.has(doc.docId)) return true;
  const go = await confirmSignedChange(doc);
  if (go) confirmedSigned.add(doc.docId);
  return go;
}

export function signatureConfirmed(docId: string) {
  return confirmedSigned.has(docId);
}

/** Page ids of a tab's document, in order. */
export function pageIds(tabId: string) {
  const tab = docTab(tabId);
  return tab ? withIds(tab.doc.pages).map((page) => page.id) : [];
}

/** The pages an action applies to: the selection, in document order. */
export function selectedPages(tabId: string) {
  return selectedIndices(selectionFor(tabId), pageIds(tabId));
}

interface EditOptions {
  /** What happens to the selection afterwards. */
  select?: "keep" | "added";
  /** Rotation, remembered for undo and redo. */
  rotate?: { ids: string[]; degrees: number };
}

/**
 * Runs one organize edit for a tab, with the signature question and the
 * refusal explained. Returns true when the engine applied it.
 */
export async function organizeEdit(
  tabId: string,
  edit: OrganizeEdit,
  action: OrganizeAction,
  options: EditOptions = {},
): Promise<boolean> {
  const tab = docTab(tabId);
  if (!tab) return false;
  const doc = tab.doc;
  const blocked = organizeBlock(doc, action);
  if (blocked) {
    showToast({ kind: "error", key: `organize-${doc.docId}`, text: blocked });
    return false;
  }
  if (!(await mayChangeSigned(doc))) return false;
  const before = new Set(pageIds(tabId));
  let askSignature = false;
  const send = (allow: boolean) =>
    runEdit(doc.docId, () => organize(doc.docId, allow ? { ...edit, allowInvalidatingSignatures: true } : edit), {
      action: action === "output" ? "output" : "organize",
      structural: true,
      hint: options.rotate ? { kind: "rotate", ...options.rotate } : undefined,
      onError: (error) => {
        // The engine knows of a signature the document info did not show.
        if (error.code !== "signedDocument" || allow) return false;
        askSignature = true;
        return true;
      },
    });
  let result = await send(confirmedSigned.has(doc.docId));
  if (!result && askSignature) {
    if (!(await confirmSignedChange(doc))) return false;
    confirmedSigned.add(doc.docId);
    result = await send(true);
  }
  if (!result) return false;
  if (options.select === "added" && result.pages) {
    const added = result.pages.map((page) => page.id).filter((id) => !before.has(id));
    if (added.length) useOrganize.getState().setSelection(tabId, selectIds(added));
  }
  return true;
}

export function rotatePages(tabId: string, direction: 1 | -1, pages = selectedPages(tabId)) {
  if (pages.length === 0) return Promise.resolve(false);
  const degrees = direction === 1 ? 90 : 270;
  const ids = pageIds(tabId);
  return organizeEdit(tabId, { kind: "rotate", pages, degrees }, "pages", {
    rotate: { ids: pages.map((index) => ids[index]!), degrees },
  });
}

export async function deletePages(tabId: string, pages = selectedPages(tabId)) {
  const tab = docTab(tabId);
  if (!tab || pages.length === 0) return false;
  if (pages.length >= tab.doc.pageCount) {
    showToast({
      kind: "info",
      key: `organize-${tab.doc.docId}`,
      text: "A document needs at least one page. Keep one, or extract the pages you want to a new file.",
    });
    return false;
  }
  const done = await organizeEdit(tabId, { kind: "delete", pages }, "pages");
  if (done) {
    const docId = tab.doc.docId;
    showToast({
      kind: "info",
      key: `deleted-${docId}`,
      text: pages.length === 1 ? "1 page deleted" : `${pages.length} pages deleted`,
      action: { label: "Undo", run: () => void undoEdit(docId) },
    });
  }
  return done;
}

export function duplicatePages(tabId: string, pages = selectedPages(tabId)) {
  if (pages.length === 0) return Promise.resolve(false);
  return organizeEdit(tabId, { kind: "duplicate", pages }, "duplicate", { select: "added" });
}

export function movePages(tabId: string, pages: number[], target: number) {
  if (pages.length === 0) return Promise.resolve(false);
  return organizeEdit(tabId, { kind: "move", pages, target }, "pages");
}

/** Ctrl+Left / Ctrl+Right: the selected pages move one place. */
export function stepPages(tabId: string, direction: 1 | -1) {
  const tab = docTab(tabId);
  const pages = selectedPages(tabId);
  if (!tab) return Promise.resolve(false);
  const target = stepMoveTarget(pages, tab.doc.pageCount, direction);
  if (target === null) return Promise.resolve(false);
  return movePages(tabId, pages, target);
}

/** A blank page before the first or after the last selected page (or the given one). */
export function insertBlankPage(
  tabId: string,
  where: "before" | "after",
  pages = selectedPages(tabId),
  size: PageSize = "neighbor",
) {
  const tab = docTab(tabId);
  if (!tab) return Promise.resolve(false);
  const target =
    pages.length === 0
      ? where === "before"
        ? 0
        : tab.doc.pageCount
      : where === "before"
        ? pages[0]!
        : pages[pages.length - 1]! + 1;
  return organizeEdit(tabId, { kind: "insertBlank", target, size }, "pages", { select: "added" });
}

/** Where pages from elsewhere go: after the selection, or at the end. */
export function insertionTarget(tabId: string, where: "before" | "after" | "start" | "end") {
  const tab = docTab(tabId);
  const pages = selectedPages(tabId);
  if (!tab) return 0;
  if (where === "start") return 0;
  if (where === "end" || pages.length === 0) return where === "before" && pages.length === 0 ? 0 : tab.doc.pageCount;
  return where === "before" ? pages[0]! : pages[pages.length - 1]! + 1;
}
