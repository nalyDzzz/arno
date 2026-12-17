// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from "vitest";
import type { Quad } from "../lib/api/types";
import {
  arrowHead,
  boundsOf,
  finishInk,
  handlePoint,
  inkRect,
  keepOnPage,
  lineRect,
  mapPoint,
  quadPolygon,
  quadsBounds,
  rectFromPoints,
  rectQuad,
  resizeRect,
  simplifyPath,
  smoothPath,
  snapAngle,
  squareFrom,
  steady,
} from "./geometry";

const rect = { x: 10, y: 20, width: 100, height: 50 };

describe("rectangles", () => {
  test("from two corners dragged either way", () => {
    expect(rectFromPoints({ x: 50, y: 10 }, { x: 10, y: 40 })).toEqual({ x: 10, y: 10, width: 40, height: 30 });
  });

  test("bounds of points and quads", () => {
    expect(boundsOf([])).toBeNull();
    const quad: Quad = [
      { x: 1, y: 2 },
      { x: 9, y: 2 },
      { x: 1, y: 6 },
      { x: 9, y: 6 },
    ];
    expect(quadsBounds([quad, rectQuad({ x: 0, y: 10, width: 4, height: 2 })])).toEqual({
      x: 0,
      y: 2,
      width: 9,
      height: 10,
    });
  });

  test("quads draw as TL, TR, BR, BL", () => {
    const quad = rectQuad(rect);
    expect(quadPolygon(quad)).toEqual([
      { x: 10, y: 20 },
      { x: 110, y: 20 },
      { x: 110, y: 70 },
      { x: 10, y: 70 },
    ]);
  });

  test("kept on the page", () => {
    expect(keepOnPage({ x: -5, y: 780, width: 20, height: 30 }, { width: 612, height: 792 })).toEqual({
      x: 0,
      y: 762,
      width: 20,
      height: 30,
    });
  });
});

describe("resizing", () => {
  test("a corner moves, the opposite corner stays", () => {
    expect(resizeRect(rect, "se", 20, 10)).toEqual({ x: 10, y: 20, width: 120, height: 60 });
    expect(resizeRect(rect, "nw", 20, 10)).toEqual({ x: 30, y: 30, width: 80, height: 40 });
  });

  test("edges change one dimension", () => {
    expect(resizeRect(rect, "e", -30, 99)).toEqual({ x: 10, y: 20, width: 70, height: 50 });
    expect(resizeRect(rect, "n", 99, -10)).toEqual({ x: 10, y: 10, width: 100, height: 60 });
  });

  test("dragging past the other side stops at the minimum size", () => {
    expect(resizeRect(rect, "e", -500, 0, { min: 4 })).toEqual({ x: 10, y: 20, width: 4, height: 50 });
  });

  test("keeping proportions anchors the opposite corner", () => {
    const resized = resizeRect(rect, "se", 100, 0, { keepAspect: true });
    expect(resized.width / resized.height).toBeCloseTo(2);
    expect(resized.x).toBe(10);
    expect(resized.y).toBe(20);
    const fromTopLeft = resizeRect(rect, "nw", -100, 0, { keepAspect: true });
    expect(fromTopLeft.x + fromTopLeft.width).toBeCloseTo(110);
    expect(fromTopLeft.y + fromTopLeft.height).toBeCloseTo(70);
    expect(fromTopLeft.width / fromTopLeft.height).toBeCloseTo(2);
  });

  test("handles sit on the corners and edge midpoints", () => {
    expect(handlePoint(rect, "nw")).toEqual({ x: 10, y: 20 });
    expect(handlePoint(rect, "s")).toEqual({ x: 60, y: 70 });
    expect(handlePoint(rect, "e")).toEqual({ x: 110, y: 45 });
  });

  test("points stretch with their rectangle, as the engine does", () => {
    const to = { x: 0, y: 0, width: 200, height: 100 };
    expect(mapPoint({ x: 60, y: 45 }, rect, to)).toEqual({ x: 100, y: 50 });
  });
});

describe("lines", () => {
  test("Shift snaps to 45° steps", () => {
    const snapped = snapAngle({ x: 0, y: 0 }, { x: 10, y: 1 });
    expect(snapped.x).toBeCloseTo(Math.hypot(10, 1));
    expect(snapped.y).toBeCloseTo(0);
    const diagonal = snapAngle({ x: 0, y: 0 }, { x: 10, y: 9 });
    expect(diagonal.x).toBeCloseTo(diagonal.y);
  });

  test("Shift makes squares toward the pointer", () => {
    expect(squareFrom({ x: 10, y: 10 }, { x: 0, y: 40 })).toEqual({ x: -20, y: 40 });
  });

  test("arrowheads match the engine: 4× the width, at least 6pt", () => {
    const [a, b] = arrowHead({ x: 0, y: 0 }, { x: 100, y: 0 }, 1);
    expect(Math.hypot(a.x, a.y)).toBeCloseTo(6);
    expect(a.y).toBeCloseTo(-b.y);
    expect(a.x).toBeGreaterThan(0);
  });

  test("a line's rectangle holds its stroke and arrowheads", () => {
    const plain = lineRect([{ x: 10, y: 10 }, { x: 50, y: 10 }], 2, false);
    const arrow = lineRect([{ x: 10, y: 10 }, { x: 50, y: 10 }], 2, true);
    expect(plain.y).toBeLessThan(10);
    expect(arrow.x).toBeLessThan(plain.x - 7);
  });
});

describe("ink", () => {
  test("steadying moves part of the way toward the pointer", () => {
    expect(steady(undefined, { x: 5, y: 5 })).toEqual({ x: 5, y: 5 });
    expect(steady({ x: 0, y: 0 }, { x: 10, y: 0 }, 0.5)).toEqual({ x: 5, y: 0 });
  });

  test("smoothing keeps the ends and adds corner cuts", () => {
    const path = [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 10 },
    ];
    const smooth = smoothPath(path, 1);
    expect(smooth[0]).toEqual(path[0]);
    expect(smooth[smooth.length - 1]).toEqual(path[2]);
    expect(smooth.length).toBe(6);
  });

  test("simplifying drops points on a straight run", () => {
    const line = Array.from({ length: 20 }, (_, i) => ({ x: i, y: 0 }));
    expect(simplifyPath(line, 0.1)).toEqual([line[0], line[19]]);
    const corner = [...line, { x: 19, y: 10 }];
    expect(simplifyPath(corner, 0.1)).toEqual([line[0], line[19], { x: 19, y: 10 }]);
  });

  test("a tap becomes a dot with two points", () => {
    expect(finishInk([{ x: 5, y: 5 }])).toHaveLength(2);
    expect(finishInk([])).toEqual([]);
  });

  test("an ink rectangle includes half the stroke", () => {
    expect(inkRect([[{ x: 10, y: 10 }, { x: 20, y: 30 }]], 4)).toEqual({ x: 7, y: 7, width: 16, height: 26 });
  });
});
