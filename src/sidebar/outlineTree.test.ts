// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from "vitest";
import type { OutlineItem } from "../lib/api/types";
import {
  buildTree,
  currentEntry,
  expandAll,
  initialExpanded,
  treeKey,
  visibleRows,
} from "./outlineTree";

const entry = (title: string, pageIndex?: number, children: OutlineItem[] = []): OutlineItem => ({
  title,
  dest: pageIndex === undefined ? undefined : { pageIndex },
  children,
});

// 0 Introduction (p0)
// 1 Methods (p2)
//   1.0 Sampling (p2)
//   1.1 Analysis (p4)
//     1.1.0 Models (p5)
// 2 Results (p8)
// 3 Appendix (no destination)
//   3.0 Data (p12)
const tree = buildTree([
  entry("Introduction", 0),
  entry("Methods", 2, [entry("Sampling", 2), entry("Analysis", 4, [entry("Models", 5)])]),
  entry("Results", 8),
  entry("Appendix", undefined, [entry("Data", 12)]),
]);
const ids = (rows: { id: string }[]) => rows.map((row) => row.id);
const none = new Set<string>();

describe("structure", () => {
  test("paths, levels and sibling positions", () => {
    expect(tree.roots).toEqual(["0", "1", "2", "3"]);
    expect(tree.order).toEqual(["0", "1", "1.0", "1.1", "1.1.0", "2", "3", "3.0"]);
    expect(tree.nodes.get("1.1.0")).toMatchObject({ level: 3, parent: "1.1", position: 1, siblings: 1 });
    expect(tree.nodes.get("2")).toMatchObject({ level: 1, parent: null, position: 3, siblings: 4 });
  });

  test("only rows under expanded entries show", () => {
    expect(ids(visibleRows(tree, none))).toEqual(["0", "1", "2", "3"]);
    expect(ids(visibleRows(tree, new Set(["1"])))).toEqual(["0", "1", "1.0", "1.1", "2", "3"]);
    // A folded parent hides an expanded child.
    expect(ids(visibleRows(tree, new Set(["1.1"])))).toEqual(["0", "1", "2", "3"]);
  });

  test("a lone top entry starts expanded; several start folded", () => {
    expect(initialExpanded(tree)).toEqual(new Set());
    expect(initialExpanded(buildTree([entry("Book", 0, [entry("One", 1)])]))).toEqual(new Set(["0"]));
    expect(initialExpanded(buildTree([entry("Only", 0)]))).toEqual(new Set());
  });

  test("expand and collapse all", () => {
    expect(expandAll(tree, true)).toEqual(new Set(["1", "1.1", "3"]));
    expect(expandAll(tree, false)).toEqual(new Set());
  });
});

describe("current section", () => {
  const all = expandAll(tree, true);
  test("the last entry starting on or before the page", () => {
    expect(currentEntry(tree, all, 0)).toBe("0");
    expect(currentEntry(tree, all, 2)).toBe("1.0");
    expect(currentEntry(tree, all, 6)).toBe("1.1.0");
    expect(currentEntry(tree, all, 9)).toBe("2");
    expect(currentEntry(tree, all, 40)).toBe("3.0");
  });

  test("a folded entry marks its nearest visible ancestor", () => {
    expect(currentEntry(tree, none, 6)).toBe("1");
    expect(currentEntry(tree, new Set(["1"]), 6)).toBe("1.1");
  });

  test("nothing before the first destination", () => {
    const late = buildTree([entry("Late", 3)]);
    expect(currentEntry(late, none, 1)).toBeUndefined();
  });
});

describe("keyboard", () => {
  const open = new Set(["1"]);

  test("Up and Down move through visible rows and stop at the ends", () => {
    expect(treeKey(tree, open, "1", "ArrowDown")).toEqual({ focus: "1.0" });
    expect(treeKey(tree, open, "1.1", "ArrowDown")).toEqual({ focus: "2" });
    expect(treeKey(tree, open, "3", "ArrowDown")).toEqual({ focus: "3" });
    expect(treeKey(tree, open, "0", "ArrowUp")).toEqual({ focus: "0" });
    expect(treeKey(tree, open, "2", "ArrowUp")).toEqual({ focus: "1.1" });
  });

  test("Home and End", () => {
    expect(treeKey(tree, open, "1.1", "Home")).toEqual({ focus: "0" });
    expect(treeKey(tree, open, "0", "End")).toEqual({ focus: "3" });
  });

  test("Right expands, then enters the first child; does nothing on a leaf", () => {
    expect(treeKey(tree, none, "1", "ArrowRight")).toEqual({ expanded: new Set(["1"]) });
    expect(treeKey(tree, open, "1", "ArrowRight")).toEqual({ focus: "1.0" });
    expect(treeKey(tree, open, "1.0", "ArrowRight")).toEqual({});
  });

  test("Left collapses, then goes to the parent", () => {
    expect(treeKey(tree, open, "1", "ArrowLeft")).toEqual({ expanded: new Set() });
    expect(treeKey(tree, open, "1.0", "ArrowLeft")).toEqual({ focus: "1" });
    expect(treeKey(tree, open, "0", "ArrowLeft")).toEqual({});
  });

  test("Enter goes to the entry", () => {
    expect(treeKey(tree, open, "1.1", "Enter")).toEqual({ activate: "1.1" });
  });

  test("* expands every sibling with children", () => {
    expect(treeKey(tree, none, "0", "*")).toEqual({ expanded: new Set(["1", "3"]) });
    expect(treeKey(tree, open, "1.0", "*")).toEqual({ expanded: new Set(["1", "1.1"]) });
  });

  test("a letter moves to the next visible title starting with it, wrapping", () => {
    expect(treeKey(tree, open, "0", "a")).toEqual({ focus: "1.1" });
    expect(treeKey(tree, open, "1.1", "A")).toEqual({ focus: "3" });
    expect(treeKey(tree, open, "3", "a")).toEqual({ focus: "1.1" });
    expect(treeKey(tree, open, "0", "z")).toEqual({});
  });

  test("other keys are left alone, and a lost focus returns to the first row", () => {
    expect(treeKey(tree, open, "0", "Tab")).toBeNull();
    expect(treeKey(tree, open, " ", " ")).toEqual({ focus: "0" });
    expect(treeKey(tree, none, "1.1", "ArrowDown")).toEqual({ focus: "0" });
  });
});
