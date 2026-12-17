// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from "vitest";
import type { SearchEvent } from "../lib/api/types";
import {
  NO_RESULTS,
  announcement,
  applyEvents,
  countLabel,
  currentHit,
  failResults,
  startResults,
  stepHit,
  type FindResults,
} from "./findState";

const rect = { x: 10, y: 20, width: 30, height: 10 };
const hits = (pageIndex: number, count = 1): SearchEvent => ({
  kind: "hits",
  pageIndex,
  hits: Array.from({ length: count }, (_, i) => ({
    rects: [rect],
    snippet: `p${pageIndex}#${i}`,
  })),
});
const done = (totalHits: number, truncated = false): SearchEvent => ({
  kind: "done",
  totalHits,
  truncated,
});
const pages = (state: FindResults) => state.hits.map((hit) => hit.pageIndex);

describe("starting", () => {
  test("an empty query is idle and shows nothing", () => {
    const state = startResults(1, "", 0);
    expect(state.status).toBe("idle");
    expect(countLabel(state)).toEqual({ text: "", none: false });
  });

  test("a query searches with nothing found yet", () => {
    const state = startResults(1, "heat", 3);
    expect(state).toMatchObject({
      status: "searching",
      query: "heat",
      fromPage: 3,
      current: -1,
      progress: null,
    });
    expect(countLabel(state).text).toBe("");
    expect(announcement(state)).toBe("");
  });
});

describe("streaming", () => {
  test("the first hit on or after the reader's page becomes current, once", () => {
    let state = startResults(1, "q", 2);
    state = applyEvents(state, 1, [hits(0, 2)]);
    expect(state.current).toBe(-1);
    expect(countLabel(state).text).toBe("2+ found");
    state = applyEvents(state, 1, [hits(3)]);
    expect(state.current).toBe(2);
    expect(currentHit(state)?.pageIndex).toBe(3);
    expect(countLabel(state).text).toBe("3 of 3+");
    state = applyEvents(state, 1, [hits(5), done(4)]);
    expect(state.current).toBe(2);
    expect(countLabel(state).text).toBe("3 of 4");
    expect(announcement(state)).toBe("3 of 4 results");
  });

  test("with no hit after the reader's page it wraps to the first when done", () => {
    let state = startResults(1, "q", 9);
    state = applyEvents(state, 1, [hits(1), hits(4)]);
    expect(state.current).toBe(-1);
    state = applyEvents(state, 1, [done(2)]);
    expect(state.current).toBe(0);
  });

  test("hits keep document order and per-page lists even out of order", () => {
    let state = startResults(1, "q", 0);
    state = applyEvents(state, 1, [hits(4)]);
    expect(state.current).toBe(0);
    state = applyEvents(state, 1, [hits(1, 2)]);
    expect(pages(state)).toEqual([1, 1, 4]);
    // The current hit, chosen before, still points at the same hit.
    expect(currentHit(state)?.pageIndex).toBe(4);
    expect(state.byPage.get(1)).toHaveLength(2);
    expect(state.byPage.get(4)?.[0]).toBe(state.hits[2]);
  });

  test("a batch does not mutate the previous state", () => {
    const before = applyEvents(startResults(1, "q", 0), 1, [hits(0)]);
    const after = applyEvents(before, 1, [hits(1), hits(1)]);
    expect(before.hits).toHaveLength(1);
    expect(before.byPage.has(1)).toBe(false);
    expect(after.byPage.get(1)).toHaveLength(2);
    // Pages that did not change keep their list, so their overlays don't redraw.
    expect(after.byPage.get(0)).toBe(before.byPage.get(0));
  });

  test("progress is the share of pages searched", () => {
    let state = applyEvents(startResults(1, "q", 0), 1, [
      { kind: "progress", pagesSearched: 5, pageCount: 20 },
    ]);
    expect(state.progress).toBe(0.25);
    state = applyEvents(state, 1, [done(0)]);
    expect(state.progress).toBe(1);
  });

  test("no hits reads No results once the search is over", () => {
    const state = applyEvents(startResults(1, "zzz", 0), 1, [done(0)]);
    expect(countLabel(state)).toEqual({ text: "No results", none: true });
    expect(announcement(state)).toBe("No results");
  });
});

describe("replacing and cancelling", () => {
  test("events from another search are ignored", () => {
    const old = startResults(1, "he", 0);
    const state = startResults(2, "heat", 0);
    expect(applyEvents(state, 1, [hits(0), done(1)])).toBe(state);
    expect(applyEvents(old, 2, [hits(0)])).toBe(old);
  });

  test("nothing is applied after the search ended", () => {
    const ended = applyEvents(startResults(1, "q", 0), 1, [
      hits(0),
      done(1),
      hits(2),
    ]);
    expect(pages(ended)).toEqual([0]);
    expect(applyEvents(ended, 1, [hits(3)])).toBe(ended);
  });

  test("an engine cancellation keeps the hits so far and marks them partial", () => {
    const state = applyEvents(startResults(1, "q", 0), 1, [
      hits(0),
      hits(2),
      { kind: "cancelled" },
    ]);
    expect(state.status).toBe("stopped");
    expect(countLabel(state).text).toBe("1 of 2+");
    // Stepping wraps again: the search is over.
    expect(stepHit(stepHit(state, 1), 1).current).toBe(0);
  });

  test("a failure only ends the search it belongs to", () => {
    const state = startResults(2, "q", 0);
    expect(failResults(state, 1)).toBe(state);
    const failed = failResults(state, 2);
    expect(failed.status).toBe("failed");
    expect(countLabel(failed)).toEqual({ text: "Search failed", none: true });
  });
});

describe("truncated results", () => {
  test("the count says there are more", () => {
    const state = applyEvents(startResults(1, "e", 0), 1, [
      hits(0, 3),
      done(3, true),
    ]);
    expect(state.truncated).toBe(true);
    expect(countLabel(state).text).toBe("1 of 3+");
    expect(announcement(state)).toBe("1 of 3+ results");
  });

  test("large counts are grouped", () => {
    const state = applyEvents(startResults(1, "e", 0), 1, [
      hits(0, 1000),
      hits(1, 500),
      done(1500),
    ]);
    expect(countLabel(stepHit(state, -1)).text).toBe(
      `${(1500).toLocaleString()} of ${(1500).toLocaleString()}`,
    );
  });
});

describe("stepping", () => {
  const complete = applyEvents(startResults(1, "q", 0), 1, [
    hits(0),
    hits(1),
    hits(2),
    done(3),
  ]);

  test("next and previous wrap around a finished search", () => {
    expect(stepHit(complete, 1).current).toBe(1);
    expect(stepHit(complete, -1).current).toBe(2);
    expect(stepHit(stepHit(stepHit(complete, 1), 1), 1).current).toBe(0);
  });

  test("while searching, the ends of the known hits do not wrap", () => {
    const partial = applyEvents(startResults(1, "q", 0), 1, [hits(0), hits(1)]);
    const last = stepHit(partial, 1);
    expect(last.current).toBe(1);
    expect(stepHit(last, 1)).toBe(last);
    expect(stepHit(partial, -1)).toBe(partial);
  });

  test("before a current hit exists, next takes the reader's page and previous the one before", () => {
    const before = applyEvents(startResults(1, "q", 5), 1, [hits(1), hits(4)]);
    expect(stepHit(before, 1).current).toBe(0);
    const mixed = {
      ...before,
      hits: [...before.hits, { pageIndex: 7, rects: [], snippet: "" }],
      current: -1,
    };
    expect(stepHit(mixed, 1).current).toBe(2);
    expect(stepHit(mixed, -1).current).toBe(1);
  });

  test("no hits: stepping does nothing", () => {
    expect(stepHit(NO_RESULTS, 1)).toBe(NO_RESULTS);
  });
});
