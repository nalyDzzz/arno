// SPDX-License-Identifier: GPL-3.0-or-later
// Back / forward through jumps (links, outline, go to page, search), per
// tab: Alt+Left / Alt+Right and the mouse's back and forward buttons.
import type { Anchor } from "./layout";
import type { FitMode } from "./zoom";

export interface ViewLocation {
  anchor: Anchor;
  zoom: number;
  fit: FitMode | null;
}

export const HISTORY_LIMIT = 100;

export class NavigationHistory {
  private back: ViewLocation[] = [];
  private forward: ViewLocation[] = [];
  /** Tag of the jump that made the newest back entry (one per find session). */
  private lastTag: string | undefined;

  constructor(private limit = HISTORY_LIMIT) {}

  get canGoBack() {
    return this.back.length > 0;
  }

  get canGoForward() {
    return this.forward.length > 0;
  }

  /**
   * Call before a jump with where the view is now. Jumps with the same tag
   * in a row (steps through one search) keep only the first place, so Back
   * returns to where reading stopped, not to every hit.
   */
  record(current: ViewLocation, tag?: string) {
    if (tag !== undefined && tag === this.lastTag && this.back.length > 0) {
      this.forward = [];
      return;
    }
    const last = this.back[this.back.length - 1];
    if (!last || !sameLocation(last, current)) this.back.push(current);
    if (this.back.length > this.limit) this.back.splice(0, this.back.length - this.limit);
    this.forward = [];
    this.lastTag = tag;
  }

  /** Where Back goes from `current`, or undefined. */
  goBack(current: ViewLocation): ViewLocation | undefined {
    const target = this.back.pop();
    if (!target) return undefined;
    this.forward.push(current);
    this.lastTag = undefined;
    return target;
  }

  /** Moves every entry (the page list changed and indices moved with it). */
  remap(map: (location: ViewLocation) => ViewLocation) {
    this.back = this.back.map(map);
    this.forward = this.forward.map(map);
  }

  goForward(current: ViewLocation): ViewLocation | undefined {
    const target = this.forward.pop();
    if (!target) return undefined;
    this.back.push(current);
    this.lastTag = undefined;
    return target;
  }
}

function sameLocation(a: ViewLocation, b: ViewLocation) {
  return (
    a.anchor.page === b.anchor.page &&
    Math.abs(a.anchor.fx - b.anchor.fx) < 1e-3 &&
    Math.abs(a.anchor.fy - b.anchor.fy) < 1e-3 &&
    Math.abs(a.zoom - b.zoom) < 1e-6 &&
    a.fit === b.fit
  );
}

const histories = new Map<string, NavigationHistory>();

export function historyFor(tabId: string) {
  let history = histories.get(tabId);
  if (!history) histories.set(tabId, (history = new NavigationHistory()));
  return history;
}

export function forgetHistory(tabId: string) {
  histories.delete(tabId);
}
