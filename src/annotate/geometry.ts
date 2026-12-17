// SPDX-License-Identifier: GPL-3.0-or-later
// Page geometry for annotations, in PDF points with a top-left origin and the
// page's own rotation applied (the engine's coordinates). Pure, so the tool
// state machines and their tests share it.
import type { Point, Quad, Rect } from "../lib/api/types";

export const EMPTY_RECT: Rect = { x: 0, y: 0, width: 0, height: 0 };

/** The rectangle spanned by two corners, whichever way they were dragged. */
export function rectFromPoints(a: Point, b: Point): Rect {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(b.x - a.x),
    height: Math.abs(b.y - a.y),
  };
}

/** The smallest rectangle holding every point, or null for none. */
export function boundsOf(points: Iterable<Point>): Rect | null {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const p of points) {
    left = Math.min(left, p.x);
    top = Math.min(top, p.y);
    right = Math.max(right, p.x);
    bottom = Math.max(bottom, p.y);
  }
  if (left > right) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

export function quadsBounds(quads: readonly Quad[]): Rect | null {
  return boundsOf(quads.flat());
}

export function inflate(rect: Rect, by: number): Rect {
  return { x: rect.x - by, y: rect.y - by, width: rect.width + 2 * by, height: rect.height + 2 * by };
}

export function containsPoint(rect: Rect, p: Point, slop = 0) {
  return (
    p.x >= rect.x - slop &&
    p.x <= rect.x + rect.width + slop &&
    p.y >= rect.y - slop &&
    p.y <= rect.y + rect.height + slop
  );
}

export function translateRect(rect: Rect, dx: number, dy: number): Rect {
  return { ...rect, x: rect.x + dx, y: rect.y + dy };
}

/** Moves a rectangle back onto the page, keeping its size where it fits. */
export function keepOnPage(rect: Rect, page: { width: number; height: number }): Rect {
  const width = Math.min(rect.width, page.width);
  const height = Math.min(rect.height, page.height);
  return {
    x: Math.min(Math.max(rect.x, 0), page.width - width),
    y: Math.min(Math.max(rect.y, 0), page.height - height),
    width,
    height,
  };
}

/** Clamps a point to the page. */
export function clampPoint(p: Point, page: { width: number; height: number }): Point {
  return { x: Math.min(Math.max(p.x, 0), page.width), y: Math.min(Math.max(p.y, 0), page.height) };
}

export function sameRect(a: Rect, b: Rect, epsilon = 0.01) {
  return (
    Math.abs(a.x - b.x) < epsilon &&
    Math.abs(a.y - b.y) < epsilon &&
    Math.abs(a.width - b.width) < epsilon &&
    Math.abs(a.height - b.height) < epsilon
  );
}

// ------------------------------------------------------------- Resizing

export type Handle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";
export const HANDLES: readonly Handle[] = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];
export const CORNER_HANDLES: readonly Handle[] = ["nw", "ne", "se", "sw"];

export function handlePoint(rect: Rect, handle: Handle): Point {
  const x = handle.includes("w") ? rect.x : handle.includes("e") ? rect.x + rect.width : rect.x + rect.width / 2;
  const y = handle.includes("n") ? rect.y : handle.includes("s") ? rect.y + rect.height : rect.y + rect.height / 2;
  return { x, y };
}

export interface ResizeOptions {
  /** Keep the width to height ratio (signatures, Shift). */
  keepAspect?: boolean;
  /** Smallest width and height, in points. */
  min?: number;
}

/**
 * The rectangle after dragging one handle by (dx, dy). The opposite edge or
 * corner stays put; dragging past it does not flip the rectangle.
 */
export function resizeRect(origin: Rect, handle: Handle, dx: number, dy: number, options: ResizeOptions = {}): Rect {
  const min = options.min ?? 4;
  let left = origin.x;
  let top = origin.y;
  let right = origin.x + origin.width;
  let bottom = origin.y + origin.height;
  if (handle.includes("w")) left = Math.min(left + dx, right - min);
  if (handle.includes("e")) right = Math.max(right + dx, left + min);
  if (handle.includes("n")) top = Math.min(top + dy, bottom - min);
  if (handle.includes("s")) bottom = Math.max(bottom + dy, top + min);
  let rect = { x: left, y: top, width: right - left, height: bottom - top };
  if (options.keepAspect && origin.width > 0 && origin.height > 0) {
    const ratio = origin.width / origin.height;
    const horizontal = handle === "e" || handle === "w";
    const vertical = handle === "n" || handle === "s";
    let width: number;
    if (horizontal) width = rect.width;
    else if (vertical) width = rect.height * ratio;
    else width = rect.width / rect.height > ratio ? rect.width : rect.height * ratio;
    width = Math.max(width, min * Math.max(1, ratio));
    const height = width / ratio;
    // Anchor on the fixed side; edge handles grow around the center line.
    const x = handle.includes("w")
      ? right - width
      : handle.includes("e")
        ? left
        : origin.x + (origin.width - width) / 2;
    const y = handle.includes("n")
      ? bottom - height
      : handle.includes("s")
        ? top
        : origin.y + (origin.height - height) / 2;
    rect = { x, y, width, height };
  }
  return rect;
}

/** Where a point lands when `from` is stretched onto `to` (the engine's rule). */
export function mapPoint(p: Point, from: Rect, to: Rect): Point {
  return {
    x: to.x + (from.width ? ((p.x - from.x) * to.width) / from.width : 0),
    y: to.y + (from.height ? ((p.y - from.y) * to.height) / from.height : 0),
  };
}

// ------------------------------------------------------------ Lines

/** Constrains the second point to 45° steps from the first (Shift). */
export function snapAngle(from: Point, to: Point): Point {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const length = Math.hypot(dx, dy);
  if (length === 0) return to;
  const step = Math.PI / 4;
  const angle = Math.round(Math.atan2(dy, dx) / step) * step;
  return { x: from.x + Math.cos(angle) * length, y: from.y + Math.sin(angle) * length };
}

/** Makes the dragged rectangle a square (Shift), keeping the start corner. */
export function squareFrom(from: Point, to: Point): Point {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const size = Math.max(Math.abs(dx), Math.abs(dy));
  return { x: from.x + Math.sign(dx || 1) * size, y: from.y + Math.sign(dy || 1) * size };
}

/** Arrowhead size, as the engine draws it. */
export function arrowSize(strokeWidth: number) {
  return Math.max(strokeWidth * 4, 6);
}

/** The two outer points of an open arrowhead at `tip`, pointing away from `tail`. */
export function arrowHead(tip: Point, tail: Point, strokeWidth: number): [Point, Point] {
  const angle = Math.atan2(tail.y - tip.y, tail.x - tip.x);
  const size = arrowSize(strokeWidth);
  const side = (offset: number) => ({
    x: tip.x + Math.cos(angle + offset) * size,
    y: tip.y + Math.sin(angle + offset) * size,
  });
  return [side(-0.48), side(0.48)];
}

/** The annotation rectangle for a line: its ends, stroke and arrowheads. */
export function lineRect(line: [Point, Point], strokeWidth: number, arrows: boolean): Rect {
  const pad = strokeWidth / 2 + (arrows ? arrowSize(strokeWidth) : 0) + 1;
  return inflate(rectFromPoints(line[0], line[1]), pad);
}

// --------------------------------------------------------------- Ink

/**
 * Steadies a freehand stroke as it is drawn: each sample moves part of the
 * way toward the pointer, which removes hand and digitizer jitter without
 * using pen pressure. `weight` is how far toward the pointer each step goes.
 */
export function steady(previous: Point | undefined, sample: Point, weight = 0.55): Point {
  if (!previous) return sample;
  return { x: previous.x + (sample.x - previous.x) * weight, y: previous.y + (sample.y - previous.y) * weight };
}

/** Chaikin corner cutting: rounds a polyline, keeping its end points. */
export function smoothPath(points: readonly Point[], iterations = 2): Point[] {
  let path = [...points];
  for (let n = 0; n < iterations && path.length > 2; n++) {
    const next: Point[] = [path[0]!];
    for (let i = 0; i < path.length - 1; i++) {
      const p = path[i]!;
      const q = path[i + 1]!;
      next.push({ x: 0.75 * p.x + 0.25 * q.x, y: 0.75 * p.y + 0.25 * q.y });
      next.push({ x: 0.25 * p.x + 0.75 * q.x, y: 0.25 * p.y + 0.75 * q.y });
    }
    next.push(path[path.length - 1]!);
    path = next;
  }
  return path;
}

function distanceToSegment(p: Point, a: Point, b: Point) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lengthSquared = dx * dx + dy * dy;
  if (lengthSquared === 0) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lengthSquared));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/** Ramer–Douglas–Peucker: drops points closer than `tolerance` to the line. */
export function simplifyPath(points: readonly Point[], tolerance: number): Point[] {
  if (points.length <= 2) return [...points];
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack: [number, number][] = [[0, points.length - 1]];
  while (stack.length) {
    const [first, last] = stack.pop()!;
    let worst = -1;
    let worstDistance = tolerance;
    for (let i = first + 1; i < last; i++) {
      const distance = distanceToSegment(points[i]!, points[first]!, points[last]!);
      if (distance > worstDistance) {
        worst = i;
        worstDistance = distance;
      }
    }
    if (worst > 0) {
      keep[worst] = 1;
      stack.push([first, worst], [worst, last]);
    }
  }
  return points.filter((_, i) => keep[i]);
}

/**
 * A finished freehand stroke: rounded, then thinned to the points that
 * matter. A tap becomes a dot (two points a hair apart), since the engine
 * needs at least two points per path.
 */
export function finishInk(samples: readonly Point[], tolerance = 0.2): Point[] {
  const unique = samples.filter(
    (p, i) => i === 0 || Math.hypot(p.x - samples[i - 1]!.x, p.y - samples[i - 1]!.y) > 1e-3,
  );
  if (unique.length === 0) return [];
  if (unique.length === 1) {
    const p = unique[0]!;
    return [p, { x: p.x + 0.01, y: p.y + 0.01 }];
  }
  return simplifyPath(smoothPath(unique, 2), tolerance);
}

/** The annotation rectangle for ink: the paths plus half the stroke. */
export function inkRect(paths: readonly (readonly Point[])[], strokeWidth: number): Rect | null {
  const bounds = boundsOf(paths.flat());
  return bounds ? inflate(bounds, strokeWidth / 2 + 1) : null;
}

/** Polygon points of a quad in drawing order (TL, TR, BR, BL). */
export function quadPolygon([tl, tr, bl, br]: Quad): Point[] {
  return [tl, tr, br, bl];
}

/** A quad covering a rectangle. */
export function rectQuad(rect: Rect): Quad {
  const right = rect.x + rect.width;
  const bottom = rect.y + rect.height;
  return [
    { x: rect.x, y: rect.y },
    { x: right, y: rect.y },
    { x: rect.x, y: bottom },
    { x: right, y: bottom },
  ];
}
