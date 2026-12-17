// SPDX-License-Identifier: GPL-3.0-or-later
// The shortcuts from DESIGN.md section 3 for features that exist. Labels feed
// the shortcuts sheet (Ctrl+/).
import { createKeymap, type Binding } from "./keymap";

export type Command =
  | "openFile"
  | "newTab"
  | "closeTab"
  | "reopenClosedTab"
  | "nextTab"
  | "previousTab"
  | "tab1"
  | "tab2"
  | "tab3"
  | "tab4"
  | "tab5"
  | "tab6"
  | "tab7"
  | "tab8"
  | "lastTab"
  | "documentProperties"
  | "goToPage"
  | "find"
  | "selectAll"
  | "findNext"
  | "findPrevious"
  | "historyBack"
  | "historyForward"
  | "nextPage"
  | "previousPage"
  | "nextPageIfFits"
  | "previousPageIfFits"
  | "firstPage"
  | "lastPage"
  | "screenDown"
  | "screenUp"
  | "lineDown"
  | "lineUp"
  | "zoomIn"
  | "zoomOut"
  | "zoomReset"
  | "toggleFit"
  | "rotateClockwise"
  | "rotateCounterclockwise"
  | "toggleSidebar"
  | "toggleFullScreen"
  | "escape"
  | "modeRead"
  | "modeAnnotate"
  | "modeOrganize"
  | "toolSelect"
  | "toolHand"
  | "toolUnderline"
  | "toolStrikeout"
  | "toolNote"
  | "toolPen"
  | "toolRectangle"
  | "toolEllipse"
  | "toolLine"
  | "toolArrow"
  | "toolTextBox"
  | "toolSignature"
  | "deletePages"
  | "rotatePagesLeft"
  | "movePagesBack"
  | "movePagesForward"
  | "undo"
  | "redo"
  | "save"
  | "saveAs"
  | "saveFlattenedCopy"
  | "print"
  | "settings"
  | "shortcutsSheet"
  | "nextRegion"
  | "previousRegion"
  | "reserved";

export const BINDINGS: readonly Binding<Command>[] = [
  { command: "openFile", keys: ["Ctrl+O"], label: "Open file" },
  { command: "newTab", keys: ["Ctrl+T"], label: "New Start tab" },
  { command: "closeTab", keys: ["Ctrl+W", "Ctrl+F4"], label: "Close tab" },
  { command: "reopenClosedTab", keys: ["Ctrl+Shift+T"], label: "Reopen closed tab" },
  { command: "nextTab", keys: ["Ctrl+Tab", "Ctrl+PgDn"], label: "Next tab" },
  { command: "previousTab", keys: ["Ctrl+Shift+Tab", "Ctrl+PgUp"], label: "Previous tab" },
  { command: "tab1", keys: ["Ctrl+1"], label: "Go to tab 1–8" },
  { command: "tab2", keys: ["Ctrl+2"] },
  { command: "tab3", keys: ["Ctrl+3"] },
  { command: "tab4", keys: ["Ctrl+4"] },
  { command: "tab5", keys: ["Ctrl+5"] },
  { command: "tab6", keys: ["Ctrl+6"] },
  { command: "tab7", keys: ["Ctrl+7"] },
  { command: "tab8", keys: ["Ctrl+8"] },
  { command: "lastTab", keys: ["Ctrl+9"], label: "Go to last tab" },
  { command: "documentProperties", keys: ["Ctrl+D"], label: "Document properties" },
  { command: "find", keys: ["Ctrl+F"], label: "Find" },
  {
    command: "selectAll",
    keys: ["Ctrl+A"],
    scope: "view",
    label: "Select all text on the page (pages in Organize)",
  },
  { command: "findNext", keys: ["F3"], label: "Next result" },
  { command: "findPrevious", keys: ["Shift+F3"], label: "Previous result" },
  { command: "goToPage", keys: ["Ctrl+G", "Ctrl+Shift+N"], label: "Go to page" },
  { command: "historyBack", keys: ["Alt+Left"], label: "Back (after a jump)" },
  { command: "historyForward", keys: ["Alt+Right"], label: "Forward" },
  { command: "nextPage", keys: ["PgDn"], scope: "view", label: "Next page" },
  { command: "previousPage", keys: ["PgUp"], scope: "view", label: "Previous page" },
  {
    command: "nextPageIfFits",
    keys: ["Right"],
    scope: "canvas",
    label: "Next page when the page fits",
  },
  {
    command: "previousPageIfFits",
    keys: ["Left"],
    scope: "canvas",
    label: "Previous page when the page fits",
  },
  { command: "firstPage", keys: ["Home", "Ctrl+Home"], scope: "view", label: "First page" },
  { command: "lastPage", keys: ["End", "Ctrl+End"], scope: "view", label: "Last page" },
  { command: "screenDown", keys: ["Space"], scope: "canvas", label: "Scroll a screen down" },
  { command: "screenUp", keys: ["Shift+Space"], scope: "canvas", label: "Scroll a screen up" },
  { command: "lineDown", keys: ["Down"], scope: "canvas", label: "Scroll down" },
  { command: "lineUp", keys: ["Up"], scope: "canvas", label: "Scroll up" },
  { command: "zoomIn", keys: ["Ctrl+Plus"], label: "Zoom in" },
  { command: "zoomOut", keys: ["Ctrl+Minus"], label: "Zoom out" },
  { command: "zoomReset", keys: ["Ctrl+0"], label: "Reset zoom (fit width)" },
  { command: "toggleFit", keys: ["Ctrl+\\"], label: "Toggle fit page / fit width" },
  { command: "rotateClockwise", keys: ["Ctrl+Shift+Plus"], label: "Rotate view clockwise" },
  {
    command: "rotateCounterclockwise",
    keys: ["Ctrl+Shift+Minus"],
    label: "Rotate view counterclockwise",
  },
  { command: "toggleSidebar", keys: ["F4"], label: "Toggle sidebar" },
  { command: "toggleFullScreen", keys: ["F11"], label: "Full screen" },
  { command: "escape", keys: ["Esc"], scope: "view" },
  { command: "modeRead", keys: ["Alt+1"], label: "Read mode" },
  { command: "modeAnnotate", keys: ["Alt+2"], label: "Annotate mode" },
  { command: "modeOrganize", keys: ["Alt+3"], label: "Organize mode" },
  { command: "save", keys: ["Ctrl+S"], label: "Save" },
  { command: "saveAs", keys: ["Ctrl+Shift+S"], label: "Save as" },
  { command: "print", keys: ["Ctrl+P"], label: "Print" },
  // Undo and redo leave text fields alone, so typing keeps its own undo.
  { command: "undo", keys: ["Ctrl+Z"], scope: "view", label: "Undo" },
  { command: "redo", keys: ["Ctrl+Y", "Ctrl+Shift+Z"], scope: "view", label: "Redo" },
  { command: "toolSelect", keys: ["V"], scope: "view", label: "Select tool" },
  // H is the hand in Read mode and the highlighter in Annotate mode.
  { command: "toolHand", keys: ["H"], scope: "view", label: "Hand tool (Read), highlight (Annotate)" },
  { command: "toolUnderline", keys: ["U"], scope: "view", label: "Underline (Annotate)" },
  { command: "toolStrikeout", keys: ["K"], scope: "view", label: "Strikeout (Annotate)" },
  { command: "toolNote", keys: ["N"], scope: "view", label: "Note (Annotate)" },
  { command: "toolPen", keys: ["P"], scope: "view", label: "Pen (Annotate)" },
  // R is the rectangle in Annotate mode and rotates pages right in Organize.
  { command: "toolRectangle", keys: ["R"], scope: "view", label: "Rectangle (Annotate), rotate right (Organize)" },
  { command: "rotatePagesLeft", keys: ["Shift+R"], scope: "view", label: "Rotate pages left (Organize)" },
  { command: "deletePages", keys: ["Delete"], scope: "view", label: "Delete pages (Organize)" },
  { command: "movePagesBack", keys: ["Ctrl+Left"], scope: "view", label: "Move pages back (Organize)" },
  { command: "movePagesForward", keys: ["Ctrl+Right"], scope: "view", label: "Move pages forward (Organize)" },
  { command: "toolEllipse", keys: ["O"], scope: "view", label: "Ellipse (Annotate)" },
  { command: "toolLine", keys: ["L"], scope: "view", label: "Line (Annotate)" },
  { command: "toolArrow", keys: ["A"], scope: "view", label: "Arrow (Annotate)" },
  { command: "toolTextBox", keys: ["T"], scope: "view", label: "Text box (Annotate)" },
  { command: "toolSignature", keys: ["S"], scope: "view", label: "Signature (Annotate)" },
  { command: "settings", keys: ["Ctrl+,"], label: "Settings" },
  { command: "shortcutsSheet", keys: ["Ctrl+/"], label: "Keyboard shortcuts" },
  { command: "nextRegion", keys: ["F6"], label: "Next region" },
  { command: "previousRegion", keys: ["Shift+F6"], label: "Previous region" },
  // WebView2 browser shortcuts that must not reach the web view: reload,
  // downloads, history, view source.
  {
    command: "reserved",
    keys: ["Ctrl+R", "Ctrl+Shift+R", "F5", "Ctrl+J", "Ctrl+H", "Ctrl+U"],
  },
];

export const keymap = createKeymap(BINDINGS);
