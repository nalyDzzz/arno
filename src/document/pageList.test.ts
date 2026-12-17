// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from "vitest";
import type { PageInfo } from "../lib/api/types";
import {
  addedIds,
  diffPageLists,
  followPage,
  isIdentity,
  movedIndices,
  newIndexOf,
  remapAnchor,
  reshapedIds,
} from "./pageList";
import { HistoryMirror, ROTATE_LABEL } from "./historyMirror";

const page = (id: string, width = 612, height = 792): PageInfo => ({ id, width, height, broken: false });
const list = (...ids: string[]) => ids.map((id) => page(id));

describe("page list changes", () => {
  test("maps every surviving page both ways", () => {
    const change = diffPageLists(list("a", "b", "c", "d"), list("c", "a", "x", "d"));
    expect([...change.toNew]).toEqual([1, -1, 0, 3]);
    expect([...change.toOld]).toEqual([2, 0, -1, 3]);
    expect(newIndexOf(change, 1)).toBeUndefined();
    expect(addedIds(change)).toEqual(["x"]);
  });

  test("an unchanged list is the identity; a rotation is not", () => {
    expect(isIdentity(diffPageLists(list("a", "b"), list("a", "b")))).toBe(true);
    expect(isIdentity(diffPageLists(list("a", "b"), list("a", "b"), new Map([["a", 90]])))).toBe(false);
    expect(isIdentity(diffPageLists(list("a", "b"), list("b", "a")))).toBe(false);
  });

  test("the reader follows the page through a move", () => {
    // Page "a" moved from first to last.
    const change = diffPageLists(list("a", "b", "c"), list("b", "c", "a"));
    expect(followPage(change, 0)).toBe(2);
    expect(followPage(change, 1)).toBe(0);
  });

  test("a deleted current page hands over to the page after it, or before it at the end", () => {
    const change = diffPageLists(list("a", "b", "c", "d"), list("a", "d"));
    expect(followPage(change, 1)).toBe(1); // b gone: d took its place
    expect(followPage(change, 2)).toBe(1);
    const atEnd = diffPageLists(list("a", "b", "c"), list("a", "b"));
    expect(followPage(atEnd, 2)).toBe(1);
  });

  test("followPage stays inside the new list", () => {
    const change = diffPageLists(list("a", "b"), list("x"));
    expect(followPage(change, 1)).toBe(0);
    expect(followPage(diffPageLists(list("a"), list("a")), 5)).toBe(0);
  });

  test("moved indices are the ones that show another page or new content", () => {
    const change = diffPageLists(list("a", "b", "c", "d"), list("a", "c", "b", "d"), new Map([["d", 90]]));
    expect(movedIndices(change)).toEqual([1, 2, 3]);
  });

  test("anchors keep their place on their page, or move to the top of the next one", () => {
    const change = diffPageLists(list("a", "b", "c"), list("c", "a"));
    expect(remapAnchor(change, { page: 0, fx: 0.3, fy: 0.6 })).toEqual({ page: 1, fx: 0.3, fy: 0.6 });
    expect(remapAnchor(change, { page: 1, fx: 0.3, fy: 0.6 })).toEqual({ page: 0, fx: 0.3, fy: 0 });
  });

  test("an anchor on a page that turned a quarter stays near its top", () => {
    const change = diffPageLists(list("a"), list("a"), new Map([["a", 90]]));
    expect(remapAnchor(change, { page: 0, fx: 0.5, fy: 0.8 })).toEqual({ page: 0, fx: 0.5, fy: 0.25 });
    const half = diffPageLists(list("a"), list("a"), new Map([["a", 180]]));
    expect(remapAnchor(half, { page: 0, fx: 0.5, fy: 0.8 }).fy).toBe(0.8);
  });

  test("pages whose sides swapped are found by size", () => {
    const change = diffPageLists([page("a"), page("b")], [page("b"), page("a", 792, 612)]);
    expect(reshapedIds(change)).toEqual(["a"]);
  });
});

describe("history mirror", () => {
  const rotate = { kind: "rotate" as const, ids: ["a"], degrees: 90 };

  test("undo and redo return the step they moved", () => {
    const mirror = new HistoryMirror();
    mirror.edit({ kind: "other" });
    mirror.edit(rotate);
    expect(mirror.undone(ROTATE_LABEL)).toEqual(rotate);
    expect(mirror.undone("Add highlight")).toEqual({ kind: "other" });
    expect(mirror.redone("Add highlight")).toEqual({ kind: "other" });
    expect(mirror.redone(ROTATE_LABEL)).toEqual(rotate);
  });

  test("a new edit clears what could be redone", () => {
    const mirror = new HistoryMirror();
    mirror.edit(rotate);
    mirror.undone(ROTATE_LABEL);
    mirror.edit({ kind: "other" });
    expect(mirror.redone(ROTATE_LABEL)).toBeUndefined();
  });

  test("a label that does not match means the mirror lost track", () => {
    const mirror = new HistoryMirror();
    mirror.edit({ kind: "other" });
    expect(mirror.undone(ROTATE_LABEL)).toBeUndefined();
    expect(new HistoryMirror().undone(ROTATE_LABEL)).toBeUndefined();
  });
});
