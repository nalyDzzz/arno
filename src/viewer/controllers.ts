// SPDX-License-Identifier: GPL-3.0-or-later
// Imperative handles to mounted viewers, so toolbar buttons and shortcuts can
// scroll and zoom the active document without owning its geometry.
import type { FitMode } from "./zoom";

export interface ViewerController {
  goToPage(pageIndex: number): void;
  nextPage(): void;
  previousPage(): void;
  firstPage(): void;
  lastPage(): void;
  /** Scroll by a screen (Space) or a line (arrow keys). */
  scrollScreen(direction: 1 | -1): void;
  scrollLine(direction: 1 | -1): void;
  scrollSideways(direction: 1 | -1): void;
  /** True when the pages fit horizontally, so Left/Right turn pages. */
  pageFits(): boolean;
  zoomTo(zoom: number): void;
  zoomStep(direction: 1 | -1): void;
  setFit(mode: FitMode): void;
  toggleFit(): void;
  rotate(direction: 1 | -1): void;
  /** Space was pressed: a drag pans, a release without drag scrolls. */
  armSpace(shift: boolean): void;
  focus(): void;
}

const controllers = new Map<string, ViewerController>();

export function registerController(tabId: string, controller: ViewerController) {
  controllers.set(tabId, controller);
  return () => {
    if (controllers.get(tabId) === controller) controllers.delete(tabId);
  };
}

export function controllerFor(tabId: string | undefined) {
  return tabId ? controllers.get(tabId) : undefined;
}
