// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from "vitest";
import { computeLayout, type PageSize, type Rotation } from "./layout";
import {
  boundingRect,
  describeDestination,
  destinationScroll,
  destinationZoom,
  pageToBox,
  rectToBox,
  revealScroll,
  tickPositions,
} from "./destinations";

const letter: PageSize = { width: 612, height: 792 };
const pages = [letter, letter, { width: 792, height: 612 }];

function layoutAt(rotation: Rotation = 0, zoom = 1) {
  // zoom 0.75 at dpr 1 makes 1 point = 1 CSS px (0.75 * 96/72).
  return computeLayout({ pages, zoom, dpr: 1, rotation, gap: 16, padding: 24, viewportWidth: 2000 });
}

describe("destinations", () => {
  test("x and y put that point at the viewport's top-left", () => {
    const layout = layoutAt(0, 0.75);
    const target = destinationScroll(layout, pages, { pageIndex: 1, x: 100, y: 200 });
    expect(target.top).toBeCloseTo(layout.tops[1]! + 200);
    expect(target.left).toBeCloseTo(layout.lefts[1]! + 100);
  });

  test("a page-only destination shows the top of the page and keeps the horizontal scroll", () => {
    const layout = layoutAt(0, 0.75);
    const target = destinationScroll(layout, pages, { pageIndex: 2 });
    expect(target.top).toBeCloseTo(layout.tops[2]! - 8);
    expect(target.left).toBeUndefined();
    expect(destinationScroll(layout, pages, { pageIndex: 0 }).top).toBe(0);
  });

  test("a y-only destination (FitH) keeps the horizontal scroll", () => {
    const layout = layoutAt(0, 0.75);
    const target = destinationScroll(layout, pages, { pageIndex: 1, y: 300 });
    expect(target.top).toBeCloseTo(layout.tops[1]! + 300);
    expect(target.left).toBeUndefined();
  });

  test("zoom scales the offsets", () => {
    const layout = layoutAt(0, 1.5);
    const target = destinationScroll(layout, pages, { pageIndex: 1, x: 100, y: 200 });
    expect(target.top).toBeCloseTo(layout.tops[1]! + 200 * 2);
    expect(target.left).toBeCloseTo(layout.lefts[1]! + 100 * 2);
  });

  test("view rotation moves page points into the turned page box", () => {
    const layout = layoutAt(90, 0.75);
    // Letter turned clockwise: the box is 792 wide and 612 tall.
    expect(layout.widths[0]).toBe(792);
    // The page's top-left corner ends up at the box's top-right.
    expect(pageToBox(layout, letter, 0, 0, 0)).toEqual({ x: 792, y: 0 });
    expect(pageToBox(layout, letter, 0, 612, 792)).toEqual({ x: 0, y: 612 });
    // A point 100 pt from the left edge is 100 px down the turned box.
    const target = destinationScroll(layout, pages, { pageIndex: 1, x: 100, y: 200 });
    expect(target.top).toBeCloseTo(layout.tops[1]! + 100);
    expect(target.left).toBeCloseTo(layout.lefts[1]! + 792 - 200);
    // y alone becomes a horizontal position when the view is turned.
    const yOnly = destinationScroll(layout, pages, { pageIndex: 1, y: 200 });
    expect(yOnly.top).toBeCloseTo(layout.tops[1]! - 8);
    expect(yOnly.left).toBeCloseTo(layout.lefts[1]! + 592);
  });

  test("upside down and counterclockwise views", () => {
    const upside = layoutAt(180, 0.75);
    expect(pageToBox(upside, letter, 0, 10, 20)).toEqual({ x: 602, y: 772 });
    const left = layoutAt(270, 0.75);
    expect(pageToBox(left, letter, 0, 10, 20)).toEqual({ x: 20, y: 602 });
  });

  test("rectangles stay axis-aligned in the turned box", () => {
    const layout = layoutAt(90, 0.75);
    expect(rectToBox(layout, letter, 0, { x: 10, y: 20, width: 30, height: 40 })).toEqual({
      x: 792 - 60,
      y: 10,
      width: 40,
      height: 30,
    });
  });

  test("zoom from a destination is used only when positive", () => {
    expect(destinationZoom({ pageIndex: 0, zoom: 2 })).toBe(2);
    expect(destinationZoom({ pageIndex: 0, zoom: 0 })).toBeUndefined();
    expect(destinationZoom({ pageIndex: 0 })).toBeUndefined();
  });

  test("describes the target with page labels", () => {
    expect(describeDestination({ pageIndex: 1 }, [{}, { label: "ii" }])).toBe("Go to page ii");
    expect(describeDestination({ pageIndex: 4 }, [])).toBe("Go to page 5");
  });
});

describe("revealing a find hit", () => {
  const view = { left: 0, top: 1000, width: 800, height: 600 };

  test("a hit inside the comfortable area does not move the view", () => {
    expect(revealScroll(view, { x: 100, y: 1300, width: 50, height: 12 })).toEqual({ left: 0, top: 1000 });
  });

  test("a hit below scrolls just far enough to leave a quarter of the viewport under it", () => {
    const next = revealScroll(view, { x: 100, y: 2000, width: 50, height: 12 });
    expect(next.top).toBe(2000 + 12 - 600 + 150);
  });

  test("a hit above scrolls to leave a quarter of the viewport over it", () => {
    expect(revealScroll(view, { x: 100, y: 500, width: 50, height: 12 }).top).toBe(500 - 150);
  });

  test("a hit near the edge of the visible area still moves it into the comfortable area", () => {
    expect(revealScroll(view, { x: 100, y: 1590, width: 50, height: 12 }).top).toBe(1590 + 12 - 450);
  });

  test("horizontal scrolling follows the same rule", () => {
    expect(revealScroll(view, { x: 1200, y: 1300, width: 40, height: 12 }).left).toBe(1200 + 40 - 600);
  });
});

describe("find hit marks", () => {
  test("a hit spread over lines is bounded by one rectangle", () => {
    expect(
      boundingRect([
        { x: 400, y: 100, width: 80, height: 12 },
        { x: 72, y: 114, width: 40, height: 12 },
      ]),
    ).toEqual({ x: 72, y: 100, width: 408, height: 26 });
  });

  test("ticks sit at the hit's share of the scroll height, rotated views included", () => {
    for (const rotation of [0, 90, 180, 270] as Rotation[]) {
      const layout = layoutAt(rotation, 0.75);
      const hit = { pageIndex: 1, rects: [{ x: 100, y: 200, width: 50, height: 10 }] };
      const box = rectToBox(layout, pages[1]!, 1, hit.rects[0]!);
      const [position] = tickPositions(layout, pages, [hit]);
      expect(position).toBeCloseTo((layout.tops[1]! + box.y) / layout.contentHeight);
    }
    const layout = layoutAt();
    const positions = tickPositions(layout, pages, [
      { pageIndex: 0, rects: [{ x: 0, y: 0, width: 1, height: 1 }] },
      { pageIndex: 2, rects: [{ x: 0, y: 600, width: 1, height: 1 }] },
      { pageIndex: 9, rects: [] },
    ]);
    expect(positions[0]).toBeGreaterThan(0);
    expect(positions[0]).toBeLessThan(positions[1]!);
    expect(positions[1]).toBeLessThanOrEqual(1);
    expect(positions[2]).toBe(0);
  });
});
