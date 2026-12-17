# Architecture

This document records the decisions that every part of Recto follows. Change it in the same commit as any code that departs from it.

## Goals that drive the design

- **Light:** installer well under 30 MB, idle memory comparable to one browser tab, cold start under a second on a normal laptop.
- **Fast on big files:** a 2,000-page document scrolls smoothly; nothing scales with page count except a list of page sizes.
- **Faithful:** render what Chrome renders. Saved files open correctly in every other reader.
- **Local-first:** no network unless the user configures an AI provider.

## Process layout

```
┌──────────────── WebView2 (UI) ────────────────┐        ┌──────────── Rust core ────────────┐
│ React app                                     │  IPC   │ Tauri commands (thin)             │
│  viewer, sidebar, tools, stores               │◀──────▶│   │                               │
│  src/lib/api/  ← only IPC boundary            │        │   ▼  request + oneshot reply      │
│                                               │ recto: │ Engine thread (owns PDFium)       │
│  <canvas> page tiles ◀────────────────────────┼────────┤  documents, render, text, edits   │
└───────────────────────────────────────────────┘ scheme └───────────────────────────────────┘
```

### The engine thread

PDFium is not thread-safe, and `pdfium-render`'s `PdfDocument<'a>` borrows the `Pdfium` instance. So:

- One dedicated OS thread owns the `Pdfium` instance (leaked to `'static`) and every open `PdfDocument`, keyed by `DocId`.
- Everything else talks to it with messages: a request enum plus a `oneshot` reply channel. Tauri commands are `async` and await the reply.
- The engine serves commands in FIFO order before renders. Open, close, outline, text, links, search start/cancel and future edits share this queue. Main renders run newest first, followed by a FIFO queue of thumbnail renders and one-page search slices.
- Render requests carry a generation number per document view. When the UI scrolls past, stale renders are dropped instead of drawn. The engine should treat the render queue as "latest wins" (LIFO within interactive), since the newest request is the one on screen.
- PDFium is loaded dynamically from the app's bundled resources (`pdfium.dll` on Windows), falling back only in debug builds to the pinned DLL under `src-tauri/vendor/pdfium/bin`. Never search the system DLL path.

Keep the `thread_safe` feature enabled. In `pdfium-render` 0.9.7, `Pdfium::new` only calls `FPDF_InitLibrary` under this feature. It also makes document types Send/Sync, so the one-thread rule is enforced by convention. Tests share one engine per process because the binding is stored in a global OnceCell.

On Windows the engine allows shared reads only. Another program cannot overwrite a PDF until Recto closes it, matching Acrobat. This protects PDFium's on-demand reads. Opening reads rotation-applied sizes and labels directly from the document without loading page content. A size failure reserves 612 × 792 points with `broken: true`. Requests for that page fail with `brokenPage`. Intrinsic rotation stays in the engine. Crop bounds and rotation are cached per document page on first use, including for coordinate destinations in links and outlines. Page edits must invalidate affected entries.

Link and outline URI actions are limited to `http`, `https` and `mailto`. The UI must still confirm external navigation.

Rust request panics are caught on the worker. The request fails with internal after dirty-document recovery and closure. A failed recovery returns saveFailed and retains the document for retry. A disconnected engine reports `engineUnavailable` and requires a restart. Native faults cannot be recovered by Rust unwinding. On main webview load, the app queues closure of all documents and cancellation of all searches before the new UI submits work.

If one engine thread is ever too slow, the planned extension is N engine threads, each with its own `Pdfium` binding and its own copy of the document opened read-only for rendering. Not before measurements say so.

### Rendering transport

The main webview permits navigation only within its own origin. Rust derives it from Tauri's development URL or the webview's platform-specific `tauri` protocol URL. The render handler requires exactly one matching `Origin` header from the main webview before submitting work. Foreign or missing origins receive HTTP 403 without CORS permission.

Page pixels do not go through JSON IPC. A custom URI scheme handler (`recto://`, which WebView2 sees as `http://recto.localhost/`) answers render requests asynchronously:

```
recto://localhost/render/{docId}/{pageIndex}?scale={s}&gen={g}[&view=main|thumbs][&x=&y=&w=&h=]
```

- `view` (default `main`) names an independent generation counter per document. The main page view and the thumbnail strip each advance their own generation, so scrolling the page view never cancels thumbnails and vice versa. Thumbnail renders are background work regardless of scale.

- `scale` is device pixels per PDF point (so DPR is already included by the UI).
- The optional `x,y,w,h` is a tile in device pixels of the page at that scale. The UI renders whole pages at normal zoom and switches to tiles above a size cap, so 400% zoom stays sharp without allocating a 100 MB bitmap.
- Whole-page dimensions are rounded to the nearest device pixel. A tile must be entirely inside the result. The engine limits destination bitmaps to 16,777,216 pixels and virtual dimensions to 1,000,000 pixels per axis. It uses a translated page origin and a tile-sized bitmap to preserve form data.
- Success is a lossless RGBA PNG (`image/png`, `png` crate, `Compression::Fastest`), encoded on a blocking task after PDFium returns owned pixels. The UI passes a Blob to `createImageBitmap`, draws it and closes it. Errors are JSON `AppError` objects, including 409 for superseded renders. Responses use `Cache-Control: no-store`.
- Only `view` determines render priority, at every scale. Within a view, share a generation across visible pages, tiles, text and links. Text and links can omit `generation` for untracked reads. If supplied it advances the same counter as rendering, with `view` defaulting to `main`. Stale requests fail with `cancelled` before work or after it finishes. An absent or closed document gives `docNotFound`.
- Aborting a fetch only stops delivery to the UI. The Tauri task keeps the reply receiver alive. Advance generations on viewport changes and across remounts, and ignore late decodes. Closing the document discards its counters.

#### WebView2 transport measurement, 2026-12-17

Windows 11 x64, Core i9-12900K, WebView2 159, release build with PDFium 8179. Page 0 of `fixtures/text.pdf` is US Letter with a heading and 48 text lines. Run `pwsh -File scripts/benchmark.ps1` to repeat. It enables the benchmark-only raw path, alternates order, discards three warmups per case and records 20 sequential samples per case in `src-tauri/target/transport.json`. Normal builds omit the harness and raw path.

| Scale and size | Format | Bytes | Engine ms | Encode ms | Fetch + decode + draw ms | Total ms |
|---|---|---:|---:|---:|---:|---:|
| 2.0, 1224 × 1584 | RGBA | 7,755,264 | 7.01 | 0 | 54.25 | 61.30 |
| 2.0, 1224 × 1584 | PNG | 1,402,768 | 7.00 | 4.20 | 20.83 | 32.05 |
| 3.0, 1836 × 2376 | RGBA | 17,449,344 | 14.47 | 0 | 122.08 | 136.30 |
| 3.0, 1836 × 2376 | PNG | 2,401,315 | 14.62 | 8.14 | 39.18 | 62.10 |

Each column is a median. Rust measures page load, rasterization and RGBA copy together, then PNG compression separately. WebView2 measures from before fetch through `drawImage` and a one-pixel readback to flush the canvas. Both paths check dimensions and the red rule on the page. The client column subtracts the two Rust intervals per sample, so it includes scheduling, IPC, decode and draw. Raw uses `arrayBuffer` → `ImageData` → `createImageBitmap`. PNG more than repaid its encoding cost at both scales. Recheck with scans and smaller tiles before generalizing.

### Coordinates

All geometry that crosses IPC is in **PDF points with a top-left origin, in the page's displayed orientation** (rotation already applied). The Rust side converts from PDF user space (bottom-left origin, unrotated). The UI multiplies by zoom and DPR and never thinks about PDF user space.

### Text layer

For each visible page the UI asks for its text runs (text, bounding box, font size, angle), drawn as transparent, absolutely positioned spans over the page canvas, scaled to match the glyph run width. This gives native selection, Ctrl+C, find highlighting, and screen-reader text. Character-level boxes are fetched on demand when a tool needs exact quads (highlight annotations, redaction).

The engine follows PDFium extraction order. Run width spans the tight glyph bounds of `text.trimEnd()` along the baseline. Stretch that substring to `width`. Preserve any single trailing space as a word separator for selection and copy, outside that measurement. Whitespace collapses to single spaces and is dropped at both line edges. The perpendicular box uses font ascent/descent from PDFium's loose bounds. `baseline` is the distance in points from the local top to the glyph origin.

A new run starts at a size change or large gap. A change of direction, baseline shift over half a font size, backward jump over one font size, or CR/LF ends the line. PDFium's U+0002 becomes a visible hyphen and ends the line. The last run on each line has `eol`, including at end of page. For a rotated span, `x,y` is its local top-left **after** rotation, and `width,height` are measured **along** its axes. Use CSS `transform-origin: 0 0` and rotate clockwise by `angle`. Link and search rectangles are axis-aligned in display space.

This is a selection overlay. Embedded Unicode maps and PDFium determine ligatures, line breaks and reading order. Complex bidi and vertical writing may need further shaping, and oblique glyph boxes are conservative.

## IPC contract (phase 1)

Commands are `async`, return `Result<T, AppError>`, and are wrapped one-to-one in `src/lib/api/`. Field names below are as the UI sees them (camelCase). The API wrappers normalize rejected commands, dialogs, network requests, JSON parsing and bitmap decoding into `AppError`. Recognized codes survive unchanged, aborts use `cancelled` and other failures use `internal`.

```ts
type DocId = string;

interface AppError { code: ErrorCode; message: string }
type ErrorCode =
  | "passwordRequired" | "invalidPassword" | "fileNotFound" | "invalidPdf"
  | "unsupported" | "io" | "docNotFound" | "pageOutOfRange" | "brokenPage" | "cancelled" | "engineUnavailable" | "internal";

interface PageInfo { width: number; height: number; broken: boolean; label?: string }

interface DocumentInfo {
  docId: DocId;
  path: string;
  fileName: string;
  fileSize: number;
  pdfVersion?: string;
  pageCount: number;
  pages: PageInfo[];               // sizes in points, rotation applied
  metadata: { title?: string; author?: string; subject?: string; keywords?: string;
              creator?: string; producer?: string; creationDate?: string; modDate?: string };
  isEncrypted: boolean;
  hasForm: boolean;
  hasOutline: boolean;
}

openDocument(path: string, password?: string): Promise<DocumentInfo>
closeDocument(docId: DocId): Promise<void>
getOutline(docId: DocId): Promise<OutlineItem[]>
  interface OutlineItem { title: string; dest?: Destination; uri?: string; children: OutlineItem[] }
  interface Destination { pageIndex: number; x?: number; y?: number; zoom?: number }
getPageText(docId: DocId, pageIndex: number, view?: "main" | "thumbs", generation?: number): Promise<{ runs: TextRun[] }>
  interface TextRun { text: string; x: number; y: number; width: number; height: number;
                      baseline: number; fontSize: number; angle: number; eol: boolean }
  // Runs are in reading order. `angle` is degrees clockwise relative to the displayed page.
  // `eol` marks the last run of a line, so the UI can insert a line break and copied text keeps its lines.
  // Spaces between runs on the same line are kept inside `text`.
getPageLinks(docId: DocId, pageIndex: number, view?: "main" | "thumbs", generation?: number): Promise<PageLink[]>
  interface PageLink { rect: Rect; dest?: Destination; uri?: string }
  interface Rect { x: number; y: number; width: number; height: number }
searchDocument(docId: DocId, query: string, opts: { matchCase: boolean; wholeWord: boolean },
               onEvent: Channel<SearchEvent>): Promise<SearchId>
  type SearchEvent =
    | { kind: "hits"; pageIndex: number; hits: { rects: Rect[]; snippet: string }[] }
    | { kind: "progress"; pagesSearched: number; pageCount: number }
    | { kind: "done"; totalHits: number; truncated: boolean }
    | { kind: "cancelled" }
cancelSearch(searchId: SearchId): Promise<void>

// Launching with files (file association, "Open with", command line) and single instance:
takeLaunchPaths(): Promise<string[]>   // existing file paths given at startup; returns them once, then []
event "open-paths": { paths: string[] } // a second launch forwarded its file paths to this window
```

Streaming results use `tauri::ipc::Channel`. Later phases extend this contract here first, then in code.

Search IDs are opaque strings. The engine processes starts, cancellations and closes in arrival order before running any more background slices. Each slice opens one page, uses PDFium's native find and segment rectangles, then releases the page before requeueing. Snippets use up to 90 UTF-16 units near each match, indexed into one copy of the page text. Results are capped at 1,000 hits per page and 10,000 per search. `done.totalHits` counts delivered hits. `done.truncated` is true if a page omitted hits or the total limit stopped the search before the last page. Unreadable pages count toward progress with no hits. Only completed searches send `done`. Replacement on the same document, cancellation and close send a terminal `cancelled` event and drop the pending slice and channel. The UI helper `startSearch(docId, query, opts, onEvent, onError)` returns a synchronous cleanup function that also suppresses in-flight events.

Ownership while phase 1 is built in parallel: the engine work owns `src-tauri/src/engine/`, `src-tauri/src/commands/`, and `src/lib/api/index.ts` + `types.ts` (wrappers for every command above). The UI work owns the rest of `src/`, and adds new API helpers only as new files under `src/lib/api/` (for example the launch-paths listener).

Register the main window's `open-paths` listener **before** calling `takeLaunchPaths`. Until that first call, Rust queues early second launches alongside startup arguments to avoid losing files while the WebView loads. The queue re-arms when a main page load starts. Relative paths resolve against each launching process's working directory. Every existing file is forwarded, including extensionless and leading-dash names. `openDocument` reports invalid PDFs.

## Editing and saving (phases 2 to 4)

- The engine's in-memory document is the source of truth. Each edit is a command that mutates it, bumps a per-page revision (the UI adds it to render URLs to bust caches), and returns what changed.
- Undo/redo: each edit command records its inverse (add annotation ↔ delete annotation, rotate +90 ↔ rotate −90, move page ↔ move back). The undo stack lives in Rust, per document.
- Save writes to a temporary file in the same folder, then atomically replaces the original. Phase 2 only appends incremental updates. Full rewrites await qpdf in phase 3.
- Annotations are standard PDF annotation objects (Highlight, Underline, StrikeOut, Text, Ink, Square, Circle, Line, FreeText, Stamp), so other readers show them.
- Encryption, repair and structural optimization use qpdf, added in phase 3.

## IPC contract (phase 2)

All commands below run on the same FIFO as open and close. Signatures omit
the outer Promise. Coordinates include crop and page rotation as in phase 1.
IDs are opaque strings scoped to a document. Page revisions start at zero.

```ts
interface Point { x: number; y: number }
type Quad = [Point, Point, Point, Point] // text-local TL, TR, BL, BR (Z order)
interface Selection { text: string; quads: Quad[] }
getSelection(docId, pageIndex, from: Point, to: Point): Selection

interface EditResult {
  changedPages: { pageIndex: number; revision: number }[]
  dirty: boolean; canUndo: boolean; canRedo: boolean
  undoLabel?: string; redoLabel?: string; annotationId?: string
}
getEditState(docId): EditResult
undo(docId): EditResult
redo(docId): EditResult
closeDocument(docId, force?: boolean): void
event "close-requested": { docIds: DocId[], requestId: string }
onCloseRequested(handler): Promise<UnlistenFn>
confirmWindowClose(requestId: string): Promise<void>
listRecoveryFiles(): Promise<string[]>
saveDocument(docId): SaveResult
saveDocumentAs(docId, path: string, options?: { incremental: boolean }): SaveResult
interface SaveResult extends EditResult { path: string; fileName: string; fileSize: number }

type AnnotationSubtype = "Highlight" | "Underline" | "StrikeOut" | "Squiggly" |
  "Text" | "Ink" | "Square" | "Circle" | "Line" | "FreeText" | "Stamp"
type Color = [number, number, number] // RGB bytes
interface AnnotationPatch {
  rect?: Rect; color?: Color; opacity?: number; strokeWidth?: number
  contents?: string; author?: string; fontSize?: number
  quads?: Quad[]; inkPaths?: Point[][]; line?: [Point, Point]
  lineEndings?: [string, string]; icon?: string; inReplyTo?: string
  imagePng?: number[] // input only, transparent PNG bytes
}
interface NewAnnotation extends AnnotationPatch { subtype: AnnotationSubtype; rect: Rect }
interface Annotation extends AnnotationPatch {
  id: string; subtype: string; readOnly: boolean; rect: Rect; color: Color
  opacity: number; contents: string; author: string; modified: string
}
listAnnotations(docId, pageIndex): Annotation[]
createAnnotation(docId, pageIndex, annotation: NewAnnotation): EditResult
updateAnnotation(docId, pageIndex, id: string, patch: AnnotationPatch): EditResult
deleteAnnotation(docId, pageIndex, id: string): EditResult
flattenAnnotation(docId, pageIndex, id: string): EditResult

interface FormField {
  id: string; name: string; rect: Rect
  kind: "text" | "checkbox" | "radio" | "combo" | "list" | "button" | "signature" | "unknown"
  value: string; options: { value: string; label: string }[]
  readOnly: boolean; required: boolean; multiline: boolean; maxLength?: number
  groupId?: string; exportValue?: string; checked?: boolean
}
listFormFields(docId, pageIndex): FormField[]
setFormValue(docId, pageIndex, id: string, value: string): EditResult
resetForm(docId): EditResult
flattenForm(docId, pageIndex?: number): EditResult
```

- Selection is inclusive, in extraction order in either drag direction. Empty pages return empty text and quads.
- New markup accepts selection quads. Ink needs paths, a Line accepts endpoints and None/OpenArrow/ClosedArrow endings, a Stamp needs an image. Opacity is 0–1. A rect-only patch transforms existing points with the rect. Imported annotations retain their appearance. Unsupported style or rich-content changes return unsupportedAnnotation. Deleting or flattening the parent removes its popups and reply tree. Create returns the new annotationId. Use flattenAnnotation on a signature Stamp to paint it permanently into page content. This does not sign with a certificate.
- Set button states by exportValue or "Off", choices by option value. A group update, reset or flatten is one undo step even across pages. Flatten only the requested widgets, keeping other annotations interactive.
- DocumentInfo gains dirty, needsRepair and permissions { annotate, fillForms, modify } for the effective password and PDFium-reported DocMDP certification permissions. Repaired tables and files with bytes before the PDF header are view-only (needsRepair). Disallowed edits return restricted. Flatten also requires modify. Query getEditState for current status and revisions. For edits, invalidate changedPages only. RenderRequest accepts revision (cache key) and hideAnnotations (default false, widgets stay visible). Ignore late bitmaps for obsolete revisions. Close refuses dirty documents unless forced.
- Save appends an incremental revision. Save As also appends incrementally and switches the open path. Explicit incremental=false returns unsupported. Clean in-place Save writes nothing. Both retain docId. The save point determines dirty, including after undo and redo. Preserving signed bytes does not imply that a certification policy permits the change.
- Additional AppError codes are needsRepair, restricted, unsupportedCharacters, readOnlyFile, unsupportedAnnotation, unsupportedXfa, saveFailed, unsavedChanges and invalidEdit. Unknown or locked annotations are listed read-only.

### Object editing

PDFium remains the sole renderer and text engine. Its public API lacks general
PDF dictionary setters (including line endpoints and endings) and cannot attach
arbitrary resources to an appearance string. On first editing access the engine
uses the MIT-licensed lopdf object reader/writer without default features to
address indirect objects, write self-contained normal appearances and serialize
incremental revisions. This keeps the reader open path lazy. Record inverse
object changes per action and open the proposed revision with PDFium before
publishing it. No PDFium handles leave the engine thread. No PDF objects or file handles cross IPC.

- Both listing commands use PDFium, including on view-only files. IDs are opaque and stable for the open document. The first edit loads the source bytes and object table, freezing ordinal IDs before insertions or removals. PDFium exposes choice labels and sometimes omits an unchecked export state. Accept the returned label or On token and resolve it to the stored value at edit time. An edit preview serves reads from the locked file plus an in-memory incremental suffix. Only changed objects are serialized for the preview. Geometry stays valid because these edits preserve page boxes and rotation.
- Each document keeps at most 100 undo and redo actions combined, capped at 32 MiB of estimated object storage. Private appearance streams are reused and Flate-compressed when beneficial. Unreachable new objects are omitted. History entries swap previous indirect objects with replacements, preserving foreign dictionary entries and appearance references. Undo and redo each advance page revisions. Branching after undo gets a fresh state ID, so returning to the same stack depth cannot incorrectly mark a document clean.
- Save writes and syncs a temporary file in the destination directory, checks the page tree and opens the candidate with PDFium. Windows uses a hidden .recto-save- temporary file, removes stale files older than a day, and uses ReplaceFileW for existing destinations or a non-overwriting move for new ones. Keep the preview on a delete-sharing source reader while releasing the locks. Retry transient sharing failures briefly. After replacement, reacquire the read lock and verify the length and SHA-256 before marking clean. A failed verification keeps the dirty preview for Save As. A failed replacement leaves the original path and save point unchanged. Incremental saves preserve history. Stream the locked prefix and reuse the exact preview suffix. Re-read the candidate with lopdf and PDFium before replacement. Reject xref recovery by either parser. On first edit a private throwaway revision assigns distinct page sizes to prove PDFium and lopdf agree on every page object, including untyped leaves.
- Annotations have a normal Form XObject with local resources. Keep strokes and arrowheads inside the supplied rect. Text notes explicitly use NoRotate and NoZoom with a top-left anchor. PNG stamps use an RGB image and an optional grayscale soft mask. Inputs are limited to 8 MiB and 4,194,304 pixels.
- FreeText and text/choice widget appearances use Helvetica with WinAnsi encoding. Unsupported glyphs return unsupportedCharacters with the offending code points. Form appearances use Helvetica advances, inherited DA and Q, rotation, auto size, wrapping and comb spacing. Refresh all affected widgets before clearing NeedAppearances. Flatten refuses clipped or unrepresentable values and skips signature fields. Comment strings can carry Unicode. Radio and checkbox widgets select existing named appearances or receive a fallback. Multi-select lists, pushbuttons and certificate fields are read-only. Form JavaScript is not run. Flattening paints normal appearances into page resources and removes the affected fields from the form hierarchy. Missing appearances that cannot be regenerated fail the operation.
- Use closeDocument for tabs. Main-window close is intercepted on the engine queue. Clean windows close directly. For dirty documents the shell receives close-requested, can cancel by ignoring it, save and close, or explicitly discard via confirmWindowClose. A requestId is valid only for that prompt and the dirty revisions shown. Stale requests return unsavedChanges. Browser accelerators are disabled on release WebView2 windows.
- On main-webview reload or a caught document panic, sync and verify the last published incremental revision under the app data recovery directory before discarding any dirty document. Failed copies stay in memory for retry via listRecoveryFiles. Open any returned absolute path with openDocument and restore with Save As. Encrypted copies require the original password. Recovery does not cover native crashes or power loss.

## IPC contract (phase 3: organize)

PageInfo gains `id: string`, stable within the open document through edits,
history and saves. EditResult gains `pages?: PageInfo[]` with the complete new
list for structural edits (including rotate and undo/redo). Refresh outline,
links, searches and index-based caches on receipt. Indices are zero-based.
Selections are nonempty sets processed in document order. Omit optional
selections for all pages. Move target is the insertion index **after** removal.
Duplicate inserts a block after the last selected page.

```ts
type PageSize = "neighbor" | "a4" | "letter"
type StampPosition = "topLeft" | "topCenter" | "topRight" | "center" |
  "bottomLeft" | "bottomCenter" | "bottomRight"
type OrganizeEdit = { allowInvalidatingSignatures?: boolean } & (
  | { kind: "rotate"; pages: number[]; degrees: 90 | 180 | 270 }
  | { kind: "delete" | "duplicate"; pages: number[] }
  | { kind: "move"; pages: number[]; target: number }
  | { kind: "insertBlank"; target: number; size: PageSize }
  | { kind: "stamp"; pages?: number[]; text: string; position: StampPosition;
      fontSize: number; color: Color; opacity: number; rotation?: number; start?: number }
  | { kind: "removeStamps"; pages?: number[] }
)
organize(docId: DocId, edit: OrganizeEdit): Promise<EditResult>
type SplitMode = { mode: "ranges"; ranges: number[][] } |
  { mode: "every"; count: number } | { mode: "bookmarks" }
type OrganizeJob =
  | { kind: "insertFile"; docId: DocId; path: string; password?: string;
      pages?: number[]; target: number; allowInvalidatingSignatures?: boolean }
  | { kind: "extract"; docId: DocId; pages: number[]; path: string }
  | { kind: "split"; docId: DocId; split: SplitMode; directory: string; pattern: string }
  | { kind: "imagesToPdf"; paths: string[]; path: string; size: "fit" | "a4" | "letter";
      margin: number; orientation: "auto" | "portrait" | "landscape" }
  | { kind: "exportImages"; docId: DocId; pages?: number[]; directory: string;
      pattern: string; format: "png" | "jpeg"; dpi: number }
interface JobProgress { completed: number; total: number }
interface JobResult { paths: string[]; edit?: EditResult }
runOrganizeJob(job: OrganizeJob, onProgress?: (progress: JobProgress) => void,
               signal?: AbortSignal): Promise<JobResult>
```

The wrapper generates a jobId, passes a Channel as onProgress and uses
cancelOrganizeJob(jobId) on abort. Cancellation rejects with cancelled.
Only insertFile returns edit. New files require unused paths. A pattern is a
filename stem with {n} (one-based part or original page), {start} and {end}
(one-based first and last page). Extensions are automatic. Bookmarks split at
distinct top-level internal destinations, including a leading part if needed.
Outputs and imports require copy permission. New PDFs are unencrypted.

Each edit is one history step. Signed destinations reject edits with
`signedDocument` unless allowInvalidatingSignatures is true. Owner and DocMDP
restrictions still apply. Imported signature values and appearances are
discarded. Conflicting form names get a suffix. Internal destinations follow
page references and deleted targets redirect to a surviving page. Stamps use
WinAnsi text, {n} (selection ordinal starting at start, default 1), {total}
(selection count), clockwise rotation in degrees and opacity 0–1. removeStamps
removes Recto content stamps only.

### Page graph and output jobs

- The engine freezes each initial page's opaque ID against its verified
  indirect object. New leaves use fresh object numbers. A history step swaps
  the object replacements and leaf order together. Structural publication
  resets geometry, cancels the old search and returns revisions for the full
  order. Stamps retain the order. Page edits require PDF assembly permission,
  while stamps require content modification permission.
- Reordering materializes inherited resources, boxes and rotation before
  reparenting leaves. Explicit destinations in outlines, links, actions and
  name trees retain their page objects. A deleted destination becomes Fit on
  the first surviving page. Deletion prunes affected field branches, tagged
  content and ParentTree and IDTree entries. Surviving tags keep their logical
  reading order. Copies are untagged, with source structure keys removed.
- Merge and extraction copy the selected pages and their reachable objects,
  resolving local destination names to explicit arrays. A link outside the
  selection targets the first copied page. Duplication keeps links to the
  other original pages. The destination keeps its own catalog and bookmarks.
  Copy only selected widgets and their ancestors. Rename colliding field
  roots and default font names. Signature widgets become empty fields. XFA
  and malformed field trees are unsupported.
- The job channel reports 0 of 0 at registration, then page, image or split
  part counts. Await the command result for publication. Source reads include
  unsaved revisions. Parsing, graph copy, codecs and staging run on blocking
  workers. PDFium probes, export strips, output verification and the single
  incremental merge commit run on the engine thread behind main-view renders.
  A changed destination aborts the merge. Stage and sync every file before publishing with
  no-overwrite moves. On cancellation or failure, discard the staged batch
  and roll back files already published by this job.
- PNG, JPEG, BMP, GIF and WebP inputs use the first frame. Fit uses one
  point per pixel plus margins. Margins are in points. JPEG keeps its DCT
  stream and EXIF orientation is applied at placement. The engine limits
  inputs to 128 MiB each and images to 64 Mi pixels. Export includes visible
  annotations and form fields and writes DPI metadata. Reopen every staged
  PDF with lopdf and PDFium without repair and decode staged image outputs
  before publication.

## UI

- React + TypeScript + Vite. State in small Zustand stores per concern (documents/tabs, viewer per tab, tools, settings).
- Styling: plain CSS with design tokens as CSS custom properties (light and dark), CSS Modules per component. No component kit. Icons from `lucide-react`.
- The viewer is a virtualized continuous scroll: page offsets computed from `pages[]` sizes and zoom; only pages in or near the viewport mount. Zoom keeps the point under the cursor fixed.
- System font stack (`"Segoe UI Variable", "Segoe UI", system-ui, sans-serif` on Windows). No web font downloads.

## Packaging

- `pnpm tauri build` produces an NSIS installer. MSI is deferred. The installer downloads the WebView2 bootstrapper if needed. The main window is built explicitly from its configuration so startup can report WebView2 and PDFium errors in a native Windows message box. PDFium is shipped as a Tauri resource next to the binary.
- `scripts/fetch-pdfium.ps1` downloads a pinned release from bblanchon/pdfium-binaries, verifies its SHA-256, and extracts it to `src-tauri/vendor/pdfium/`. The pinned version must match the `pdfium-render` feature flag for that PDFium API version.
- File association for `.pdf`, single-instance (a second launch opens the file as a new tab in the running window).

## Decisions log

| Date | Decision | Why |
|---|---|---|
| 2026-12-17 | Tauri 2 over Electron | Uses the OS web view; installer tens of MB instead of 100+. |
| 2026-12-17 | PDFium as the single rendering engine | Chrome's renderer is fast, robust on broken files and BSD licensed. Phase 2 uses lopdf as a low-level PDF object codec for writing. |
| 2026-12-17 | GPL-3.0-or-later | Forks that are distributed stay open, which matches the project's purpose. |
| 2026-12-17 | One engine thread with priority scheduling | PDFium is single-threaded; avoids lifetime and locking problems; keeps scrolling responsive. |
| 2026-12-17 | PNG over the async render scheme | Lower median WebView2 time at both measured sizes and lossless text edges. |
