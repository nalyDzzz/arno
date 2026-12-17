// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from "vitest";
import { fitWidth } from "./fitWidth";

test("fit width includes fractional display scaling exactly once", () => {
  expect(fitWidth(612, 816, 1.5)).toBe(2);
  expect(fitWidth(792, 816, 1.5)).toBeCloseTo(1.54545);
});
