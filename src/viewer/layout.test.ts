// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from "vitest";
import {
  anchoredScroll,
  computeLayout,
  currentPageAt,
  pageAt,
  scrollTopForPage,
  stackLayout,
  visibleRange,
  type LayoutInput,
} from "./layout";

const letter = { width: 612, height: 792 };
const landscape = { width: 792, height: 612 };

function input(overrides: Partial<LayoutInput> = {}): LayoutInput {
  return {
    pages: [letter, letter, letter],
    zoom: 1,
    dpr: 1,
    rotation: 0,
    gap: 16,
    padding: 24,
    viewportWidth: 1000,
    ...overrides,
  };
}

describe("computeLayout", () => {
  test("stacks pages with gap and padding at 100% (4/3 px per point)", () => {
    const layout = computeLayout(input());
    expect(layout.widths[0]).toBe(816);
    expect(layout.heights[0]).toBe(1056);
    expect([...layout.tops]).toEqual([24, 24 + 1056 + 16, 24 + 2 * (1056 + 16)]);
    expect(layout.contentHeight).toBe(24 + 3 * 1056 + 2 * 16 + 24);
    expect(layout.lefts[0]).toBe((1000 - 816) / 2);
  });

  test("box sizes are whole device pixels and offsets sit on the device grid", () => {
    const layout = computeLayout(input({ zoom: 1.13, dpr: 1.5 }));
    for (let i = 0; i < layout.count; i++) {
      for (const value of [layout.widths[i]!, layout.heights[i]!, layout.tops[i]!, layout.lefts[i]!]) {
        expect(Math.abs(value * 1.5 - Math.round(value * 1.5))).toBeLessThan(1e-6);
      }
    }
    expect(layout.scale).toBeCloseTo(1.13 * (4 / 3) * 1.5);
  });

  test("wide pages align to the left padding and widen the content", () => {
    const layout = computeLayout(input({ pages: [letter, landscape], zoom: 2, viewportWidth: 800 }));
    const widest = 792 * (4 / 3) * 2;
    expect(layout.contentWidth).toBeCloseTo(widest + 48);
    expect(layout.lefts[1]).toBe(24);
    expect(layout.lefts[0]).toBeCloseTo(24 + (widest - 1632) / 2);
  });

  test("quarter-turn view rotation swaps the boxes", () => {
    const layout = computeLayout(input({ rotation: 90 }));
    expect(layout.widths[0]).toBe(1056);
    expect(layout.heights[0]).toBe(816);
  });

  test("an empty document still has padding", () => {
    const layout = computeLayout(input({ pages: [] }));
    expect(layout.contentHeight).toBe(48);
    expect(visibleRange(layout, 0, 500)).toEqual([0, -1]);
  });

  test("2,000 pages lay out in well under a frame", () => {
    const pages = Array.from({ length: 2000 }, (_, i) => (i % 7 ? letter : landscape));
    const start = performance.now();
    const layout = computeLayout(input({ pages }));
    expect(performance.now() - start).toBeLessThan(16);
    expect(layout.count).toBe(2000);
  });
});

describe("visible range and page tracking", () => {
  const layout = computeLayout(input({ pages: Array.from({ length: 10 }, () => letter) }));
  const stride = 1056 + 16;

  test("pageAt finds the page whose top is at or above y", () => {
    expect(pageAt(layout, 0)).toBe(0);
    expect(pageAt(layout, 24 + stride)).toBe(1);
    expect(pageAt(layout, 24 + stride - 1)).toBe(0);
    expect(pageAt(layout, 1e9)).toBe(9);
  });

  test("visibleRange includes partially visible pages and skips gaps", () => {
    expect(visibleRange(layout, 0, 800)).toEqual([0, 0]);
    expect(visibleRange(layout, 1000, 1200)).toEqual([0, 1]);
    // Viewport starting inside the gap after page 0.
    expect(visibleRange(layout, 24 + 1056 + 2, 24 + 1056 + 10)).toEqual([0, -1]);
    expect(visibleRange(layout, 24 + 1056 + 2, 24 + stride + 10)).toEqual([1, 1]);
  });

  test("current page is the one under the viewport center", () => {
    expect(currentPageAt(layout, 0, 800)).toBe(0);
    expect(currentPageAt(layout, 24 + stride, 800)).toBe(1);
    // Center just past the middle of the gap counts for the next page.
    const gapMiddle = 24 + 1056 + 8;
    expect(currentPageAt(layout, gapMiddle - 400 - 1, 800)).toBe(0);
    expect(currentPageAt(layout, gapMiddle - 400 + 1, 800)).toBe(1);
  });

  test("top and bottom of the document report first and last page", () => {
    const small = computeLayout(input({ zoom: 0.25, pages: Array.from({ length: 10 }, () => letter) }));
    expect(currentPageAt(small, 0, 900)).toBe(0);
    expect(currentPageAt(small, small.contentHeight - 900, 900)).toBe(9);
  });

  test("scrollTopForPage shows half the gap above the page", () => {
    expect(scrollTopForPage(layout, 0)).toBe(0);
    expect(scrollTopForPage(layout, 3)).toBe(24 + 3 * stride - 8);
    expect(scrollTopForPage(layout, 99)).toBe(24 + 9 * stride - 8);
  });
});

describe("zoom anchoring", () => {
  test("the point under the cursor stays put", () => {
    const pages = [letter, landscape, letter, letter];
    const before = computeLayout(input({ pages, zoom: 1, viewportWidth: 900 }));
    const after = computeLayout(input({ pages, zoom: 2, viewportWidth: 900 }));
    const viewport = { width: 900, height: 700, x: 450, y: 300 };
    const scroll = { left: 50, top: 1500 };
    const next = anchoredScroll(before, after, scroll, viewport);
    const fractionBefore = {
      fx: (scroll.left + viewport.x - before.lefts[1]!) / before.widths[1]!,
      fy: (scroll.top + viewport.y - before.tops[1]!) / before.heights[1]!,
    };
    const fractionAfter = {
      fx: (next.left + viewport.x - after.lefts[1]!) / after.widths[1]!,
      fy: (next.top + viewport.y - after.tops[1]!) / after.heights[1]!,
    };
    expect(fractionAfter.fx).toBeCloseTo(fractionBefore.fx, 6);
    expect(fractionAfter.fy).toBeCloseTo(fractionBefore.fy, 6);
  });

  test("anchored scroll is clamped to the new content", () => {
    const before = computeLayout(input({ zoom: 2 }));
    const after = computeLayout(input({ zoom: 0.5 }));
    const next = anchoredScroll(before, after, { left: 600, top: 5000 }, {
      width: 1000,
      height: 800,
      x: 0,
      y: 0,
    });
    expect(next.left).toBe(0);
    expect(next.top).toBeLessThanOrEqual(Math.max(0, after.contentHeight - 800));
  });
});

test("stackLayout accumulates heights with gaps", () => {
  const stack = stackLayout([10, 20, 30], 4, 2);
  expect([...stack.tops]).toEqual([2, 16, 40]);
  expect(stack.total).toBe(2 + 60 + 8 + 2);
});
