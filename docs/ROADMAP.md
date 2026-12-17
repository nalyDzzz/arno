# Roadmap

Milestones are merged to `main` in order. Each one leaves the app usable.

## Phase 0: Foundation
- [x] Tauri 2 + React + TypeScript scaffold, lint/format/test tooling
- [x] PDFium fetched by script, loaded at runtime, bundled in the installer
- [x] Engine thread, open document, render one page end to end
- [ ] Design direction, tokens and reader mockup

## Phase 1: Reader
- [ ] Tabs, open via dialog, drag and drop, command line and file association (single instance)
- [ ] Virtualized continuous scroll, zoom (fit width, fit page, presets, Ctrl+wheel, pinch), rotate view
- [ ] Tiled rendering at high zoom, render cache, stale-request dropping
- [ ] Text layer: selection, copy
- [ ] Links: internal jumps and external URLs (confirm before opening)
- [ ] Sidebar: thumbnails, outline/bookmarks
- [ ] Find in document with hit navigation
- [x] Password-protected files
- [ ] Recent files, remember last page per file, light/dark/system theme
- [ ] Print
- [ ] Keyboard shortcuts that match common readers

## Phase 2: Annotate, forms, sign
- [ ] Highlight, underline, strikeout from text selection
- [ ] Sticky notes and comments panel
- [ ] Freehand ink, rectangles, ellipses, lines, arrows
- [ ] Text boxes
- [ ] Form filling (text, checkbox, radio, dropdown), flatten on export
- [ ] Signatures: draw, type, image; saved signature library
- [ ] Undo/redo, save (incremental), save as

## Phase 3: Organize
- [ ] Page grid: reorder by drag, rotate, delete, duplicate, insert blank
- [ ] Merge files, insert pages from another file, extract pages, split
- [ ] Images to PDF, PDF pages to images
- [ ] Compress (image downsampling, object streams)
- [ ] Password protect / remove known password (qpdf)
- [ ] Watermark, header/footer, page numbers

## Phase 4: Edit and power tools
- [ ] Add text and images to pages
- [ ] Edit existing text (in-place where fonts allow, matched-font replacement otherwise)
- [ ] True redaction (remove underlying text, images and vector content)
- [ ] OCR scanned pages into an invisible text layer (Windows OCR / macOS Vision / Tesseract)
- [ ] Compare two PDFs
- [ ] Certificate-based digital signatures

## Phase 5: AI assistant (bring your own provider)
- [ ] Provider settings: Anthropic, OpenAI, Google, OpenAI-compatible (Ollama, LM Studio); keys in OS keychain
- [ ] Chat with the document, answers cite pages
- [ ] Summarize, explain selection, rewrite/draft text
- [ ] Assistant actions through the same commands as the UI (highlight, comment, fill forms, redact), each shown for approval
- [ ] Optional MCP server so external agents can drive Recto

## Later
- macOS and Linux builds
- Accessibility audit, localization
