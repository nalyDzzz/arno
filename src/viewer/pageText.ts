// SPDX-License-Identifier: GPL-3.0-or-later
// Select all and Copy for page text, shared by Ctrl+A and the context menus.

/** The text layer of a mounted page, if its text has loaded. */
export function pageTextLayer(pageIndex: number): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-viewer] [data-page="${pageIndex}"] [data-text-layer]`);
}

/** Selects all text on a page (DESIGN.md 3: Ctrl+A selects the page's text). */
export function selectPageText(pageIndex: number): boolean {
  const layer = pageTextLayer(pageIndex);
  const selection = window.getSelection();
  if (!layer || !selection) return false;
  const range = document.createRange();
  range.selectNodeContents(layer);
  selection.removeAllRanges();
  selection.addRange(range);
  return true;
}

/** The selected page text in the document viewer, if any. */
export function selectedPageText(): string {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed) return "";
  const anchor = selection.anchorNode;
  const element = anchor instanceof Element ? anchor : anchor?.parentElement;
  return element?.closest("[data-viewer]") ? selection.toString() : "";
}

/** Copies the selection the way Ctrl+C does, with the page's line breaks. */
export async function copySelection(): Promise<void> {
  if (document.execCommand("copy")) return;
  const text = window.getSelection()?.toString();
  if (text) await navigator.clipboard.writeText(text);
}
