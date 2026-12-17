// SPDX-License-Identifier: GPL-3.0-or-later
import type { Rotation } from "./layout";

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Whole-page bitmaps above this many device pixels switch the page to tiles.
 * 8 MP is a Letter page at fit width on a 4K screen; one such bitmap is 32 MB.
 */
export const WHOLE_PAGE_MAX_PIXELS = 8 * 1024 * 1024;
/** Tile edge in device pixels (4 MB per full tile). */
export const TILE_SIZE = 1024;
/** Engine limit for the virtual page size along each axis. */
export const MAX_VIRTUAL_DIMENSION = 1_000_000;

export function needsTiles(width: number, height: number, max = WHOLE_PAGE_MAX_PIXELS) {
  return width * height > max;
}

/** Largest scale at or below `scale` whose whole-page bitmap fits the budget. */
export function cappedScale(
  pageWidth: number,
  pageHeight: number,
  scale: number,
  max = WHOLE_PAGE_MAX_PIXELS,
) {
  const pixels = pageWidth * scale * pageHeight * scale;
  if (pixels <= max) return scale;
  // Shave a hair off so rounding up to whole pixels stays under the budget.
  return scale * Math.sqrt(max / pixels) * 0.999;
}

export function intersect(a: Rect, b: Rect): Rect | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  if (right <= x || bottom <= y) return null;
  return { x, y, width: right - x, height: bottom - y };
}

/**
 * Maps a rectangle in the rotated page box to the unrotated page surface.
 * `surfaceWidth` and `surfaceHeight` are the surface's size (before rotation).
 * The surface is turned clockwise by `rotation` to make the box.
 */
export function boxToSurface(
  rect: Rect,
  rotation: Rotation,
  surfaceWidth: number,
  surfaceHeight: number,
): Rect {
  const { x, y, width, height } = rect;
  switch (rotation) {
    case 0:
      return { ...rect };
    case 90:
      return { x: y, y: surfaceHeight - (x + width), width: height, height: width };
    case 180:
      return {
        x: surfaceWidth - (x + width),
        y: surfaceHeight - (y + height),
        width,
        height,
      };
    case 270:
      return { x: surfaceWidth - (y + height), y: x, width: height, height: width };
  }
}

/** CSS transform (origin top left) that turns the surface into the box. */
export function surfaceTransform(rotation: Rotation, boxWidth: number, boxHeight: number) {
  switch (rotation) {
    case 0:
      return undefined;
    case 90:
      return `translate(${boxWidth}px, 0) rotate(90deg)`;
    case 180:
      return `translate(${boxWidth}px, ${boxHeight}px) rotate(180deg)`;
    case 270:
      return `translate(0, ${boxHeight}px) rotate(270deg)`;
  }
}

export interface TilePlan extends Rect {
  key: string;
  /** Squared distance from the visible area's center, for render order. */
  distance: number;
}

/**
 * Tiles (device pixels of the page at the render scale) that cover the
 * visible part of the page plus `margin` on every side, nearest first. Every
 * tile lies entirely inside the page, as the engine requires.
 */
export function planTiles(
  pageWidth: number,
  pageHeight: number,
  visible: Rect,
  tileSize = TILE_SIZE,
  margin = 0,
): TilePlan[] {
  const area = intersect(
    { x: 0, y: 0, width: pageWidth, height: pageHeight },
    {
      x: visible.x - margin,
      y: visible.y - margin,
      width: visible.width + 2 * margin,
      height: visible.height + 2 * margin,
    },
  );
  if (!area) return [];
  const firstColumn = Math.floor(area.x / tileSize);
  const lastColumn = Math.ceil((area.x + area.width) / tileSize) - 1;
  const firstRow = Math.floor(area.y / tileSize);
  const lastRow = Math.ceil((area.y + area.height) / tileSize) - 1;
  const centerX = visible.x + visible.width / 2;
  const centerY = visible.y + visible.height / 2;
  const tiles: TilePlan[] = [];
  for (let row = firstRow; row <= lastRow; row++) {
    for (let column = firstColumn; column <= lastColumn; column++) {
      const x = column * tileSize;
      const y = row * tileSize;
      const width = Math.min(tileSize, pageWidth - x);
      const height = Math.min(tileSize, pageHeight - y);
      if (width <= 0 || height <= 0) continue;
      const dx = x + width / 2 - centerX;
      const dy = y + height / 2 - centerY;
      tiles.push({ key: `${column},${row}`, x, y, width, height, distance: dx * dx + dy * dy });
    }
  }
  return tiles.sort((a, b) => a.distance - b.distance);
}
