// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from "vitest";
import {
  MAX_ZOOM,
  MIN_ZOOM,
  clampZoom,
  fitZoom,
  formatZoom,
  maxZoomFor,
  parseZoomInput,
  rotatedSize,
  stepZoom,
  wheelZoom,
} from "./zoom";

describe("presets", () => {
  test("step through the preset list in both directions", () => {
    expect(stepZoom(1, 1)).toBe(1.1);
    expect(stepZoom(1, -1)).toBe(0.9);
    expect(stepZoom(1.3, 1)).toBe(1.5);
    expect(stepZoom(1.3, -1)).toBe(1.25);
    expect(stepZoom(16, 1)).toBe(MAX_ZOOM);
    expect(stepZoom(0.1, -1)).toBe(MIN_ZOOM);
  });

  test("clamp keeps zoom in range and survives junk", () => {
    expect(clampZoom(100)).toBe(MAX_ZOOM);
    expect(clampZoom(0)).toBe(MIN_ZOOM);
    expect(clampZoom(Number.NaN)).toBe(1);
    expect(clampZoom(5, 3)).toBe(3);
  });
});

describe("wheel and pinch", () => {
  test("a mouse notch zooms by roughly a quarter, pinch deltas a little", () => {
    expect(wheelZoom(1, -100)).toBeCloseTo(Math.exp(0.25));
    expect(wheelZoom(1, 100)).toBeCloseTo(Math.exp(-0.25));
    expect(wheelZoom(1, -4)).toBeCloseTo(1.01, 2);
  });

  test("line-mode deltas are converted to pixels and huge deltas are limited", () => {
    expect(wheelZoom(1, -3, 1)).toBeCloseTo(wheelZoom(1, -120));
    expect(wheelZoom(1, -10000)).toBeCloseTo(Math.exp(0.75));
  });

  test("respects the document's maximum zoom", () => {
    expect(wheelZoom(3, -300, 0, 3)).toBe(3);
  });
});

describe("fit modes", () => {
  const letter = { width: 612, height: 792 };
  test("fit width fills the viewport minus padding", () => {
    expect(fitZoom("width", letter, 864, 600, 24)).toBeCloseTo(816 / 816);
  });

  test("fit page also fits the height", () => {
    const zoom = fitZoom("page", letter, 2000, 1104, 24);
    expect(zoom * 792 * (4 / 3)).toBeCloseTo(1056);
  });

  test("rotation swaps the size used to fit", () => {
    expect(rotatedSize(letter, 90)).toEqual({ width: 792, height: 612 });
    expect(rotatedSize(letter, 180)).toBe(letter);
  });
});

describe("zoom box", () => {
  test("parses percentages", () => {
    expect(parseZoomInput("135")).toBeCloseTo(1.35);
    expect(parseZoomInput(" 135 % ")).toBeCloseTo(1.35);
    expect(parseZoomInput("12,5")).toBeCloseTo(0.125);
    expect(parseZoomInput("99999")).toBe(MAX_ZOOM);
    expect(parseZoomInput("abc")).toBeNull();
    expect(parseZoomInput("0")).toBeNull();
  });

  test("formats as a whole percentage", () => {
    expect(formatZoom(1.346)).toBe("135%");
  });
});

test("maximum zoom keeps huge documents under the element size limit", () => {
  expect(maxZoomFor(2_000_000)).toBe(15);
  expect(maxZoomFor(100)).toBe(MAX_ZOOM);
});
