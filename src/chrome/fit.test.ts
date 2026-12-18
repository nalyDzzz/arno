// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { FIT_PRIORITY, planCollapse, savingOf, type FitCandidate } from "./fit";

const item = (id: string, priority: number, order: number, saving: number): FitCandidate => ({ id, priority, order, saving });

/** The Annotate row, with widths close to the real ones (36px per tool with its gap). */
const annotate: FitCandidate[] = [
  item("mode-labels", FIT_PRIORITY.modeLabels, 0, 119),
  item("highlight", FIT_PRIORITY.tool, 1, 52),
  item("underline", FIT_PRIORITY.tool, 2, 52),
  item("strikeout", FIT_PRIORITY.tool, 3, 36),
  item("note", FIT_PRIORITY.tool, 4, 36),
  item("pen", FIT_PRIORITY.active, 5, 36),
  item("shapes", FIT_PRIORITY.tool, 6, 52),
  item("textbox", FIT_PRIORITY.tool, 7, 36),
  item("signature", FIT_PRIORITY.tool, 8, 52),
  item("history", FIT_PRIORITY.history, 9, 81),
  item("page-arrows", FIT_PRIORITY.pageArrows, 10, 72),
  item("page-count", FIT_PRIORITY.pageCount, 11, 44),
  item("zoom-steps", FIT_PRIORITY.zoomSteps, 12, 72),
  item("zoom-box", FIT_PRIORITY.zoomBox, 13, 80),
];

describe("planCollapse", () => {
  it("collapses nothing when the row fits", () => {
    expect(planCollapse(annotate, 1200, 1200).size).toBe(0);
    expect(planCollapse(annotate, 1200, 1440).size).toBe(0);
  });

  it("tolerates subpixel rounding", () => {
    expect(planCollapse(annotate, 1200.4, 1200).size).toBe(0);
    expect(planCollapse(annotate, 1201, 1200).size).toBe(1);
  });

  it("collapses the lowest priority first, and only as much as needed", () => {
    expect([...planCollapse(annotate, 1250, 1200)]).toEqual(["page-arrows"]);
    expect([...planCollapse(annotate, 1300, 1200)]).toEqual(["page-arrows", "page-count"]);
  });

  it("gives up view extras, then mode labels, before any tool", () => {
    const plan = planCollapse(annotate, 1200, 850);
    expect([...plan]).toEqual(["page-arrows", "page-count", "history", "zoom-steps", "mode-labels"]);
  });

  it("moves tools out from the right end first", () => {
    const plan = [...planCollapse(annotate, 1200, 700)];
    expect(plan.slice(5)).toEqual(["signature", "textbox", "shapes"]);
  });

  it("keeps the active tool while others go", () => {
    const plan = planCollapse(annotate, 1200, 450);
    expect(plan.has("pen")).toBe(false);
    expect(plan.has("highlight")).toBe(true);
    // The zoom box goes only after every other tool.
    expect(plan.has("zoom-box")).toBe(true);
  });

  it("skips items that give nothing back", () => {
    const plan = planCollapse([item("empty", 1, 0, 0), item("real", 2, 1, 40)], 140, 100);
    expect([...plan]).toEqual(["real"]);
  });

  it("collapses everything it can when even that is not enough", () => {
    expect(planCollapse(annotate, 4000, 300).size).toBe(annotate.length);
  });
});

describe("savingOf", () => {
  it("is the full width for an item that hides", () => {
    expect(savingOf({ expanded: 36, collapsed: 0 }, false)).toBe(36);
  });

  it("is the difference for an item that compacts", () => {
    expect(savingOf({ expanded: 219, collapsed: 100 }, true)).toBe(119);
  });

  it("uses the estimate until the compact form has been measured", () => {
    expect(savingOf({ expanded: 219 }, true, 100)).toBe(119);
  });

  it("is zero before the item has been measured in full", () => {
    expect(savingOf({}, false)).toBe(0);
    expect(savingOf({ collapsed: 100 }, true, 100)).toBe(0);
  });

  it("never goes negative", () => {
    expect(savingOf({ expanded: 90, collapsed: 100 }, true)).toBe(0);
  });
});
