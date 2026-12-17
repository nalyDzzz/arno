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

## qpdf

Recto ships [qpdf 12.4.3 for Windows x64](https://github.com/qpdf/qpdf/releases/tag/v12.4.3)
under the Apache License, Version 2.0. Copyright (c) 2005–2021 Jay Berkenbilt
and (c) 2022–2026 Jay Berkenbilt and Manfred Holger. The installer includes
the full license in `qpdf/LICENSE.txt`. The executable and qpdf30.dll come
from the unmodified official mingw64 archive (SHA-256 below), together with
the GCC runtime libraries libgcc and libstdc++ (GPLv3 with GCC Runtime
Library Exception) and MinGW-w64 winpthreads. The installer includes GPLv3
in `LICENSE`, the [GCC Runtime Library Exception 3.1](https://github.com/gcc-mirror/gcc/blob/releases/gcc-15.1.0/COPYING.RUNTIME)
in `licenses/GCC-RUNTIME.txt` and the [winpthreads notices and licenses](https://github.com/mingw-w64/mingw-w64/blob/v13.0.0/mingw-w64-libraries/winpthreads/COPYING)
in `licenses/winpthreads.txt`.

    A57BCFB65B55586401A53A70A723C5AB831CBFCD88333ED230E401BA10B885FB

## Other components

- Tauri, its API, CLI and dialog plugin, pdfium-render, image, png, serde, serde_json and serde_urlencoded (MIT or Apache-2.0)
- React, React DOM, Scheduler, Tokio, Vite, Vitest, ESLint, typescript-eslint and Prettier (MIT)
- TypeScript (Apache-2.0)
- Fixture generation only uses ReportLab (BSD), Pillow (MIT-CMU) and pikepdf (MPL-2.0).

Exact versions and transitive dependencies are recorded in `src-tauri/Cargo.lock`
and `pnpm-lock.yaml`. Fixture tools are pinned in `fixtures/requirements.txt`.

## MIT license for direct runtime components

- React, React DOM and Scheduler. Copyright (c) Meta Platforms, Inc. and affiliates.
- Tauri and its JS API and dialog plugin. Copyright (c) 2017 - Present Tauri Apps Contributors.
- Dialog plugin. Copyright 2019-2022, The Tauri Programme in the Commons Conservancy.
- pdfium-render by Alastair Carey.
- image by the image-rs developers.
- png. Copyright (c) 2015 nwin.
- serde, serde_json and serde_urlencoded. Copyright (c) 2016 Anthony Ramine for serde_urlencoded.
- Tokio. Copyright (c) Tokio Contributors.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
