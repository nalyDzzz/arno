// SPDX-License-Identifier: GPL-3.0-or-later
// What every shortcut and menu command does. Keyboard dispatch, toolbar and
// menus all go through runCommand so behavior stays in one place.
import { choosePdf } from "../lib/api";
import { showInFolder } from "../lib/api/files";
import { dismissFind } from "../find/FindBar";
import { findFor, openFind, stepFind } from "../find/findSession";
import { closeWindow, setWindowFullscreen } from "../lib/api/window";
import type { Command } from "../shortcuts/bindings";
import { activeTab, useTabs, type DocTab } from "../stores/tabs";
import { useViews } from "../stores/views";
import { controllerFor } from "../viewer/controllers";
import { selectPageText } from "../viewer/pageText";
import { requestPageInputFocus } from "./events";
import { requestCloseTab } from "../document/closing";
import { redoEdit, undoEdit } from "../document/edit";
import { exportFlattened, saveTab } from "../document/save";
import { printDocumentFlow } from "../print/print";
import { focusRegion } from "./regions";
import { useUi } from "./ui";
import { cancelActiveGesture } from "../annotate/hit";
import { chooseTool, setMode } from "../annotate/mode";
import { annotateFor, useAnnotate } from "../annotate/store";
import type { AnnotTool } from "../annotate/tools";
import { deletePages, pageIds, rotatePages, stepPages } from "../organize/actions";
import { selectAll } from "../organize/selection";
import { selectionFor, useOrganize } from "../organize/store";

export type AppCommand = Command | "showInFolder" | "about";

const ANNOTATE_TOOLS: Record<
  | "toolUnderline"
  | "toolStrikeout"
  | "toolNote"
  | "toolPen"
  | "toolRectangle"
  | "toolEllipse"
  | "toolLine"
  | "toolArrow"
  | "toolTextBox"
  | "toolSignature",
  AnnotTool
> = {
  toolUnderline: "underline",
  toolStrikeout: "strikeout",
  toolNote: "note",
  toolPen: "pen",
  toolRectangle: "rectangle",
  toolEllipse: "ellipse",
  toolLine: "line",
  toolArrow: "arrow",
  toolTextBox: "textbox",
  toolSignature: "signature",
};

export interface CommandEvent {
  /** Key auto-repeat: commands that arm state ignore repeats. */
  repeat?: boolean;
}

/** The active tab when it holds an open document. */
function readyTab(): DocTab | undefined {
  const tab = activeTab(useTabs.getState());
  return tab?.kind === "doc" && tab.status === "ready" ? tab : undefined;
}

export async function openFileDialog() {
  const picked = await choosePdf();
  if (typeof picked === "string" && picked) useTabs.getState().openPaths([picked]);
}

export async function toggleFullscreen(on = !useUi.getState().fullscreen) {
  useUi.getState().setFullscreen(on);
  try {
    await setWindowFullscreen(on);
  } catch {
    useUi.getState().setFullscreen(!on);
  }
}

/**
 * Runs a command. Returns false when it did not apply here (for example a
 * page command on the Start tab), so the key can keep its default action.
 */
export function runCommand(command: AppCommand, event: CommandEvent = {}): boolean {
  const tabs = useTabs.getState();
  const ui = useUi.getState();
  const tab = readyTab();
  const controller = controllerFor(tab?.id);
  const views = useViews.getState();
  const view = tab ? views.views[tab.id] : undefined;
  const tabIndex = /^tab([1-8])$/.exec(command);

  if (tabIndex) {
    tabs.activateIndex(Number(tabIndex[1]) - 1);
    return true;
  }

  switch (command) {
    case "openFile":
      void openFileDialog();
      return true;
    case "newTab":
      tabs.newStartTab();
      return true;
    case "closeTab": {
      const current = activeTab(tabs);
      if (!current) return true;
      // Closing the only Start tab closes the window, like closing a browser's last tab.
      if (current.kind === "start" && tabs.tabs.length === 1) void closeWindow();
      else requestCloseTab(current.id);
      return true;
    }
    case "reopenClosedTab":
      tabs.reopenClosed();
      return true;
    case "nextTab":
      tabs.cycle(1);
      return true;
    case "previousTab":
      tabs.cycle(-1);
      return true;
    case "lastTab":
      tabs.activateLast();
      return true;
    case "settings":
      ui.openDialog("settings");
      return true;
    case "shortcutsSheet":
      ui.openDialog("shortcuts");
      return true;
    case "about":
      ui.openDialog("about");
      return true;
    case "nextRegion":
      focusRegion(1);
      return true;
    case "previousRegion":
      focusRegion(-1);
      return true;
    case "toggleFullScreen":
      void toggleFullscreen();
      return true;
    case "escape": {
      // Innermost first: a drag in progress, text being edited, the selected
      // annotation, an open find bar, the Annotate tool, then full screen.
      const ready = readyTab();
      if (cancelActiveGesture()) return true;
      const annotate = ready ? annotateFor(ready.id) : undefined;
      if (ready && annotate?.editing) {
        useAnnotate.getState().setEditing(ready.id, null);
        return true;
      }
      if (ready && annotate?.selected) {
        useAnnotate.getState().select(ready.id, null);
        return true;
      }
      if (ready && findFor(ready.id).open) {
        dismissFind(ready.id);
        return true;
      }
      if (ready && annotate && annotate.tool !== "select" && views.views[ready.id]?.mode === "annotate") {
        useAnnotate.getState().setTool(ready.id, "select");
        return true;
      }
      if (ready && views.views[ready.id]?.mode === "organize" && selectionFor(ready.id).selected.size) {
        const selection = selectionFor(ready.id);
        useOrganize.getState().setSelection(ready.id, { ...selection, selected: new Set() });
        return true;
      }
      if (!ui.fullscreen) return false;
      void toggleFullscreen(false);
      return true;
    }
    case "reserved":
      // Keep WebView2 from printing, reloading or opening its own find bar.
      return true;
    case "selectAll": {
      // Every page in Organize; otherwise the current page's text, never
      // the whole window's.
      const ready = readyTab();
      const view = ready && useViews.getState().views[ready.id];
      if (ready && view?.mode === "organize") {
        useOrganize.getState().setSelection(ready.id, selectAll(selectionFor(ready.id), pageIds(ready.id)));
      } else if (view) selectPageText(view.page);
      return true;
    }
    case "find":
    case "findNext":
    case "findPrevious": {
      // Handled even without a document, so WebView2's own find never opens.
      const ready = readyTab();
      // Find searches the page view: Organize hands over to Read mode.
      if (ready?.id && command === "find" && views.views[ready.id]?.mode === "organize") setMode(ready.id, "read");
      if (ready?.id && command === "find") openFind(ready.id);
      else if (ready?.id) stepFind(ready.id, command === "findNext" ? 1 : -1);
      return true;
    }
    case "modeOrganize":
      // Swallowed without a document, so Alt does not open anything else.
      if (tab && views.views[tab.id]) setMode(tab.id, "organize");
      return true;
    default:
      break;
  }

  if (!tab || !view) return false;

  switch (command) {
    case "documentProperties":
      ui.openDialog("properties");
      return true;
    case "showInFolder":
      void showInFolder(tab.path);
      return true;
    case "toggleSidebar":
      views.patch(tab.id, { sidebarOpen: !view.sidebarOpen });
      return true;
    case "modeRead":
      setMode(tab.id, "read");
      return true;
    case "modeAnnotate":
      setMode(tab.id, "annotate");
      return true;
    case "toolSelect":
      if (view.mode === "annotate" && tab.doc) void chooseTool(tab.id, tab.doc.docId, "select");
      else views.patch(tab.id, { tool: "select" });
      return true;
    case "toolHand":
      // H: the hand while reading, the highlighter while annotating.
      if (view.mode === "annotate" && tab.doc) void chooseTool(tab.id, tab.doc.docId, "highlight");
      else views.patch(tab.id, { tool: "hand" });
      return true;
    case "goToPage":
      requestPageInputFocus();
      return true;
    case "toolUnderline":
    case "toolStrikeout":
    case "toolNote":
    case "toolPen":
    case "toolRectangle":
      // R rotates pages right in Organize.
      if (view.mode === "organize") {
        if (!event.repeat) void rotatePages(tab.id, 1);
        return true;
      }
    // falls through
    case "toolEllipse":
    case "toolLine":
    case "toolArrow":
    case "toolTextBox":
    case "toolSignature": {
      // Annotate tools only answer in Annotate mode; the letters stay free
      // while reading.
      if (view.mode !== "annotate" || !tab.doc) return false;
      void chooseTool(tab.id, tab.doc.docId, ANNOTATE_TOOLS[command]);
      return true;
    }
    case "rotatePagesLeft":
      if (view.mode !== "organize") return false;
      if (!event.repeat) void rotatePages(tab.id, -1);
      return true;
    case "deletePages":
      if (view.mode !== "organize") return false;
      if (!event.repeat) void deletePages(tab.id);
      return true;
    case "movePagesBack":
    case "movePagesForward":
      if (view.mode !== "organize") return false;
      void stepPages(tab.id, command === "movePagesBack" ? -1 : 1);
      return true;
    case "undo":
      if (tab.doc) void undoEdit(tab.doc.docId);
      return true;
    case "redo":
      if (tab.doc) void redoEdit(tab.doc.docId);
      return true;
    case "save":
      void saveTab(tab.id);
      return true;
    case "saveFlattenedCopy":
      void exportFlattened(tab.id);
      return true;
    case "saveAs":
      void saveTab(tab.id, { as: true });
      return true;
    case "print":
      if (tab.doc) void printDocumentFlow(tab.doc.docId, tab.title, view.page);
      return true;

    default:
      break;
  }

  if (!controller) return false;

  switch (command) {
    case "historyBack":
      controller.back();
      return true;
    case "historyForward":
      controller.forward();
      return true;
    case "nextPage":
      controller.nextPage();
      return true;
    case "previousPage":
      controller.previousPage();
      return true;
    case "nextPageIfFits":
      if (controller.pageFits()) controller.nextPage();
      else controller.scrollSideways(1);
      return true;
    case "previousPageIfFits":
      if (controller.pageFits()) controller.previousPage();
      else controller.scrollSideways(-1);
      return true;
    case "firstPage":
      controller.firstPage();
      return true;
    case "lastPage":
      controller.lastPage();
      return true;
    case "screenDown":
    case "screenUp":
      // Space arms the temporary hand: a drag pans, a plain release scrolls.
      if (!event.repeat) controller.armSpace(command === "screenUp");
      return true;
    case "lineDown":
      controller.scrollLine(1);
      return true;
    case "lineUp":
      controller.scrollLine(-1);
      return true;
    case "zoomIn":
      controller.zoomStep(1);
      return true;
    case "zoomOut":
      controller.zoomStep(-1);
      return true;
    case "zoomReset":
      // DESIGN.md: Ctrl+0 resets to the default zoom, fit width.
      controller.setFit("width");
      return true;
    case "toggleFit":
      controller.toggleFit();
      return true;
    case "rotateClockwise":
      controller.rotate(1);
      return true;
    case "rotateCounterclockwise":
      controller.rotate(-1);
      return true;
    default:
      return false;
  }
}
