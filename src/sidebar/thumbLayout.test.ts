// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { visibleRange } from "../viewer/layout";
import {
  LIST_PADDING_BOTTOM,
  LIST_PADDING_TOP,
  THUMB_CHROME,
  THUMB_GAP,
  scrollToReveal,
  thumbBoxHeight,
  thumbLayout,
} from "./thumbLayout";

const letter = { width: 612, height: 792 };
const landscape = { width: 792, height: 612 };

describe("thumbnail strip layout", () => {
  it("sizes boxes 120px wide at the page's aspect ratio", () => {
    expect(thumbBoxHeight(letter, 0)).toBe(155);
    expect(thumbBoxHeight(landscape, 0)).toBe(93);
    expect(thumbBoxHeight(letter, 90)).toBe(93);
  });

  it("stacks items with chrome, gaps and list padding", () => {
    const layout = thumbLayout([letter, landscape, letter], 0);
    expect(layout.tops[0]).toBe(LIST_PADDING_TOP);
    expect(layout.tops[1]).toBe(LIST_PADDING_TOP + 155 + THUMB_CHROME + THUMB_GAP);
    expect(layout.total).toBe(
      LIST_PADDING_TOP + (155 + 93 + 155) + 3 * THUMB_CHROME + 2 * THUMB_GAP + LIST_PADDING_BOTTOM,
    );
  });

  it("finds the visible items for a scroll position on a long document", () => {
    const pages = Array.from({ length: 2000 }, () => letter);
    const layout = thumbLayout(pages, 0);
    const step = 155 + THUMB_CHROME + THUMB_GAP;
    expect(visibleRange(layout, 1000 * step, 1000 * step + 600)).toEqual([1000, 1003]);
  });

  it("scrolls only as far as needed to reveal an item", () => {
    const layout = thumbLayout([letter, letter, letter, letter], 0);
    expect(scrollToReveal(layout, 0, 0, 400)).toBeNull();
    const below = scrollToReveal(layout, 3, 0, 400)!;
    expect(below + 400).toBe(layout.tops[3]! + layout.heights[3]! + 8);
    expect(scrollToReveal(layout, 1, layout.tops[2]!, 400)).toBe(layout.tops[1]! - 8);
  });
});
