// SPDX-License-Identifier: GPL-3.0-or-later
// Focus that Arno moves itself (DESIGN.md 4). A page jump, or Esc from the
// page box or the find bar, puts focus back on the canvas. Chromium then
// matches :focus-visible because the last input was a key, and a large
// region would light up with a ring the reader never asked for. Marking such
// focus as quiet hides the ring until focus leaves; Tab or F6 into the region
// still shows the light region ring (global.css, [data-focus-region]).

export const QUIET_FOCUS = "data-focus-quiet";

function clearQuiet(event: Event) {
  const element = event.currentTarget as HTMLElement;
  // The window lost focus (Alt+Tab): the element is still the one that will
  // get focus back, so it stays quiet.
  if (!element.ownerDocument.hasFocus()) return;
  element.removeAttribute(QUIET_FOCUS);
  element.removeEventListener("blur", clearQuiet);
}

/** Focuses a region without a focus ring, as a page jump does. */
export function focusQuietly(element: HTMLElement | null | undefined, options: FocusOptions = { preventScroll: true }) {
  if (!element) return;
  // Already focused: keep whatever indicator it shows now.
  if (element.ownerDocument.activeElement === element) return;
  element.setAttribute(QUIET_FOCUS, "");
  element.removeEventListener("blur", clearQuiet);
  element.addEventListener("blur", clearQuiet);
  element.focus(options);
}
