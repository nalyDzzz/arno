// SPDX-License-Identifier: GPL-3.0-or-later
// F6 / Shift+F6 move focus between the window's regions (DESIGN.md 3, 4):
// title bar tabs, toolbar, sidebar, then the canvas (or the Organize grid, or
// the Start screen), the
// find bar when it is open, then any toasts.

const FOCUSABLE =
  'button:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';

interface Region {
  root: string;
  /** Where focus lands inside the region; the first focusable control if none matches. */
  entry?: string;
}

const REGIONS: Region[] = [
  { root: "[role=tablist]", entry: "[role=tab][tabindex='0']" },
  { root: "[role=toolbar]" },
  {
    root: "[data-region=sidebar]",
    entry: "[role=option][tabindex='0'], [role=listbox][tabindex='0'], [role=treeitem][tabindex='0']",
  },
  {
    root: "[data-viewer], [data-region=start], [data-region=organize]",
    entry: "[data-viewer], [role=gridcell][tabindex='0'], [role=grid][tabindex='0']",
  },
  { root: "[data-region=find]", entry: "input" },
  { root: "[data-region=toasts]:has(button)" },
];

/** The region to go to from `current` (-1 when focus is in none of them), skipping absent ones. */
export function nextRegionIndex(current: number, available: boolean[], direction: 1 | -1): number {
  const count = available.length;
  let index = current < 0 ? (direction === 1 ? -1 : count) : current;
  for (let step = 0; step < count; step++) {
    index = (index + direction + count) % count;
    if (available[index]) return index;
  }
  return -1;
}

export function focusRegion(direction: 1 | -1): void {
  const roots = REGIONS.map(({ root }) => document.querySelector<HTMLElement>(root));
  const active = document.activeElement;
  const current = roots.findIndex((root) => root !== null && active !== null && root.contains(active));
  const index = nextRegionIndex(current, roots.map(Boolean), direction);
  const root = roots[index];
  if (!root) return;
  const { entry } = REGIONS[index]!;
  const self = entry && root.matches(entry) ? root : null;
  const target =
    self ?? (entry ? root.querySelector<HTMLElement>(entry) : null) ?? root.querySelector<HTMLElement>(FOCUSABLE);
  (target ?? root).focus();
}
