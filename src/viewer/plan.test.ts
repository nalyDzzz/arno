// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from "vitest";
import { computeLayout, visibleRange, type PageSize } from "./layout";
import { pageKey, planMain, planThumbnails, thumbnailScale, tileKey, visibleSurfaceRect } from "./plan";

const letter: PageSize = { width: 612, height: 792 };
const pages = Array.from({ length: 20 }, () => letter);

function layoutAt(zoom: number, dpr = 1, rotation: 0 | 90 | 180 | 270 = 0) {
  return computeLayout({ pages, zoom, dpr, rotation, gap: 16, padding: 24, viewportWidth: 1200 });
}

describe("main view plan", () => {
  test("visible pages come first, nearest the center, then the overscan", () => {
    const layout = layoutAt(1);
    const viewport = { x: 0, y: 1500, width: 1200, height: 800 };
    const { jobs } = planMain({
      prefix: "1/main",
      layout,
      pages,
      range: [0, 3],
      viewport,
      settled: true,
      hasAny: () => true,
      msPerMegapixel: 10,
    });
    expect(jobs.map((j) => j.pageIndex)).toEqual([1, 2, 0, 3]);
    expect(jobs.every((j) => j.kind === "page" && j.scale === layout.scale)).toBe(true);
    expect(jobs[0]!.key).toBe(`1/main/1@${layout.scale.toFixed(4)}`);
  });

  test("nothing is requested until a zoom gesture settles", () => {
    const layout = layoutAt(1);
    const { jobs, plans } = planMain({
      prefix: "1/main",
      layout,
      pages,
      range: [0, 1],
      viewport: { x: 0, y: 0, width: 1200, height: 800 },
      settled: false,
      hasAny: () => false,
      msPerMegapixel: 0,
    });
    expect(jobs).toEqual([]);
    expect(plans).toHaveLength(2);
  });

  test("slow pages with nothing on screen get a quick preview first", () => {
    const layout = layoutAt(2, 1.5);
    const viewport = { x: 0, y: 0, width: 1200, height: 900 };
    const { jobs } = planMain({
      prefix: "1/main",
      layout,
      pages,
      range: [0, 0],
      viewport,
      settled: true,
      hasAny: () => false,
      msPerMegapixel: 40,
    });
    expect(jobs.map((j) => j.kind)).toEqual(["preview", "page"]);
    expect(jobs[0]!.scale).toBeGreaterThan(0.35);
    expect(jobs[0]!.scale).toBeLessThan(jobs[1]!.scale / 1.5);
  });

  test("fast pages skip the preview", () => {
    const layout = layoutAt(1);
    const { jobs } = planMain({
      prefix: "1/main",
      layout,
      pages,
      range: [0, 0],
      viewport: { x: 0, y: 0, width: 1200, height: 900 },
      settled: true,
      hasAny: () => false,
      msPerMegapixel: 5,
    });
    expect(jobs.map((j) => j.kind)).toEqual(["page"]);
  });

  test("400% on a hi-dpi screen renders visible tiles, then a small backdrop", () => {
    const layout = layoutAt(4, 1.5);
    const top = layout.tops[2]!;
    const viewport = { x: 300, y: top + 600, width: 1200, height: 900 };
    const range = visibleRange(layout, viewport.y, viewport.y + viewport.height);
    const { jobs, plans } = planMain({
      prefix: "1/main",
      layout,
      pages,
      range,
      viewport,
      settled: true,
      hasAny: () => true,
      msPerMegapixel: 10,
    });
    expect(plans[0]!.tiled).toBe(true);
    const tiles = jobs.filter((j) => j.kind === "tile");
    expect(tiles.length).toBeGreaterThan(0);
    for (const tile of tiles) {
      expect(tile.tile!.width).toBeLessThanOrEqual(1024);
      expect(tile.scale).toBeCloseTo(layout.scale);
    }
    const backdrop = jobs.at(-1)!;
    expect(backdrop.kind).toBe("page");
    expect(backdrop.scale).toBeLessThan(layout.scale);
    expect(612 * backdrop.scale * 792 * backdrop.scale).toBeLessThanOrEqual(2 * 1024 * 1024);
  });
});

describe("visible surface rect", () => {
  test("maps the visible part of a page into device pixels", () => {
    const layout = layoutAt(1, 2);
    const left = layout.lefts[0]!;
    const rect = visibleSurfaceRect(layout, 0, { x: left + 10, y: 24 + 20, width: 100, height: 50 });
    expect(rect).toEqual({ x: 20, y: 40, width: 200, height: 100 });
    expect(visibleSurfaceRect(layout, 0, { x: 0, y: 1e6, width: 10, height: 10 })).toBeNull();
  });

  test("accounts for view rotation", () => {
    const layout = layoutAt(1, 1, 90);
    // Top-left corner of the rotated box comes from the bottom-left of the page.
    const rect = visibleSurfaceRect(layout, 0, {
      x: layout.lefts[0]!,
      y: layout.tops[0]!,
      width: 10,
      height: 20,
    })!;
    expect(rect.x).toBeCloseTo(0);
    expect(rect.y).toBeCloseTo(1056 - 10);
    expect([rect.width, rect.height]).toEqual([20, 10]);
  });
});

describe("thumbnails", () => {
  test("scale makes the page box the requested width", () => {
    expect(thumbnailScale(letter, 0, 120, 1.5)).toBeCloseTo(180 / 612);
    expect(thumbnailScale(letter, 90, 120, 1.5)).toBeCloseTo(180 / 792);
  });

  test("renders the strip outward from the current page", () => {
    const jobs = planThumbnails("1/thumbs", pages, 0, [3, 8], 120, 1, 6);
    expect(jobs.map((j) => j.pageIndex)).toEqual([6, 5, 7, 4, 8, 3]);
  });

  test("ignores a range left over from a longer page list", () => {
    const jobs = planThumbnails("1/thumbs", pages.slice(0, 4), 0, [2, 8], 120, 1, 2);
    expect(jobs.map((j) => j.pageIndex)).toEqual([2, 3]);
  });
});

describe("broken pages", () => {
  test("are planned for layout but never requested", () => {
    const layout = layoutAt(1);
    const { jobs, plans } = planMain({
      prefix: "1/main",
      layout,
      pages,
      range: [0, 3],
      viewport: { x: 0, y: 1500, width: 1200, height: 800 },
      settled: true,
      hasAny: () => false,
      isBroken: (index) => index === 1,
      msPerMegapixel: 1000,
    });
    expect(plans.map((plan) => plan.pageIndex).sort()).toEqual([0, 1, 2, 3]);
    expect(jobs.some((job) => job.pageIndex === 1)).toBe(false);
    expect(jobs.some((job) => job.pageIndex === 2)).toBe(true);
  });

  test("a range left over from a longer page list stops at the last page", () => {
    const short = pages.slice(0, 3);
    const layout = computeLayout({ pages: short, zoom: 1, dpr: 1, rotation: 0, gap: 16, padding: 24, viewportWidth: 1200 });
    const { plans } = planMain({
      prefix: "1/main",
      layout,
      pages: short,
      range: [0, 9],
      viewport: { x: 0, y: 0, width: 1200, height: 800 },
      settled: true,
      hasAny: () => false,
      msPerMegapixel: 1000,
    });
    expect(plans.map((plan) => plan.pageIndex).sort()).toEqual([0, 1, 2]);
  });

  test("get no thumbnail renders", () => {
    const jobs = planThumbnails("1/thumbs", pages, 0, [0, 4], 120, 1, 2, (index) => index % 2 === 0);
    expect(jobs.map((job) => job.pageIndex).sort()).toEqual([1, 3]);
  });
});

describe("page revisions", () => {
  test("an edited page gets new keys and carries its revision; others keep theirs", () => {
    const layout = layoutAt(1);
    const { jobs } = planMain({
      prefix: "1/main",
      layout,
      pages,
      range: [0, 1],
      viewport: { x: 0, y: 0, width: 1200, height: 800 },
      settled: true,
      hasAny: () => true,
      revisionOf: (index) => (index === 1 ? 4 : 0),
      msPerMegapixel: 10,
    });
    const scale = layout.scale.toFixed(4);
    const byPage = new Map(jobs.map((job) => [job.pageIndex, job]));
    expect(byPage.get(0)).toMatchObject({ key: `1/main/0@${scale}`, group: "1/main/0" });
    expect(byPage.get(0)!.revision).toBeUndefined();
    expect(byPage.get(1)).toMatchObject({ key: `1/main/1@${scale}~r4`, group: "1/main/1", revision: 4 });
  });

  test("tiles and thumbnails are keyed by revision too", () => {
    expect(tileKey("d/main", 2, 2, "0,1", 3)).toBe("d/main/2@2.0000~r3#0,1");
    expect(pageKey("d/main", 2, 2)).toBe("d/main/2@2.0000");
    const jobs = planThumbnails("1/thumbs", pages, 0, [0, 1], 120, 1, 0, undefined, (index) => index + 1);
    expect(jobs.map((job) => [job.pageIndex, job.revision])).toEqual([
      [0, 1],
      [1, 2],
    ]);
    expect(jobs[1]!.key.endsWith("~r2")).toBe(true);
  });
});
