// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from "vitest";
import type { PageInfo } from "../lib/api/types";
import { diffPageLists } from "../document/pageList";
import { BitmapCache } from "./bitmapCache";
import { pageGroup, pageKey, tileGroup, tileKey } from "./plan";
import { parseGroup, remapBitmaps } from "./remap";

const pages = (...ids: string[]): PageInfo[] => ids.map((id) => ({ id, width: 612, height: 792, broken: false }));

function bitmap() {
  const item = { width: 10, height: 10, closed: false, close: () => (item.closed = true) };
  return item;
}

const P = "d1/thumbs";

describe("remapping cached bitmaps", () => {
  test("parses only this view's page and tile groups", () => {
    expect(parseGroup(P, "d1/thumbs/12")).toEqual({ index: 12, tiles: false });
    expect(parseGroup(P, "d1/thumbs/3/tiles")).toEqual({ index: 3, tiles: true });
    expect(parseGroup(P, "d1/main/3")).toBeNull();
    expect(parseGroup(P, "d10/thumbs/3")).toBeNull();
  });

  test("a moved page keeps its bitmap under its new index and revision", () => {
    const cache = new BitmapCache(1e9);
    const a = bitmap();
    const b = bitmap();
    cache.set(pageKey(P, 0, 0.5, 0), pageGroup(P, 0), a, 0.5, 0);
    cache.set(pageKey(P, 1, 0.5, 0), pageGroup(P, 1), b, 0.5, 0);
    const change = diffPageLists(pages("a", "b"), pages("b", "a"));
    remapBitmaps(cache, P, change, { before: () => 0, after: () => 1 });
    expect(cache.get(pageKey(P, 1, 0.5, 1))?.bitmap).toBe(a);
    expect(cache.get(pageKey(P, 0, 0.5, 1))?.bitmap).toBe(b);
    expect(a.closed || b.closed).toBe(false);
    expect(cache.size).toBe(2);
  });

  test("a deleted page's bitmaps close; other documents are untouched", () => {
    const cache = new BitmapCache(1e9);
    const gone = bitmap();
    const other = bitmap();
    cache.set(pageKey(P, 0, 1, 0), pageGroup(P, 0), gone, 1, 0);
    cache.set(pageKey("d2/thumbs", 0, 1, 0), pageGroup("d2/thumbs", 0), other, 1, 0);
    remapBitmaps(cache, P, diffPageLists(pages("a", "b"), pages("b")), { before: () => 0, after: () => 1 });
    expect(gone.closed).toBe(true);
    expect(other.closed).toBe(false);
    expect(cache.has(pageKey("d2/thumbs", 0, 1, 0))).toBe(true);
  });

  test("a turned page keeps a stale whole-page bitmap drawn turned; its tiles go", () => {
    const cache = new BitmapCache(1e9);
    const whole = bitmap();
    const tile = bitmap();
    cache.set(pageKey(P, 0, 2, 3), pageGroup(P, 0), whole, 2, 3);
    cache.set(tileKey(P, 0, 2, "0,0", 3), tileGroup(P, 0), tile, 2, 3);
    const change = diffPageLists(pages("a"), pages("a"), new Map([["a", 270]]));
    remapBitmaps(cache, P, change, { before: () => 3, after: () => 4 });
    const entry = cache.best(pageGroup(P, 0), 2, 4);
    expect(entry?.bitmap).toBe(whole);
    expect(entry?.revision).toBe(3);
    expect(entry?.turn).toBe(270);
    expect(tile.closed).toBe(true);
  });

  test("a page that changed in an unknown way loses its bitmaps", () => {
    const cache = new BitmapCache(1e9);
    const whole = bitmap();
    cache.set(pageKey(P, 0, 2, 0), pageGroup(P, 0), whole, 2, 0);
    const change = diffPageLists(pages("a"), pages("a"), new Map([["a", undefined]]));
    remapBitmaps(cache, P, change, { before: () => 0, after: () => 1 });
    expect(whole.closed).toBe(true);
  });

  test("a stale fallback stays stale and tiles keep their tile key", () => {
    const cache = new BitmapCache(1e9);
    const old = bitmap();
    const tile = bitmap();
    cache.set(pageKey(P, 1, 1, 1), pageGroup(P, 1), old, 1, 1);
    cache.set(tileKey(P, 1, 4, "1024,0", 2), tileGroup(P, 1), tile, 4, 2);
    const change = diffPageLists(pages("a", "b"), pages("b", "a"));
    remapBitmaps(cache, P, change, { before: () => 2, after: () => 3 });
    expect(cache.get(pageKey(P, 0, 1, 2))?.bitmap).toBe(old);
    expect(cache.get(tileKey(P, 0, 4, "1024,0", 3))?.bitmap).toBe(tile);
    expect(cache.bytes).toBe(800);
  });
});
