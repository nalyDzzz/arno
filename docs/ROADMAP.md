# Roadmap

Milestones are merged to `main` in order. Each one leaves the app usable.

## Phase 0: Foundation
- [x] Tauri 2 + React + TypeScript scaffold, lint/format/test tooling
- [x] PDFium fetched by script, loaded at runtime, bundled in the installer
- [x] Engine thread, open document, render one page end to end
- [x] Design direction, tokens and reader mockup

## Phase 1: Reader
- [x] Tabs, open via dialog, drag and drop, command line and file association (single instance)
- [x] Virtualized continuous scroll, zoom (fit width, fit page, presets, Ctrl+wheel, pinch), rotate view
- [x] Tiled rendering at high zoom, render cache, stale-request dropping
- [x] Text layer: selection, copy
- [x] Links: internal jumps and external URLs (confirm before opening)
- [x] Sidebar: thumbnails, outline/bookmarks
- [x] Find in document with hit navigation
- [x] Password-protected files
- [x] Recent files, remember last page per file, light/dark/system theme
- [x] Print (Windows print dialog)
- [x] Keyboard shortcuts that match common readers

## Phase 2: Annotate, forms, sign
- [x] Highlight, underline, strikeout from text selection
- [x] Sticky notes and comments panel
- [x] Freehand ink, rectangles, ellipses, lines, arrows
- [x] Text boxes
- [x] Form filling (text, checkbox, radio, dropdown, list), flatten in place
- [x] Flatten on export (save a flattened copy)
- [x] Signatures: draw, type, image; saved signature library
- [x] Undo/redo, save (incremental), save as

## Phase 3: Organize
- [x] Page grid: reorder by drag, rotate, delete, duplicate, insert blank
- [x] Merge files, insert pages from another file, extract pages, split
- [x] Images to PDF, PDF pages to images
- [ ] Compress (image downsampling, object streams): engine done (qpdf), UI not wired yet
- [ ] Password protect / remove known password (qpdf): engine done, UI not wired yet
- [ ] Save clean copy and Repair (qpdf): engine done, UI hook marked `HOOK(qpdf)`
- [x] Watermark, header/footer, page numbers

## Phase 4: Edit and power tools
- [ ] Add text and images to pages
- [ ] Edit existing text (in-place where fonts allow, matched-font replacement otherwise)
- [ ] True redaction (remove underlying text, images and vector content)
- [ ] OCR scanned pages into an invisible text layer: Windows engine done ("make searchable"), UI not wired yet; macOS Vision / Tesseract later
- [ ] Compare two PDFs
- [ ] Certificate-based digital signatures

## Phase 5: AI assistant (bring your own provider)
- [ ] Provider settings: Anthropic, OpenAI, Google, OpenAI-compatible (Ollama, LM Studio); keys in OS keychain: backend done (phase 5a), settings UI not built
- [ ] Chat with the document, answers cite pages
- [ ] Summarize, explain selection, rewrite/draft text
- [ ] Assistant actions through the same commands as the UI (highlight, comment, fill forms, redact), each shown for approval
- [ ] Optional MCP server so external agents can drive Recto

## Next up (deferred from the first build, 2026-12-17)

- Wire the finished engines into the UI: Compress, Password protect / remove, Save clean copy (the `HOOK(qpdf)` in `DocumentNotices.tsx`), Repair, and Make searchable.
- Assistant panel and provider settings UI (phase 5b), following the UI rules in `docs/reviews/2026-12-17-ai-core.md` and ARCHITECTURE; verify against a real provider and click through the native consent dialog.
- Run "Save flattened copy" through a qpdf rewrite so the copy keeps no earlier revisions.
- An app-wide error boundary, so one render error cannot blank the window; reasons on disabled menu items.
- Engine gaps the Organize UI worked around: a merge job, an insert-images job, a `certified` flag, cancelling jobs on document close, a stamp preview command, and replacing an existing output after the user confirmed it.
## Later
- macOS and Linux builds
- Accessibility audit, localization
