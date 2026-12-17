# Recto

A lightweight, open-source PDF reader and editor for people who are tired of paywalls.

Recto aims to cover what most people actually use Adobe Acrobat for (reading, annotating, filling and signing forms, organizing pages, redacting, OCR, and an optional AI assistant) in a desktop app that installs in tens of megabytes, not gigabytes. Every feature is free. There is no paid tier.

> **Status:** pre-alpha, under active development. Windows first; macOS and Linux later.

## Planned features

1. **Read:** tabs, fast scrolling and zoom, thumbnails, bookmarks, search, text selection, dark mode, printing, default PDF app.
2. **Annotate and sign:** highlights, comments, freehand ink, shapes, text boxes, form filling, drawn/typed/image signatures. Saved as standard PDF annotations that any reader can show.
3. **Organize:** merge, split, reorder, rotate, delete and insert pages, images to PDF, compression, passwords, watermarks, page numbers.
4. **Edit and power tools:** add and edit text and images, true redaction, OCR for scanned documents, compare two versions.
5. **AI assistant (optional, bring your own provider):** Anthropic, OpenAI, Google, or any OpenAI-compatible endpoint including local models through Ollama or LM Studio. Nothing leaves your machine unless you configure a cloud provider.

See [docs/ROADMAP.md](docs/ROADMAP.md) for detail and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for how it is built.

## Built with

- [Tauri 2](https://tauri.app/): Rust core with the operating system's own web view, so no bundled browser.
- [PDFium](https://pdfium.googlesource.com/pdfium/) (the PDF engine in Chrome) through [`pdfium-render`](https://crates.io/crates/pdfium-render).
- React and TypeScript for the interface.

## Development

Requirements: Rust (stable, MSVC toolchain on Windows), Node.js 22+, pnpm, and WebView2 (preinstalled on Windows 11).

```powershell
pnpm install
pnpm fetch-pdfium      # downloads the pinned PDFium build into src-tauri/vendor/
pnpm tauri dev
```

Contributor conventions are in [AGENTS.md](AGENTS.md).

## License

Recto is free software under the [GNU General Public License v3.0 or later](LICENSE). Anyone may use, study, change and share it; distributed modifications must stay under the same license.

Third-party components keep their own licenses (PDFium is BSD-3-Clause). See `THIRD_PARTY_NOTICES.md` once it exists.
