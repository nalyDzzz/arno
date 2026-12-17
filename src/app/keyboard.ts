// SPDX-License-Identifier: GPL-3.0-or-later
// Window-level keyboard dispatch: works out where focus is, resolves the key
// through the central keymap and runs the command.
import { keymap } from "../shortcuts/bindings";
import type { FocusContext, KeyLike } from "../shortcuts/keymap";
import type { AppCommand, CommandEvent } from "./commands";

const TEXT_INPUT_TYPES = new Set(["text", "search", "password", "email", "number", "tel", "url", ""]);

export interface FocusInfo extends FocusContext {
  /** "window": a window-modal dialog has focus; "tab": a tab-modal one. */
  dialog: "none" | "tab" | "window";
}

function isTextField(element: Element): boolean {
  if (element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) return true;
  if (element instanceof HTMLInputElement) return TEXT_INPUT_TYPES.has(element.type);
  return element instanceof HTMLElement && element.isContentEditable;
}

/**
 * Canvas keys (arrows, Space) belong to the document only when focus is on
 * the viewer or on nothing in particular; anywhere else they keep their
 * native meaning (buttons, lists, tabs, menus). Form fields on the page
 * (`data-field`) are widgets too: Space ticks a checkbox there.
 */
export function describeFocus(element: Element | null): FocusInfo {
  if (!element || element === document.body || element === document.documentElement) {
    return { inTextField: false, inWidget: false, dialog: "none" };
  }
  const dialog = element.closest("[role=dialog]");
  return {
    inTextField: isTextField(element),
    inWidget: !element.closest("[data-viewer]") || Boolean(element.closest("[data-field]")),
    dialog: !dialog ? "none" : dialog.hasAttribute("data-tab-modal") ? "tab" : "window",
  };
}

type Runner = (command: AppCommand, event: CommandEvent) => boolean;

export interface KeyEventLike extends KeyLike {
  repeat: boolean;
  defaultPrevented: boolean;
  isComposing?: boolean;
  preventDefault(): void;
}

const TAB_LEVEL = new Set<AppCommand>([
  "openFile",
  "newTab",
  "closeTab",
  "reopenClosedTab",
  "nextTab",
  "previousTab",
  "tab1",
  "tab2",
  "tab3",
  "tab4",
  "tab5",
  "tab6",
  "tab7",
  "tab8",
  "lastTab",
  "toggleFullScreen",
  "settings",
  "shortcutsSheet",
  "nextRegion",
  "previousRegion",
  "reserved",
]);

/** Handles one keydown. Returns the command that ran, if any. */
export function dispatchKey(event: KeyEventLike, focus: FocusInfo, run: Runner): AppCommand | null {
  if (event.defaultPrevented || event.isComposing) return null;
  const command = keymap.resolve(event, focus);
  if (!command) return null;

  // Window-modal dialogs own the keyboard; only keep WebView2's own
  // shortcuts (print, save page, reload, find) from firing behind them.
  if (focus.dialog === "window") {
    if (command === "reserved" || event.ctrlKey || event.metaKey) event.preventDefault();
    return null;
  }
  // A tab-modal dialog (password) blocks its own tab, not the other tabs.
  if (focus.dialog === "tab" && !TAB_LEVEL.has(command)) {
    if (event.ctrlKey || event.metaKey) event.preventDefault();
    return null;
  }

  const handled = run(command, { repeat: event.repeat });
  // Ctrl chords never fall through to WebView2 (zoom, print, reload, ...).
  if (handled || event.ctrlKey || event.metaKey) event.preventDefault();
  return handled ? command : null;
}
