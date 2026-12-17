// SPDX-License-Identifier: GPL-3.0-or-later
// DOM events used to hand focus between parts of the UI without coupling them.

/** Ctrl+G: the toolbar's page input takes focus with its text selected. */
export const FOCUS_PAGE_INPUT = "recto:focus-page-input";

export function requestPageInputFocus() {
  window.dispatchEvent(new Event(FOCUS_PAGE_INPUT));
}
