// SPDX-License-Identifier: GPL-3.0-or-later
// Where a link or outline destination puts the viewport. Destinations are in
// PDF points, top-left origin, in the page's displayed orientation; the view
// may be rotated on top of that.
import type { Destination, Rect } from "../lib/api/types";
import { isQuarterTurn, type Layout, type PageSize, type Rotation } from "./layout";

export interface BoxPoint {
  /** CSS pixels from the page box's top-left, after view rotation. */
  x: number;
  y: number;
}

/** Maps a point on the page (points) into the rotated page box (CSS px). */
export function pageToBox(
  layout: Pick<Layout, "widths" | "heights" | "rotation">,
  page: PageSize,
  pageIndex: number,
  x: number,
  y: number,
): BoxPoint {
  const quarter = isQuarterTurn(layout.rotation);
  const boxWidth = layout.widths[pageIndex]!;
  const boxHeight = layout.heights[pageIndex]!;
  const surfaceWidth = quarter ? boxHeight : boxWidth;
  const surfaceHeight = quarter ? boxWidth : boxHeight;
  const px = (x * surfaceWidth) / page.width;
  const py = (y * surfaceHeight) / page.height;
  switch (layout.rotation) {
    case 0:
      return { x: px, y: py };
    case 90:
      return { x: surfaceHeight - py, y: px };
    case 180:
      return { x: surfaceWidth - px, y: surfaceHeight - py };
    case 270:
      return { x: py, y: surfaceWidth - px };
  }
}

/** A page rectangle (points) as an axis-aligned rectangle in the page box (CSS px). */
export function rectToBox(
  layout: Pick<Layout, "widths" | "heights" | "rotation">,
  page: PageSize,
  pageIndex: number,
  rect: Rect,
): Rect {
  const a = pageToBox(layout, page, pageIndex, rect.x, rect.y);
  const b = pageToBox(layout, page, pageIndex, rect.x + rect.width, rect.y + rect.height);
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(b.x - a.x),
    height: Math.abs(b.y - a.y),
  };
}

export interface ScrollTarget {
  /** Scroll position for the content; `left` only when the destination fixes it. */
  top: number;
  left?: number;
}

/**
 * Scroll position that puts the destination at the viewport's top-left. A
 * missing coordinate keeps the page's top (for y) or the current horizontal
 * scroll (for x). The caller applies `dest.zoom` first, then computes this
 * against the new layout.
 */
export function destinationScroll(
  layout: Pick<Layout, "count" | "tops" | "lefts" | "widths" | "heights" | "rotation" | "gap">,
  pages: readonly PageSize[],
  dest: Destination,
): ScrollTarget {
  if (layout.count === 0) return { top: 0 };
  const index = Math.min(Math.max(0, dest.pageIndex), layout.count - 1);
  const page = pages[index]!;
  const point = pageToBox(layout, page, index, dest.x ?? 0, dest.y ?? 0);
  const sideways = isQuarterTurn(layout.rotation);
  // Which box axis each coordinate became after the view rotation.
  const knowsTop = sideways ? dest.x !== undefined : dest.y !== undefined;
  const knowsLeft = sideways ? dest.y !== undefined : dest.x !== undefined;
  const pageTop = layout.tops[index]! - layout.gap / 2;
  const top = knowsTop ? Math.max(pageTop, layout.tops[index]! + point.y) : pageTop;
  const target: ScrollTarget = { top: index === 0 && !knowsTop ? 0 : top };
  if (knowsLeft) target.left = layout.lefts[index]! + point.x;
  return target;
}

/** Usable zoom from a destination, or undefined to keep the current zoom. */
export function destinationZoom(dest: Destination): number | undefined {
  return dest.zoom !== undefined && Number.isFinite(dest.zoom) && dest.zoom > 0 ? dest.zoom : undefined;
}

/** Tooltip and menu text for a destination: "Go to page 12" (using labels). */
export function describeDestination(dest: Destination, pages: readonly { label?: string }[]) {
  const label = pages[dest.pageIndex]?.label ?? String(dest.pageIndex + 1);
  return `Go to page ${label}`;
}

/**
 * Scroll position that shows `rect` (content coordinates) with `margin` of
 * the viewport around it, moving as little as possible: a rectangle already
 * inside the comfortable area leaves the view alone (DESIGN.md 2.5: find
 * doesn't recenter on every step). Sideways, the view moves only when the
 * rectangle is not fully visible, since most pages fit the width.
 */
export function revealScroll(
  view: { left: number; top: number; width: number; height: number },
  rect: Rect,
  margin = 0.25,
): { left: number; top: number } {
  const axis = (start: number, size: number, from: number, length: number, lenient: boolean) => {
    if (lenient && from >= start && from + length <= start + size) return start;
    const pad = Math.min(size * margin, Math.max(0, (size - length) / 2));
    if (from < start + pad) return from - pad;
    if (from + length > start + size - pad) return from + length - size + pad;
    return start;
  };
  return {
    left: axis(view.left, view.width, rect.x, rect.width, true),
    top: axis(view.top, view.height, rect.y, rect.height, false),
  };
}

export type { Rotation };

/** The smallest rectangle around `rects`. */
export function boundingRect(rects: readonly Rect[]): Rect {
  if (rects.length === 0) return { x: 0, y: 0, width: 0, height: 0 };
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const rect of rects) {
    left = Math.min(left, rect.x);
    top = Math.min(top, rect.y);
    right = Math.max(right, rect.x + rect.width);
    bottom = Math.max(bottom, rect.y + rect.height);
  }
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** Track position (0–1) of each hit's top, in document order. */
export function tickPositions(
  layout: Layout,
  pages: readonly PageSize[],
  hits: readonly {
    pageIndex: number;
    rects: { x: number; y: number; width: number; height: number }[];
  }[],
) {
  const positions = new Float64Array(hits.length);
  const total = layout.contentHeight || 1;
  hits.forEach((hit, index) => {
    const page = pages[hit.pageIndex];
    if (!page || hit.pageIndex >= layout.count) return;
    const box = rectToBox(layout, page, hit.pageIndex, boundingRect(hit.rects));
    positions[index] = Math.min(
      1,
      Math.max(0, (layout.tops[hit.pageIndex]! + box.y) / total),
    );
  });
  return positions;
}
