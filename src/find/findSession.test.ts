// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { SearchEvent } from "../lib/api/types";

interface Call {
  docId: string;
  query: string;
  opts: { matchCase: boolean; wholeWord: boolean };
  emit: (event: SearchEvent) => void;
  fail: (error: { code: string; message: string }) => void;
  stop: ReturnType<typeof vi.fn>;
}
const calls: Call[] = [];
const mocks = vi.hoisted(() => ({
  revealRect: vi.fn(),
  handleDocumentError: vi.fn(() => true),
  page: 0,
  docId: "d1",
}));

vi.mock("../lib/api", () => ({
  startSearch: (
    docId: string,
    query: string,
    opts: Call["opts"],
    emit: Call["emit"],
    fail: Call["fail"],
  ) => {
    const stop = vi.fn();
    calls.push({ docId, query, opts, emit, fail, stop });
    return stop;
  },
}));
vi.mock("../stores/tabs", () => ({
  useTabs: {
    getState: () => ({
      tabs: [
        { id: "t", kind: "doc", status: "ready", doc: { docId: mocks.docId } },
      ],
    }),
  },
}));
vi.mock("../stores/views", () => ({
  useViews: { getState: () => ({ views: { t: { page: mocks.page } } }) },
}));
vi.mock("../viewer/controllers", () => ({
  controllerFor: () => ({ revealRect: mocks.revealRect }),
}));
vi.mock("../app/documentErrors", () => ({
  handleDocumentError: mocks.handleDocumentError,
}));

vi.stubGlobal("window", {
  setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
  clearTimeout: (id: number) => clearTimeout(id),
  getSelection: () => null,
});
vi.stubGlobal("requestAnimationFrame", (fn: () => void) => setTimeout(fn, 16));
vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));

const session = await import("./findSession");
const {
  FIND_DEBOUNCE_MS,
  closeFind,
  findFor,
  forgetFind,
  openFind,
  refreshFind,
  setFindOptions,
  setFindQuery,
  stepFind,
} = session;

const hits = (pageIndex: number): SearchEvent => ({
  kind: "hits",
  pageIndex,
  hits: [{ rects: [{ x: 1, y: 2, width: 3, height: 4 }], snippet: "" }],
});
const last = () => calls[calls.length - 1]!;

beforeEach(() => {
  vi.useFakeTimers();
  calls.length = 0;
  mocks.page = 0;
  mocks.docId = "d1";
  mocks.revealRect.mockClear();
  mocks.handleDocumentError.mockClear();
});
afterEach(() => {
  forgetFind("t");
  vi.useRealTimers();
});

describe("typing", () => {
  test("waits for a pause, then searches once for the latest query", () => {
    openFind("t");
    expect(calls).toHaveLength(0); // no query yet
    setFindQuery("t", "h");
    setFindQuery("t", "he");
    vi.advanceTimersByTime(FIND_DEBOUNCE_MS - 1);
    expect(calls).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(calls.map((call) => call.query)).toEqual(["he"]);
    expect(findFor("t").results).toMatchObject({
      query: "he",
      status: "searching",
    });
  });

  test("cancels the running search at the first keystroke", () => {
    openFind("t");
    setFindQuery("t", "heat");
    vi.advanceTimersByTime(FIND_DEBOUNCE_MS);
    const first = last();
    setFindQuery("t", "heap");
    expect(first.stop).toHaveBeenCalledTimes(1);
    // Late events of the cancelled search change nothing.
    first.emit(hits(0));
    vi.advanceTimersByTime(FIND_DEBOUNCE_MS + 20);
    expect(last().query).toBe("heap");
    expect(findFor("t").results.hits).toHaveLength(0);
  });

  test("clearing the query stops searching and clears the hits right away", () => {
    openFind("t");
    setFindQuery("t", "heat");
    vi.advanceTimersByTime(FIND_DEBOUNCE_MS);
    last().emit(hits(0));
    vi.advanceTimersByTime(16);
    setFindQuery("t", "");
    expect(last().stop).toHaveBeenCalled();
    expect(findFor("t").results).toMatchObject({ status: "idle", hits: [] });
  });
});

describe("results", () => {
  test("arrive once per frame and reveal the first hit from the reader's page", () => {
    mocks.page = 2;
    openFind("t");
    setFindQuery("t", "q");
    vi.advanceTimersByTime(FIND_DEBOUNCE_MS);
    last().emit(hits(0));
    last().emit(hits(3));
    expect(findFor("t").results.hits).toHaveLength(0);
    vi.advanceTimersByTime(16);
    expect(findFor("t").results.hits).toHaveLength(2);
    expect(mocks.revealRect).toHaveBeenCalledTimes(1);
    expect(mocks.revealRect).toHaveBeenCalledWith(
      3,
      { x: 1, y: 2, width: 3, height: 4 },
      "find:1",
    );
  });

  test("next and previous step through the hits and reveal each", () => {
    openFind("t");
    setFindQuery("t", "q");
    vi.advanceTimersByTime(FIND_DEBOUNCE_MS);
    last().emit(hits(0));
    last().emit(hits(1));
    last().emit({ kind: "done", totalHits: 2, truncated: false });
    vi.advanceTimersByTime(16);
    stepFind("t", 1);
    expect(findFor("t").results.current).toBe(1);
    stepFind("t", 1);
    expect(findFor("t").results.current).toBe(0);
    expect(mocks.revealRect.mock.calls.map((call) => call[0])).toEqual([
      0, 1, 0,
    ]);
  });

  test("Enter right after typing searches the new query instead of stepping", () => {
    openFind("t");
    setFindQuery("t", "q");
    stepFind("t", 1);
    expect(calls.map((call) => call.query)).toEqual(["q"]);
  });

  test("option toggles restart the search at once with the new options", () => {
    openFind("t");
    setFindQuery("t", "q");
    vi.advanceTimersByTime(FIND_DEBOUNCE_MS);
    const first = last();
    setFindOptions("t", { matchCase: true });
    expect(first.stop).toHaveBeenCalled();
    expect(last().opts).toEqual({ matchCase: true, wholeWord: false });
  });

  test("a failed search reports the error and shows the failure", () => {
    openFind("t");
    setFindQuery("t", "q");
    vi.advanceTimersByTime(FIND_DEBOUNCE_MS);
    last().fail({ code: "engineUnavailable", message: "" });
    expect(mocks.handleDocumentError).toHaveBeenCalledWith("d1", {
      code: "engineUnavailable",
      message: "",
    });
    expect(findFor("t").results.status).toBe("failed");
  });
});

describe("closing and reopening", () => {
  test("Esc cancels and clears; reopening searches the previous query again", () => {
    openFind("t");
    setFindQuery("t", "q");
    vi.advanceTimersByTime(FIND_DEBOUNCE_MS);
    const first = last();
    closeFind("t");
    expect(first.stop).toHaveBeenCalled();
    expect(findFor("t")).toMatchObject({ open: false, query: "q" });
    expect(findFor("t").results.hits).toHaveLength(0);
    const focus = findFor("t").focusRequest;
    openFind("t");
    expect(calls).toHaveLength(2);
    expect(findFor("t").focusRequest).toBe(focus + 1);
    // Ctrl+F while open only refocuses the bar.
    openFind("t");
    expect(calls).toHaveLength(2);
  });

  test("F3 with the bar closed opens it", () => {
    stepFind("t", 1);
    expect(findFor("t").open).toBe(true);
  });

  test("a reopened document is searched again under its new id", () => {
    openFind("t");
    setFindQuery("t", "q");
    vi.advanceTimersByTime(FIND_DEBOUNCE_MS);
    refreshFind("t", "d1");
    expect(calls).toHaveLength(1);
    mocks.docId = "d2";
    refreshFind("t", "d2");
    expect(calls.map((call) => call.docId)).toEqual(["d1", "d2"]);
  });
});
