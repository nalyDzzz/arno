# Architecture

This document records the decisions that every part of Arno follows. Change it in the same commit as any code that departs from it.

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
│                                               │ arno:  │ Engine thread (owns PDFium)       │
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

On Windows the engine allows shared reads only. Another program cannot overwrite a PDF until Arno closes it, matching Acrobat. This protects PDFium's on-demand reads. Opening reads rotation-applied sizes and labels directly from the document without loading page content. A size failure reserves 612 × 792 points with `broken: true`. Requests for that page fail with `brokenPage`. Intrinsic rotation stays in the engine. Crop bounds and rotation are cached per document page on first use, including for coordinate destinations in links and outlines. Page edits must invalidate affected entries.

Link and outline URI actions are limited to `http`, `https` and `mailto`. The UI must still confirm external navigation.

Rust request panics are caught on the worker. The request fails with internal after dirty-document recovery and closure. A failed recovery returns saveFailed and retains the document for retry. A disconnected engine reports `engineUnavailable` and requires a restart. Native faults cannot be recovered by Rust unwinding. On main webview load, the app queues closure of all documents and cancellation of all searches before the new UI submits work.

If one engine thread is ever too slow, the planned extension is N engine threads, each with its own `Pdfium` binding and its own copy of the document opened read-only for rendering. Not before measurements say so.

### Rendering transport

The main webview permits navigation only within its own origin. Rust derives it from Tauri's development URL or the webview's platform-specific `tauri` protocol URL. The render handler requires exactly one matching `Origin` header from the main webview before submitting work. Foreign or missing origins receive HTTP 403 without CORS permission.

Page pixels do not go through JSON IPC. A custom URI scheme handler (`arno://`, which WebView2 sees as `http://arno.localhost/`) answers render requests asynchronously:

```
arno://localhost/render/{docId}/{pageIndex}?scale={s}&gen={g}[&view=main|thumbs][&x=&y=&w=&h=]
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

For each visible page the UI asks for its text runs (text, bounding box, font size, angle), drawn as transparent, absolutely positioned spans over the page canvas, scaled to match the glyph run width. This gives native selection, Ctrl+C, find highlighting, and screen-reader text. Native runs include one baseline midpoint per non-space Unicode scalar, relative to the run origin. Full selection quads are computed on demand.

The engine follows PDFium extraction order. Run width spans the tight glyph bounds of `text.trimEnd()` along the baseline. Stretch that substring to `width`. Preserve any single trailing space as a word separator for selection and copy, outside that measurement. Whitespace collapses to single spaces and is dropped at both line edges. The perpendicular box uses font ascent/descent from PDFium's loose bounds. `baseline` is the distance in points from the local top to the glyph origin.

A new run starts at a size change or large gap. A change of direction, baseline shift over half a font size, backward jump over one font size, or CR/LF ends the line. PDFium's U+0002 becomes a visible hyphen and ends the line. The last run on each line has `eol`, including at end of page. For a rotated span, `x,y` is its local top-left **after** rotation, and `width,height` are measured **along** its axes. Use CSS `transform-origin: 0 0` and rotate clockwise by `angle`. Link and search rectangles are axis-aligned in display space.

This is a selection overlay. Embedded Unicode maps and PDFium determine ligatures, line breaks and reading order. Complex bidi and vertical writing may need further shaping, and oblique glyph boxes are conservative.

In the UI (`src/viewer/TextLayer.tsx`, `textLayout.ts`, `textMeasure.ts`), text and links are fetched only for mounted pages, with the main view's generation, and cached per page (200 pages, least recently used first). Every length is written as `calc(var(--s) * Npx)`, with `--s` (CSS pixels per point) set once per page, so zooming changes one custom property instead of every span. Each run is measured once on an `OffscreenCanvas` in three faces (Arial, Times New Roman, Courier New), and the face that needs the least stretch is used, so selection edges stay close to the glyphs. The ink of `text.trimEnd()` is scaled to `width`, and the CSS baseline is moved onto `baseline`. A `<br>` follows every `eol` run: Chromium's copy serializer emits line breaks for `<br>` but not for positioned blocks.

Native selection over absolutely positioned spans needs two helpers (`textSelection.ts`). While selecting, an "end of content" element covers the layer behind the spans, as in PDF.js, so moving over empty space does not jump the selection to the start or end of the page. For single-click drags the viewer places both carets using the PDF glyph midpoints (`textHit.ts`) and trims outside whitespace on release so Copy and markup agree. Multi-click selection stays native. A link is followed only by a click that did not move.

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
getPageText(docId: DocId, pageIndex: number, view?: "main" | "thumbs", generation?: number): Promise<{ source: "native" | "ocr", runs: TextRun[] }>
  interface TextRun { text: string; x: number; y: number; width: number; height: number;
                      baseline: number; fontSize: number; angle: number; eol: boolean; glyphCenters?: number[] }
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

## OCR

Windows recognition runs locally against installed language packs. Arno ships
no OCR models. Recognition alone never changes the PDF. The commands are Windows-only.

```ts
ocrLanguages(): Promise<{ languages: { tag: string, name: string }[], defaultLanguage: string | null }>
pageNeedsOcr(docId: DocId, pageIndex: number): Promise<boolean>
recognizePages(docId: DocId, pages: readonly number[] | "all",
               options: { language?: string, dpi?: number },
               onEvent: Channel<OcrEvent>): Promise<string>
cancelOcr(jobId: string): Promise<void>
type OcrEvent =
  | { kind: "page", page: OcrPage }
  | { kind: "error", pageIndex: number, error: AppError }
  | { kind: "progress", pagesProcessed: number, pageCount: number }
  | { kind: "done" } | { kind: "cancelled" }
interface OcrPage {
  pageIndex: number
  revision: number
  language: string
  textAngle: number | null
  lines: { text: string, rect: Rect, words: { text: string, rect: Rect, quad: Quad }[] }[]
}
```

- Use an installed BCP 47 tag. The default follows the Windows profile, falling
  back to the first installed recognizer. An empty list has a null default.
  Missing packs, unknown tags, zero DPI and invalid ranges reject with
  `unsupported`. Use a nonempty array of zero-based indices in request order.
  The scan hint checks for no native characters, no cached result and at least
  half-page image coverage on a 16 × 16 grid. It checks up to 2,048 top-level
  objects without rendering. Nested images and decorative artwork can fool it.
- Pass `ocrChannel(handle)` before awaiting the opaque job ID. For each page,
  expect a page or error followed by progress. Errors including out-of-range
  indices count toward completion. A connected job ends with done or cancelled.
  Cancellation is idempotent. Replacement on the same document and close also
  cancel. A render or Windows recognition already underway can finish before
  cancellation takes effect. Ignore events from superseded jobs.
- Each page gets one background PDFium render. The default is 300 DPI. For a
  single image, the default limits enlargement to 2.5 times source DPI with a
  144 DPI floor. An explicit positive integer DPI overrides this heuristic.
  All renders obey the 16 Mi pixel budget and a 32,767 pixel OCR axis cap.
  Only one raster at a time enters the pipeline across tabs. A separate,
  process-lifetime WinRT MTA thread converts to grayscale, softens enlarged
  scans and calls Windows.Media.Ocr. It reads `OcrEngine.MaxImageDimension`
  at runtime. Larger images use overlapping tiles with word-center ownership.
- All boxes use display points. Rectangles are axis-aligned. Quads keep
  text-local TL, TR, BL, BR corners after rotating around the tile center by
  [Windows TextAngle](https://learn.microsoft.com/en-us/uwp/api/windows.media.ocr.ocrresult.textangle?view=winrt-28000)
  and adding the tile offset. The page angle is clockwise degrees or null if
  unknown. On tiled pages it comes from the most populated tile with an angle.
  Mixed orientations, small type, low-resolution originals, handwriting,
  columns, tile seams and scripts without word spaces can give wrong text,
  segmentation or reading order. Windows provides no word confidence or font
  metrics. Verify results before relying on them.
- The document owns up to 512 pages or 16 MiB of estimated result storage,
  oldest first. Rerunning replaces the page. Close drops the cache. An edit
  invalidates affected pages. The engine checks the initial page revision
  before rendering and publication, reporting `invalidEdit` on change.
  A page event follows caching. Check the revision, invalidate any UI copy of
  that page's text and re-fetch it. Restart active searches to include pages
  already visited. Evicted pages need recognition again.
- Native runs take priority. With no native runs, cached words become one run
  each. Width excludes the inserted space, the last word has `eol`, and the
  estimated baseline is 85% of box height. Explicit selection snaps to words.
  Search joins words and lines with spaces, collapses query whitespace, and
  uses Unicode lowercase unless case-sensitive. Whole-word boundaries exclude
  letters, numbers and underscores. Each matching substring highlights the
  full rectangle of every touched word. Native matches come first and suppress
  overlapping OCR duplicates. Both sources share the same hit limits.

### Make searchable

```ts
makeSearchable(docId: DocId, pages: readonly number[] | "all",
               options: { language?: string, skipPagesWithText?: boolean },
               onEvent: Channel<SearchableEvent>): Promise<OcrJobId>
ocrLayerPages(docId: DocId): Promise<number[]>
removeOcrLayer(docId: DocId, pages: readonly number[] | "all"):
  Promise<EditResult & { results: OcrPageResult[] }>

type OcrSkipReason = "nativeText" | "noImage" | "noLayer" | "modifiedLayer"
                   | "implausible" | "stale" | "failed"
interface OcrPageResult {
  pageIndex: number
  cached: boolean
  skipReason: OcrSkipReason | null
  error: AppError | null
}
interface SearchableReport {
  results: OcrPageResult[]
  chunks: number[][]
}
type SearchableEvent =
  | { kind: "progress", pageIndex: number, pagesProcessed: number, pageCount: number,
      cached: boolean, skipped: boolean, skipReason: OcrSkipReason | null }
  | { kind: "chunk", edit: EditResult }
  | ({ kind: "done", edit: EditResult } & SearchableReport)
  | ({ kind: "error", error: AppError } & SearchableReport)
  | ({ kind: "cancelled" } & SearchableReport)
```

Pass `searchableChannel(handle)` before awaiting the job ID. Use
`cancelOcr(jobId)`. Viewer OCR and Make searchable have separate job slots
per document. A new job supersedes only its own kind. Close cancels both.
They share the raster semaphore and Windows worker. Listing and removal
need no language pack. Both editing commands deduplicate zero-based indices
in document order, reject empty selections with `invalidEdit` and out-of-range
indices with `pageOutOfRange`, and require the same permissions and document
checks as stamping with no signature override.

Progress reports staging. Each `chunk` confirms an edit and one undo step
labelled with its one-based page range. Invalidate those pages and restart
search. Publish at 32 staged pages or before adding a result would exceed
64 MiB of estimated OCR storage. One oversized page reports `failed` with
`tooLarge`. Rendering, recognition and inspection failures include the
individual error and processing continues. Terminal events list processed
pages in `results` and published page indices grouped by undo step in
`chunks`. A null skip reason means staged. Use `chunks` to distinguish
published pages from pending work lost on cancellation or a job-level
error. Earlier edits survive cancellation. The final `done.edit` summarizes
published changes. Undo and redo work across incremental saves.

Registration captures page identity, /Contents references (including indirect
arrays), page boxes, /Rotate and /UserUnit. Check again before rendering and
publication. Annotation changes alone preserve work. Changed or moved pages
report `stale` individually. Fresh results enter a private FIFO in the OCR
cache (up to 512 pages or 16 MiB), keyed by language, page and unstamped
scan geometry and content. This allows reuse after undo without exposing
cancelled work in viewer search. Strong viewer results at the current
revision and language can also be reused on unstamped pages.

A private preview omits ArnoStamp streams for coverage and recognition.
Ignore whitespace and the existing Arno OCR font when replacing. Pages
without images report `noImage`. For nested images, estimate area from the
containing form bounds (up to 16 levels). Sample the union of image and
native character boxes on a 128 × 128 grid. By default, skip as `nativeText`
when characters cover at least 5% of image cells. This admits a sparse header
over a scan. Even with `skipPagesWithText: false`, discard words intersecting
native characters. If none remain, report `nativeText`.

Windows supplies no confidence. A useful word has at least three letters
and at least 75% letters. Require two useful words, eight letters and more
than 75% letters overall. A strong result has four useful words, 18 letters
and at least 90% letters (80% with 12 useful words). Otherwise try the other
three quarter turns. Rank plausible candidates by summing the squares of
useful word letter counts, capped at 12 letters per word. Map winning quads
back to display space. Report `implausible` if none qualify and preserve any
previous layer. Short labels, numeric tables and scripts with few word breaks
can be rejected. Fluent-looking errors can pass. Empty words and non-finite
or degenerate geometry are discarded.

Prepend a self-contained `q BT 3 Tr … ET Q` stream to isolate the layer
from unbalanced transforms. Give each page a private font dictionary.
Keep other resources indirect and share direct subdictionaries by owner
within the edit. Listing consults an existing editor or scans the source
for marker names and filters the object table to page-tree and marker data,
including on view-only files. For replacement and removal, check SHA-256
of decoded bytes before processing and again before deleting a stream.
A rewritten or merged marker reports `modifiedLayer` even if only whitespace
changed. Removal reports `noLayer` on unmarked pages. Incremental revisions
preserve the scan and earlier layers. Removal is not secure erasure.

The private keys `/ArnoOCR` (font resource name), `/ArnoOCRHash` (digest)
and `/ArnoAlphabet` (UTF-8 CID order) are Arno conventions retained for
compatibility. They are not registered Annex E second-class names. **Tagged
PDFs retain their existing structure tree, but the new text is untagged.**
This can break PDF/UA conformance. Tagging OCR text is deferred to the
accessibility work.

One shared Type0 font uses ArnoOCR-Identity-H with a ArnoOCR CIDFontType2
descendant. All CIDs map to a half-em glyph with a four-point rectangular
contour. An empty glyph caused PDFium to lose search hits on rotated pages.
Rendering mode 3 keeps the contour invisible. Regenerate with
`python scripts/build-ocr-font.py` using fonttools 4.69.1. Install
`scripts/requirements.txt` and provide `pdftotext` on PATH (or Git for
Windows' bundled executable) for the independent checker. The append-only
alphabet in the font dictionary assigns one CID per
Unicode scalar starting at 32 (space), up to 65,504 distinct characters. The
ToUnicode CMap supplies UTF-16BE destinations, including surrogate pairs.
Every word gets its own text matrix from the OCR quad via `Display::user`.
This incorporates the crop origin, page rotation and per-tile text angle
exactly once. Word advances fill the top edge and the ascent and descent span
the height in an 80/20 split. Explicit spaces separate words. Character
widths within a word are approximate. Readers may infer different line
breaks on skewed text or reorder bidirectional runs.

## Printing

On Windows, call `printDocument(docId, options, printChannel(handle))`. The third
argument is a `Channel<PrintEvent>`. Install the handler before invoking the
command since events may arrive before the promise resolves.

- `range` defaults to `"all"`. Pass `"current"` with a zero-based
  `currentPageIndex`, or one-based inclusive ranges like `"1-3, 7"`.
  Ranges must be ascending and disjoint, up to 256 intervals. Supply the
  index even for All to enable Current Page. The owned Windows
  print dialog makes the final selection and delegates copies and collation
  to the driver. Counts refer to selected pages before driver copies.
- `scaling` is `"fit"` (default), `"actualSize"` (can clip), or `"shrink"`
  (never enlarge). `autoRotate`, `center` and `includeAnnotations` default to
  true. The last includes printable annotations and form values together.
  `printAsImage` is accepted for compatibility.
- Cancellation in the dialog resolves to `{kind:"cancelled"}` and sends
  `{kind:"cancelled"}`. Setup failures reject with AppError. Success resolves
  to `{kind:"started", jobId}`. The engine sends
  `{kind:"progress", pagesPrinted, pageCount}` after each page, then one
  terminal event with kind `done`, `cancelled` or `error` (with `error: AppError`).
  Done means the spooler accepted the job. `cancelPrint(jobId)` is idempotent.
- PrintDlgEx runs on the main STA. A dedicated thread owns the printer DC, StartDoc, driver prompts, StartPage, StretchDIBits, EndPage and EndDoc or AbortDoc. Driver prompts are owned by the main window. For Microsoft Print to PDF a Windows Save dialog collects the output path before StartDoc, preventing the driver from choosing another foreground application as owner. The engine renders at most two outstanding page bitmaps in background slices. It never waits on a driver. Cancel and document close signal the thread and dismiss its prompts. A revision check before each render and before committing aborts a changed document with invalidEdit.
- Permissions are checked before the dialog. Disabled printing gives restricted. Low-quality printing is capped at 150 dpi, otherwise 300 dpi. Each BGRA page is limited to 16 Mi pixels. All jobs use the bitmap path, including requests with the legacy printAsImage option set to false. Run the engine::print tests for simulated blocked drivers and Microsoft Print to PDF output checks.

## Editing and saving (phases 2 to 4)

- The engine's in-memory document is the source of truth. Each edit is a command that mutates it, bumps a per-page revision (the UI adds it to render URLs to bust caches), and returns what changed.
- Undo/redo: each edit command records its inverse (add annotation ↔ delete annotation, rotate +90 ↔ rotate −90, move page ↔ move back). The undo stack lives in Rust, per document.
- Save writes to a temporary file in the same folder, then atomically replaces the original. Phase 2 only appends incremental updates. Full rewrites use the separate qpdf job below.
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
type SelectionEndpoint = Point | { run: number; offset: number } // UTF-16 caret within a run
getSelection(docId, pageIndex, from: SelectionEndpoint, to: SelectionEndpoint): Selection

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
interface RecoveryFile { path: string; originalPath?: string; fileName: string; modified: string; size: number }
listRecoveryFiles(): Promise<RecoveryFile[]>
deleteRecoveryFile(path: string): Promise<void>
saveFlattenedCopy(docId, path: string): void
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
interface NewAnnotation extends AnnotationPatch { role?: "signature" | "initials"; subtype: AnnotationSubtype; rect: Rect }
interface Annotation extends Omit<AnnotationPatch, "color"> {
  editable: { move: boolean; restyle: boolean; contents: boolean };
  lockedReason?: string;
  id: string; subtype: string; readOnly: boolean; rect: Rect; color: Color | null
  opacity: number; contents: string; author: string; modified: string
}
listAnnotations(docId, pageIndex): Annotation[]
createAnnotation(docId, pageIndex, annotation: NewAnnotation): EditResult
updateAnnotation(docId, pageIndex, id: string, patch: AnnotationPatch): EditResult
deleteAnnotation(docId, pageIndex, id: string): EditResult
flattenAnnotation(docId, pageIndex, id: string): EditResult

interface FormField {
  tabOrder: number // document-wide, sparse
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

- For native text, getSelection snaps each point to a boundary before or after a glyph at its midpoint along the baseline. It prefers the closest run in the line band, then the nearest run elsewhere. Quick markup passes DOM carets directly to avoid estimating positions from average character widths. Both paths count non-space glyphs before each boundary and take the half-open interval in extraction order, in either direction. This trims outer whitespace and preserves internal spaces and line breaks. An empty interval returns no quads. Live OCR has only word boxes and still snaps to whole words, excluding adjacent words in gaps.
- New annotations omit the optional PDF title entry /T unless an author is supplied. The UI uses only the name typed in Settings. Older settings cannot distinguish a typed name from an automatically populated Windows name, so users must enter it again. Unrelated edits preserve existing /T entries. The first successful anonymous annotation shows a Settings tip once per profile.
- New markup accepts selection quads. Ink needs paths, a Line accepts endpoints and None/OpenArrow/ClosedArrow endings, a Stamp needs an image. Opacity is 0–1. A rect-only patch transforms existing points with the rect. Imported annotations retain their appearance. Unsupported style or rich-content changes return unsupportedAnnotation. Deleting or flattening the parent removes its popups and reply tree. Create returns the new annotationId. Use flattenAnnotation on a signature Stamp to paint it permanently into page content. This does not sign with a certificate.
- Unchecked checkboxes and radio buttons report checked=false and value="Off". Set button states by exportValue or "Off", choices by option value. A group update, reset or flatten is one undo step even across pages. Flatten only the requested widgets, keeping other annotations interactive.
- DocumentInfo gains dirty, needsRepair and permissions { annotate, fillForms, modify } for the effective password and PDFium-reported DocMDP certification permissions. Repaired tables and files with bytes before the PDF header are view-only (needsRepair). Disallowed edits return restricted. Flatten also requires modify. Query getEditState for current status and revisions. For edits, invalidate changedPages only. RenderRequest accepts revision (cache key) and hideAnnotations (default false, widgets stay visible). Ignore late bitmaps for obsolete revisions. Close refuses dirty documents unless forced.
- Save flattened copy snapshots the published revision including unsaved edits. It flattens annotations and non-signature widgets on that copy, verifies the incremental output and publishes to a new name only. The current path, dirty state and history are unchanged. Certified files are refused. Earlier revisions remain recoverable, so flattening is unsuitable for redaction.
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

- Both listing commands use PDFium, including on view-only files. IDs are opaque and stable for the open document. Listing supported annotations or form widgets also consults the object table for editability and focus order. The first such access or edit loads the source bytes and object table, freezing ordinal IDs before insertions or removals. PDFium exposes choice labels and sometimes omits an unchecked export state. Accept the returned label or On token and resolve it to the stored value at edit time. An edit preview serves reads from the locked file plus an incremental suffix streamed to an anonymous temporary file. Only changed objects are serialized for the preview. Geometry stays valid because these edits preserve page boxes and rotation.
- Each document keeps at most 100 undo and redo actions combined, with a 32 MiB budget for estimated object storage. Always keep the newest entry, even if a single undo or redo exceeds that budget. Private appearance streams are reused and Flate-compressed when beneficial. Unreachable new objects are omitted. History entries swap previous indirect objects with replacements, preserving foreign dictionary entries and appearance references. Undo and redo each advance page revisions. Branching after undo gets a fresh state ID, so returning to the same stack depth cannot incorrectly mark a document clean.
- Save writes and syncs a temporary file in the destination directory, checks the page tree and opens the candidate with PDFium. Windows uses a hidden .arno-save- temporary file, removes stale files older than a day, and uses ReplaceFileW for existing destinations or a non-overwriting move for new ones. Keep the preview on a delete-sharing source reader while releasing the locks. Retry transient sharing failures briefly. After replacement, reacquire the read lock and verify the length and SHA-256 before marking clean. A failed verification keeps the dirty preview for Save As. A failed replacement leaves the original path and save point unchanged. Incremental saves preserve history. Stream the locked prefix and reuse the exact preview suffix. Re-read the candidate with lopdf and PDFium before replacement. Reject xref recovery by either parser. On first edit a private throwaway revision assigns distinct page sizes to prove PDFium and lopdf agree on every page object, including untyped leaves.
- Annotations have a normal Form XObject with local resources. Keep strokes and arrowheads inside the supplied rect. Text notes explicitly use NoRotate and NoZoom with a top-left anchor. PNG stamps use an RGB image and an optional grayscale soft mask. Inputs are limited to 8 MiB and 4,194,304 pixels.
- FreeText wraps words at Helvetica advances, preserves explicit line breaks and clips to its bounds. FreeText and text/choice widget appearances use Helvetica with WinAnsi encoding. Unsupported glyphs return unsupportedCharacters with the offending code points. Form appearances use Helvetica advances, inherited DA and Q, rotation, auto size, wrapping and comb spacing. Refresh all affected widgets before clearing NeedAppearances. Flatten refuses clipped or unrepresentable values and skips signature fields. Comment strings can carry Unicode. Radio and checkbox widgets select existing named appearances or receive a fallback. Multi-select lists, pushbuttons and certificate fields are read-only. Form JavaScript is not run. Flattening paints normal appearances into page resources and removes the affected fields from the form hierarchy. Missing appearances that cannot be regenerated fail the operation.
- Use closeDocument for tabs. Main-window close is intercepted on the engine queue. Clean windows close directly. For dirty documents the shell receives close-requested, can cancel by ignoring it, save and close, or explicitly discard via confirmWindowClose. A requestId is valid only for that prompt and the dirty revisions shown. Stale requests return unsavedChanges. Browser accelerators are disabled on release WebView2 windows.
- On main-webview reload or a caught document panic, sync and verify the last published incremental revision under the app data recovery directory before discarding any dirty document. Failed copies stay in memory for retry via listRecoveryFiles. Recovery metadata includes ISO 8601 UTC time and byte size. The original path is available within the recovering session. Discard confirms before deleting a regular recovery PDF inside the canonical recovery directory. Open any returned absolute path with openDocument and restore with Save As. Encrypted copies require the original password. Recovery does not cover native crashes or power loss.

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
insertFile and successful rewrites return edit. New files require unused paths. A pattern is a
filename stem with {n} (one-based part or original page), {start} and {end}
(one-based first and last page). Extensions are automatic. Bookmarks split at
distinct top-level internal destinations, including a leading part if needed.
Outputs require copy permission. Importing pages requires both copy and assembly permission on the source. Extract and split can opt into source encryption as described below. Other new outputs are unencrypted.

Each edit is one history step. Signed destinations reject edits with
`signedDocument` unless allowInvalidatingSignatures is true. Owner and DocMDP
restrictions still apply. Imported signature values and appearances are
discarded. Conflicting form names get a suffix. Internal destinations follow
page references and deleted targets are removed. Stamps use
WinAnsi text, {n} (selection ordinal starting at start, default 1), {total}
(selection count), clockwise rotation in degrees and opacity 0–1. removeStamps
removes Arno content stamps only.

### Page graph and output jobs

- The engine freezes each initial page's opaque ID against its verified
  indirect object. New leaves use fresh object numbers. A history step swaps
  the object replacements and leaf order together. Structural publication
  resets geometry, cancels the old search and returns revisions for the full
  order. Stamps retain the order. Page edits require PDF assembly permission,
  while stamps require content modification permission. Duplicate additionally
  needs copy permission because it reproduces content. Open returns effective
  permissions.assemble and permissions.copy. DocumentInfo.signed requires a
  signature value with a ByteRange. With explicit confirmation, deleting its
  page clears the widget page reference and retains the signed field.
- DocumentInfo.removedContentRecoverable starts false on open. EditResult
  (including save, undo and getEditState) carries the session warning once
  pages, annotations, widgets or stamps have been removed. Warn before saving.
  Incremental saving retains earlier revisions and cannot securely erase data.
- Stamps bracket page contents with enough graphics state saves and restores
  to isolate the stamp even across unbalanced content streams.
- Reordering materializes inherited resources, boxes and rotation before
  reparenting leaves. Explicit destinations in outlines, links, actions and
  name trees retain their page objects. Resolve local integer indices against the original order.
  Remove destinations to deleted or orphaned pages and leave the outline
  titles inert. Repair surviving article bead rings. EditResult.removedDestinations
  counts removed links, actions, direct targets and named entries. Deletion prunes affected field branches, tagged
  content and ParentTree and IDTree entries. Surviving tags keep their logical
  reading order. Copies are untagged, with source structure keys removed.
- Explicit page labels follow each leaf through moves, deletions and copies.
  Rebuild the number tree in contiguous runs. Unlabeled inserts in a labeled
  document use decimal physical page numbers. Duplicate shares fonts, Form
  XObjects, images and layer identities. Copies between documents register
  referenced layers in the destination default configuration, including
  visibility and display order.
- Merge and extraction copy the selected pages and their reachable objects,
  resolving local destination names to explicit arrays. Remove links outside the selection.
  Missing references become null. Strip imported JavaScript actions, including
  page and widget triggers. EditResult.strippedJavaScript counts stripped
  actions and excluded document scripts on merge. Duplication keeps links to the
  other original pages. The destination keeps its own catalog and bookmarks.
  Copy only selected widgets and their ancestors. Rename colliding field
  roots and default font names. Signature widgets become empty fields. XFA
  and malformed field trees are unsupported.
- The job channel reports 0 of 0 at registration, then page, image or split
  part counts. Await the command result for publication. Source reads include
  unsaved revisions. Parsing, graph copy, codecs and staging run on blocking
  workers. PDFium probes, export strips, output verification and the single
  incremental merge commit run on the engine thread behind main-view renders.
  A changed destination aborts the merge with documentChanged. Malformed
  source PDFs return sourceInvalid. Preflight every output name before parsing
  or rendering. Existing files, duplicate names and publication races return
  pathExists. Stage and sync every file using hidden save temporaries and
  the same long-path, retrying, no-overwrite moves as Save As. On cancellation or failure, discard the staged batch
  and roll back files already published by this job.
- Before parsing, limit each organize input to 384 MiB including its
  unsaved revision. For a merge the limit covers the source and destination
  together. Oversize inputs return tooLarge. This bounds input bytes, not
  process memory. lopdf constructs an owned object graph. Read-only snapshots
  defer images of at least 64 KiB if the entire stream matches a range of the
  immutable input. Materialize only the streams reached by each copy. Keep
  encrypted or nonmatching streams owned. Stream the verified preview suffix
  to temporary storage for PDFium, recovery and save. Release it on save or
  replacement when no job still uses it. Dirty extraction uses a seekable
  temporary snapshot. No serialized revision buffer remains in memory.
- PNG, JPEG, BMP, GIF and WebP inputs use the first frame. Fit uses one
  point per pixel plus margins. Margins are in points. JPEG keeps its DCT
  stream and EXIF orientation is applied at placement. The engine limits
  inputs to 128 MiB each and images to 64 Mi pixels. The batch limit is 384 MiB each for input bytes and decoded RGBA. Export includes visible
  annotations and form fields and writes DPI metadata. Reopen every staged
  PDF with lopdf and PDFium without repair and decode staged image outputs
  before publication.

## Full rewrite, compression, encryption and repair (qpdf)

The UI calls `rewriteDocument(docId, options, onProgress?, signal?)`. It wraps
`runOrganizeJob({kind:"rewrite", docId, options}, onProgress, signal)`.
The Tauri entry points remain `runOrganizeJob(jobId, job, onProgress: Channel<JobProgress>)`
and `cancelOrganizeJob(jobId)`. No shell plugin or general executable IPC is exposed.

```ts
interface PdfPermissions {
  print: "none" | "low" | "full"
  copy: boolean
  assemble: boolean
  annotate: boolean
  fillForms: boolean
  modify: boolean
}
type RewriteOptions = { allowInvalidatingSignatures?: boolean } & (
  | { action: "repair" }
  | ({ path?: string, linearize?: boolean } & (
      | { action: "clean" }
      | { action: "compress", preset: "lossless" | "balanced" | "strong" }
      | { action: "encrypt", currentOwnerPassword?: string, userPassword: string,
          ownerPassword: string, permissions: PdfPermissions }
      | { action: "decrypt", currentOwnerPassword?: string }
    ))
)
interface RewriteResult {
  bytesBefore: number
  bytesAfter: number
  keptOriginal: boolean
  usageRightsRemoved: boolean
  compression?: {
    skippedImages: number
    skippedByReason: Partial<Record<"analysisFailed" | "unmeasuredContext" |
      "matteOrInvalidMask" | "unsupportedOrNoSavings", number>>
    losslessFallbackPages: number[]
  }
  document?: OpenedDocument // complete refreshed DocumentInfo, including page IDs
}
interface RepairReport {
  changedPages: number[]
  droppedAnnotations: number
  outlineChanged: boolean
}
// JobResult gains rewrite?: RewriteResult and repairReport?: RepairReport.
// Both extract and split accept keepEncryption?: boolean (default false).
```

- Omitting path replaces the current PDF. A supplied path must be unused and
  switches the open document on success, like Save As. Offer clean after content
  removal. The existing incremental commands remain unchanged. All four
  publishing actions use the exact locked prefix plus any published unsaved
  suffix. Preflight the original with the object editor before starting qpdf.
  Generate object streams, recompress Flate streams, discard old revisions
  and unreachable objects, and optionally linearize (default false).
  Unused page resources can retain content. Pruning them belongs to phase 4.
  Rewriting cannot redact sensitive data still reachable through metadata,
  links, attachments or page content.
- Clean and compress preserve encryption. Compression compares with the
  current snapshot including pending edits. If the result is no smaller,
  keptOriginal is true, both sizes equal the input size, paths is empty,
  document and edit are absent, and no file or state changes.
- Lossless only rewrites structure and streams. Balanced targets 180 DPI at
  JPEG quality 82, strong 100 DPI at quality 60. Both require modify permission.
  Walk page and Form XObject content with the graphics state stack, matrices,
  inherited resources and UserUnit. Use the largest physical placement on
  either axis across uses, preserving aspect ratio. Keep native resolution
  when placement is unknown. Traverse references separately for measured and
  unmeasured uses. An image reachable through an annotation appearance,
  pattern, Type3 glyph, mask group or other unmeasured context stays unchanged,
  even if page content also draws it. Limit decoded images to 32 Mi pixels each and
  content analysis to 4 MiB per stream/page, 128 MiB total and 12 nested
  forms. Only downsample supported 8-bit DeviceRGB/DeviceGray JPEG and
  Flate streams when the replacement is smaller. Preserve soft masks at
  original resolution. Skip an image when its soft mask specifies /Matte.
  Also skip masks, color keys, custom Decode, JPX, JBIG2, CCITT and
  unsupported color spaces. Write replacements into a private
  incremental revision for qpdf to collect in the final rewrite.
  Balanced and strong return compression even when keptOriginal is true.
  Count each skipped image object once, grouped by reason. If placement
  analysis fails on any page, use lossless for the entire file, report
  analysisFailed and list the zero-based failing pages in losslessFallbackPages.
  An empty list means no analysis failure.
- Encrypt sets or changes AES-256 security. A blank user password allows
  opening without a prompt. Require a distinct nonempty owner password.
  Limit new passwords to 127 UTF-8 bytes. Reject NUL, CR, LF and Ctrl-Z in
  qpdf parameters. Pass passwords only through stdin. Before changing or
  removing security on any encrypted file, even with full user permissions,
  verify owner authentication via qpdf's encryption JSON, using
  currentOwnerPassword or the opening password.
  Reopen new encryption as owner. Permissions govern user access, subject
  to the reader's interpretation of overlapping PDF permission bits.
  Clean and compress do not require owner authentication to preserve encryption.
  Extract and split still require copy permission. With keepEncryption,
  lopdf encrypts each subset in memory before the first write, using the
  source encryption state and both trailer /ID values. Reopen and compare
  the handler version and revision, key, key length, permissions, metadata
  policy, password entries, filters and /ID. Return unsupported when these
  cannot be reproduced exactly.
- Offer Repair for needsRepair or after qpdfWarning on the open document.
  Repair accepts reconstruction warnings, validates the result and keeps
  a private temporary prefix and the original lock.
  The document now points at its original path, dirty, with no undo entry.
  Save or Save As publishes that prefix plus subsequent edits. Closing with
  discard leaves the damaged original unchanged. Merge retries recoverable
  source parser failures through qpdf only after PDFium admits the source
  and allows copying and assembly. Require the owner password if either is
  restricted. Recheck both permissions after normalization. Verify dimensions,
  count, encryption, both xrefs and page identity. Ambiguous trees still fail
  as sourceInvalid.
  Repair and normalized merges return JobResult.repairReport. Compare PDFium
  text, annotation count and a 96-by-96 render hash on every source page.
  changedPages lists zero-based source indices with differences or incomplete
  comparisons. droppedAnnotations sums per-page decreases. outlineChanged
  compares the reader's outline tree. These differences are advisory. Warn
  before Save and keep the repaired document or merged edit available.
- All rewrites invalidate digital signatures. Refuse signed inputs with
  signedDocument unless allowInvalidatingSignatures is true. The override
  never bypasses certification restrictions (DocMDP). Remove invalidated
  /Perms /UR3 usage rights, preserve sibling entries and report
  usageRightsRemoved only on a rewrite that actually removes them. Success
  retains docId and maps opaque page IDs in order onto the new indirect objects.
  Page deletion prunes annotation /P references to deleted leaves. Clear
  removedContentRecoverable only when the count and identities of all /Page
  dictionaries match the verified page tree after renumbering.
  Reset undo, redo, OCR and geometry, cancel searches
  and advance page revisions. Replace UI metadata and pages from rewrite.document,
  apply edit.changedPages, and refresh outline, links, fields, annotations and
  selections. Old object IDs may be invalid. paths contains the published file,
  or is empty for repair. bytesAfter includes the new prefix for repair.
- Channel events report completed/total of 0/0 on registration, then 1/4
  after snapshot, 2/4 before qpdf, 3/4 after object parsing, 4/4 at the final
  cancellation check. Await the promise for publication. AbortSignal maps to
  idempotent cancellation. Check between phases and poll the child every 15 ms.
  No cancellation inside the final atomic replacement. A changed snapshot
  fails with documentChanged. Blocking workers handle codecs, qpdf and lopdf
  parsing. PDFium validation and publication are serialized on the engine.
- Start only the absolute bundled executable, without a console, in a Windows
  kill-on-close job with a 1536 MiB memory limit before sending its arguments.
  Verify the executable and all four adjacent DLLs against pinned SHA-256
  digests before first use in a session. A child crash is isolated.
  This is not an OS security sandbox. Output goes to a temporary file via
  stdout. Exit 0 permits validation, 2 maps to invalidPassword or qpdfFailed,
  3 to qpdfWarning except during repair/normalization. Other abnormal exits
  give qpdfFailed. qpdfUnavailable covers missing, unverifiable or unlaunchable
  helpers. qpdfTimeout applies after 120 seconds plus one second per full
  MiB of input per invocation. Never return raw stderr.
  Check lopdf and PDFium without recovery, dimensions, encryption and the
  indexed page probe before publishing via the same hidden, synced, retrying
  save path and locked SHA-256 recheck. Discard staged files on failure.
- Existing errors include restricted for permissions, invalidEdit for invalid
  options, needsRepair for damaged inputs, tooLarge for the 384 MiB input
  or candidate limit, pathExists for collisions, cancelled for abort,
  docNotFound for a closed tab, unsupported for unsafe object layouts,
  readOnlyFile, fileNotFound, io and saveFailed for storage or validation
  failures. As for incremental Save, a post-replacement re-lock failure can
  leave the new file on disk with the old preview still open.

## AI assistant (phase 5)

### IPC and settings

Import commands from `src/lib/api/ai.ts` and the types below from
`src/lib/api/types.ts`. Commands return promises and reject with AppError.
IDs are opaque strings. Use a fresh channel per send and install its handler
before invoking, since the first event can precede the run ID.

```ts
aiGetSettings(): Promise<AiSettings>
aiSetSettings(settings: AiSettings): Promise<void>
aiRequestConsent(providerId: string): Promise<boolean>
aiSetProviderKey(providerId: string, key: string): Promise<void>
aiDeleteProviderKey(providerId: string): Promise<void>
aiHasProviderKey(providerId: string): Promise<boolean>
aiListModels(providerId: string): Promise<AiModel[]>
aiStartConversation(docId: DocId | null, providerId: string, model: string): Promise<string>
aiChannel(handler: (event: AiEvent) => void): Channel<AiEvent>
aiSend(conversationId: string, text: string, context: AiContext,
       onEvent: Channel<AiEvent>): Promise<string>
aiCancel(runId: string): Promise<void>
aiResolveAction(runId: string, callId: string, approved: boolean): Promise<void>
aiGetUsage(conversationId: string): Promise<AiUsage[]>
aiCloseConversation(conversationId: string): Promise<void>

interface AiProvider {
  id: string;
  protocol: "anthropic" | "openAi";
  baseUrl: string;
  model: string;
  images: boolean;
  chatOnly: boolean;
  inlineTokens?: number | null;
  /** Only aiRequestConsent grants this. Set null to revoke. */
  consentFor: string | null;
}
interface AiSettings {
  providers: AiProvider[];
  providerId: string;
  inlineTokens: number;
  effort: "low" | "medium" | "high";
  refusalFallback: boolean;
}
interface AiModel {
  id: string;
  displayName: string | null;
  maxInputTokens: number | null;
  maxTokens: number | null;
  capabilities: unknown;
}
interface AiUsage {
  model: string;
  messageId: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
}
interface AiContext {
  pageIndex?: number;
  selection?: { pageIndex: number; text: string };
}
interface AiAnchor {
  quote: string;
  occurrence: number;
  context: string;
  quads: Quad[];
}
type AiTarget =
  | { kind: "highlight"; page: number; anchor: AiAnchor; color: [number, number, number]; note: string | null }
  | { kind: "comment"; page: number; anchor: AiAnchor | null; rect: Rect; text: string }
  | { kind: "form"; page: number; field: FormField; newValue: string };
type AiEvent =
  | { kind: "textDelta" | "reasoningDelta"; text: string }
  | { kind: "toolCall"; callId: string; name: string; input: Record<string, unknown>; status: "running" | "awaitingApproval"; description: string; target: AiTarget | null }
  | { kind: "toolResult"; callId: string; ok: boolean; summary: string }
  | { kind: "edit"; result: EditResult }
  | { kind: "fallback"; from: string; to: string }
  | { kind: "usage"; usage: AiUsage }
  | { kind: "refused"; category: string | null }
  | { kind: "done"; stopReason: string }
  | ({ kind: "error" } & AppError);
```

- Rust owns `ai.json` in the app config directory. Save the complete settings
  object. Defaults are Anthropic, medium effort, 100,000 inline tokens and
  refusal fallback enabled. Compatible providers use their own inlineTokens
  (8,000 by default). Persisted settings accept new fields and default missing
  options. Invalid files move to `ai.json.bad-<timestamp>` and close conversations.
  IPC remains strict. Only an explicit send or model listing starts HTTP.
  For non-loopback endpoints, ask Rust to show its native consent dialog.
  It rechecks the provider, protocol and URL before granting. Refresh settings
  after acceptance and start a new conversation. Settings can preserve an
  existing grant or revoke it with null. They cannot create one.
- Keys go directly to Windows Credential Manager via windows-sys. The target
  hashes provider ID, protocol and normalized endpoint. Rust removes obsolete
  credentials on reconfiguration and zeroizes owned key strings. Only compatible
  loopback endpoints allow an empty key. No environment or CLI fallback.
  HTTPS is mandatory outside localhost, 127.0.0.1 and ::1. Reject URL
  credentials, queries and fragments. Disable proxies and redirects. Use
  reqwest with rustls, ring and the Windows platform verifier. Sensitive
  headers and generic errors keep secrets out of diagnostics.
- Start a new conversation after changing provider, endpoint, consent,
  chatOnly or images. An empty model uses the provider selection, then the
  first previously listed model (Opus 5.5 first when present), then
  claude-opus-5-5 for Anthropic. Exact model IDs and capabilities come from
  the latest list in this process. Change the provider's model via settings
  to continue an existing conversation on the next send.
- One run at a time per conversation. Context uses zero-based indices. Tool
  inputs, citations and document tags use one-based physical pages. Render
  all provider and PDF content as untrusted text. Show the full typed input
  alongside the proposed effect. Only awaitingApproval calls accept a
  decision, once, on the matching run and call. Decline sends an error
  result. Apply each edit event to the viewer like any other EditResult.
  Cancellation drops the stream and pending approval. Already approved
  edits remain undoable. Document lifetime notifications drop conversations
  and cancel runs on close, including recovery. Webview reload also closes
  document-free chats and cancels pending approvals. No approval timeout.
- Usage is chronological per generation request, including tool rounds,
  refusals and any usage received before a stream fails.
  Show fallback as a model switch. On refused discard
  partial output and show the exchange as declined. The next request replays
  only the last good history. Terminal events are error or done. Display a
  cutoff notice for max_tokens, a round limit notice for toolLimit, and a
  pause limit notice for pause_turn. Other reasons include end_turn, refusal,
  cancelled and unrecognized provider reasons. Allow 25 tool rounds and
  three pause continuations per send. Preserve cutoffs and completed edits in
  history, answering unrun calls with errors. Omit empty assistant messages.
  Only refusal discards the exchange among provider stop reasons.
- New error codes are aiNotConfigured, aiConsentRequired, aiAuth, aiBilling,
  aiPermission, aiNotFound, aiTooLarge, aiRateLimited, aiSpendLimit,
  aiOverloaded, aiServer, aiInvalidRequest and aiNetwork. Retry transient
  connections, 408, 429 and server errors twice before streaming, respecting
  x-should-retry. Never retry spend limits. Retry-After above 60 seconds
  returns aiRateLimited. Surface stream errors immediately. AppError can
  include reason (tls, timeout, connect or stream) and requestId. These also
  appear in the message. Do not surface raw provider bodies.

### Document access and replay

DocumentInfo.permissions.extract mirrors effective PDF permission bit 5
(copy). Restricted documents contribute no content or selection, and all
document tools return restricted. The first send prepares a document
prefix. Each text, search, bulk field or preview slice queues behind main
renders. Stop early at an estimated 3.5 characters per token. Count a
candidate inline prompt with Anthropic messages/count_tokens, estimating
on failure or for compatible providers. Over budget, provide title, page
count and outline. Text follows extraction order and eol. The first
document block and the moving Anthropic breakpoint use ephemeral caching.
Current page and selection follow the prefix. Cap selections at 20,000
characters including a truncation marker. A changed published revision
adds a note to the next user turn.

The native Messages adapter keeps ordered content including signatures,
redacted thinking, citations and unknown blocks. At the last fallback, drop
all earlier non-text blocks. If any fallback is in history, continue sending
the server-side-fallback-2026-07-01 beta header even when the current setting
or model disables fallbacks in the body. This replay rule is verified only
with mocks and remains unverified against the live API.
Validate complete streamed inputs against
the fixed schema before dispatch. Return results together in call order.
Chat Completions retains indexed tool calls and provider-specific fields
including Gemini signatures. Call IDs must be unique within a message.
Synthesize and echo absent IDs. UI approval IDs stay unique per run.
Chat Completions sends tool results as tool messages and
page images in a following user message. No provider-side tools are enabled.

- read_pages accepts from and to (20 pages, 60,000 characters).
  Close the page tag and mark truncated output with [truncated].
  search_document takes query and optional matchCase and wholeWord
  (50 hits). get_outline takes no arguments. list_annotations requires
  page. list_form_fields takes optional page. view_page takes page and
  returns PNG up to 1568 pixels on the long edge. Claude supports it by
  default. Compatible endpoints require images enabled.
- add_highlight takes page, quote and optional one-based occurrence, RGB
  byte triple color and note. Exact native matches reuse selection quads.
  Cached OCR snaps to whole words. add_comment takes page, text and optional
  anchorQuote. fill_form_field takes fieldId and value. The engine checks the published revision again before applying an edit.
  Resolve form fields and quote anchors before displaying a proposal. Match
  the normalized text of read_pages with a glyph map. Recheck the field or
  anchor, including context and quads, in the same engine closure as the edit.
  These use the same annotation and form operations, validation and undo history as the UI.
  Engine additions expose the lifetime, title, revision, page count,
  extraction permission, background reads and quote geometry. PDFium handles
  stay on the engine thread.
- Chat-only mode omits all tools, including actions. For oversized documents
  it can use the selection and outline only. For a document-free conversation
  no document tools or context are sent.

### Phase 5b panel requirements

- Treat all model, document and tool data as untrusted text, including
  thinking, titles, field names, values, descriptions, summaries and errors.
  Use limited Markdown with HTML disabled. Never use innerHTML or
  dangerouslySetInnerHTML. Render only alt text for images, including data
  URLs. Keep the CSP strict, with no inline scripts, unsafe-eval, remote
  content, automatic navigation or prefetch.
- Only valid citations are active by default. Ignore page numbers outside
  1..pageCount. Display full URLs as text. Any link activation must use
  the existing confirmation dialog showing the scheme, host and full query,
  limited to HTTP and HTTPS.
- Show one pending card per run for the latest awaitingApproval. Use name,
  input and resolved target fields, never description as the card. Include
  page, quote, surrounding context, occurrence, color swatch, entire note
  or comment, anchor quote and form label, kind, current and proposed values.
  Preview the intended highlight or comment on the page. Make control,
  bidi and zero-width characters visible. Provide an expander for any
  shortened content. Put quoted data in a plain box under a fixed Arno
  heading such as “The assistant proposes…”. Keep buttons outside, disable
  both after one click and never focus Approve by default or bind it to Enter.
  Remove the card on done, error or cancellation. A toolResult may arrive
  without a toolCall for invalid, unresolved or restricted operations.
- Apply edit events and preserve undo even after refusal. Discard partial
  text on refused. Indicate fallback switches and distinguish aiSpendLimit
  from aiRateLimited. Show the cutoff and limit notices above. Suggest a new
  conversation on model_context_window_exceeded.
- Keep provider and host visible at all times. Before the first non-loopback
  send, name the exact host and endpoint. Explain that sharing includes
  messages, file title or name, inline page text up to the budget, viewed
  page images, outline, annotations, comments, form names and values
  (including personal data), selection and current page. Restricted PDFs
  send no document content. Provider retention terms apply. Explain URL
  changes, revocation in settings and that exempt loopback servers can
  forward data elsewhere. Use aiRequestConsent for the actual decision.
- Use a password input, trim before submission and retain no key in JavaScript
  state or storage. Install the handler on a fresh channel before each send.
  Close chats when the panel or tab closes. Rust closes them on reload.

### Provider presets

The compatible base includes its API version. Append /models and
/chat/completions. Each supports streaming and function calls in the
vendor documentation. Tool reliability also depends on the chosen model.
The local test suite uses loopback mocks exclusively.

| Preset | Base URL | Behavior |
|---|---|---|
| Anthropic | https://api.anthropic.com | Native /v1/messages, version 2026-10-21, paginated /v1/models. |
| [OpenAI](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create) | https://api.openai.com/v1 | Indexed tool deltas and streamed usage. |
| [Gemini](https://ai.google.dev/gemini-api/docs/openai) | https://generativelanguage.googleapis.com/v1beta/openai | Compatible streaming and function calling. Preserve tool metadata. |
| [Ollama](https://docs.ollama.com/api/openai-compatibility) | http://localhost:11434/v1 | Streaming, stream_options and tools with capable models. |
| [LM Studio](https://lmstudio.ai/docs/developer/openai-compat/tools) | http://localhost:1234/v1 | [Streaming](https://lmstudio.ai/docs/developer/openai-compat/chat-completions) with model-dependent tool parsing. Prefer native tool support. |
| Custom | User-supplied | Chat-only by default. Enable tools only for servers that stream indexed calls. |

## UI

- React + TypeScript + Vite. State in small Zustand stores per concern (`src/stores/`): `tabs` (documents and Start tabs), `views` (page, zoom, rotation and sidebar per tab), `settings`, `recents`. Settings and recent files persist through `tauri-plugin-store` (`arno.json`), with debounced writes; the last page and zoom of each file live in its recent entry.
- Styling: plain CSS with design tokens as CSS custom properties (light and dark), CSS Modules per component. No component kit. Icons from `lucide-react`.
- The viewer is a virtualized continuous scroll: page offsets computed from `pages[]` sizes and zoom; only pages in or near the viewport mount. Zoom keeps the point under the cursor fixed. Layout, zoom and tile math (`src/viewer/layout.ts`, `zoom.ts`, `tiles.ts`, `plan.ts`) are pure functions with unit tests.
- **Render pipeline** (`src/viewer/`): each view plans its jobs from the visible range: quick low-resolution previews for visible pages that show nothing yet (when the sharp render is expected to take over 50 ms), then sharp visible pages or tiles, then tile backdrops, then the overscan. A `RenderQueue` keeps a few requests in flight. When planned work goes stale it advances the document's generation, aborts the old fetches and sends again what is still wanted. Late decodes are dropped, and a cancelled (409) render is normal, not an error. During a zoom gesture, pages stretch their last bitmap and request nothing until it settles. Above 8 MP a page becomes 1024px tiles over a 2 MP backdrop.
- Bitmaps live in two LRU caches sized in bytes, 192 MB for pages and 48 MB for thumbnails; evicted `ImageBitmap`s are closed. Thumbnails render in the engine's `thumbs` view with their own generation counter.
- Generation counters (`src/viewer/engine.ts`) live outside React for as long as the document is open, one per document view, so remounts and tab switches continue from the last value. A new counter starts at a microsecond clock and every bump is at least the clock, so a counter recreated for an open document (module reload) still starts above what the engine has seen. If a render comes back `cancelled` although the queue did not advance its generation, the engine is ahead and the queue bumps once to catch up.
- Renderers live outside React and survive StrictMode's double effects: cleanup calls `dispose()`, the next effect calls `resume()`.
- Engine errors with a document-wide meaning go through `src/app/documentErrors.ts`. `brokenPage` marks the page; it gets a placeholder and is never requested again. `docNotFound` reopens the file in its tab (once per 10 s, then the tab shows an error). `engineUnavailable` shows one error toast that asks for a restart. After a webview reload the engine has closed every document; the open paths and active tab are kept in `sessionStorage` and reopened.
- **Navigation** (`destinations.ts`, `history.ts`): link and outline destinations become scroll positions through the same layout math as rendering, honoring x, y and zoom. Each tab has a back/forward stack of locations (anchor, zoom, fit) for jumps from links, the outline, go to page, thumbnails and find; Alt+Left/Alt+Right and the mouse's back and forward buttons walk it. Jumps that share a tag (all hits of one find-bar opening) share one entry.
- **Find** (`src/find/`): a pure state machine (`findState.ts`) applies engine events tagged with their search, so a replaced or cancelled search cannot touch current results. A session per tab, outside React (`findSession.ts`), debounces typing by 150 ms, cancels the running search at the first keystroke through `startSearch`'s cleanup, and applies queued events once per animation frame. Hits draw per page under the text layer; their positions also draw as ticks on a canvas beside the scrollbar.
- Outlines are read once per document. Context menus are one at a time (`src/components/ContextMenu.tsx`), opened at the pointer or, for Shift+F10 and the Menu key, at the focused element; WebView2's own menu is suppressed outside text fields.
- Keyboard: one keymap (`src/shortcuts/bindings.ts`) with global, view and canvas scopes. A single window listener dispatches by focus (text field, composite widget, tab-modal or window-modal dialog). The shortcuts sheet is generated from the keymap.
- **Edits** (`src/document/edit.ts`, `src/stores/edits.ts`): every change to a document goes through `runEdit(docId, op, { action })`. It applies the engine's `EditResult` (per-page revisions, dirty, undo and redo labels) and turns a failure into copy from `errorText.ts`, chosen by error code and action (edit, annotate, fill, flatten, save, undo, print, and Organize's organize, output and import). Pages whose revision changed are announced through `onPagesChanged`: their bitmaps are dropped and their page data refreshes. Engine undo labels name PDF subtypes; `friendlyLabel` says what the tools call them.
- **Save, close and recovery** (`src/document/`): Save writes in place and Save as through the dialog plugin (`save.ts`). Closing a tab, quitting, or closing the window with unsaved documents goes through one prompt flow (`closeFlow.ts` is the pure part). Recovery copies the engine kept are offered on the Start screen (`recovery.ts`); one opened from there is marked "recovered" until saved. Notices for repaired, restricted and signed documents sit under the toolbar (`DocumentNotices.tsx`).
- **Page data** (`src/document/pageEdits.ts`): annotations and form fields per page, through the same `PageDataSource` as text runs and links: loaded for mounted pages, refreshed after an edit (a mounted page keeps its old list until the new one arrives), dropped for unmounted pages. Facts found along the way (an XFA form, signature fields) go to `useDocFacts`.
- **Annotate** (`src/annotate/`): per-tab tool, selection, editor and properties state, plus each tool's last style (persisted), in `store.ts`. Gestures, hit tests and geometry are pure functions with tests (`gesture.ts`, `geometry.ts`, `hit.ts`, `build.ts`). `AnnotationLayer` draws one focusable target per annotation on each page in Annotate mode, with handles for the selection and a ghost of a change until the page's list refreshes; a new annotation is selected once its page lists it (`whenListed`). Annotations the file locks, or whose style the engine refuses, explain why in their popover, tooltips and a toast. In Read mode, a text selection gets the quick-annotate bar (`QuickAnnotateBar.tsx`).
- **Comments panel** (`src/sidebar/Comments.tsx`, `commentList.ts`): reads every page's annotations through the shared source, one page at a time, and follows edits. Grouping, ordering and the filter are pure and tested. Choosing a comment switches to Annotate mode and selects it there.
- **Forms** (`src/forms/`): in Read mode, `FormLayer` puts a native control over each fillable field. Text fields are see-through: the page draws the value until the field is edited, then the control draws on white. List boxes use the PDF appearance until focused. Regeneration scrolls /TI to the selection, highlights it and paints visible rows from the top left using the DA size (12 for auto). Values commit through `runEdit` with the "fill" action. Tab and Shift+Tab follow tabOrder across pages. /Tabs R and C group rows and columns, S follows structure-tree object references, and the default is annotation array order (`fields.ts`). The form bar offers field highlights, Reset and Flatten, or says why the form can't be filled (XFA, permissions).
- **Signatures** (`src/signature/`): made in the web view on a canvas (drawn strokes, a typed name in an installed handwriting font, or a photo with its paper removed against the local paper brightness) and exported as a trimmed transparent PNG within the engine's stamp limits. Saved ones live in the settings store; session-only ones are never written. Placing one adds a Stamp with `imagePng`; Flatten into page makes it page content.
- **Page list changes** (`src/document/structure.ts`, `pageList.ts`, `pageListEvents.ts`, `followPages.ts`, `historyMirror.ts`; `src/viewer/structuralWindow.ts`, `remap.ts`): an edit that can reorder pages is sent with `structural: true`, which opens a structural window: any render or page read answered while it is open may show the new order under old indices, so it is dropped and asked again. When the `EditResult` carries `pages`, `applyEditOutcome` diffs the old and new lists by page id into a `PageListChange` (where each old index went, which pages turned), moves cached page and thumbnail bitmaps to their new indices (or drops them when the result can't be trusted index by index, as after inserting another file), and tells the `onPageListChange` listeners before the tab shows the new list. Listeners make everything keyed by page index follow its page: the view's page and scroll anchor, back/forward history, the selected annotation, broken pages, the recent entry's last page, Organize selections, page data and outlines; Find searches again. A page that went away maps to the page that took its place. `historyMirror.ts` keeps the UI's copy of the undo stack, so undo and redo of a rotation turn the right thumbnails at once. All of this is pure and tested.
- **Organize** (`src/organize/`): `OrganizeView` is a virtualized ARIA grid (rows mounted around the viewport plus the focused row) laid out by `gridLayout.ts`; thumbnails come from the `thumbs` view through `ThumbRenderer`, which re-plans when page revisions change. Selection and keyboard rules are pure (`selection.ts`); selections live per tab by page id (`store.ts`), so they survive moves, undo and redo. Reorder animates with FLIP (Web Animations, 250 ms standard ease). Page operations (`actions.ts`) are one `organize` edit each through `runEdit`; a signed document asks once per open document, and `permissions.ts` gives each disabled tool its reason. Output jobs (`jobs.ts`, state in `jobState.ts`) run through `runOrganizeJob` with progress and Cancel in one toast; closing a tab cancels its document's jobs, because the engine cancels them only when the document goes away. The engine has no merge job, so Merge extracts the document to the new file, opens it, inserts each file at its end and saves; Insert images makes a temporary PDF in the temp folder with the images-to-PDF job, inserts it and deletes it (the capability allows removing only `$TEMP/arno-insert-*.pdf`). Stamp dialogs preview by drawing the stamp over the engine's render with the engine's geometry (`stamps.ts`). The removed-content notice has a marked `HOOK(qpdf)` for Save clean copy, off until qpdf lands.
- **Print** (`src/print/`): `printDocument` shows the Windows print dialog over the main window, then the print thread spools the chosen pages; progress and Cancel show in one toast. On current Windows 11 the dialog itself is the system's modern print dialog, hosted by the shell.
- Window chrome: frameless window with Mica. The title bar uses `app-region: drag`, and `tauri-plugin-frame` answers `HTMAXBUTTON` over the maximize button for Snap Layouts (DESIGN 2.1).
- System font stack (`"Segoe UI Variable", "Segoe UI", system-ui, sans-serif` on Windows). No web font downloads.

## Packaging

- `pnpm tauri build` produces an NSIS installer. MSI is deferred. The installer downloads the WebView2 bootstrapper if needed. The main window is built explicitly from its configuration so startup can report WebView2 and PDFium errors in a native Windows message box. PDFium is shipped as a Tauri resource next to the binary.
- `scripts/fetch-pdfium.ps1` downloads a pinned release from bblanchon/pdfium-binaries, verifies its SHA-256, and extracts it to `src-tauri/vendor/pdfium/`. The pinned version must match the `pdfium-render` feature flag for that PDFium API version.
- `pnpm fetch-qpdf` verifies the official Windows x64 archive, runtime files and Apache license by SHA-256. Bundle the CLI, DLLs and Apache license under `qpdf/`, GPLv3 in `LICENSE` and the GCC exception and winpthreads notices under `licenses/`. Run this helper as a separate process.
- File association for `.pdf`, single-instance (a second launch opens the file as a new tab in the running window).

## Decisions log

| Date | Decision | Why |
|---|---|---|
| 2026-12-17 | Tauri 2 over Electron | Uses the OS web view; installer tens of MB instead of 100+. |
| 2026-12-17 | PDFium as the single rendering engine | Chrome's renderer is fast, robust on broken files and BSD licensed. Phase 2 uses lopdf as a low-level PDF object codec for writing. |
| 2026-12-17 | GPL-3.0-or-later | Forks that are distributed stay open, which matches the project's purpose. |
| 2026-12-17 | One engine thread with priority scheduling | PDFium is single-threaded; avoids lifetime and locking problems; keeps scrolling responsive. |
| 2026-12-17 | PNG over the async render scheme | Lower median WebView2 time at both measured sizes and lossless text edges. |
| 2026-12-17 | `tauri-plugin-frame` for the caption buttons | wry's windowed WebView2 can't report `HTMAXBUTTON`, which Snap Layouts needs. The plugin places a native child window over the maximize button (MIT). |
| 2026-12-17 | Text layer picks one of three system faces per run | One stretched face drifts inside a run when its widths differ from the document's font; choosing the closest of sans, serif and mono keeps selection edges on the glyphs without shipping fonts. |
| 2026-12-17 | Generation counters start at a microsecond clock | A counter recreated for an open document (module reload, HMR) must not start below the engine's last value; the engine would cancel every request. |
| 2026-12-17 | The session survives a webview reload through `sessionStorage` | The engine closes all documents when the page reloads; reopening the same paths beats leaving tabs pointing at dead document ids. |
| 2026-12-17 | Rust owns assistant settings, credentials and native transcripts. | Windows Credential Manager keeps secrets out of settings. Provider-native history preserves thinking signatures and tool metadata. |
| 2026-12-17 | Background document slices and per-call approval | Main renders keep priority. Approved edits share the engine's permission checks and undo stack. |
