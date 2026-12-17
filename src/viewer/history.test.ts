// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from "vitest";
import { NavigationHistory, type ViewLocation } from "./history";

const at = (page: number, fy = 0, zoom = 1): ViewLocation => ({
  anchor: { page, fx: 0, fy },
  zoom,
  fit: null,
});

describe("navigation history", () => {
  test("back and forward walk the jumps in order", () => {
    const history = new NavigationHistory();
    history.record(at(0)); // jump 0 -> 5
    history.record(at(5)); // jump 5 -> 9
    expect(history.goBack(at(9))).toEqual(at(5));
    expect(history.goBack(at(5))).toEqual(at(0));
    expect(history.goBack(at(0))).toBeUndefined();
    expect(history.goForward(at(0))).toEqual(at(5));
    expect(history.goForward(at(5))).toEqual(at(9));
    expect(history.canGoForward).toBe(false);
  });

  test("a new jump clears forward", () => {
    const history = new NavigationHistory();
    history.record(at(0));
    history.goBack(at(5));
    expect(history.canGoForward).toBe(true);
    history.record(at(0));
    expect(history.canGoForward).toBe(false);
  });

  test("restores zoom with the position", () => {
    const history = new NavigationHistory();
    history.record(at(3, 0.25, 2));
    expect(history.goBack(at(10))).toEqual(at(3, 0.25, 2));
  });

  test("steps through one search keep only the place before the first hit", () => {
    const history = new NavigationHistory();
    history.record(at(1), "find:1");
    history.record(at(4), "find:1");
    history.record(at(8), "find:1");
    expect(history.goBack(at(12))).toEqual(at(1));
    expect(history.canGoBack).toBe(false);
    // A new search starts a new entry.
    history.record(at(1), "find:2");
    history.record(at(2), "find:3");
    expect(history.goBack(at(3))).toEqual(at(2));
  });

  test("the same place twice in a row is kept once", () => {
    const history = new NavigationHistory();
    history.record(at(2));
    history.record(at(2));
    history.goBack(at(7));
    expect(history.canGoBack).toBe(false);
  });

  test("keeps at most the limit, dropping the oldest", () => {
    const history = new NavigationHistory(3);
    for (let page = 0; page < 6; page++) history.record(at(page));
    expect(history.goBack(at(6))).toEqual(at(5));
    expect(history.goBack(at(5))).toEqual(at(4));
    expect(history.goBack(at(4))).toEqual(at(3));
    expect(history.goBack(at(3))).toBeUndefined();
  });
});

test("remapping moves back and forward entries with their pages", () => {
  const history = new NavigationHistory();
  history.record(at(4));
  history.record(at(7));
  history.goBack(at(9));
  history.remap((location) => ({ ...location, anchor: { ...location.anchor, page: location.anchor.page + 1 } }));
  expect(history.goBack(at(0))?.anchor.page).toBe(5);
  history.goForward(at(0));
  expect(history.goForward(at(0))?.anchor.page).toBe(10);
});
