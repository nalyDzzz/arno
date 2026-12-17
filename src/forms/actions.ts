// SPDX-License-Identifier: GPL-3.0-or-later
// Form edits through the engine (each one undoable), and moving focus between
// fields across pages, which may need a page to scroll into view and mount.
import { runEdit } from "../document/edit";
import { pageEdits } from "../document/pageEdits";
import { flattenForm, resetForm, setFormValue } from "../lib/api";
import type { DocId, DocumentInfo } from "../lib/api/types";
import { showToast } from "../stores/toasts";
import { controllerFor } from "../viewer/controllers";
import { nextTabStop, type FieldRef } from "./fields";

export function commitField(docId: DocId, page: number, id: string, value: string) {
  return runEdit(docId, () => setFormValue(docId, page, id, value), { action: "fill" });
}

export async function resetFields(docId: DocId) {
  const result = await runEdit(docId, () => resetForm(docId), { action: "fill" });
  if (result) showToast({ kind: "success", text: "Form reset. Undo with Ctrl+Z." });
  return result;
}

export async function flattenFields(docId: DocId) {
  const result = await runEdit(docId, () => flattenForm(docId), { action: "flatten" });
  if (result) showToast({ kind: "success", text: "Form flattened. Undo with Ctrl+Z." });
  return result;
}

/** A field's control on a mounted page. */
export function fieldElement(page: number, id: string) {
  return document.querySelector<HTMLElement>(
    `[data-viewer] [data-page="${page}"] [data-field="${CSS.escape(id)}"]`,
  );
}

function fullyVisible(element: HTMLElement) {
  const scroller = element.closest<HTMLElement>("[data-viewer]");
  if (!scroller) return false;
  const box = element.getBoundingClientRect();
  const view = scroller.getBoundingClientRect();
  return box.top >= view.top && box.bottom <= view.bottom && box.left >= view.left && box.right <= view.right;
}

/** Focuses a field, scrolling its page into view and waiting for it to mount. */
export async function focusField(tabId: string, doc: Pick<DocumentInfo, "docId" | "hasForm">, target: FieldRef) {
  const mounted = fieldElement(target.page, target.id);
  if (mounted && fullyVisible(mounted)) {
    mounted.focus({ preventScroll: true });
    return;
  }
  const fields = await pageEdits(doc).fields.load(target.page).catch(() => null);
  const field = fields?.find((item) => item.id === target.id);
  if (!field) return;
  controllerFor(tabId)?.revealRect(target.page, field.rect);
  for (let frame = 0; frame < 90; frame++) {
    const element = fieldElement(target.page, target.id);
    if (element) {
      element.focus({ preventScroll: true });
      return;
    }
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
}

/** Tab and Shift+Tab from a field: the next fillable field, on any page. */
export async function tabFromField(
  tabId: string,
  doc: Pick<DocumentInfo, "docId" | "hasForm" | "pageCount">,
  current: FieldRef & { groupId?: string },
  backwards: boolean,
) {
  const source = pageEdits(doc).fields;
  const next = await nextTabStop(doc.pageCount, current, backwards, (page) =>
    source.load(page).catch(() => null),
  );
  if (next) await focusField(tabId, doc, next);
}
