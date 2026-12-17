// SPDX-License-Identifier: GPL-3.0-or-later
export type DocId = string;
export const errorCodes = [
  "passwordRequired",
  "invalidPassword",
  "fileNotFound",
  "invalidPdf",
  "unsupported",
  "io",
  "docNotFound",
  "pageOutOfRange",
  "brokenPage",
  "cancelled",
  "engineUnavailable",
  "internal",
] as const;
export type ErrorCode = (typeof errorCodes)[number];
export interface AppError {
  code: ErrorCode;
  message: string;
}
export interface PageInfo {
  width: number;
  height: number;
  broken: boolean;
  label?: string;
}
export interface DocumentInfo {
  docId: DocId;
  path: string;
  fileName: string;
  fileSize: number;
  pdfVersion?: string;
  pageCount: number;
  pages: PageInfo[];
  metadata: {
    title?: string;
    author?: string;
    subject?: string;
    keywords?: string;
    creator?: string;
    producer?: string;
    creationDate?: string;
    modDate?: string;
  };
  isEncrypted: boolean;
  hasForm: boolean;
  hasOutline: boolean;
}
export interface Tile {
  x: number;
  y: number;
  width: number;
  height: number;
}
/** Text and link requests can share this view's generation to skip stale work. */
export interface RenderRequest {
  docId: DocId;
  pageIndex: number;
  scale: number;
  generation: number;
  view?: "main" | "thumbs";
  tile?: Tile;
  hideAnnotations?: boolean;
  revision?: number;
}

export interface Destination {
  pageIndex: number;
  x?: number;
  y?: number;
  zoom?: number;
}
export interface OutlineItem {
  title: string;
  dest?: Destination;
  uri?: string;
  children: OutlineItem[];
}
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface PageLink {
  rect: Rect;
  dest?: Destination;
  uri?: string;
}

/** Stretch text.trimEnd() to width. Preserve a trailing space for copying. */
export interface TextRun extends Rect {
  text: string;
  /** Distance in points from the local box top to the baseline. */
  baseline: number;
  fontSize: number;
  angle: number;
  eol: boolean;
}
export interface PageText {
  runs: TextRun[];
}

export type SearchId = string;
export interface SearchOptions {
  matchCase: boolean;
  wholeWord: boolean;
}
export interface SearchHit {
  rects: Rect[];
  snippet: string;
}
export type SearchEvent =
  | { kind: "hits"; pageIndex: number; hits: SearchHit[] }
  | { kind: "progress"; pagesSearched: number; pageCount: number }
  | { kind: "done"; totalHits: number; truncated: boolean }
  | { kind: "cancelled" };

export interface Point {
  x: number;
  y: number;
}
/** Top left, top right, bottom left, bottom right in text-local axes. */
export type Quad = [Point, Point, Point, Point];
export interface Selection {
  text: string;
  quads: Quad[];
}
