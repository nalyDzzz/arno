// SPDX-License-Identifier: GPL-3.0-or-later
// Geometry of the thumbnail strip (DESIGN.md 2.4): one column, 120px page
// boxes at each page's aspect ratio, a caption label under each.
import { stackLayout, type PageSize, type Rotation } from "../viewer/layout";
import { rotatedSize } from "../viewer/zoom";

export const THUMB_BOX_WIDTH = 120;
/** Item padding: 8 above the box, 8 between box and label, 4 below. */
export const THUMB_CHROME = 8 + 8 + 16 + 4;
export const THUMB_GAP = 4;
export const LIST_PADDING_TOP = 4;
export const LIST_PADDING_BOTTOM = 16;

export function thumbBoxHeight(page: PageSize, rotation: Rotation, boxWidth = THUMB_BOX_WIDTH) {
  const size = rotatedSize(page, rotation);
  return Math.max(1, Math.round((boxWidth * size.height) / size.width));
}

export function thumbLayout(pages: readonly PageSize[], rotation: Rotation) {
  const heights = pages.map((page) => thumbBoxHeight(page, rotation) + THUMB_CHROME);
  const stack = stackLayout(heights, THUMB_GAP, LIST_PADDING_TOP);
  const total = pages.length
    ? stack.total - LIST_PADDING_TOP + LIST_PADDING_BOTTOM
    : LIST_PADDING_TOP + LIST_PADDING_BOTTOM;
  return { ...stack, total };
}

export type ThumbLayout = ReturnType<typeof thumbLayout>;

/** Scroll position that shows an item, or null when it is already visible. */
export function scrollToReveal(
  layout: Pick<ThumbLayout, "tops" | "heights">,
  index: number,
  scrollTop: number,
  viewportHeight: number,
  margin = 8,
): number | null {
  const top = layout.tops[index];
  const height = layout.heights[index];
  if (top === undefined || height === undefined) return null;
  let target = scrollTop;
  if (top - margin < scrollTop) target = Math.max(0, top - margin);
  else if (top + height + margin > scrollTop + viewportHeight) {
    target = top + height + margin - viewportHeight;
  }
  return target === scrollTop ? null : target;
}
