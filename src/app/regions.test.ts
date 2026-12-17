// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { nextRegionIndex } from "./regions";

describe("nextRegionIndex", () => {
  const all = [true, true, true, true];

  it("starts at the first region going forward and the last going back", () => {
    expect(nextRegionIndex(-1, all, 1)).toBe(0);
    expect(nextRegionIndex(-1, all, -1)).toBe(3);
  });

  it("wraps around in both directions", () => {
    expect(nextRegionIndex(3, all, 1)).toBe(0);
    expect(nextRegionIndex(0, all, -1)).toBe(3);
  });

  it("skips regions that are not on screen", () => {
    const noSidebar = [true, true, false, true];
    expect(nextRegionIndex(1, noSidebar, 1)).toBe(3);
    expect(nextRegionIndex(3, noSidebar, -1)).toBe(1);
  });

  it("returns -1 when there is nowhere to go", () => {
    expect(nextRegionIndex(-1, [false, false], 1)).toBe(-1);
  });
});
