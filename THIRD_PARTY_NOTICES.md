# Third-party notices

## PDFium

Recto ships PDFium 160.0.8179.0 for Windows x64, copyright 2014 The PDFium Authors
(BSD-3-Clause), from [bblanchon/pdfium-binaries, chromium/8179](https://github.com/bblanchon/pdfium-binaries/releases/download/chromium%2F8179/pdfium-win-x64.tgz).
The SHA-256 pin was established on the first download (trust on first use).

    836A77C9053F624839C66010CDDEA7B675628A36B8831D2330178BB169D241B6

The installer includes the archive's unmodified `LICENSE` (packaging, MIT) and
`licenses/` directory under `pdfium/`. See `licenses/pdfium.txt` for the full PDFium
license, disclaimer and additional terms. The remaining files include notices for
Abseil, AGG, Dragonbox, fast_float, FreeType, HarfBuzz, Highway, ICU, Little CMS,
libjpeg-turbo and IJG, libpng, LLVM libc, OpenJPEG, simdutf and zlib.
For source builds these files are in `src-tauri/vendor/pdfium/` after `pnpm fetch-pdfium`.

## Other components

- Tauri, its API, CLI and dialog plugin, and pdfium-render (MIT or Apache-2.0)
- React, React DOM, Vite, Vitest, ESLint, typescript-eslint and Prettier (MIT)
- TypeScript (Apache-2.0)
- Fixture generation only uses ReportLab (BSD), Pillow (MIT-CMU) and pikepdf (MPL-2.0).

Exact versions and transitive dependencies are recorded in `src-tauri/Cargo.lock`
and `pnpm-lock.yaml`. Fixture tools are pinned in `fixtures/requirements.txt`.
