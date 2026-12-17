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
- The engine runs a small scheduler: **interactive** work (render of visible pages, open, text for a visible page) always goes before **background** work (thumbnails, search, prefetch). Long jobs such as search run one page per slice, then yield, so scrolling never waits on a search.
- Render requests carry a generation number per document view. When the UI scrolls past, stale renders are dropped instead of drawn. The engine should treat the render queue as "latest wins" (LIFO within interactive), since the newest request is the one on screen.
- PDFium is loaded dynamically from the app's bundled resources (`pdfium.dll` on Windows), falling back only in debug builds to the pinned DLL under `src-tauri/vendor/pdfium/bin`. Never search the system DLL path.

Keep the `thread_safe` feature of `pdfium-render` 0.9.7 enabled even with a single worker. Without it the Windows x64 fixture tests faulted loading the first page (0xc0000005). The wrapper also uses a process-global binding, so tests share one engine.

If one engine thread is ever too slow, the planned extension is N engine threads, each with its own `Pdfium` binding and its own copy of the document opened read-only for rendering. Not before measurements say so.

### Rendering transport

Page pixels do not go through JSON IPC. A custom URI scheme handler (`recto://`, which WebView2 sees as `http://recto.localhost/`) answers render requests asynchronously:

```
recto://localhost/render/{docId}/{pageIndex}?scale={s}&gen={g}[&view=main|thumbs][&x=&y=&w=&h=]
```

- `view` (default `main`) names an independent generation counter per document. The main page view and the thumbnail strip each advance their own generation, so scrolling the page view never cancels thumbnails and vice versa. Thumbnail renders are background work regardless of scale. (Added for phase 1; until it lands, one counter per document.)

- `scale` is device pixels per PDF point (so DPR is already included by the UI).
- The optional `x,y,w,h` is a tile in device pixels of the page at that scale. The UI renders whole pages at normal zoom and switches to tiles above a size cap, so 400% zoom stays sharp without allocating a 100 MB bitmap.
- Whole-page dimensions are rounded to the nearest device pixel. A tile must be entirely inside the result. The engine limits destination bitmaps to 16,777,216 pixels and virtual dimensions to 1,000,000 pixels per axis. It uses a translated page origin and a tile-sized bitmap to preserve form data.
- Success is a lossless RGBA PNG (`image/png`, `png` crate, `Compression::Fastest`), encoded on a blocking task after PDFium returns owned pixels. The UI passes a Blob to `createImageBitmap`, draws it and closes it. Errors are JSON `AppError` objects, including 409 for superseded renders. Responses use `Cache-Control: no-store`.
- Scales up to 0.35 are background work (thumbnail heuristic until explicit prefetch scheduling). One open document currently corresponds to one view. Share a generation across its visible pages and tiles, then increment on viewport changes. The engine checks before and after rendering. The UI also aborts old fetches and ignores late decodes.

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

## IPC contract (phase 1)

Commands are `async`, return `Result<T, AppError>`, and are wrapped one-to-one in `src/lib/api/`. Field names below are as the UI sees them (camelCase).

```ts
type DocId = string;

interface AppError { code: ErrorCode; message: string }
type ErrorCode =
  | "passwordRequired" | "invalidPassword" | "fileNotFound" | "invalidPdf"
  | "unsupported" | "io" | "docNotFound" | "pageOutOfRange" | "cancelled" | "internal";

interface PageInfo { width: number; height: number; rotation: 0 | 90 | 180 | 270; label?: string }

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
getPageText(docId: DocId, pageIndex: number): Promise<{ runs: TextRun[] }>
  interface TextRun { text: string; x: number; y: number; width: number; height: number;
                      fontSize: number; angle: number; eol: boolean }
  // Runs are in reading order. `angle` is degrees clockwise relative to the displayed page.
  // `eol` marks the last run of a line, so the UI can insert a line break and copied text keeps its lines.
  // Spaces between runs on the same line are kept inside `text`.
getPageLinks(docId: DocId, pageIndex: number): Promise<PageLink[]>
  interface PageLink { rect: Rect; dest?: Destination; uri?: string }
  interface Rect { x: number; y: number; width: number; height: number }
searchDocument(docId: DocId, query: string, opts: { matchCase: boolean; wholeWord: boolean },
               onEvent: Channel<SearchEvent>): Promise<SearchId>
  type SearchEvent =
    | { kind: "hits"; pageIndex: number; hits: { rects: Rect[]; snippet: string }[] }
    | { kind: "progress"; pagesSearched: number; pageCount: number }
    | { kind: "done"; totalHits: number }
cancelSearch(searchId: SearchId): Promise<void>

// Launching with files (file association, "Open with", command line) and single instance:
takeLaunchPaths(): Promise<string[]>   // PDF paths given at startup; returns them once, then []
event "open-paths": { paths: string[] } // a second launch forwarded its PDF paths to this window
```

Streaming results use `tauri::ipc::Channel`. Later phases extend this contract here first, then in code.

Ownership while phase 1 is built in parallel: the engine work owns `src-tauri/src/engine/`, `src-tauri/src/commands/`, and `src/lib/api/index.ts` + `types.ts` (wrappers for every command above). The UI work owns the rest of `src/`, and adds new API helpers only as new files under `src/lib/api/` (for example the launch-paths listener).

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
- Bitmaps live in two LRU caches sized in bytes, 192 MB for pages and 48 MB for thumbnails; evicted `ImageBitmap`s are closed. Until the engine's `view=thumbs` lands, thumbnails share the document's generation: they never advance it, and retry when cancelled (`SEPARATE_THUMBNAIL_VIEW` in `src/viewer/engine.ts`).
- Renderers live outside React and survive StrictMode's double effects: cleanup calls `dispose()`, the next effect calls `resume()`.
- Keyboard: one keymap (`src/shortcuts/bindings.ts`) with global, view and canvas scopes. A single window listener dispatches by focus (text field, composite widget, tab-modal or window-modal dialog). The shortcuts sheet is generated from the keymap.
- Window chrome: frameless window with Mica. The title bar uses `app-region: drag`, and `tauri-plugin-frame` answers `HTMAXBUTTON` over the maximize button for Snap Layouts (DESIGN 2.1).
- System font stack (`"Segoe UI Variable", "Segoe UI", system-ui, sans-serif` on Windows). No web font downloads.

## Packaging

- `pnpm tauri build` produces an NSIS installer. MSI is deferred. WebView2 must already be installed (Windows 11). PDFium is shipped as a Tauri resource next to the binary.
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
