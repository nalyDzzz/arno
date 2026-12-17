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

Rust request panics are caught on the worker. The request fails with `internal`, and the affected document and its searches are discarded. A disconnected engine reports `engineUnavailable` and requires a restart. Native faults cannot be recovered by Rust unwinding. On main webview load, the app queues closure of all documents and cancellation of all searches before the new UI submits work.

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

In the UI (`src/viewer/TextLayer.tsx`, `textLayout.ts`, `textMeasure.ts`), text and links are fetched only for mounted pages, with the main view's generation, and cached per page (200 pages, least recently used first). Every length is written as `calc(var(--s) * Npx)`, with `--s` (CSS pixels per point) set once per page, so zooming changes one custom property instead of every span. Each run is measured once on an `OffscreenCanvas` in three faces (Arial, Times New Roman, Courier New), and the face that needs the least stretch is used, so selection edges stay close to the glyphs. The ink of `text.trimEnd()` is scaled to `width`, and the CSS baseline is moved onto `baseline`. A `<br>` follows every `eol` run: Chromium's copy serializer emits line breaks for `<br>` but not for positioned blocks.

Native selection over absolutely positioned spans needs two helpers (`textSelection.ts`). While selecting, an "end of content" element covers the layer behind the spans, as in PDF.js, so moving over empty space does not jump the selection to the start or end of the page. A press on empty page space, or on a link lying over text, puts the caret at the nearest run (`textHit.ts`) and extends the selection by hand until release. A link is followed only by a click that did not move.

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
- Save writes to a temporary file in the same folder, then atomically replaces the original. Incremental save (append-only) is the default, so existing digital signatures over earlier revisions stay intact; a full rewrite is used only for "Save As optimized" and page reorganization that requires it.
- Annotations are standard PDF annotation objects (Highlight, Underline, StrikeOut, Text, Ink, Square, Circle, Line, FreeText, Stamp), so other readers show them.
- Encryption, repair and structural optimization use qpdf, added in phase 3.

## UI

- React + TypeScript + Vite. State in small Zustand stores per concern (`src/stores/`): `tabs` (documents and Start tabs), `views` (page, zoom, rotation and sidebar per tab), `settings`, `recents`. Settings and recent files persist through `tauri-plugin-store` (`recto.json`), with debounced writes; the last page and zoom of each file live in its recent entry.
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
- Window chrome: frameless window with Mica. The title bar uses `app-region: drag`, and `tauri-plugin-frame` answers `HTMAXBUTTON` over the maximize button for Snap Layouts (DESIGN 2.1).
- System font stack (`"Segoe UI Variable", "Segoe UI", system-ui, sans-serif` on Windows). No web font downloads.

## Packaging

- `pnpm tauri build` produces an NSIS installer. MSI is deferred. The installer downloads the WebView2 bootstrapper if needed. The main window is built explicitly from its configuration so startup can report WebView2 and PDFium errors in a native Windows message box. PDFium is shipped as a Tauri resource next to the binary.
- `scripts/fetch-pdfium.ps1` downloads a pinned release from bblanchon/pdfium-binaries, verifies its SHA-256, and extracts it to `src-tauri/vendor/pdfium/`. The pinned version must match the `pdfium-render` feature flag for that PDFium API version.
- File association for `.pdf`, single-instance (a second launch opens the file as a new tab in the running window).

## Decisions log

| Date | Decision | Why |
|---|---|---|
| 2026-12-17 | Tauri 2 over Electron | Uses the OS web view; installer tens of MB instead of 100+. |
| 2026-12-17 | PDFium as the single engine | Chrome's renderer: fast, robust on broken files, BSD license, also edits and saves. PDF.js would need a second engine for writing; MuPDF is AGPL. |
| 2026-12-17 | GPL-3.0-or-later | Forks that are distributed stay open, which matches the project's purpose. |
| 2026-12-17 | One engine thread with priority scheduling | PDFium is single-threaded; avoids lifetime and locking problems; keeps scrolling responsive. |
| 2026-12-17 | PNG over the async render scheme | Lower median WebView2 time at both measured sizes and lossless text edges. |
| 2026-12-17 | `tauri-plugin-frame` for the caption buttons | wry's windowed WebView2 can't report `HTMAXBUTTON`, which Snap Layouts needs. The plugin places a native child window over the maximize button (MIT). |
| 2026-12-17 | Text layer picks one of three system faces per run | One stretched face drifts inside a run when its widths differ from the document's font; choosing the closest of sans, serif and mono keeps selection edges on the glyphs without shipping fonts. |
| 2026-12-17 | Generation counters start at a microsecond clock | A counter recreated for an open document (module reload, HMR) must not start below the engine's last value; the engine would cancel every request. |
| 2026-12-17 | The session survives a webview reload through `sessionStorage` | The engine closes all documents when the page reloads; reopening the same paths beats leaving tabs pointing at dead document ids. |
