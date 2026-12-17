// SPDX-License-Identifier: GPL-3.0-or-later
// Page geometry for the continuous view. Everything here is pure so it can be
// tested without a DOM. Sizes are CSS pixels unless a name says "device".

export type Rotation = 0 | 90 | 180 | 270;

/** CSS pixels per PDF point at 100% zoom (96 px per inch, 72 pt per inch). */
export const CSS_PX_PER_POINT = 96 / 72;

export interface PageSize {
  /** Points, in the page's displayed orientation (the engine applies /Rotate). */
  width: number;
  height: number;
}

export interface LayoutInput {
  pages: readonly PageSize[];
  zoom: number;
  dpr: number;
  /** View rotation applied on top of the page's own rotation. */
  rotation: Rotation;
  gap: number;
  padding: number;
  /** Width of the scroll viewport, used to center pages. */
  viewportWidth: number;
}

export interface Layout {
  count: number;
  zoom: number;
  dpr: number;
  rotation: Rotation;
  gap: number;
  padding: number;
  /** Device pixels per point for whole-page renders at this zoom. */
  scale: number;
  /** Page boxes as laid out, after view rotation. */
  tops: Float64Array;
  lefts: Float64Array;
  widths: Float64Array;
  heights: Float64Array;
  contentWidth: number;
  contentHeight: number;
}

export function renderScale(zoom: number, dpr: number) {
  return zoom * CSS_PX_PER_POINT * dpr;
}

/** Whole-page bitmap size in device pixels, rounded the way the engine rounds it. */
export function deviceSize(page: PageSize, scale: number) {
  return {
    width: Math.max(1, Math.round(page.width * scale)),
    height: Math.max(1, Math.round(page.height * scale)),
  };
}

export function isQuarterTurn(rotation: Rotation) {
  return rotation === 90 || rotation === 270;
}

function snap(value: number, dpr: number) {
  return Math.round(value * dpr) / dpr;
}

/**
 * Lays pages out top to bottom. Box sizes are whole device pixels, so a bitmap
 * rendered at `scale` maps one to one onto the screen, and every top and left
 * is snapped to the device pixel grid.
 */
export function computeLayout(input: LayoutInput): Layout {
  const { pages, zoom, dpr, rotation, gap, padding } = input;
  const count = pages.length;
  const scale = renderScale(zoom, dpr);
  const tops = new Float64Array(count);
  const lefts = new Float64Array(count);
  const widths = new Float64Array(count);
  const heights = new Float64Array(count);
  const swap = isQuarterTurn(rotation);
  let y = padding;
  let widest = 0;
  for (let i = 0; i < count; i++) {
    const device = deviceSize(pages[i]!, scale);
    const width = (swap ? device.height : device.width) / dpr;
    const height = (swap ? device.width : device.height) / dpr;
    widths[i] = width;
    heights[i] = height;
    tops[i] = y;
    y += height + gap;
    if (width > widest) widest = width;
  }
  const contentHeight = count ? y - gap + padding : 2 * padding;
  const contentWidth = Math.max(input.viewportWidth, widest + 2 * padding);
  for (let i = 0; i < count; i++) {
    lefts[i] = Math.max(padding, snap((contentWidth - widths[i]!) / 2, dpr));
  }
  return {
    count,
    zoom,
    dpr,
    rotation,
    gap,
    padding,
    scale,
    tops,
    lefts,
    widths,
    heights,
    contentWidth,
    contentHeight,
  };
}

/** Index of the last page whose top is at or above `y`, clamped to the document. */
export function pageAt(layout: Pick<Layout, "count" | "tops">, y: number) {
  const { count, tops } = layout;
  if (count === 0) return -1;
  let low = 0;
  let high = count - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (tops[mid]! <= y) low = mid;
    else high = mid - 1;
  }
  return low;
}

/** Inclusive range of pages that intersect [top, bottom). Empty as [0, -1]. */
export function visibleRange(
  layout: Pick<Layout, "count" | "tops" | "heights">,
  top: number,
  bottom: number,
): [number, number] {
  if (layout.count === 0 || bottom <= top) return [0, -1];
  let first = pageAt(layout, top);
  if (layout.tops[first]! + layout.heights[first]! <= top) first++;
  const last = pageAt(layout, bottom - 0.001);
  if (first > last) return [0, -1];
  return [first, last];
}

/**
 * The current page is the one covering the viewport's vertical center. At the
 * very top it is the first page and at the very bottom the last, so Home and
 * End always show the page they went to.
 */
export function currentPageAt(
  layout: Pick<Layout, "count" | "tops" | "heights" | "gap" | "contentHeight">,
  scrollTop: number,
  viewportHeight: number,
) {
  const { count } = layout;
  if (count === 0) return 0;
  const maxScroll = layout.contentHeight - viewportHeight;
  if (scrollTop <= 0.5) return 0;
  if (maxScroll > 0 && scrollTop >= maxScroll - 0.5) return count - 1;
  const center = scrollTop + viewportHeight / 2;
  const index = pageAt(layout, center);
  const bottom = layout.tops[index]! + layout.heights[index]!;
  if (index < count - 1 && center >= bottom + layout.gap / 2) return index + 1;
  return index;
}

/** Scroll position that brings a page's top edge into view. */
export function scrollTopForPage(
  layout: Pick<Layout, "count" | "tops" | "gap">,
  index: number,
  offset = 0,
) {
  if (layout.count === 0) return 0;
  const page = Math.min(Math.max(0, index), layout.count - 1);
  if (page === 0 && offset === 0) return 0;
  return layout.tops[page]! - layout.gap / 2 + offset;
}

/** A position in the document that survives zoom and rotation changes. */
export interface Anchor {
  page: number;
  /** Fractions of the page box; values outside 0..1 are in the margin. */
  fx: number;
  fy: number;
}

export function anchorAt(layout: Layout, x: number, y: number): Anchor {
  const page = Math.max(0, pageAt(layout, y));
  const width = layout.widths[page] || 1;
  const height = layout.heights[page] || 1;
  return {
    page,
    fx: (x - (layout.lefts[page] ?? 0)) / width,
    fy: (y - (layout.tops[page] ?? 0)) / height,
  };
}

export function pointForAnchor(layout: Layout, anchor: Anchor) {
  const page = Math.min(Math.max(0, anchor.page), layout.count - 1);
  return {
    x: (layout.lefts[page] ?? 0) + anchor.fx * (layout.widths[page] ?? 0),
    y: (layout.tops[page] ?? 0) + anchor.fy * (layout.heights[page] ?? 0),
  };
}

export function clampScroll(
  layout: Pick<Layout, "contentWidth" | "contentHeight">,
  viewportWidth: number,
  viewportHeight: number,
  left: number,
  top: number,
) {
  return {
    left: Math.min(Math.max(0, left), Math.max(0, layout.contentWidth - viewportWidth)),
    top: Math.min(Math.max(0, top), Math.max(0, layout.contentHeight - viewportHeight)),
  };
}

/**
 * Scroll position after a relayout that keeps the document point under
 * (viewportX, viewportY) fixed on screen.
 */
export function anchoredScroll(
  before: Layout,
  after: Layout,
  scroll: { left: number; top: number },
  viewport: { width: number; height: number; x: number; y: number },
  /** Moves the anchor to its page's new index when the page list changed. */
  mapAnchor: (anchor: Anchor) => Anchor = (anchor) => anchor,
) {
  if (before.count === 0 || after.count === 0) return { left: 0, top: 0 };
  const anchor = mapAnchor(anchorAt(before, scroll.left + viewport.x, scroll.top + viewport.y));
  const point = pointForAnchor(after, anchor);
  return clampScroll(
    after,
    viewport.width,
    viewport.height,
    point.x - viewport.x,
    point.y - viewport.y,
  );
}

/**
 * Generic vertical stack for lists of items of known heights (the thumbnail
 * strip). Returns tops and the total height.
 */
export function stackLayout(heights: ArrayLike<number>, gap: number, padding: number) {
  const tops = new Float64Array(heights.length);
  let y = padding;
  for (let i = 0; i < heights.length; i++) {
    tops[i] = y;
    y += heights[i]! + gap;
  }
  const total = heights.length ? y - gap + padding : 2 * padding;
  return { count: heights.length, tops, heights: Float64Array.from(heights), total };
}
