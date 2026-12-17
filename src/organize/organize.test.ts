// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from "vitest";
import {
  EMPTY_SELECTION,
  clickSelect,
  dropMoveTarget,
  keyTarget,
  moveTo,
  pruneSelection,
  selectAll,
  selectedIndices,
  stepMoveTarget,
  toggleFocused,
} from "./selection";
import {
  CAPTION,
  GAP_X,
  GAP_Y,
  PAD_TOP,
  PAD_X,
  TILE_PAD,
  cellAt,
  clampSize,
  computeGrid,
  insertionAt,
  insertionBar,
  rowAt,
  rowsPerScreen,
  scrollToShow,
  thumbBox,
  visibleIndices,
} from "./gridLayout";
import { isCertified, organizeBlock } from "./permissions";

const ids = ["a", "b", "c", "d", "e"];
const sorted = (set: ReadonlySet<string>) => [...set].sort();

describe("grid selection", () => {
  test("a click selects one page and sets the anchor", () => {
    const selection = clickSelect(EMPTY_SELECTION, ids, 2);
    expect(sorted(selection.selected)).toEqual(["c"]);
    expect(selection).toMatchObject({ anchor: "c", focus: "c" });
  });

  test("Ctrl+click toggles, Shift+click selects from the anchor", () => {
    let selection = clickSelect(EMPTY_SELECTION, ids, 1);
    selection = clickSelect(selection, ids, 3, { ctrl: true });
    expect(sorted(selection.selected)).toEqual(["b", "d"]);
    selection = clickSelect(selection, ids, 3, { ctrl: true });
    expect(sorted(selection.selected)).toEqual(["b"]);
    selection = clickSelect(clickSelect(EMPTY_SELECTION, ids, 1), ids, 3, { shift: true });
    expect(sorted(selection.selected)).toEqual(["b", "c", "d"]);
    // Shift from the same anchor the other way replaces the range.
    selection = clickSelect(selection, ids, 0, { shift: true });
    expect(sorted(selection.selected)).toEqual(["a", "b"]);
    expect(selection.anchor).toBe("b");
  });

  test("Ctrl+Shift+click adds a range to the selection", () => {
    let selection = clickSelect(EMPTY_SELECTION, ids, 0);
    selection = clickSelect(selection, ids, 3, { ctrl: true });
    selection = clickSelect(selection, ids, 4, { ctrl: true, shift: true });
    expect(sorted(selection.selected)).toEqual(["a", "d", "e"]);
  });

  test("Ctrl+A selects all; selected indices come in document order", () => {
    const selection = selectAll(EMPTY_SELECTION, ids);
    expect(selectedIndices(selection, ids)).toEqual([0, 1, 2, 3, 4]);
    expect(selectedIndices(clickSelect(selection, ids, 4, { ctrl: true }), ids)).toEqual([0, 1, 2, 3]);
  });

  test("arrow moves select, Shift extends, Ctrl only moves focus; Ctrl+Space toggles", () => {
    let selection = moveTo(EMPTY_SELECTION, ids, 1, "select");
    selection = moveTo(selection, ids, 3, "extend");
    expect(sorted(selection.selected)).toEqual(["b", "c", "d"]);
    selection = moveTo(selection, ids, 4, "focus");
    expect(selection.focus).toBe("e");
    expect(selection.selected.size).toBe(3);
    selection = toggleFocused(selection, ids);
    expect(sorted(selection.selected)).toEqual(["b", "c", "d", "e"]);
  });

  test("pruning drops removed pages and moves a lost focus", () => {
    const selection = clickSelect(clickSelect(EMPTY_SELECTION, ids, 1), ids, 2, { ctrl: true });
    const pruned = pruneSelection(selection, ["a", "b", "d"], "d");
    expect(sorted(pruned.selected)).toEqual(["b"]);
    expect(pruned.focus).toBe("d");
    expect(pruneSelection(pruned, ["a", "b", "d"], null)).toBe(pruned);
  });

  test("keys move focus around the grid", () => {
    // 10 pages in 4 columns.
    expect(keyTarget("ArrowRight", 3, 10, 4, 2)).toBe(4);
    expect(keyTarget("ArrowLeft", 0, 10, 4, 2)).toBe(0);
    expect(keyTarget("ArrowDown", 5, 10, 4, 2)).toBe(9);
    expect(keyTarget("ArrowDown", 6, 10, 4, 2)).toBe(6);
    expect(keyTarget("ArrowUp", 2, 10, 4, 2)).toBe(2);
    expect(keyTarget("Home", 6, 10, 4, 2)).toBe(4);
    expect(keyTarget("End", 4, 10, 4, 2)).toBe(7);
    expect(keyTarget("End", 8, 10, 4, 2)).toBe(9);
    expect(keyTarget("Home", 6, 10, 4, 2, true)).toBe(0);
    expect(keyTarget("End", 1, 10, 4, 2, true)).toBe(9);
    expect(keyTarget("PageDown", 1, 10, 4, 2)).toBe(9);
    expect(keyTarget("PageUp", 9, 10, 4, 1)).toBe(5);
    expect(keyTarget("x", 1, 10, 4, 2)).toBeNull();
  });

  test("Ctrl+Left and Ctrl+Right move the selected block one place", () => {
    expect(stepMoveTarget([2, 3], 6, 1)).toBe(3);
    expect(stepMoveTarget([2, 3], 6, -1)).toBe(1);
    expect(stepMoveTarget([0], 6, -1)).toBeNull();
    expect(stepMoveTarget([5], 6, 1)).toBeNull();
    // Scattered pages gather into a block.
    expect(stepMoveTarget([0, 4], 6, -1)).toBe(0);
    expect(stepMoveTarget([1, 4], 6, 1)).toBe(2);
    expect(stepMoveTarget([0, 1], 2, 1)).toBeNull();
  });

  test("a drop gives the engine's target after removal", () => {
    // Pages 1 and 2 dropped in the gap before page 5.
    expect(dropMoveTarget([1, 2], 5)).toBe(3);
    expect(dropMoveTarget([3], 0)).toBe(0);
    // Dropped back where they are: nothing to do.
    expect(dropMoveTarget([1, 2], 1)).toBeNull();
    expect(dropMoveTarget([1, 2], 3)).toBeNull();
    expect(dropMoveTarget([1, 3], 2)).toBe(1);
  });
});

describe("grid layout", () => {
  const letter = { width: 612, height: 792 };
  const landscape = { width: 792, height: 612 };

  test("boxes keep the page's shape, capped for very tall pages", () => {
    expect(thumbBox(letter, 176)).toEqual({ width: 176, height: 228 });
    expect(thumbBox(landscape, 176)).toEqual({ width: 176, height: 136 });
    expect(thumbBox({ width: 100, height: 400 }, 176)).toEqual({ width: 66, height: 264 });
    expect(clampSize(1000)).toBe(320);
    expect(clampSize(10)).toBe(96);
  });

  test("columns fill the width and the block centers", () => {
    const pages = Array.from({ length: 10 }, () => letter);
    const cell = 176 + 2 * TILE_PAD;
    const layout = computeGrid(pages, 1000, 176);
    expect(layout.columns).toBe(Math.floor((1000 - 2 * PAD_X + GAP_X) / (cell + GAP_X)));
    expect(layout.rows).toBe(Math.ceil(10 / layout.columns));
    const content = layout.columns * cell + (layout.columns - 1) * GAP_X;
    expect(layout.left).toBe(Math.floor((1000 - content) / 2));
    expect(computeGrid(pages, 100, 176).columns).toBe(1);
  });

  test("rows take their tallest page; boxes share a baseline", () => {
    const pages = [letter, landscape, landscape, landscape];
    const layout = computeGrid(pages, 2 * (192 + GAP_X) + 2 * PAD_X, 176);
    expect(layout.columns).toBe(2);
    expect(layout.rowBoxes[0]).toBe(228);
    expect(layout.rowBoxes[1]).toBe(136);
    expect(layout.rowTops[1]).toBe(PAD_TOP + 228 + 2 * TILE_PAD + CAPTION + GAP_Y);
    const wide = cellAt(layout, pages, 1);
    expect(wide.box.y).toBe(TILE_PAD + 228 - 136);
    expect(wide.x).toBe(layout.left + 192 + GAP_X);
  });

  test("visible pages and rows come from the scroll offset", () => {
    const pages = Array.from({ length: 100 }, () => letter);
    const layout = computeGrid(pages, 1000, 176);
    expect(rowAt(layout, 0)).toBe(0);
    expect(rowAt(layout, layout.rowTops[3]! + 1)).toBe(3);
    const [first, last] = visibleIndices(layout, layout.rowTops[2]!, layout.rowTops[4]! + 10);
    expect(first).toBe(2 * layout.columns);
    expect(last).toBe(5 * layout.columns - 1);
    expect(rowsPerScreen(layout, 800)).toBeGreaterThanOrEqual(2);
  });

  test("a drop point picks the gap nearest the pointer", () => {
    const pages = Array.from({ length: 7 }, () => letter);
    const layout = computeGrid(pages, 3 * (192 + GAP_X) + 2 * PAD_X, 176);
    expect(layout.columns).toBe(3);
    const y = layout.rowTops[0]! + 50;
    const second = cellAt(layout, pages, 1);
    expect(insertionAt(layout, second.x + 10, y)).toBe(1);
    expect(insertionAt(layout, second.x + second.width - 10, y)).toBe(2);
    expect(insertionAt(layout, 5000, y)).toBe(3);
    const lastRow = layout.rowTops[2]! + 50;
    expect(insertionAt(layout, 5000, lastRow)).toBe(7);
    expect(insertionAt(layout, 5000, layout.total)).toBe(7);
  });

  test("the insertion bar sits between tiles, at a row's end when asked", () => {
    const pages = Array.from({ length: 6 }, () => letter);
    const layout = computeGrid(pages, 3 * (192 + GAP_X) + 2 * PAD_X, 176);
    const start = insertionBar(layout, 3, 1);
    expect(start.x).toBe(layout.left - GAP_X / 2);
    const end = insertionBar(layout, 3, 0);
    expect(end.x).toBe(layout.left + 2 * (192 + GAP_X) + 192 + GAP_X / 2);
    expect(end.y).toBe(layout.rowTops[0]! + TILE_PAD);
    expect(insertionBar(layout, 6).y).toBe(layout.rowTops[1]! + TILE_PAD);
  });

  test("scrolling to a page reveals its row only when needed", () => {
    const pages = Array.from({ length: 60 }, () => letter);
    const layout = computeGrid(pages, 1000, 176);
    expect(scrollToShow(layout, 0, 0, 600)).toBeNull();
    const far = scrollToShow(layout, 59, 0, 600)!;
    expect(far).toBeGreaterThan(0);
    expect(scrollToShow(layout, 0, far, 600)).toBe(PAD_TOP - GAP_Y / 2);
  });
});

describe("organize permissions", () => {
  const open = {
    needsRepair: false,
    isEncrypted: false,
    signed: false,
    permissions: { annotate: true, fillForms: true, modify: true, assemble: true, copy: true },
  };

  test("an open document allows everything", () => {
    for (const action of ["pages", "duplicate", "stamps", "output"] as const) {
      expect(organizeBlock(open, action)).toBeNull();
    }
  });

  test("a damaged file is view-only", () => {
    expect(organizeBlock({ ...open, needsRepair: true }, "pages")).toMatch(/damaged/);
  });

  test("assembly, copy and modify permissions gate their tools", () => {
    const noAssemble = { ...open, isEncrypted: true, permissions: { ...open.permissions, assemble: false } };
    expect(organizeBlock(noAssemble, "pages")).toMatch(/permissions don't allow changing pages/);
    expect(organizeBlock(noAssemble, "output")).toBeNull();
    const noCopy = { ...open, isEncrypted: true, permissions: { ...open.permissions, copy: false } };
    expect(organizeBlock(noCopy, "duplicate")).toMatch(/copying pages/);
    expect(organizeBlock(noCopy, "output")).toMatch(/copying its pages/);
    expect(organizeBlock(noCopy, "pages")).toBeNull();
    const noModify = { ...open, isEncrypted: true, permissions: { ...open.permissions, modify: false } };
    expect(organizeBlock(noModify, "stamps")).toMatch(/page content/);
  });

  test("a certified document explains its signature", () => {
    const certified = {
      ...open,
      signed: true,
      permissions: { ...open.permissions, assemble: false, modify: false },
    };
    expect(isCertified(certified)).toBe(true);
    expect(organizeBlock(certified, "pages")).toMatch(/certified/);
    expect(organizeBlock(certified, "stamps")).toMatch(/certified/);
    // A plain signature only asks for confirmation later.
    expect(organizeBlock({ ...open, signed: true }, "pages")).toBeNull();
    expect(isCertified({ ...open, signed: true })).toBe(false);
  });
});
