// SPDX-License-Identifier: GPL-3.0-or-later
// Pointer gestures on a page in Annotate mode, as a pure state machine:
// press, move and release make, move or resize an annotation; Esc cancels.
// Points are page points. The layer turns the outcome into an engine edit.
import type { Point, Rect } from "../lib/api/types";
import {
  clampPoint,
  rectFromPoints,
  resizeRect,
  snapAngle,
  squareFrom,
  steady,
  translateRect,
  keepOnPage,
  type Handle,
} from "./geometry";
import type { MarkupTool, ShapeTool } from "./tools";

export type DrawTool = ShapeTool | "pen";

export interface PageSize {
  width: number;
  height: number;
}

export type Gesture =
  | { kind: "idle" }
  /** Pen: every sample; shapes: the start and the current point. */
  | { kind: "draw"; tool: DrawTool; page: number; points: Point[]; moved: boolean }
  /** Dragging across text with a markup tool. */
  | { kind: "markup"; tool: MarkupTool; page: number; from: Point; to: Point; moved: boolean }
  | { kind: "move"; page: number; id: string; origin: Rect; start: Point; rect: Rect; moved: boolean }
  | {
      kind: "resize";
      page: number;
      id: string;
      handle: Handle;
      origin: Rect;
      start: Point;
      rect: Rect;
      keepAspect: boolean;
      moved: boolean;
    }
  | { kind: "endpoint"; page: number; id: string; end: 0 | 1; origin: [Point, Point]; line: [Point, Point]; moved: boolean };

export const IDLE: Gesture = { kind: "idle" };

export type Outcome =
  | { kind: "none" }
  /** A press and release without a drag: tools that place things act on it. */
  | { kind: "click"; tool: DrawTool | MarkupTool; page: number; at: Point }
  | { kind: "drawn"; tool: DrawTool; page: number; points: Point[] }
  | { kind: "markup"; tool: MarkupTool; page: number; from: Point; to: Point }
  | { kind: "moved"; page: number; id: string; rect: Rect }
  | { kind: "resized"; page: number; id: string; rect: Rect }
  | { kind: "line"; page: number; id: string; line: [Point, Point] };

export interface MoveOptions {
  /** Shift: squares, 45° lines and kept proportions. */
  shift?: boolean;
  /** Travel, in points, below which a press is still a click. */
  threshold: number;
  page: PageSize;
}

export function beginDraw(tool: DrawTool, page: number, at: Point): Gesture {
  return { kind: "draw", tool, page, points: [at], moved: false };
}

export function beginMarkup(tool: MarkupTool, page: number, at: Point): Gesture {
  return { kind: "markup", tool, page, from: at, to: at, moved: false };
}

export function beginMove(page: number, id: string, rect: Rect, at: Point): Gesture {
  return { kind: "move", page, id, origin: rect, start: at, rect, moved: false };
}

export function beginResize(page: number, id: string, rect: Rect, handle: Handle, at: Point, keepAspect: boolean): Gesture {
  return { kind: "resize", page, id, handle, origin: rect, start: at, rect, keepAspect, moved: false };
}

export function beginEndpoint(page: number, id: string, line: [Point, Point], end: 0 | 1): Gesture {
  return { kind: "endpoint", page, id, end, origin: line, line, moved: false };
}

function travelled(start: Point, to: Point, threshold: number) {
  return Math.hypot(to.x - start.x, to.y - start.y) >= threshold;
}

/** The gesture after the pointer moved to `to`. */
export function movePointer(gesture: Gesture, raw: Point, options: MoveOptions): Gesture {
  const to = clampPoint(raw, options.page);
  switch (gesture.kind) {
    case "idle":
      return gesture;
    case "draw": {
      const start = gesture.points[0]!;
      const moved = gesture.moved || travelled(start, to, options.threshold);
      if (gesture.tool === "pen") {
        const last = gesture.points[gesture.points.length - 1];
        return { ...gesture, moved, points: [...gesture.points, steady(last, to)] };
      }
      let end = to;
      if (options.shift) {
        end = gesture.tool === "line" || gesture.tool === "arrow" ? snapAngle(start, to) : squareFrom(start, to);
        end = clampPoint(end, options.page);
      }
      return { ...gesture, moved, points: [start, end] };
    }
    case "markup":
      return { ...gesture, to, moved: gesture.moved || travelled(gesture.from, to, options.threshold) };
    case "move": {
      const moved = gesture.moved || travelled(gesture.start, to, options.threshold);
      if (!moved) return gesture;
      const rect = keepOnPage(
        translateRect(gesture.origin, to.x - gesture.start.x, to.y - gesture.start.y),
        options.page,
      );
      return { ...gesture, moved, rect };
    }
    case "resize": {
      const moved = gesture.moved || travelled(gesture.start, to, options.threshold);
      if (!moved) return gesture;
      const rect = resizeRect(gesture.origin, gesture.handle, to.x - gesture.start.x, to.y - gesture.start.y, {
        keepAspect: gesture.keepAspect !== Boolean(options.shift),
      });
      return { ...gesture, moved, rect };
    }
    case "endpoint": {
      const fixed = gesture.origin[gesture.end === 0 ? 1 : 0];
      const moved = gesture.moved || travelled(gesture.origin[gesture.end], to, options.threshold);
      if (!moved) return gesture;
      const point = options.shift ? clampPoint(snapAngle(fixed, to), options.page) : to;
      const line: [Point, Point] = gesture.end === 0 ? [point, fixed] : [fixed, point];
      return { ...gesture, moved, line };
    }
  }
}

/** Release: the gesture ends, and says what it made. */
export function releasePointer(gesture: Gesture): Outcome {
  switch (gesture.kind) {
    case "idle":
      return { kind: "none" };
    case "draw":
      if (!gesture.moved) return { kind: "click", tool: gesture.tool, page: gesture.page, at: gesture.points[0]! };
      return { kind: "drawn", tool: gesture.tool, page: gesture.page, points: gesture.points };
    case "markup":
      if (!gesture.moved) return { kind: "click", tool: gesture.tool, page: gesture.page, at: gesture.from };
      return { kind: "markup", tool: gesture.tool, page: gesture.page, from: gesture.from, to: gesture.to };
    case "move":
      return gesture.moved ? { kind: "moved", page: gesture.page, id: gesture.id, rect: gesture.rect } : { kind: "none" };
    case "resize":
      return gesture.moved
        ? { kind: "resized", page: gesture.page, id: gesture.id, rect: gesture.rect }
        : { kind: "none" };
    case "endpoint":
      return gesture.moved ? { kind: "line", page: gesture.page, id: gesture.id, line: gesture.line } : { kind: "none" };
  }
}

/** The rectangle a shape drag covers so far. */
export function drawnRect(gesture: Extract<Gesture, { kind: "draw" }>): Rect {
  const points = gesture.points;
  return rectFromPoints(points[0]!, points[points.length - 1]!);
}

/** A movement on screen as a movement on the page, under a view rotation. */
export function screenToPage(dx: number, dy: number, rotation: number): Point {
  const radians = (-rotation * Math.PI) / 180;
  const cos = Math.round(Math.cos(radians) * 1e9) / 1e9;
  const sin = Math.round(Math.sin(radians) * 1e9) / 1e9;
  return { x: dx * cos - dy * sin + 0, y: dx * sin + dy * cos + 0 };
}

/** Nudging with the arrow keys, as seen on screen: 1 point, or 10 with Shift. */
export function nudge(rect: Rect, key: string, shift: boolean, page: PageSize, rotation = 0): Rect | null {
  const step = shift ? 10 : 1;
  const moves: Record<string, [number, number]> = {
    ArrowLeft: [-step, 0],
    ArrowRight: [step, 0],
    ArrowUp: [0, -step],
    ArrowDown: [0, step],
  };
  const move = moves[key];
  if (!move) return null;
  const delta = screenToPage(move[0], move[1], rotation);
  return keepOnPage(translateRect(rect, delta.x, delta.y), page);
}
