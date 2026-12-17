// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from "vitest";
import { BitmapCache, type Bitmap } from "./bitmapCache";

function bitmap(width: number, height = 1) {
  const item = { width, height, closed: false, close: () => (item.closed = true) };
  return item satisfies Bitmap;
}

test("evicts least recently used entries over budget and closes them", () => {
  const cache = new BitmapCache(100);
  const a = bitmap(10); // 40 bytes
  const b = bitmap(10);
  const c = bitmap(10);
  cache.set("a", "p0", a, 1);
  cache.set("b", "p1", b, 1);
  cache.get("a"); // a becomes most recent
  cache.set("c", "p2", c, 1);
  expect(cache.has("b")).toBe(false);
  expect(b.closed).toBe(true);
  expect(cache.has("a") && cache.has("c")).toBe(true);
  expect(cache.bytes).toBe(80);
});

test("keeps an entry larger than the budget, evicting everything else", () => {
  const cache = new BitmapCache(100);
  const small = bitmap(5);
  cache.set("small", "g", small, 1);
  const big = bitmap(100);
  cache.set("big", "g", big, 1);
  expect(cache.has("big")).toBe(true);
  expect(small.closed).toBe(true);
  expect(cache.size).toBe(1);
});

test("replacing a key closes the old bitmap", () => {
  const cache = new BitmapCache(1000);
  const first = bitmap(2);
  cache.set("k", "g", first, 1);
  cache.set("k", "g", bitmap(3), 1);
  expect(first.closed).toBe(true);
  expect(cache.bytes).toBe(12);
});

test("best prefers the exact scale, else the sharpest render of the group", () => {
  const cache = new BitmapCache(10_000);
  cache.set("p/1@0.5", "p/1", bitmap(5), 0.5);
  cache.set("p/1@2", "p/1", bitmap(20), 2);
  cache.set("p/2@1", "p/2", bitmap(10), 1);
  expect(cache.best("p/1", 0.5)?.key).toBe("p/1@0.5");
  expect(cache.best("p/1", 1)?.key).toBe("p/1@2");
  expect(cache.best("p/3", 1)).toBeUndefined();
});

test("deleteWhere drops a closed document's bitmaps", () => {
  const cache = new BitmapCache(10_000);
  const keep = bitmap(1);
  const drop = bitmap(1);
  cache.set("1/main/0", "1/main/0", drop, 1);
  cache.set("2/main/0", "2/main/0", keep, 1);
  cache.deleteWhere((entry) => entry.key.startsWith("1/"));
  expect(drop.closed).toBe(true);
  expect(keep.closed).toBe(false);
  expect(cache.inGroup("1/main/0")).toEqual([]);
});

test("lowering the budget evicts immediately", () => {
  const cache = new BitmapCache(1000);
  cache.set("a", "g", bitmap(50), 1);
  cache.set("b", "g", bitmap(50), 1);
  cache.setBudget(250);
  expect(cache.size).toBe(1);
  expect(cache.has("b")).toBe(true);
});

test("prefers the asked revision, else the newest older one, and prunes older revisions", () => {
  const cache = new BitmapCache(10_000);
  cache.set("p@2", "p", bitmap(4), 2, 0);
  cache.set("p@1~r1", "p", bitmap(2), 1, 1);
  // Revision 1 is asked for: only its bitmap counts, even at another scale.
  expect(cache.best("p", 2, 1)?.key).toBe("p@1~r1");
  // Revision 2 is not rendered yet: show the newest older revision.
  expect(cache.best("p", 2, 2)?.key).toBe("p@1~r1");
  // Without a revision, scale decides as before.
  expect(cache.best("p", 2)?.key).toBe("p@2");
  const old = cache.get("p@2")!.bitmap as ReturnType<typeof bitmap>;
  cache.pruneOlder("p", 1);
  expect(cache.has("p@2")).toBe(false);
  expect(old.closed).toBe(true);
  expect(cache.has("p@1~r1")).toBe(true);
});
