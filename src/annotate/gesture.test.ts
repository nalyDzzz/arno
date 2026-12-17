// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from "vitest";
import {
  IDLE,
  beginDraw,
  beginEndpoint,
  beginMarkup,
  beginMove,
  beginResize,
  movePointer,
  nudge,
  releasePointer,
  screenToPage,
  type Gesture,
} from "./gesture";

const page = { width: 612, height: 792 };
const options = { threshold: 3, page };
const rect = { x: 100, y: 100, width: 50, height: 20 };

function drag(gesture: Gesture, ...points: [number, number][]) {
  return points.reduce((current, [x, y]) => movePointer(current, { x, y }, options), gesture);
}

describe("creating", () => {
  test("a rectangle drag makes a shape from its corners", () => {
    const gesture = drag(beginDraw("rectangle", 2, { x: 10, y: 10 }), [30, 20], [60, 40]);
    expect(releasePointer(gesture)).toEqual({
      kind: "drawn",
      tool: "rectangle",
      page: 2,
      points: [
        { x: 10, y: 10 },
        { x: 60, y: 40 },
      ],
    });
  });

  test("a press without travel is a click", () => {
    const gesture = drag(beginDraw("ellipse", 0, { x: 10, y: 10 }), [11, 11]);
    expect(releasePointer(gesture)).toEqual({ kind: "click", tool: "ellipse", page: 0, at: { x: 10, y: 10 } });
  });

  test("the pen keeps every (steadied) sample", () => {
    const gesture = drag(beginDraw("pen", 0, { x: 0, y: 0 }), [10, 0], [20, 0], [30, 0]);
    const outcome = releasePointer(gesture);
    expect(outcome.kind).toBe("drawn");
    if (outcome.kind === "drawn") {
      expect(outcome.points).toHaveLength(4);
      // Steadied samples trail the pointer a little.
      expect(outcome.points[3]!.x).toBeLessThan(30);
      expect(outcome.points[3]!.x).toBeGreaterThan(15);
    }
  });

  test("Shift snaps lines and squares shapes", () => {
    const line = movePointer(beginDraw("line", 0, { x: 0, y: 0 }), { x: 40, y: 3 }, { ...options, shift: true });
    expect(line.kind === "draw" && line.points[1]!.y).toBeCloseTo(0);
    const square = movePointer(beginDraw("rectangle", 0, { x: 0, y: 0 }), { x: 40, y: 10 }, { ...options, shift: true });
    expect(square.kind === "draw" && square.points[1]).toEqual({ x: 40, y: 40 });
  });

  test("drags stay on the page", () => {
    const gesture = drag(beginDraw("rectangle", 0, { x: 600, y: 10 }), [900, -50]);
    expect(gesture.kind === "draw" && gesture.points[1]).toEqual({ x: 612, y: 0 });
  });

  test("a markup drag across text reports both ends", () => {
    const gesture = drag(beginMarkup("highlight", 1, { x: 10, y: 10 }), [80, 12]);
    expect(releasePointer(gesture)).toEqual({
      kind: "markup",
      tool: "highlight",
      page: 1,
      from: { x: 10, y: 10 },
      to: { x: 80, y: 12 },
    });
  });
});

describe("moving and resizing", () => {
  test("a move follows the pointer from where it was pressed", () => {
    const gesture = drag(beginMove(0, "a", rect, { x: 110, y: 105 }), [130, 125]);
    expect(releasePointer(gesture)).toEqual({
      kind: "moved",
      page: 0,
      id: "a",
      rect: { x: 120, y: 120, width: 50, height: 20 },
    });
  });

  test("a click on an annotation moves nothing", () => {
    const gesture = drag(beginMove(0, "a", rect, { x: 110, y: 105 }), [111, 106]);
    expect(releasePointer(gesture)).toEqual({ kind: "none" });
  });

  test("a move stops at the page edge", () => {
    const gesture = drag(beginMove(0, "a", rect, { x: 110, y: 105 }), [-500, 105]);
    expect(gesture.kind === "move" && gesture.rect.x).toBe(0);
  });

  test("resizing from a corner", () => {
    const gesture = drag(beginResize(0, "a", rect, "se", { x: 150, y: 120 }, false), [170, 140]);
    expect(releasePointer(gesture)).toEqual({
      kind: "resized",
      page: 0,
      id: "a",
      rect: { x: 100, y: 100, width: 70, height: 40 },
    });
  });

  test("signatures keep their proportions; Shift frees them", () => {
    const kept = drag(beginResize(0, "s", rect, "se", { x: 150, y: 120 }, true), [250, 120]);
    expect(kept.kind === "resize" && kept.rect.width / kept.rect.height).toBeCloseTo(2.5);
    const free = movePointer(beginResize(0, "s", rect, "se", { x: 150, y: 120 }, true), { x: 250, y: 120 }, {
      ...options,
      shift: true,
    });
    expect(free.kind === "resize" && free.rect).toEqual({ x: 100, y: 100, width: 150, height: 20 });
  });

  test("dragging a line's end keeps the other end", () => {
    const line: [{ x: number; y: number }, { x: number; y: number }] = [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
    ];
    const gesture = drag(beginEndpoint(3, "l", line, 1), [100, 50]);
    expect(releasePointer(gesture)).toEqual({
      kind: "line",
      page: 3,
      id: "l",
      line: [
        { x: 0, y: 0 },
        { x: 100, y: 50 },
      ],
    });
  });
});

describe("cancel and keys", () => {
  test("an idle gesture (Esc resets to it) produces nothing", () => {
    expect(releasePointer(IDLE)).toEqual({ kind: "none" });
    expect(movePointer(IDLE, { x: 1, y: 1 }, options)).toBe(IDLE);
  });

  test("arrow keys nudge by 1 point, 10 with Shift", () => {
    expect(nudge(rect, "ArrowRight", false, page)).toEqual({ ...rect, x: 101 });
    expect(nudge(rect, "ArrowUp", true, page)).toEqual({ ...rect, y: 90 });
    expect(nudge(rect, "Enter", false, page)).toBeNull();
  });

  test("nudges follow the screen when the view is rotated", () => {
    expect(screenToPage(1, 0, 90)).toEqual({ x: 0, y: -1 });
    expect(screenToPage(1, 0, 180)).toEqual({ x: -1, y: 0 });
    expect(nudge(rect, "ArrowRight", false, page, 270)).toEqual({ ...rect, y: 101 });
  });
});
