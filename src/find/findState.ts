// SPDX-License-Identifier: GPL-3.0-or-later
// The find bar's results as a pure state machine (DESIGN.md 2.5). The engine
// streams hits page by page from the first page; the session that owns the
// engine search feeds its events here, tagged with the search they belong to,
// so a replaced or cancelled search can never touch the current results.
import type { Rect, SearchEvent } from "../lib/api/types";

export interface FindHit {
  pageIndex: number;
  /** Axis-aligned rectangles in page points, one per line the match spans. */
  rects: Rect[];
  snippet: string;
}

/**
 * - `idle`: no query.
 * - `searching`: the engine is still going through pages.
 * - `done`: every page was searched (or the hit limit was reached: `truncated`).
 * - `stopped`: the engine ended the search early; the hits so far stay.
 * - `failed`: the search could not run.
 */
export type FindStatus = "idle" | "searching" | "done" | "stopped" | "failed";

export interface FindResults {
  /** Which search these results belong to; events of any other are ignored. */
  search: number;
  query: string;
  status: FindStatus;
  /** In document order: by page, then as the engine reported them. */
  hits: readonly FindHit[];
  /** The same hits by page, for the page overlays. */
  byPage: ReadonlyMap<number, readonly FindHit[]>;
  /** Index of the current hit in `hits`, or -1 before one is chosen. */
  current: number;
  /** Where the reader was: the first hit on or after this page becomes current. */
  fromPage: number;
  truncated: boolean;
  /** Share of pages searched, or null before the engine has reported any. */
  progress: number | null;
}

export const NO_RESULTS: FindResults = {
  search: 0,
  query: "",
  status: "idle",
  hits: [],
  byPage: new Map(),
  current: -1,
  fromPage: 0,
  truncated: false,
  progress: null,
};

/** Results for a search that is about to start. An empty query searches nothing. */
export function startResults(
  search: number,
  query: string,
  fromPage: number,
): FindResults {
  return {
    ...NO_RESULTS,
    search,
    query,
    fromPage,
    status: query ? "searching" : "idle",
  };
}

/** The search could not run (the error itself is reported elsewhere). */
export function failResults(state: FindResults, search: number): FindResults {
  if (search !== state.search || state.status !== "searching") return state;
  return { ...state, status: "failed" };
}

/** Applies a batch of engine events of one search. */
export function applyEvents(
  state: FindResults,
  search: number,
  events: readonly SearchEvent[],
): FindResults {
  if (
    search !== state.search ||
    state.status !== "searching" ||
    events.length === 0
  )
    return state;
  let { hits, byPage, current, truncated, progress } = state;
  let status: FindStatus = state.status;
  // Copied once per batch, then grown in place.
  let ownHits: FindHit[] | null = null;
  let ownPages: Map<number, readonly FindHit[]> | null = null;
  for (const event of events) {
    if (status !== "searching") break;
    switch (event.kind) {
      case "hits": {
        if (event.hits.length === 0) break;
        const added = event.hits.map((hit) => ({
          pageIndex: event.pageIndex,
          rects: hit.rects,
          snippet: hit.snippet,
        }));
        ownHits ??= hits.slice();
        ownPages ??= new Map(byPage);
        // Pages arrive in order, so this appends; anything else still sorts.
        const at = insertionIndex(ownHits, event.pageIndex);
        ownHits.splice(at, 0, ...added);
        if (current >= at) current += added.length;
        ownPages.set(event.pageIndex, [
          ...(ownPages.get(event.pageIndex) ?? []),
          ...added,
        ]);
        hits = ownHits;
        byPage = ownPages;
        break;
      }
      case "progress":
        progress =
          event.pageCount > 0
            ? Math.min(1, event.pagesSearched / event.pageCount)
            : 1;
        break;
      case "done":
        status = "done";
        truncated = event.truncated;
        progress = 1;
        break;
      case "cancelled":
        status = "stopped";
        break;
    }
  }
  const next = { ...state, hits, byPage, current, status, truncated, progress };
  return next.current === -1 ? { ...next, current: firstCurrent(next) } : next;
}

/** Moves to the next (1) or previous (-1) hit. Wraps only once the search has finished. */
export function stepHit(state: FindResults, direction: 1 | -1): FindResults {
  const count = state.hits.length;
  if (count === 0) return state;
  const searching = state.status === "searching";
  let current: number;
  if (state.current === -1) {
    // Nothing chosen yet: the hits are all before the reader's page so far.
    current = direction === 1 ? 0 : searching ? 0 : count - 1;
    const after = state.hits.findIndex(
      (hit) => hit.pageIndex >= state.fromPage,
    );
    if (after >= 0) current = direction === 1 ? after : Math.max(0, after - 1);
  } else {
    current = state.current + direction;
    if (current >= count) current = searching ? count - 1 : 0;
    if (current < 0) current = searching ? 0 : count - 1;
  }
  return current === state.current ? state : { ...state, current };
}

/** The hit to show, if any. */
export function currentHit(state: FindResults): FindHit | undefined {
  return state.current >= 0 ? state.hits[state.current] : undefined;
}

/** More hits may exist than the ones listed. */
export function isPartial(state: FindResults) {
  return (
    state.status === "searching" ||
    state.status === "stopped" ||
    state.truncated
  );
}

/** The count on the bar: "3 of 14", "3 of 14+", "14+ found", "No results". */
export function countLabel(state: FindResults): {
  text: string;
  none: boolean;
} {
  const count = state.hits.length;
  if (state.status === "idle") return { text: "", none: false };
  if (state.status === "failed") return { text: "Search failed", none: true };
  if (count === 0)
    return state.status === "searching"
      ? { text: "", none: false }
      : { text: "No results", none: true };
  const more = isPartial(state) ? "+" : "";
  const total = `${count.toLocaleString()}${more}`;
  return {
    text:
      state.current < 0
        ? `${total} found`
        : `${(state.current + 1).toLocaleString()} of ${total}`,
    none: false,
  };
}

/**
 * What a screen reader hears: settled states only, so streaming results
 * don't flood the live region.
 */
export function announcement(state: FindResults): string {
  if (state.status === "searching" || state.status === "idle") return "";
  const { text } = countLabel(state);
  return state.hits.length > 0 && state.current >= 0 ? `${text} results` : text;
}

function insertionIndex(hits: readonly FindHit[], pageIndex: number) {
  let low = 0;
  let high = hits.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (hits[mid]!.pageIndex <= pageIndex) low = mid + 1;
    else high = mid;
  }
  return low;
}

function firstCurrent(state: FindResults) {
  const after = state.hits.findIndex((hit) => hit.pageIndex >= state.fromPage);
  if (after >= 0) return after;
  // Nothing after the reader's page: wrap to the first hit once all is known.
  return state.status !== "searching" && state.hits.length > 0 ? 0 : -1;
}
