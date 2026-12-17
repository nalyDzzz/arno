// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { hasPageLabels, pageInputChars, parsePageInput } from "./Toolbar";

const page = (label?: string) => ({ width: 612, height: 792, broken: false, label });

describe("page box", () => {
  it("fits the longest label when the document has labels", () => {
    const doc = { pageCount: 3, pages: [page("Cover"), page("Station 1"), page("ii")] };
    expect(hasPageLabels(doc)).toBe(true);
    expect(pageInputChars(doc, true)).toBe("Station 1".length);
  });

  it("fits the page count without labels, and caps very long labels", () => {
    expect(pageInputChars({ pageCount: 1200, pages: [] }, false)).toBe(4);
    const long = { pageCount: 1, pages: [page("A very long page label indeed")] };
    expect(pageInputChars(long, true)).toBe(18);
  });

  it("goes to a page by label before number", () => {
    const doc = { pageCount: 3, pages: [page("2"), page("Station 1"), page("3")] };
    expect(parsePageInput("station 1", doc)).toBe(1);
    expect(parsePageInput("2", doc)).toBe(0);
    expect(parsePageInput("4", doc)).toBeNull();
  });
});
