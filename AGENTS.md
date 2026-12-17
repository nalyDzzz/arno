# Working on Recto

Recto is an open-source, lightweight Adobe Acrobat replacement: Tauri 2 (Rust) + React/TypeScript + PDFium. License: GPL-3.0-or-later. Read `docs/ARCHITECTURE.md` before changing structure, and `docs/ROADMAP.md` for scope.

## Layout

```
src/                 React + TypeScript UI (Vite)
  lib/api/           the only place the UI calls Tauri (typed wrappers + shared types)
src-tauri/           Rust core (Tauri app)
  src/engine/        PDFium ownership: engine thread, documents, rendering, text
  src/commands/      #[tauri::command] handlers (thin: validate, forward to engine)
  vendor/            downloaded PDFium binaries (gitignored, fetched by script)
scripts/             dev scripts (PowerShell on Windows)
fixtures/            small PDFs used by tests, plus the script that generates them
docs/                architecture, roadmap, design
```

## Commands

```powershell
pnpm install
pnpm fetch-pdfium                 # once, and after the pinned version changes
pnpm fetch-qpdf                   # once, and after the qpdf pin changes
pnpm tauri dev                    # run the app
pnpm typecheck; pnpm lint; pnpm test
cargo fmt --manifest-path src-tauri/Cargo.toml
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml
pnpm tauri build                  # release installer
```

If a command listed here does not exist yet, add it (package.json script) rather than working around it.

## Rules

- Every PDFium call runs on the engine thread. Never call PDFium from a Tauri command thread, an async task, or the UI. See ARCHITECTURE.
- The UI never parses PDF bytes. It asks the Rust core.
- The UI reaches Rust only through `src/lib/api/`. Rust types crossing IPC use `#[serde(rename_all = "camelCase")]`; mirror them in `src/lib/api/types.ts`.
- Errors crossing IPC are `{ code, message }` with a stable `code` the UI can branch on.
- No network access at runtime except AI providers the user configures. No telemetry, ever.
- New source files start with `// SPDX-License-Identifier: GPL-3.0-or-later` (or the comment syntax of that language).
- New dependencies: prefer small, maintained, license-compatible with GPL-3.0 (MIT, Apache-2.0, BSD, MPL-2.0, ISC, Zlib). Say why in the commit message. Never add a GPL-incompatible or proprietary dependency.
- Keep the app light. Do not add a UI component kit, CSS-in-JS runtime, or a second PDF engine without an ARCHITECTURE change.

## Quality bar before each commit

- `cargo fmt`, `cargo clippy -D warnings`, `cargo test` pass for Rust changes.
- `pnpm typecheck`, `pnpm lint`, `pnpm test` pass for UI changes.
- New behavior has a test where it is reasonably testable (Rust logic always; UI logic such as zoom math, virtualization, stores).

## Git

- Work on the branch you were given. Do not merge into `main`, rebase `main`, force-push, or rewrite history; the orchestrator merges.
- Commit small and often, one logical change per commit, using Conventional Commits: `feat(engine): render page regions`, `fix(viewer): ...`, `chore(deps): ...`, `docs: ...`, `test: ...`.
- Stage explicit paths (`git add <paths>`), not `git add -A`, and check `git status` before committing. Never commit `node_modules/`, `target/`, `src-tauri/vendor/`, secrets, or large binaries (fixture PDFs must stay small, under ~200 KB each).
- Leave the tree clean (everything committed) when you finish, and report your branch name and final commit hash.

## Environment

Windows 11, PowerShell. Use forward-slash or properly quoted paths. WebView2 is the web view; target modern Chromium features only.

## Testing on this machine

This is the maintainer's everyday computer, with their own browser, files and apps open.

- When you drive the app with synthetic input or screenshots, act only on Recto's own window. Before any drag, drop, click or keystroke, confirm the target window is Recto; never let input land in another application.
- Do not open external URLs in the user's browser. Test external links up to the confirmation dialog, or stub the opener.
- Take screenshots of Recto's window only, not the whole desktop, and delete any capture that shows other apps.
- Never change the user's system settings (default apps, Windows personalization, accessibility options). If a test needs one, report it instead.
- Install builds only in temporary locations and remove them afterwards; close every Recto process you started.
