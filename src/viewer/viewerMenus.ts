// SPDX-License-Identifier: GPL-3.0-or-later
// Context menus over the page canvas (DESIGN.md 2.11). Annotation items for
// selected text, Print and the Rotate view / Zoom submenus come with their
// features; the submenus are flat groups under a header until Menu has
// submenus.
import { markupSelection, noteOnSelection } from "../annotate/actions";
import { useAnnotate } from "../annotate/store";
import { hexToColor, sameColor, TOOLS, type MarkupTool } from "../annotate/tools";
import { runCommand } from "../app/commands";
import type { MenuEntry } from "../components/Menu";
import type { DocId } from "../lib/api/types";
import { showToast } from "../stores/toasts";
import type { ViewState } from "../stores/views";
import { controllerFor } from "./controllers";
import { copySelection, selectPageText } from "./pageText";

function selectAll(pageIndex: number): MenuEntry {
  return { id: "select-all", label: "Select all", shortcut: "Ctrl+A", onSelect: () => selectPageText(pageIndex) };
}

export interface SelectionTarget {
  tabId: string;
  docId: DocId;
  /** False when the document can't take annotations (permissions, repair). */
  canAnnotate: boolean;
}

function markup(docId: DocId, tool: MarkupTool) {
  void markupSelection(docId, tool).then((made) => {
    if (made.length === 0) showToast({ kind: "error", text: "Recto couldn't find text to mark up in the selection." });
  });
}

/** Highlight colors, Underline, Strikeout and Add note for selected text. */
function annotationItems({ tabId, docId, canAnnotate }: SelectionTarget): MenuEntry[] {
  const current = useAnnotate.getState().styles.highlight.color;
  const disabled = !canAnnotate;
  return [
    { type: "header", id: "highlight", label: "Highlight" },
    ...TOOLS.highlight.palette.map(
      (swatch): MenuEntry => ({
        id: `highlight-${swatch.hex}`,
        label: swatch.name,
        swatch: swatch.hex,
        radio: true,
        checked: sameColor(hexToColor(swatch.hex), current),
        disabled,
        onSelect: () => {
          useAnnotate.getState().setStyle("highlight", { color: hexToColor(swatch.hex) });
          markup(docId, "highlight");
        },
      }),
    ),
    { type: "separator", id: "s-markup" },
    { id: "underline", label: "Underline", disabled, onSelect: () => markup(docId, "underline") },
    { id: "strikeout", label: "Strikeout", disabled, onSelect: () => markup(docId, "strikeout") },
    { id: "note", label: "Add note", disabled, onSelect: () => void noteOnSelection(tabId, docId) },
  ];
}

/** Page, with a text selection. */
export function selectionMenu(pageIndex: number, target?: SelectionTarget): MenuEntry[] {
  return [
    {
      id: "copy",
      label: "Copy",
      shortcut: "Ctrl+C",
      onSelect: () =>
        void copySelection().catch(() => showToast({ kind: "error", text: "Recto couldn't copy the text." })),
    },
    ...(target ? [{ type: "separator", id: "s0" } as const, ...annotationItems(target)] : []),
    { type: "separator", id: "s1" },
    selectAll(pageIndex),
  ];
}

/** Page, no selection. */
export function pageMenu(tabId: string, pageIndex: number, view: Pick<ViewState, "fit">): MenuEntry[] {
  return [
    selectAll(pageIndex),
    { id: "go-to", label: "Go to page…", shortcut: "Ctrl+G", onSelect: () => runCommand("goToPage") },
    { type: "separator", id: "s1" },
    { type: "header", id: "rotate", label: "Rotate view" },
    {
      id: "rotate-cw",
      label: "Clockwise",
      shortcut: "Ctrl+Shift+Plus",
      onSelect: () => runCommand("rotateClockwise"),
    },
    {
      id: "rotate-ccw",
      label: "Counterclockwise",
      shortcut: "Ctrl+Shift+Minus",
      onSelect: () => runCommand("rotateCounterclockwise"),
    },
    { type: "header", id: "zoom", label: "Zoom" },
    { id: "zoom-in", label: "Zoom in", shortcut: "Ctrl+Plus", onSelect: () => runCommand("zoomIn") },
    { id: "zoom-out", label: "Zoom out", shortcut: "Ctrl+Minus", onSelect: () => runCommand("zoomOut") },
    {
      id: "fit-width",
      label: "Fit width",
      checked: view.fit === "width",
      onSelect: () => controllerFor(tabId)?.setFit("width"),
    },
    {
      id: "fit-page",
      label: "Fit page",
      checked: view.fit === "page",
      onSelect: () => controllerFor(tabId)?.setFit("page"),
    },
    { type: "separator", id: "s2" },
    { id: "print", label: "Print…", shortcut: "Ctrl+P", onSelect: () => runCommand("print") },
    {
      id: "properties",
      label: "Document properties",
      shortcut: "Ctrl+D",
      onSelect: () => runCommand("documentProperties"),
    },
  ];
}
