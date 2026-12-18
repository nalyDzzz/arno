// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { nearestChoice, styleSummary } from "./styleSummary";

const yellow: [number, number, number] = [255, 230, 0];
const name = () => "Yellow";

describe("styleSummary", () => {
  it("names the color and leaves full opacity unsaid", () => {
    expect(styleSummary(["color", "opacity"], { color: yellow, opacity: 1 }, name)).toBe("Yellow");
  });

  it("adds a reduced opacity", () => {
    expect(styleSummary(["color", "opacity"], { color: yellow, opacity: 0.5 }, name)).toBe("Yellow, 50% opacity");
  });

  it("gives line width and font size in points", () => {
    expect(styleSummary(["color", "strokeWidth", "opacity"], { color: yellow, strokeWidth: 0.5 }, name)).toBe(
      "Yellow, 0.5 pt line",
    );
    expect(styleSummary(["color", "fontSize"], { color: yellow, fontSize: 14 }, name)).toBe("Yellow, 14 pt text");
  });

  it("only names the options the tool has", () => {
    expect(styleSummary(["color"], { color: yellow, opacity: 0.5, strokeWidth: 3 }, name)).toBe("Yellow");
  });
});

describe("nearestChoice", () => {
  it("picks the closest listed value", () => {
    expect(nearestChoice([1, 0.75, 0.5, 0.25], 0.6)).toBe(0.5);
    expect(nearestChoice([1, 0.75, 0.5, 0.25], 0.7)).toBe(0.75);
    expect(nearestChoice([1, 0.75, 0.5, 0.25], 1)).toBe(1);
  });
});
