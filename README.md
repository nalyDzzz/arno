# Arno

A lightweight, open-source PDF reader and editor for people who are tired of paywalls.

Arno aims to cover what most people actually use Adobe Acrobat for (reading, annotating, filling and signing forms, organizing pages, redacting, OCR, and an optional AI assistant) in a desktop app that installs in tens of megabytes, not gigabytes. Every feature is free. There is no paid tier.

![Arno showing a page with a river map, with page thumbnails in the sidebar](docs/images/reader.png)

**Download:** get the Windows x64 installer from the [latest release](https://github.com/nalyDzzz/arno/releases/latest). The installer is not code-signed yet, so Windows SmartScreen may warn you the first time; choose **More info → Run anyway**.

The project was called Recto until 2026-12-18.

> **Status (first build, Windows x64):** a working reader, annotator and page organizer.
> Read with tabs, zoom, thumbnails, bookmarks, search, text selection, dark mode and printing.
> Annotate with highlights, comments, ink, shapes and text boxes; fill and flatten forms; sign with drawn, typed or image signatures.
> Organize pages (reorder, rotate, delete, duplicate, insert), merge, split, extract, convert images, and add watermarks, headers and page numbers. Saves are incremental with undo and crash recovery.
> Engines for compression, passwords, clean copies, repair, making scans searchable (OCR) and the bring-your-own-provider AI assistant are built and tested but not yet in the interface. See [Next up](docs/ROADMAP.md#next-up-deferred-from-the-first-build-2026-12-17).

## Screenshots

![Annotate mode with yellow and green highlights, a red freehand loop, a blue text box and a sticky note, listed in the Comments panel](docs/images/annotate.png)

Annotate with highlights, notes, freehand ink and text boxes. Every comment is listed in the sidebar.

![Organize mode showing all eleven pages of a document as a grid of thumbnails](docs/images/organize.png)

Organize pages in a grid: reorder, rotate, delete, duplicate, insert and extract.

![The reader in dark mode, showing an illustrated cover page](docs/images/dark.png)

Dark mode for the interface. Pages keep their own colors unless you turn on dark pages.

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

Use Windows 11 x64 with WebView2, rustup and the MSVC C++ build tools with a Windows SDK.
The repo pins Rust 1.99.0, including rustfmt and Clippy. Use Node.js 24 and pnpm 11.
The PDFium and qpdf fetchers use Windows PowerShell, curl.exe and tar.exe.

```powershell
pnpm install --frozen-lockfile
pnpm fetch-pdfium      # once, and after a PDFium pin change
pnpm fetch-qpdf                   # once, and after the qpdf pin changes
pnpm tauri dev
```

Choose **Open** and select `fixtures/text.pdf`. The password for `fixtures/password.pdf`
is `recto`. The checked-in PDFs are enough to run the tests. To regenerate them, install
`fixtures/requirements.txt` in a Python 3.12 virtual environment and run
`python fixtures/generate.py`. Encryption generates fresh salts.

```powershell
pnpm typecheck
pnpm lint
pnpm test
cargo fmt --manifest-path src-tauri/Cargo.toml --check
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml
pnpm tauri build
```

Find the per-user NSIS installer in `src-tauri/target/release/bundle/nsis/`.
WebView2 must be present on the target machine. The installer includes the pinned
PDFium DLL, qpdf command-line tools and their licenses. For the optional WebView2 benchmark, see
[Rendering transport](docs/ARCHITECTURE.md#rendering-transport).

Contributor conventions are in [AGENTS.md](AGENTS.md).

## License

Arno is free software under the [GNU General Public License v3.0 or later](LICENSE). Anyone may use, study, change and share it; distributed modifications must stay under the same license.

Third-party components keep their own licenses (PDFium is BSD-3-Clause). See [third-party notices](THIRD_PARTY_NOTICES.md).
