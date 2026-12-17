// SPDX-License-Identifier: GPL-3.0-or-later
// One find session per tab (DESIGN.md 2.5): the query and options the bar
// shows and the engine search behind its results. Typing cancels the running
// search at once and starts the next one after a short pause; option changes
// restart it right away. Engine events are applied at most once per frame.
// The state lives outside React, so switching tabs keeps a tab's results.
import { create } from "zustand";
import { handleDocumentError } from "../app/documentErrors";
import { startSearch } from "../lib/api";
import type { SearchEvent } from "../lib/api/types";
import { useTabs } from "../stores/tabs";
import { useViews } from "../stores/views";
import { controllerFor } from "../viewer/controllers";
import { boundingRect } from "../viewer/destinations";
import {
  NO_RESULTS,
  applyEvents,
  currentHit,
  failResults,
  startResults,
  stepHit,
  type FindResults,
} from "./findState";

export const FIND_DEBOUNCE_MS = 150;

export interface FindTab {
  open: boolean;
  query: string;
  matchCase: boolean;
  wholeWord: boolean;
  results: FindResults;
  /** Changes whenever the bar should take focus and select its query. */
  focusRequest: number;
  /** Changes each time the bar opens; jumps within one opening share a history entry. */
  opening: number;
}

export const CLOSED_FIND: FindTab = {
  open: false,
  query: "",
  matchCase: false,
  wholeWord: false,
  results: NO_RESULTS,
  focusRequest: 0,
  opening: 0,
};

export const useFind = create<{ tabs: Record<string, FindTab> }>()(() => ({
  tabs: {},
}));

export function findFor(tabId: string): FindTab {
  return useFind.getState().tabs[tabId] ?? CLOSED_FIND;
}

function patch(tabId: string, change: Partial<FindTab>) {
  useFind.setState((state) => ({
    tabs: {
      ...state.tabs,
      [tabId]: { ...(state.tabs[tabId] ?? CLOSED_FIND), ...change },
    },
  }));
}

interface Running {
  search: number;
  docId?: string;
  timer?: number;
  frame?: number;
  queue: SearchEvent[];
  stop?: () => void;
}

let searches = 0;
const running = new Map<string, Running>();

function runFor(tabId: string): Running {
  let run = running.get(tabId);
  if (!run) running.set(tabId, (run = { search: 0, queue: [] }));
  return run;
}

function cancel(tabId: string) {
  const run = running.get(tabId);
  if (!run) return;
  window.clearTimeout(run.timer);
  run.timer = undefined;
  if (run.frame !== undefined) cancelAnimationFrame(run.frame);
  run.frame = undefined;
  run.queue = [];
  run.stop?.();
  run.stop = undefined;
}

function docIdFor(tabId: string) {
  const tab = useTabs
    .getState()
    .tabs.find((candidate) => candidate.id === tabId);
  return tab?.kind === "doc" && tab.status === "ready"
    ? tab.doc?.docId
    : undefined;
}

function search(tabId: string) {
  cancel(tabId);
  const { query, matchCase, wholeWord } = findFor(tabId);
  const docId = docIdFor(tabId);
  const run = runFor(tabId);
  const id = ++searches;
  run.search = id;
  run.docId = docId;
  const fromPage = useViews.getState().views[tabId]?.page ?? 0;
  publish(tabId, startResults(id, docId ? query : "", fromPage));
  if (!docId || !query) return;
  run.stop = startSearch(
    docId,
    query,
    { matchCase, wholeWord },
    (event) => {
      if (run.search !== id) return;
      run.queue.push(event);
      run.frame ??= requestAnimationFrame(() => flush(tabId));
    },
    (error) => {
      if (run.search !== id) return;
      run.stop = undefined;
      flush(tabId);
      handleDocumentError(docId, error);
      publish(tabId, failResults(findFor(tabId).results, id));
    },
  );
}

function flush(tabId: string) {
  const run = running.get(tabId);
  if (!run) return;
  if (run.frame !== undefined) cancelAnimationFrame(run.frame);
  run.frame = undefined;
  const events = run.queue;
  run.queue = [];
  const results = applyEvents(findFor(tabId).results, run.search, events);
  if (results.status !== "searching") run.stop = undefined;
  publish(tabId, results);
}

/** Stores new results and scrolls to the current hit when it changed. */
function publish(tabId: string, results: FindResults) {
  const state = findFor(tabId);
  if (results === state.results) return;
  const before = currentHit(state.results);
  patch(tabId, { results });
  const hit = currentHit(results);
  if (hit && hit !== before) {
    controllerFor(tabId)?.revealRect(
      hit.pageIndex,
      boundingRect(hit.rects),
      `find:${state.opening}`,
    );
  }
}

/** Selected page text short enough to search for, if any. */
function selectedQuery(): string | undefined {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed) return undefined;
  const anchor = selection.anchorNode;
  const element = anchor instanceof Element ? anchor : anchor?.parentElement;
  if (!element?.closest("[data-text-layer]")) return undefined;
  const text = selection.toString().trim();
  return text && text.length <= 200 && !/[\r\n]/.test(text) ? text : undefined;
}

/** Ctrl+F: opens the bar (or focuses it), with selected page text as the query. */
export function openFind(tabId: string) {
  const state = findFor(tabId);
  const query = selectedQuery() ?? state.query;
  patch(tabId, {
    open: true,
    query,
    focusRequest: state.focusRequest + 1,
    opening: state.open ? state.opening : state.opening + 1,
  });
  if (!state.open || query !== state.query) search(tabId);
}

/** Esc: closes the bar and clears its hits. The query stays for next time. */
export function closeFind(tabId: string) {
  cancel(tabId);
  const run = running.get(tabId);
  if (run) run.search = 0;
  patch(tabId, { open: false, results: NO_RESULTS });
}

export function setFindQuery(tabId: string, query: string) {
  if (query === findFor(tabId).query) return;
  cancel(tabId);
  patch(tabId, { query });
  if (!query) {
    search(tabId);
    return;
  }
  runFor(tabId).timer = window.setTimeout(
    () => search(tabId),
    FIND_DEBOUNCE_MS,
  );
}

export function setFindOptions(
  tabId: string,
  options: Partial<Pick<FindTab, "matchCase" | "wholeWord">>,
) {
  patch(tabId, options);
  search(tabId);
}

/** Enter / F3 and Shift+Enter / Shift+F3. Opens the bar when it is closed. */
export function stepFind(tabId: string, direction: 1 | -1) {
  const state = findFor(tabId);
  if (!state.open || !state.query) {
    openFind(tabId);
    return;
  }
  // A query typed in the last 150ms: search now rather than step stale hits.
  const run = running.get(tabId);
  if (run?.timer !== undefined) {
    search(tabId);
    return;
  }
  flush(tabId);
  publish(tabId, stepHit(findFor(tabId).results, direction));
}

/** Runs the search again when the tab's document was reopened under a new id. */
export function refreshFind(tabId: string, docId: string) {
  const state = findFor(tabId);
  const run = running.get(tabId);
  if (
    state.open &&
    state.query &&
    run?.timer === undefined &&
    run?.docId !== docId
  )
    search(tabId);
}

/**
 * The page list changed: the engine cancelled the running search, and hits
 * name pages by their old indices. An open bar searches again from the
 * current page; a closed one forgets its hits.
 */
export function restartFind(tabId: string) {
  const state = findFor(tabId);
  if (state.open && state.query) {
    search(tabId);
    return;
  }
  cancel(tabId);
  if (state.results !== NO_RESULTS) patch(tabId, { results: NO_RESULTS });
}

export function forgetFind(tabId: string) {
  cancel(tabId);
  running.delete(tabId);
  useFind.setState((state) => {
    const tabs = { ...state.tabs };
    delete tabs[tabId];
    return { tabs };
  });
}
