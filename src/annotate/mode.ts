// SPDX-License-Identifier: GPL-3.0-or-later
// Switching modes and Annotate tools from the toolbar, shortcuts and menus.
import type { DocId } from "../lib/api/types";
import { useViews, type Mode } from "../stores/views";
import { selectedPageText } from "../viewer/pageText";
import { useSignatures } from "../signature/library";
import { markupSelection } from "./actions";
import { annotateFor, useAnnotate } from "./store";
import { isMarkupTool, type AnnotTool } from "./tools";

export function setMode(tabId: string, mode: Mode) {
  useViews.getState().patch(tabId, { mode });
  if (mode !== "annotate") {
    const store = useAnnotate.getState();
    store.select(tabId, null);
    store.setEditing(tabId, null);
  }
}

/**
 * Chooses a tool. A markup tool chosen while text is selected marks up that
 * text right away; choosing the active tool again goes back to Select.
 */
export async function chooseTool(tabId: string, docId: DocId, tool: AnnotTool) {
  const store = useAnnotate.getState();
  const current = annotateFor(tabId).tool;
  if (isMarkupTool(tool) && selectedPageText().trim()) {
    store.setTool(tabId, tool);
    await markupSelection(docId, tool);
    return;
  }
  if (tool === current && tool !== "select") {
    store.setTool(tabId, "select");
    return;
  }
  store.setTool(tabId, tool);
  if (tool === "signature" && useSignatures.getState().items.length === 0) {
    useSignatures.getState().openDialog("signature", undefined, tabId);
  }
}
