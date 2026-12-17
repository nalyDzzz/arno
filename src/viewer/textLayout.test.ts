// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from "vitest";
import type { TextRun } from "../lib/api/types";
import { chooseFace, placeRun, spanStyle, type FontMetrics, type InkExtent } from "./textLayout";

const arial: FontMetrics = { ascent: 0.905, descent: 0.212 };

function run(patch: Partial<TextRun> = {}): TextRun {
  return {
    text: "Visibility clear. ",
    x: 72,
    y: 100,
    width: 200,
    height: 13.4,
    baseline: 10.9,
    fontSize: 12,
    angle: 0,
    eol: false,
    ...patch,
  };
}

/** Where CSS puts the baseline in a line box (half-leading model). */
function cssBaseline(lineHeight: number, fontSize: number, font: FontMetrics) {
  return (lineHeight - (font.ascent + font.descent) * fontSize) / 2 + font.ascent * fontSize;
}

describe("text span placement", () => {
  const ink: InkExtent = { inkLeft: 0.05, inkRight: 8.05 };

  test("the ink of the trimmed text spans exactly the run's width", () => {
    const place = placeRun(run(), ink, arial);
    const left = place.scaleX * ink.inkLeft * place.fontSize + place.dx;
    const right = place.scaleX * ink.inkRight * place.fontSize + place.dx;
    expect(left).toBeCloseTo(0, 9);
    expect(right).toBeCloseTo(200, 9);
    expect(place.left).toBe(72);
    expect(place.top).toBe(100);
  });

  test("the CSS baseline lands on the run's baseline", () => {
    const place = placeRun(run(), ink, arial);
    expect(place.lineHeight).toBe(13.4);
    expect(cssBaseline(place.lineHeight, place.fontSize, arial) + place.dy).toBeCloseTo(10.9, 9);
  });

  test("holds for any layer font, so a different fallback font still lines up", () => {
    const segoe: FontMetrics = { ascent: 1.07, descent: 0.26 };
    const place = placeRun(run({ fontSize: 30, height: 34, baseline: 27 }), ink, segoe);
    expect(cssBaseline(place.lineHeight, place.fontSize, segoe) + place.dy).toBeCloseTo(27, 9);
  });

  test("rotated runs keep the same local offsets and turn about their top-left", () => {
    const flat = placeRun(run(), ink, arial);
    const turned = placeRun(run({ angle: 90, x: 500, y: 40 }), ink, arial);
    expect(turned).toMatchObject({ left: 500, top: 40, angle: 90, dx: flat.dx, dy: flat.dy, scaleX: flat.scaleX });
  });

  test("whitespace and zero-width runs are not stretched", () => {
    const place = placeRun(run({ text: " ", width: 3 }), { inkLeft: 0, inkRight: 0 }, arial);
    expect(place.scaleX).toBe(1);
    expect(place.dx).toBe(0);
  });

  test("a missing font size falls back to the box height", () => {
    const place = placeRun(run({ fontSize: 0 }), ink, arial);
    expect(place.fontSize).toBe(13.4);
  });

  test("styles are in points times the layer's --s", () => {
    const style = spanStyle(placeRun(run({ angle: 270 }), ink, arial));
    expect(style.left).toBe("calc(var(--s) * 72px)");
    expect(style.fontSize).toBe("calc(var(--s) * 12px)");
    expect(style.transform).toMatch(/^rotate\(270deg\) translate\(calc\(var\(--s\) \* -?[\d.]+px\), calc\(var\(--s\) \* -?[\d.]+px\)\) scaleX\([\d.]+\)$/);
  });

  test("identity parts of the transform are left out", () => {
    const style = spanStyle({ left: 1, top: 2, fontSize: 10, lineHeight: 12, angle: 0, dx: 0, dy: 0, scaleX: 1 });
    expect(style.transform).toBeUndefined();
  });
});

describe("face choice", () => {
  test("picks the face whose natural width needs the least stretch", () => {
    const sans = { inkLeft: 0, inkRight: 10 }; // 120 pt at 12 pt
    const serif = { inkLeft: 0, inkRight: 8.5 }; // 102 pt
    const mono = { inkLeft: 0, inkRight: 12 }; // 144 pt
    expect(chooseFace(run({ width: 100 }), [sans, serif, mono])).toBe(1);
    expect(chooseFace(run({ width: 118 }), [sans, serif, mono])).toBe(0);
    expect(chooseFace(run({ width: 150 }), [sans, serif, mono])).toBe(2);
  });

  test("whitespace falls back to the first face", () => {
    const none = { inkLeft: 0, inkRight: 0 };
    expect(chooseFace(run({ width: 3 }), [none, none, none])).toBe(0);
  });
});
