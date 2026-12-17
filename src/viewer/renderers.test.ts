// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from "vitest";
import { shouldRedraw } from "./renderers";

test("a newer page revision replaces what is drawn, whatever its scale", () => {
  const drawn = { key: "a@2", scale: 2, revision: 0 };
  expect(shouldRedraw(drawn, { key: "a@0.5~r1", scale: 0.5, revision: 1 }, 2)).toBe(true);
  // An older revision never replaces a newer one, even when sharper.
  expect(shouldRedraw({ key: "a@1~r2", scale: 1, revision: 2 }, { key: "a@2~r1", scale: 2, revision: 1 }, 2)).toBe(
    false,
  );
  // Same revision: the target scale wins as before.
  expect(shouldRedraw({ key: "a@1", scale: 1 }, { key: "a@2", scale: 2 }, 2)).toBe(true);
  expect(shouldRedraw({ key: "a@2", scale: 2 }, { key: "a@1", scale: 1 }, 2)).toBe(false);
});
