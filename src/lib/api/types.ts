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
  "signedDocument",
  "documentChanged",
  "qpdfUnavailable",
  "qpdfFailed",
  "qpdfWarning",
  "qpdfTimeout",
  "sourceInvalid",
  "pathExists",
  "tooLarge",
  "io",
  "docNotFound",
  "pageOutOfRange",
  "brokenPage",
  "cancelled",
  "engineUnavailable",
  "internal",
  "aiConsentRequired",
  "aiAuth",
  "aiBilling",
  "aiPermission",
  "aiNotFound",
  "aiTooLarge",
  "aiRateLimited",
  "aiSpendLimit",
  "aiOverloaded",
  "aiServer",
  "aiInvalidRequest",
  "aiNetwork",
  "aiNotConfigured",
] as const;
export type ErrorCode = (typeof errorCodes)[number];
export interface AppError {
  reason?: "tls" | "timeout" | "connect" | "stream";
  requestId?: string;
  code: ErrorCode;
  message: string;
}
export interface CloseRequest {
  docIds: DocId[];
  requestId: string;
}

export interface PageInfo {
  id: string;
  width: number;
  height: number;
  broken: boolean;
  label?: string;
}
export interface DocumentInfo {
  signed?: boolean;
  removedContentRecoverable?: boolean;
  dirty: boolean;
  docId: DocId;
  path: string;
  fileName: string;
  fileSize: number;
  pdfVersion?: string;
  pageCount: number;
  pages: (Omit<PageInfo, "id"> & { id?: string })[];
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
  permissions: { annotate: boolean; fillForms: boolean; modify: boolean; assemble?: boolean; copy?: boolean; extract?: boolean };
  hasForm: boolean;
  hasOutline: boolean;
}
/** The engine always assigns stable IDs, including on initial open. */
export interface OpenedDocument extends DocumentInfo {
  signed: boolean;
  removedContentRecoverable: boolean;
  permissions: Required<DocumentInfo["permissions"]>;
  pages: PageInfo[];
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
  /** Positions along the baseline, one per non-space scalar. Absent for word-only OCR. */
  glyphCenters?: number[];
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

export interface SearchableOptions {
  language?: string;
  skipPagesWithText?: boolean;
}
export type OcrSkipReason =
  | "nativeText"
  | "noImage"
  | "noLayer"
  | "modifiedLayer"
  | "implausible"
  | "stale"
  | "failed";

export interface OcrPageResult {
  pageIndex: number;
  cached: boolean;
  skipReason: OcrSkipReason | null;
  error: AppError | null;
}

export interface RemovalResult extends EditResult {
  results: OcrPageResult[];
}

interface SearchableReport {
  results: OcrPageResult[];
  chunks: number[][];
}

export type SearchableEvent =
  | {
      kind: "progress";
      pageIndex: number;
      pagesProcessed: number;
      pageCount: number;
      cached: boolean;
      skipped: boolean;
      skipReason: OcrSkipReason | null;
    }
  | { kind: "chunk"; edit: EditResult }
  | ({ kind: "done"; edit: EditResult } & SearchableReport)
  | ({ kind: "error"; error: AppError } & SearchableReport)
  | ({ kind: "cancelled" } & SearchableReport);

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
/** A point on the page or a DOM caret (UTF-16 offset in a text run). */
export type SelectionEndpoint = Point | { run: number; offset: number };

export interface Selection {
  text: string;
  quads: Quad[];
}

export interface PageRevision {
  pageIndex: number;
  revision: number;
}
export interface EditResult {
  removedDestinations: number;
  strippedJavaScript: number;
  removedContentRecoverable: boolean;
  pages?: PageInfo[];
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
  role?: "signature" | "initials";
  subtype: AnnotationSubtype;
  rect: Rect;
}
export interface Annotation extends Omit<AnnotationPatch, "color"> {
  editable: { move: boolean; restyle: boolean; contents: boolean };
  lockedReason?: string;
  id: string;
  subtype: string;
  readOnly: boolean;
  rect: Rect;
  color: Color | null;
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
  tabOrder: number;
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
export type PageSize = "neighbor" | "a4" | "letter";
export type StampPosition =
  | "topLeft"
  | "topCenter"
  | "topRight"
  | "center"
  | "bottomLeft"
  | "bottomCenter"
  | "bottomRight";
export type OrganizeEdit = { allowInvalidatingSignatures?: boolean } & (
  | { kind: "rotate"; pages: number[]; degrees: 90 | 180 | 270 }
  | { kind: "delete" | "duplicate"; pages: number[] }
  | { kind: "move"; pages: number[]; target: number }
  | { kind: "insertBlank"; target: number; size: PageSize }
  | {
      kind: "stamp";
      pages?: number[];
      text: string;
      position: StampPosition;
      fontSize: number;
      color: Color;
      opacity: number;
      rotation?: number;
      start?: number;
    }
  | { kind: "removeStamps"; pages?: number[] }
);
export type SplitMode =
  | { mode: "ranges"; ranges: number[][] }
  | { mode: "every"; count: number }
  | { mode: "bookmarks" };
export interface PdfPermissions {
  print: "none" | "low" | "full";
  copy: boolean;
  assemble: boolean;
  annotate: boolean;
  fillForms: boolean;
  modify: boolean;
}

export type RewriteOptions = { allowInvalidatingSignatures?: boolean } & (
  | { action: "repair" }
  | ({ path?: string; linearize?: boolean } & (
      | { action: "clean" }
      | { action: "compress"; preset: "lossless" | "balanced" | "strong" }
      | { action: "encrypt"; currentOwnerPassword?: string; userPassword: string;
          ownerPassword: string; permissions: PdfPermissions }
      | { action: "decrypt"; currentOwnerPassword?: string }
    ))
);
export interface RewriteResult {
  bytesBefore: number;
  bytesAfter: number;
  compression?: {
    skippedImages: number;
    skippedByReason: Partial<
      Record<
        | "analysisFailed"
        | "unmeasuredContext"
        | "matteOrInvalidMask"
        | "unsupportedOrNoSavings",
        number
      >
    >;
    losslessFallbackPages: number[];
  };
  keptOriginal: boolean;
  usageRightsRemoved: boolean;
  document?: OpenedDocument;
}
export type OrganizeJob =
  | { kind: "rewrite"; docId: DocId; options: RewriteOptions }
  | {
      kind: "insertFile";
      docId: DocId;
      path: string;
      password?: string;
      pages?: number[];
      target: number;
      allowInvalidatingSignatures?: boolean;
    }
  | { kind: "extract"; docId: DocId; pages: number[]; path: string; keepEncryption?: boolean }
  | {
      kind: "split";
      docId: DocId;
      split: SplitMode;
      keepEncryption?: boolean;
      directory: string;
      pattern: string;
    }
  | {
      kind: "imagesToPdf";
      paths: string[];
      path: string;
      size: "fit" | "a4" | "letter";
      margin: number;
      orientation: "auto" | "portrait" | "landscape";
    }
  | {
      kind: "exportImages";
      docId: DocId;
      pages?: number[];
      directory: string;
      pattern: string;
      format: "png" | "jpeg";
      dpi: number;
    };
export interface JobProgress {
  completed: number;
  total: number;
}
export interface RepairReport {
  changedPages: number[];
  droppedAnnotations: number;
  outlineChanged: boolean;
}
export interface JobResult {
  repairReport?: RepairReport;
  rewrite?: RewriteResult;
  paths: string[];
  edit?: EditResult;
}

// AI assistant (phase 5)
export interface AiProvider {
  id: string;
  protocol: "anthropic" | "openAi";
  baseUrl: string;
  model: string;
  images: boolean;
  chatOnly: boolean;
  /** Compatible providers default to 8000. Anthropic uses the global setting. */
  inlineTokens?: number | null;
  /** Only aiRequestConsent grants this. Set null to revoke. */
  consentFor: string | null;
}
export interface AiSettings {
  providers: AiProvider[];
  providerId: string;
  inlineTokens: number;
  effort: "low" | "medium" | "high";
  refusalFallback: boolean;
}
export interface AiModel {
  id: string;
  displayName: string | null;
  maxInputTokens: number | null;
  maxTokens: number | null;
  capabilities: unknown;
}
export interface AiUsage {
  model: string;
  messageId: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
}
export interface AiContext {
  pageIndex?: number;
  selection?: { pageIndex: number; text: string };
}
export interface AiAnchor {
  quote: string;
  occurrence: number;
  context: string;
  quads: Quad[];
}
export type AiTarget =
  | { kind: "highlight"; page: number; anchor: AiAnchor; color: [number, number, number]; note: string | null }
  | { kind: "comment"; page: number; anchor: AiAnchor | null; rect: Rect; text: string }
  | { kind: "form"; page: number; field: FormField; newValue: string };
export type AiEvent =
  | { kind: "textDelta" | "reasoningDelta"; text: string }
  | { kind: "toolCall"; callId: string; name: string; input: Record<string, unknown>; status: "running" | "awaitingApproval"; description: string; target: AiTarget | null }
  | { kind: "toolResult"; callId: string; ok: boolean; summary: string }
  | { kind: "edit"; result: EditResult }
  | { kind: "fallback"; from: string; to: string }
  | { kind: "usage"; usage: AiUsage }
  | { kind: "refused"; category: string | null }
  | { kind: "done"; stopReason: string }
  | ({ kind: "error" } & AppError);

export interface RecoveryFile {
  path: string;
  originalPath?: string;
  fileName: string;
  modified: string;
  size: number;
}
