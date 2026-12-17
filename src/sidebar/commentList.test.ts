// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import type { Annotation } from "../lib/api/types";
import {
  commentCategory,
  commentText,
  commentTitle,
  countCategories,
  groupComments,
  pageHeading,
  stepEntry,
} from "./commentList";

function annotation(id: string, subtype: string, x: number, y: number, contents = ""): Annotation {
  return {
    id,
    subtype,
    readOnly: false,
    editable: { move: true, restyle: true, contents: true },
    rect: { x, y, width: 10, height: 10 },
    color: [255, 230, 0],
    opacity: 1,
    contents,
    author: "",
    modified: "",
  };
}

describe("comments panel model", () => {
  const byPage = new Map<number, Annotation[]>([
    [2, [annotation("c", "Ink", 50, 300)]],
    [0, [annotation("b", "Highlight", 300, 100), annotation("a", "Text", 20, 101, "Check"), annotation("d", "Stamp", 0, 0, "Signature")]],
    [1, []],
  ]);
  const pages = [{ label: "i" }, {}, { label: "Station 1" }];

  it("groups by page in page order and reads each page top to bottom, left to right", () => {
    const groups = groupComments(byPage, new Set(), pages);
    expect(groups.map((group) => group.page)).toEqual([0, 2]);
    expect(groups[0]!.items.map((item) => item.id)).toEqual(["d", "a", "b"]);
    expect(groups[0]!.label).toBe("Page i");
    expect(groups[1]!.label).toBe("Page Station 1");
  });

  it("hides filtered categories and drops pages left empty", () => {
    const groups = groupComments(byPage, new Set(["drawings", "stamps"]), pages);
    expect(groups.map((group) => group.page)).toEqual([0]);
    expect(groups[0]!.items.map((item) => item.id)).toEqual(["a", "b"]);
  });

  it("counts categories for the filter", () => {
    const counts = countCategories(byPage);
    expect(counts.get("markup")).toBe(1);
    expect(counts.get("notes")).toBe(1);
    expect(counts.get("drawings")).toBe(1);
    expect(counts.get("stamps")).toBe(1);
    expect(counts.get("text")).toBeUndefined();
  });

  it("names entries and keeps a signature's own label out of its text", () => {
    expect(commentCategory({ subtype: "FileAttachment" })).toBe("other");
    expect(commentTitle(annotation("n", "Text", 0, 0))).toBe("Note");
    expect(commentTitle(annotation("i", "Ink", 0, 0))).toBe("Drawing");
    expect(commentTitle(annotation("s", "Stamp", 0, 0, "Signature"))).toBe("Signature");
    expect(commentText(annotation("s", "Stamp", 0, 0, "Signature"))).toBe("");
    expect(commentTitle(annotation("h", "StrikeOut", 0, 0))).toBe("Strikeout");
    expect(commentText(annotation("h", "Highlight", 0, 0, "  Look here \n"))).toBe("Look here");
    expect(pageHeading([], 4)).toBe("Page 5");
  });

  it("moves through entries with the arrow keys, Home and End", () => {
    const ids = ["a", "b", "c"];
    expect(stepEntry(ids, null, "ArrowDown")).toBe("a");
    expect(stepEntry(ids, "a", "ArrowDown")).toBe("b");
    expect(stepEntry(ids, "c", "ArrowDown")).toBe("c");
    expect(stepEntry(ids, "a", "ArrowUp")).toBe("a");
    expect(stepEntry(ids, "b", "End")).toBe("c");
    expect(stepEntry(ids, "c", "Home")).toBe("a");
    expect(stepEntry([], null, "ArrowDown")).toBeNull();
  });
});
