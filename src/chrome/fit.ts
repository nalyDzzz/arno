// SPDX-License-Identifier: GPL-3.0-or-later
// Keeps the document toolbar on one row (DESIGN.md 2.3). Items that can give
// way are marked with data-fit (FitItem.tsx). When the row is too narrow, the
// lowest-priority ones collapse, which means they hide and their actions move
// into the ⋯ menu, or they compact (the mode labels become icons). Among
// equals the rightmost goes first, so mode tools leave from the right end.
import { useLayoutEffect, useState, type RefObject } from "react";
import { flushSync } from "react-dom";

/**
 * Collapse priorities: lower collapses first. Mode tools share one priority,
 * so they leave from the right end; the active tool stays.
 */
export const FIT_PRIORITY = {
  /** Previous and next page: PgUp and PgDn still turn pages. */
  pageArrows: 10,
  /** "of 24" after the page box. */
  pageCount: 15,
  /** A mode's own Undo and Redo: also in ⋯ and on Ctrl+Z and Ctrl+Y. */
  history: 20,
  /** Organize: "3 of 24 selected". */
  selectionCount: 25,
  /** Zoom out and Zoom in beside the zoom box. */
  zoomSteps: 30,
  /** Organize: the thumbnail size slider. */
  thumbnailSize: 35,
  /** Read, Annotate and Organize become icons with tooltips. */
  modeLabels: 40,
  /** Mode tools. */
  tool: 50,
  /** The zoom box, only when every mode tool has gone. */
  zoomBox: 60,
  /** The active tool and the style of what is drawn or selected. */
  active: 80,
} as const;

export interface FitCandidate {
  id: string;
  priority: number;
  /** Position from the left; on equal priority the rightmost collapses first. */
  order: number;
  /** Width the toolbar gets back when this item collapses. */
  saving: number;
}

/**
 * The items to collapse so that a toolbar needing `fullWidth` with nothing
 * collapsed fits in `available`. Collapses as few, and as unimportant,
 * items as it can.
 */
export function planCollapse(candidates: readonly FitCandidate[], fullWidth: number, available: number): Set<string> {
  const collapsed = new Set<string>();
  let width = fullWidth;
  const queue = [...candidates].sort((a, b) => a.priority - b.priority || b.order - a.order);
  for (const candidate of queue) {
    // Half a pixel of slack absorbs subpixel layout rounding.
    if (width <= available + 0.5) break;
    if (candidate.saving <= 0) continue;
    collapsed.add(candidate.id);
    width -= candidate.saving;
  }
  return collapsed;
}

/** What the toolbar remembers about an item between layouts. */
export interface FitMemory {
  /** Width (plus the gap it takes) while shown in full. */
  expanded?: number;
  /** Width while compact; 0 for items that hide. */
  collapsed?: number;
}

/**
 * The width an item gives back. Hidden items give back what they took;
 * compact items the difference, using `estimate` until the compact form has
 * been seen.
 */
export function savingOf(memory: FitMemory, compact: boolean, estimate = 0): number {
  if (memory.expanded === undefined) return 0;
  if (!compact) return memory.expanded;
  return Math.max(0, memory.expanded - (memory.collapsed ?? estimate));
}

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>) {
  if (a.size !== b.size) return false;
  for (const id of a) if (!b.has(id)) return false;
  return true;
}

function outerWidth(element: Element) {
  const style = getComputedStyle(element);
  if (style.display === "none" || style.position === "absolute" || style.position === "fixed") return null;
  return element.getBoundingClientRect().width + parseFloat(style.marginLeft) + parseFloat(style.marginRight);
}

function gapOf(element: Element | null) {
  if (!element) return 0;
  return parseFloat(getComputedStyle(element).columnGap) || 0;
}

/**
 * The width the toolbar's row needs as laid out now: its padding, every
 * in-flow child at its natural width, the gaps, and the spacer at its
 * minimum. Children don't shrink (Toolbar.module.css), so this is exact.
 */
function neededWidth(toolbar: HTMLElement, spacer: HTMLElement | null) {
  const style = getComputedStyle(toolbar);
  let width = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
  let count = 0;
  for (const child of toolbar.children) {
    const outer = child === spacer ? parseFloat(getComputedStyle(child).minWidth) || 0 : outerWidth(child);
    if (outer === null) continue;
    width += outer;
    count++;
  }
  return width + Math.max(0, count - 1) * gapOf(toolbar);
}

/** Reads the toolbar's layout and works out which items to collapse. */
function measureToolbar(toolbar: HTMLElement, spacer: HTMLElement | null, memory: Map<string, FitMemory>) {
  const groups = new Map<string, { elements: HTMLElement[]; priority: number; order: number; compact: boolean; estimate: number }>();
  toolbar.querySelectorAll<HTMLElement>("[data-fit]").forEach((item, index) => {
    const id = item.dataset.fit!;
    const group = groups.get(id);
    const priority = Number(item.dataset.fitPriority) || 0;
    if (group) {
      group.elements.push(item);
      group.priority = Math.max(group.priority, priority);
    } else {
      groups.set(id, {
        elements: [item],
        priority,
        order: index,
        compact: item.dataset.fitCollapse === "compact",
        estimate: Number(item.dataset.fitEstimate) || 0,
      });
    }
  });

  const candidates: FitCandidate[] = [];
  let fullWidth = neededWidth(toolbar, spacer);
  for (const [id, group] of groups) {
    const remembered = memory.get(id) ?? {};
    const isCollapsed = group.elements.some((item) => item.dataset.fitCollapsed !== undefined);
    let width = 0;
    for (const item of group.elements) {
      const outer = outerWidth(item);
      // A hidden item also gives back the gap beside it.
      if (outer !== null) width += outer + (group.compact ? 0 : gapOf(item.parentElement));
    }
    const next: FitMemory = isCollapsed
      ? { ...remembered, collapsed: group.compact ? width : 0 }
      : { ...remembered, expanded: width };
    memory.set(id, next);
    const saving = savingOf(next, group.compact, group.estimate);
    // The row as it would be with nothing collapsed.
    if (isCollapsed) fullWidth += saving;
    candidates.push({ id, priority: group.priority, order: group.order, saving });
  }
  return planCollapse(candidates, fullWidth, toolbar.clientWidth);
}

/**
 * Returns the ids of the toolbar items to collapse. It measures when the
 * toolbar mounts and whenever its size or contents change (window resizes,
 * mode changes, a Save button appearing), in the frame before paint, so a
 * row that doesn't fit is never shown.
 */
export function useToolbarFit(toolbar: RefObject<HTMLElement | null>, spacer: RefObject<HTMLElement | null>) {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());

  useLayoutEffect(() => {
    const element = toolbar.current;
    if (!element) return;
    const memory = new Map<string, FitMemory>();
    let applied: ReadonlySet<string> = new Set();
    let frame = 0;
    const measure = () => {
      frame = 0;
      if (element.clientWidth === 0) return;
      const plan = measureToolbar(element, spacer.current, memory);
      if (sameSet(plan, applied)) return;
      applied = plan;
      // Commit now, so this frame paints the row that fits.
      flushSync(() => setCollapsed(plan));
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    const resize = new ResizeObserver(schedule);
    const observe = () => {
      resize.disconnect();
      resize.observe(element);
      for (const child of element.children) resize.observe(child);
      element.querySelectorAll("[data-fit]").forEach((item) => resize.observe(item));
    };
    observe();
    const mutations = new MutationObserver(() => {
      observe();
      schedule();
    });
    mutations.observe(element, { childList: true, subtree: true, characterData: true });
    schedule();
    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      mutations.disconnect();
    };
  }, [toolbar, spacer]);

  return collapsed;
}
