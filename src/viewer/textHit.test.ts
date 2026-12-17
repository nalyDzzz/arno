// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from "vitest";
import type { TextRun } from "../lib/api/types";
import { boxToPage, nearestRun } from "./textHit";
import { pageToBox } from "./destinations";
import { computeLayout } from "./layout";

function line(y: number, text: string, patch: Partial<TextRun> = {}): TextRun {
  return { text, x: 72, y, width: 400, height: 14, baseline: 11, fontSize: 12, angle: 0, eol: true, ...patch };
}

const runs = [line(100, "First line of text"), line(120, "Second line here"), line(140, "Third and last")];

describe("text hit testing", () => {
  test("a point in the left margin of a line starts at that line", () => {
    expect(nearestRun(runs, 20, 125)).toEqual({ run: 1, offset: 0 });
  });

  test("a point right of a line ends after its text", () => {
    expect(nearestRun(runs, 560, 145)).toEqual({ run: 2, offset: "Third and last".length });
  });

  test("inside a line, the character is proportional along the run", () => {
    expect(nearestRun(runs, 72 + 200, 107)).toEqual({ run: 0, offset: 9 });
  });

  test("between lines or above the text, the closest run wins", () => {
    expect(nearestRun(runs, 100, 20)).toEqual({ run: 0, offset: 1 });
    expect(nearestRun(runs, 100, 400)?.run).toBe(2);
  });

  test("whitespace-only runs are never chosen", () => {
    expect(nearestRun([line(100, " "), line(200, "Text")], 80, 105)?.run).toBe(1);
  });

  test("rotated runs use their own axis", () => {
    // Text running down the page from (300, 100).
    const down = line(0, "Vertical", { x: 300, y: 100, angle: 90, width: 200 });
    // 50 pt down the run and inside its band (left of the start point).
    expect(nearestRun([down], 290, 150)).toEqual({ run: 0, offset: 2 });
  });

  test("box points map back to page points in every view rotation", () => {
    const pages = [{ width: 612, height: 792 }];
    for (const rotation of [0, 90, 180, 270] as const) {
      const layout = computeLayout({ pages, zoom: 1.5, dpr: 1, rotation, gap: 0, padding: 0, viewportWidth: 0 });
      const box = pageToBox(layout, pages[0]!, 0, 100, 250);
      const scale = 1.5 * (96 / 72);
      const back = boxToPage(box.x, box.y, rotation, 612 * scale, 792 * scale, scale);
      expect(back.x).toBeCloseTo(100, 6);
      expect(back.y).toBeCloseTo(250, 6);
    }
  });
});
