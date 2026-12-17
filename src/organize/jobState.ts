// SPDX-License-Identifier: GPL-3.0-or-later
// State of Organize output jobs (extract, split, merge, images to PDF,
// export as images, insert from files): progress, cancel and outcome, and
// the words the progress toast shows. Pure, so it can be tested; jobs.ts
// runs the jobs and keeps this state in a store.
import { fileName } from "../lib/paths";

export type JobKind =
  | "extract"
  | "split"
  | "merge"
  | "imagesToPdf"
  | "exportImages"
  | "insertFile"
  | "insertImages";

export type JobPhase = "running" | "cancelling" | "done" | "failed" | "cancelled";

export interface JobState {
  id: string;
  kind: JobKind;
  /** Documents the job reads or changes; closing one cancels the job. */
  docIds: string[];
  completed: number;
  total: number;
  phase: JobPhase;
  /** Jobs made of several engine jobs (merge): which one runs. */
  step?: { index: number; count: number };
  paths: string[];
  error?: string;
}

export type JobAction =
  | { type: "start"; id: string; kind: JobKind; docId?: string }
  | { type: "progress"; id: string; completed: number; total: number }
  | { type: "step"; id: string; index: number; count: number }
  | { type: "attach"; id: string; docId: string }
  | { type: "cancel"; id: string }
  | { type: "done"; id: string; paths: string[] }
  | { type: "failed"; id: string; error: string }
  | { type: "cancelled"; id: string }
  | { type: "remove"; id: string };

export type Jobs = Readonly<Record<string, JobState>>;

export function isActive(job: Pick<JobState, "phase">) {
  return job.phase === "running" || job.phase === "cancelling";
}

export function jobsReducer(jobs: Jobs, action: JobAction): Jobs {
  const job = jobs[action.id];
  const put = (next: JobState) => ({ ...jobs, [action.id]: next });
  switch (action.type) {
    case "start":
      return put({
        id: action.id,
        kind: action.kind,
        docIds: action.docId ? [action.docId] : [],
        completed: 0,
        total: 0,
        phase: "running",
        paths: [],
      });
    case "remove": {
      if (!job) return jobs;
      const rest = { ...jobs };
      delete rest[action.id];
      return rest;
    }
    default:
      break;
  }
  // Late events for a finished or unknown job change nothing.
  if (!job || !isActive(job)) return jobs;
  switch (action.type) {
    case "progress":
      if (action.completed === job.completed && action.total === job.total) return jobs;
      return put({ ...job, completed: Math.max(0, action.completed), total: Math.max(0, action.total) });
    case "step":
      // A new step starts its own count.
      return put({ ...job, step: { index: action.index, count: action.count }, completed: 0, total: 0 });
    case "attach":
      return job.docIds.includes(action.docId) ? jobs : put({ ...job, docIds: [...job.docIds, action.docId] });
    case "cancel":
      return job.phase === "cancelling" ? jobs : put({ ...job, phase: "cancelling" });
    case "done":
      return put({ ...job, phase: "done", paths: action.paths });
    case "failed":
      return put({ ...job, phase: "failed", error: action.error });
    case "cancelled":
      return put({ ...job, phase: "cancelled" });
  }
}

/** Running jobs that read or change a document. */
export function activeJobsFor(jobs: Jobs, docId: string): JobState[] {
  return Object.values(jobs).filter((job) => job.docIds.includes(docId) && isActive(job));
}

const TITLES: Record<JobKind, string> = {
  extract: "Extracting pages",
  split: "Splitting the document",
  merge: "Merging files",
  imagesToPdf: "Making a PDF from images",
  exportImages: "Exporting pages as images",
  insertFile: "Inserting pages",
  insertImages: "Inserting images",
};

/** What the job counts, for "3 of 12 pages". */
const UNITS: Record<JobKind, string> = {
  extract: "pages",
  split: "pages",
  merge: "pages",
  imagesToPdf: "images",
  exportImages: "pages",
  insertFile: "pages",
  insertImages: "images",
};

/** The progress toast's text. */
export function progressText(job: JobState): string {
  if (job.phase === "cancelling") return `${TITLES[job.kind]}: cancelling…`;
  const step = job.step && job.step.count > 1 ? `, file ${job.step.index + 1} of ${job.step.count}` : "";
  if (job.total > 0) {
    const completed = Math.min(job.completed, job.total);
    return `${TITLES[job.kind]}${step}… ${completed} of ${job.total} ${UNITS[job.kind]}`;
  }
  return `${TITLES[job.kind]}${step}…`;
}

function count(n: number, one: string, many: string) {
  return n === 1 ? `1 ${one}` : `${n} ${many}`;
}

/** The toast when a job has finished. */
export function doneText(kind: JobKind, paths: readonly string[], pages?: number): string {
  const first = paths[0] ? fileName(paths[0]) : "";
  switch (kind) {
    case "extract":
      return `Pages extracted to ${first}`;
    case "split":
      return `Document split into ${count(paths.length, "file", "files")}`;
    case "merge":
      return `Files merged into ${first}`;
    case "imagesToPdf":
      return `PDF made: ${first}`;
    case "exportImages":
      return `${count(paths.length, "image", "images")} exported`;
    case "insertFile":
      return pages === undefined ? "Pages inserted" : `${count(pages, "page", "pages")} inserted`;
    case "insertImages":
      return pages === undefined ? "Images inserted" : `${count(pages, "image", "images")} inserted`;
  }
}

export function cancelledText(kind: JobKind): string {
  return `${TITLES[kind]} cancelled`;
}

/**
 * Page ranges typed as "1-3, 5, 8-" into zero-based index lists (one list
 * per comma-separated part), for Split by ranges. Page numbers count from 1;
 * an open end runs to the last page. Returns null with a reason when the
 * text is not a valid list.
 */
export function parseRanges(text: string, pageCount: number): { ranges: number[][] } | { error: string } {
  const parts = text
    .split(/[,;]/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return { error: "Type page ranges, for example 1-3, 4-10." };
  const ranges: number[][] = [];
  for (const part of parts) {
    const match = /^(\d*)\s*(?:[-–]\s*(\d*))?$/.exec(part);
    if (!match || (!match[1] && !match[2])) return { error: `"${part}" isn't a page or a range of pages.` };
    const hasDash = part.includes("-") || part.includes("–");
    const start = match[1] ? Number(match[1]) : 1;
    const end = hasDash ? (match[2] ? Number(match[2]) : pageCount) : start;
    if (start < 1 || end < 1 || start > pageCount || end > pageCount) {
      return { error: `The document has pages 1 to ${pageCount}; "${part}" is outside them.` };
    }
    if (end < start) return { error: `"${part}" runs backwards.` };
    const pages: number[] = [];
    for (let page = start; page <= end; page++) pages.push(page - 1);
    ranges.push(pages);
  }
  return { ranges };
}

/** Parses a single page selection ("1-3, 5") into sorted unique indices. */
export function parsePageList(text: string, pageCount: number): { pages: number[] } | { error: string } {
  const parsed = parseRanges(text, pageCount);
  if ("error" in parsed) return parsed;
  const pages = [...new Set(parsed.ranges.flat())].sort((a, b) => a - b);
  return { pages };
}

/** "1-3, 5" for zero-based indices, for prefilling a page box. */
export function formatPageList(indices: readonly number[]): string {
  const sorted = [...new Set(indices)].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j]! + 1) j++;
    parts.push(j === i ? `${sorted[i]! + 1}` : `${sorted[i]! + 1}-${sorted[j]! + 1}`);
    i = j + 1;
  }
  return parts.join(", ");
}

/** A file name pattern is valid when it names a file (the engine adds the extension). */
export function patternError(pattern: string, placeholders: readonly string[]): string | null {
  const trimmed = pattern.trim();
  if (!trimmed) return "Type a file name.";
  if (/[<>:"/\\|?*]/.test(trimmed.replace(/\{[a-z]+\}/g, ""))) {
    return 'A file name can\'t contain < > : " / \\ | ? *';
  }
  if (!placeholders.some((placeholder) => trimmed.includes(placeholder))) {
    return `Include ${placeholders.join(" or ")} so every file gets its own name.`;
  }
  return null;
}
