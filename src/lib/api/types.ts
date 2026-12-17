// SPDX-License-Identifier: GPL-3.0-or-later
export type DocId = string;
export type PrintJobId = string;
export interface PrintOptions {
  /** "all" (default), "current", or one-based ranges such as "1-3, 7". */
  range?: string;
  /** Zero-based. Required for "current". Enables Current Page in the dialog. */
  currentPageIndex?: number;
  scaling?: "fit" | "actualSize" | "shrink";
  autoRotate?: boolean;
  center?: boolean;
  includeAnnotations?: boolean;
  printAsImage?: boolean;
}
export type PrintOutcome =
  | { kind: "started"; jobId: PrintJobId }
  | { kind: "cancelled" };
export type PrintEvent =
  | { kind: "progress"; pagesPrinted: number; pageCount: number }
  | { kind: "done" }
  | { kind: "cancelled" }
  | { kind: "error"; error: AppError };

export const errorCodes = [
  "passwordRequired",
  "invalidPassword",
  "fileNotFound",
  "invalidPdf",
  "unsupported",
  "needsRepair",
  "restricted",
  "unsupportedCharacters",
  "unsupportedAnnotation",
  "unsupportedXfa",
  "readOnlyFile",
  "saveFailed",
  "unsavedChanges",
  "invalidEdit",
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
export interface CloseRequest {
  docIds: DocId[];
  requestId: string;
}

export interface PageInfo {
  width: number;
  height: number;
  broken: boolean;
  label?: string;
}
export interface DocumentInfo {
  dirty: boolean;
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
  needsRepair: boolean;
  permissions: { annotate: boolean; fillForms: boolean; modify: boolean };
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
  source: "native" | "ocr";
  runs: TextRun[];
}

export type OcrJobId = string;
export interface OcrLanguages {
  languages: { tag: string; name: string }[];
  defaultLanguage: string | null;
}
export interface OcrOptions {
  language?: string;
  dpi?: number;
}
export interface OcrWord {
  text: string;
  rect: Rect;
  quad: Quad;
}
export interface OcrLine {
  text: string;
  rect: Rect;
  words: OcrWord[];
}
export interface OcrPage {
  pageIndex: number;
  revision: number;
  language: string;
  textAngle: number | null;
  lines: OcrLine[];
}
export type OcrEvent =
  | { kind: "page"; page: OcrPage }
  | { kind: "error"; pageIndex: number; error: AppError }
  | { kind: "progress"; pagesProcessed: number; pageCount: number }
  | { kind: "done" }
  | { kind: "cancelled" };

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

export interface PageRevision {
  pageIndex: number;
  revision: number;
}
export interface EditResult {
  changedPages: PageRevision[];
  dirty: boolean;
  canUndo: boolean;
  canRedo: boolean;
  undoLabel?: string;
  redoLabel?: string;
  annotationId?: string;
}
export interface SaveOptions {
  /** Defaults to true. Full rewrites return unsupported in phase 2. */
  incremental: boolean;
}
export interface SaveResult extends EditResult {
  path: string;
  fileName: string;
  fileSize: number;
}

export type AnnotationSubtype =
  | "Highlight"
  | "Underline"
  | "StrikeOut"
  | "Squiggly"
  | "Text"
  | "Ink"
  | "Square"
  | "Circle"
  | "Line"
  | "FreeText"
  | "Stamp";
export type Color = [number, number, number];
export interface AnnotationPatch {
  rect?: Rect;
  color?: Color;
  opacity?: number;
  strokeWidth?: number;
  contents?: string;
  author?: string;
  fontSize?: number;
  quads?: Quad[];
  inkPaths?: Point[][];
  line?: [Point, Point];
  lineEndings?: [string, string];
  icon?: string;
  inReplyTo?: string;
  /** Input only. Use Array.from(bytes) for a Uint8Array. */
  imagePng?: number[];
}
export interface NewAnnotation extends AnnotationPatch {
  subtype: AnnotationSubtype;
  rect: Rect;
}
export interface Annotation extends AnnotationPatch {
  id: string;
  subtype: string;
  readOnly: boolean;
  rect: Rect;
  color: Color;
  opacity: number;
  contents: string;
  author: string;
  modified: string;
}

export type FieldKind =
  | "text"
  | "checkbox"
  | "radio"
  | "combo"
  | "list"
  | "button"
  | "signature"
  | "unknown";
export interface FormOption {
  value: string;
  label: string;
}
export interface FormField {
  id: string;
  name: string;
  rect: Rect;
  kind: FieldKind;
  value: string;
  options: FormOption[];
  readOnly: boolean;
  required: boolean;
  multiline: boolean;
  maxLength?: number;
  groupId?: string;
  exportValue?: string;
  checked?: boolean;
}
