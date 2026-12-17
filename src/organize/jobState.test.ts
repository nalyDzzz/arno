// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import {
  activeJobsFor,
  doneText,
  formatPageList,
  jobsReducer,
  parsePageList,
  parseRanges,
  patternError,
  progressText,
  type Jobs,
} from "./jobState";

const start = (jobs: Jobs = {}) => jobsReducer(jobs, { type: "start", id: "a", kind: "extract", docId: "d1" });

describe("jobsReducer", () => {
  it("runs a job through progress to done", () => {
    let jobs = start();
    expect(jobs.a).toMatchObject({ phase: "running", completed: 0, total: 0, docIds: ["d1"] });
    jobs = jobsReducer(jobs, { type: "progress", id: "a", completed: 2, total: 5 });
    expect(progressText(jobs.a!)).toBe("Extracting pages… 2 of 5 pages");
    jobs = jobsReducer(jobs, { type: "done", id: "a", paths: ["C:\\out\\part.pdf"] });
    expect(jobs.a).toMatchObject({ phase: "done", paths: ["C:\\out\\part.pdf"] });
  });

  it("keeps a cancel request and ignores events after the end", () => {
    let jobs = start();
    jobs = jobsReducer(jobs, { type: "cancel", id: "a" });
    expect(jobs.a!.phase).toBe("cancelling");
    expect(progressText(jobs.a!)).toBe("Extracting pages: cancelling…");
    // Progress still counts while the engine stops, but the phase stays.
    jobs = jobsReducer(jobs, { type: "progress", id: "a", completed: 3, total: 5 });
    expect(jobs.a!.phase).toBe("cancelling");
    jobs = jobsReducer(jobs, { type: "cancelled", id: "a" });
    const ended = jobs;
    expect(jobsReducer(ended, { type: "progress", id: "a", completed: 4, total: 5 })).toBe(ended);
    expect(jobsReducer(ended, { type: "done", id: "a", paths: [] })).toBe(ended);
    expect(jobsReducer(ended, { type: "progress", id: "missing", completed: 1, total: 1 })).toBe(ended);
  });

  it("counts steps of a merge separately", () => {
    let jobs = jobsReducer({}, { type: "start", id: "m", kind: "merge" });
    jobs = jobsReducer(jobs, { type: "progress", id: "m", completed: 4, total: 4 });
    jobs = jobsReducer(jobs, { type: "step", id: "m", index: 1, count: 3 });
    expect(jobs.m).toMatchObject({ completed: 0, total: 0 });
    expect(progressText(jobs.m!)).toBe("Merging files, file 2 of 3…");
  });

  it("lists the running jobs of a document and removes finished ones", () => {
    let jobs = start();
    jobs = jobsReducer(jobs, { type: "start", id: "b", kind: "split", docId: "d2" });
    jobs = jobsReducer(jobs, { type: "start", id: "c", kind: "exportImages", docId: "d1" });
    jobs = jobsReducer(jobs, { type: "attach", id: "b", docId: "d3" });
    expect(activeJobsFor(jobs, "d3").map((job) => job.id)).toEqual(["b"]);
    jobs = jobsReducer(jobs, { type: "failed", id: "c", error: "disk full" });
    expect(activeJobsFor(jobs, "d1").map((job) => job.id)).toEqual(["a"]);
    jobs = jobsReducer(jobs, { type: "remove", id: "c" });
    expect(Object.keys(jobs)).toEqual(["a", "b"]);
  });
});

describe("job text", () => {
  it("says what finished in plain words", () => {
    expect(doneText("split", ["a", "b", "c"])).toBe("Document split into 3 files");
    expect(doneText("exportImages", ["a"])).toBe("1 image exported");
    expect(doneText("merge", ["D:\\Docs\\All.pdf"])).toBe("Files merged into All.pdf");
    expect(doneText("insertFile", [], 4)).toBe("4 pages inserted");
  });
});

describe("page ranges", () => {
  it("parses ranges, single pages and open ends", () => {
    expect(parseRanges("1-3, 5, 8-", 9)).toEqual({ ranges: [[0, 1, 2], [4], [7, 8]] });
    expect(parseRanges("-2", 9)).toEqual({ ranges: [[0, 1]] });
  });

  it("explains bad ranges", () => {
    expect(parseRanges("", 4)).toHaveProperty("error");
    expect(parseRanges("3-1", 4)).toEqual({ error: '"3-1" runs backwards.' });
    expect(parseRanges("2-9", 4)).toEqual({ error: 'The document has pages 1 to 4; "2-9" is outside them.' });
    expect(parseRanges("x", 4)).toHaveProperty("error");
  });

  it("round-trips a page list", () => {
    expect(parsePageList("5, 1-3, 2", 9)).toEqual({ pages: [0, 1, 2, 4] });
    expect(formatPageList([0, 1, 2, 4, 6, 7])).toBe("1-3, 5, 7-8");
  });

  it("checks file name patterns", () => {
    expect(patternError("Part {n}", ["{n}"])).toBeNull();
    expect(patternError("Part", ["{n}", "{start}"])).toBe("Include {n} or {start} so every file gets its own name.");
    expect(patternError("a/b {n}", ["{n}"])).toMatch(/can't contain/);
    expect(patternError("  ", ["{n}"])).toBe("Type a file name.");
  });
});
