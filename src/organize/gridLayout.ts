// SPDX-License-Identifier: GPL-3.0-or-later
// Geometry of the Organize grid (DESIGN.md 2.12): thumbnails `size` pixels
// wide, 24px apart horizontally and 32px vertically, captions under them,
// rows left-aligned in a block centered on wide windows. Rows take the height
// of their tallest page. Pure, so it can be tested; nothing here scales with
// more than one pass over the page sizes.

export const MIN_SIZE = 96;
export const MAX_SIZE = 320;
export const DEFAULT_SIZE = 176;
/** Space around a thumbnail inside its tile (hover and selection fill). */
export const TILE_PAD = 8;
/** Caption line under the thumbnail, with its gap. */
export const CAPTION = 24;
export const GAP_X = 24;
export const GAP_Y = 32;
export const PAD_X = 32;
export const PAD_TOP = 24;
export const PAD_BOTTOM = 48;
/** Very tall pages are shown at most this many times as tall as wide. */
const MAX_ASPECT = 1.5;

export interface Size {
  width: number;
  height: number;
}

export function clampSize(size: number) {
  return Math.min(MAX_SIZE, Math.max(MIN_SIZE, Math.round(size)));
}

/** The thumbnail box of a page: `size` wide, or narrower for very tall pages. */
export function thumbBox(page: Size, size: number): Size {
  const aspect = page.height > 0 && page.width > 0 ? page.height / page.width : 1.294;
  if (aspect <= MAX_ASPECT) return { width: size, height: Math.max(1, Math.round(size * aspect)) };
  const height = Math.round(size * MAX_ASPECT);
  return { width: Math.max(1, Math.round(height / aspect)), height };
}

export interface GridLayout {
  count: number;
  columns: number;
  size: number;
  /** Tile width: the thumbnail plus its padding. */
  cellWidth: number;
  /** Left edge of the first column. */
  left: number;
  rows: number;
  rowTops: Float64Array;
  /** Height of each row's thumbnail area (its tallest box). */
  rowBoxes: Float64Array;
  total: number;
}

export function rowHeight(layout: GridLayout, row: number) {
  return layout.rowBoxes[row]! + 2 * TILE_PAD + CAPTION;
}

export function computeGrid(pages: readonly Size[], width: number, size: number): GridLayout {
  const cellWidth = size + 2 * TILE_PAD;
  const usable = Math.max(0, width - 2 * PAD_X);
  const columns = Math.max(1, Math.floor((usable + GAP_X) / (cellWidth + GAP_X)));
  const content = columns * cellWidth + (columns - 1) * GAP_X;
  const left = Math.max(PAD_X, Math.floor((width - content) / 2));
  const count = pages.length;
  const rows = Math.ceil(count / columns);
  const rowTops = new Float64Array(rows);
  const rowBoxes = new Float64Array(rows);
  let y = PAD_TOP;
  for (let row = 0; row < rows; row++) {
    let tallest = 0;
    const end = Math.min(count, (row + 1) * columns);
    for (let i = row * columns; i < end; i++) tallest = Math.max(tallest, thumbBox(pages[i]!, size).height);
    rowTops[row] = y;
    rowBoxes[row] = tallest;
    y += tallest + 2 * TILE_PAD + CAPTION + GAP_Y;
  }
  const total = rows ? y - GAP_Y + PAD_BOTTOM : PAD_TOP + PAD_BOTTOM;
  return { count, columns, size, cellWidth, left, rows, rowTops, rowBoxes, total };
}

export interface Cell {
  /** Tile position and size. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Thumbnail box, relative to the tile. */
  box: { x: number; y: number; width: number; height: number };
}

export function cellAt(layout: GridLayout, pages: readonly Size[], index: number): Cell {
  const row = Math.floor(index / layout.columns);
  const column = index % layout.columns;
  const box = thumbBox(pages[index]!, layout.size);
  const rowBox = layout.rowBoxes[row]!;
  return {
    x: layout.left + column * (layout.cellWidth + GAP_X),
    y: layout.rowTops[row]!,
    width: layout.cellWidth,
    height: rowHeight(layout, row),
    box: {
      x: Math.round((layout.cellWidth - box.width) / 2),
      // Boxes sit on a common baseline, so captions line up.
      y: TILE_PAD + (rowBox - box.height),
      width: box.width,
      height: box.height,
    },
  };
}

/** The row at content offset `y` (clamped). */
export function rowAt(layout: GridLayout, y: number) {
  let low = 0;
  let high = layout.rows - 1;
  if (high < 0) return 0;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (layout.rowTops[mid]! <= y) low = mid;
    else high = mid - 1;
  }
  return low;
}

/** First and last page index with a tile between `top` and `bottom`. */
export function visibleIndices(layout: GridLayout, top: number, bottom: number): [number, number] {
  if (layout.count === 0) return [0, -1];
  const first = rowAt(layout, top);
  const last = rowAt(layout, bottom);
  return [first * layout.columns, Math.min(layout.count - 1, (last + 1) * layout.columns - 1)];
}

/** Rows that fit on screen, for PgUp and PgDn. */
export function rowsPerScreen(layout: GridLayout, viewport: number) {
  if (layout.rows === 0) return 1;
  const typical = rowHeight(layout, 0) + GAP_Y;
  return Math.max(1, Math.floor(viewport / typical));
}

/**
 * The gap a drop at (x, y) goes into: 0 is before the first page, `count`
 * after the last. Pages left of the pointer's half of a tile come before it.
 */
export function insertionAt(layout: GridLayout, x: number, y: number) {
  if (layout.count === 0) return 0;
  const row = rowAt(layout, y);
  const start = row * layout.columns;
  const end = Math.min(layout.count, start + layout.columns);
  const pitch = layout.cellWidth + GAP_X;
  const column = Math.floor((x - layout.left + GAP_X / 2) / pitch);
  const inCell = x - (layout.left + column * pitch);
  let gap = start + column + (inCell > layout.cellWidth / 2 ? 1 : 0);
  if (y > layout.rowTops[row]! + rowHeight(layout, row) + GAP_Y / 2 && row === layout.rows - 1) gap = end;
  return Math.min(Math.max(gap, start), end);
}

/** Where the insertion bar for gap `insertion` is drawn, in content coordinates. */
export function insertionBar(layout: GridLayout, insertion: number, preferRow?: number) {
  if (layout.count === 0) return { x: layout.left, y: PAD_TOP, height: 0 };
  const columns = layout.columns;
  // A gap at a row boundary shows at the end of the row the pointer is on.
  const atRowEnd =
    insertion === layout.count ||
    (insertion % columns === 0 && insertion > 0 && preferRow !== undefined && preferRow < insertion / columns);
  const index = atRowEnd ? insertion - 1 : insertion;
  const row = Math.floor(index / columns);
  const column = index % columns;
  const pitch = layout.cellWidth + GAP_X;
  const x = layout.left + column * pitch + (atRowEnd ? layout.cellWidth + GAP_X / 2 : -GAP_X / 2);
  return { x, y: layout.rowTops[row]! + TILE_PAD, height: layout.rowBoxes[row]! };
}

/** Scroll offset that brings a page's row into view (null when it already is). */
export function scrollToShow(layout: GridLayout, index: number, top: number, viewport: number) {
  const row = Math.floor(index / layout.columns);
  const start = layout.rowTops[row]! - GAP_Y / 2;
  const end = layout.rowTops[row]! + rowHeight(layout, row) + GAP_Y / 2;
  if (start < top) return Math.max(0, start);
  if (end > top + viewport) return Math.max(0, end - viewport);
  return null;
}
