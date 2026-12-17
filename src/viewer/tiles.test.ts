// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from "vitest";
import {
  TILE_SIZE,
  WHOLE_PAGE_MAX_PIXELS,
  boxToSurface,
  cappedScale,
  needsTiles,
  planTiles,
  type Rect,
} from "./tiles";

describe("tile planning", () => {
  test("switches to tiles above the pixel cap", () => {
    expect(needsTiles(2048, 4096)).toBe(false);
    expect(needsTiles(2049, 4096)).toBe(true);
  });

  test("covers the visible area with in-bounds tiles, nearest first", () => {
    const tiles = planTiles(4896, 6336, { x: 1500, y: 2000, width: 1800, height: 1200 });
    const columns = new Set(tiles.map((t) => t.x / TILE_SIZE));
    const rows = new Set(tiles.map((t) => t.y / TILE_SIZE));
    expect([...columns].sort()).toEqual([1, 2, 3]);
    expect([...rows].sort()).toEqual([1, 2, 3]);
    for (const tile of tiles) {
      expect(tile.x + tile.width).toBeLessThanOrEqual(4896);
      expect(tile.y + tile.height).toBeLessThanOrEqual(6336);
    }
    for (let i = 1; i < tiles.length; i++) {
      expect(tiles[i]!.distance).toBeGreaterThanOrEqual(tiles[i - 1]!.distance);
    }
  });

  test("edge tiles are clipped to the page", () => {
    const tiles = planTiles(1500, 1100, { x: 0, y: 0, width: 1500, height: 1100 });
    expect(tiles.map((t) => [t.key, t.width, t.height]).sort()).toEqual([
      ["0,0", 1024, 1024],
      ["0,1", 1024, 76],
      ["1,0", 476, 1024],
      ["1,1", 476, 76],
    ]);
  });

  test("margin adds a ring of tiles; nothing visible plans nothing", () => {
    const visible = { x: 2048, y: 2048, width: 100, height: 100 };
    expect(planTiles(8192, 8192, visible)).toHaveLength(1);
    expect(planTiles(8192, 8192, visible, TILE_SIZE, 1)).toHaveLength(4);
    expect(planTiles(1000, 1000, { x: 2000, y: 0, width: 10, height: 10 })).toEqual([]);
  });

  test("a 400% Letter page stays within the cap per tile, not per page", () => {
    const scale = 4 * (4 / 3) * 1.5;
    const width = Math.round(612 * scale);
    const height = Math.round(792 * scale);
    expect(needsTiles(width, height)).toBe(true);
    const capped = cappedScale(612, 792, scale);
    expect(Math.round(612 * capped) * Math.round(792 * capped)).toBeLessThanOrEqual(
      WHOLE_PAGE_MAX_PIXELS,
    );
    expect(cappedScale(612, 792, 1)).toBe(1);
  });
});

describe("rotation mapping", () => {
  // Surface 100 x 200 (portrait); box is the surface turned clockwise.
  const surface = { width: 100, height: 200 };
  const corner: Rect = { x: 0, y: 0, width: 10, height: 20 };

  test("0 and 180 degrees", () => {
    expect(boxToSurface(corner, 0, surface.width, surface.height)).toEqual(corner);
    expect(boxToSurface(corner, 180, surface.width, surface.height)).toEqual({
      x: 90,
      y: 180,
      width: 10,
      height: 20,
    });
  });

  test("90 degrees: the box's top-left is the surface's bottom-left", () => {
    // Box is 200 x 100. Its top-left 10 x 20 region came from the surface's bottom-left.
    expect(boxToSurface(corner, 90, surface.width, surface.height)).toEqual({
      x: 0,
      y: 190,
      width: 20,
      height: 10,
    });
  });

  test("270 degrees: the box's top-left is the surface's top-right", () => {
    expect(boxToSurface(corner, 270, surface.width, surface.height)).toEqual({
      x: 80,
      y: 0,
      width: 20,
      height: 10,
    });
  });
});
