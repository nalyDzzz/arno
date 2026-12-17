# Review: phase 1 reader engine (35a4516..9dc8070)

Reviewer: Claude Opus 5.5 (cross-model review of GPT-6.3 Astra's work). Findings 1–6 confirmed by running scratch PDFs in a release build. No blockers.

1. **Important — separate lines merge into one run when PDFium emits no CR/LF.** `text.rs` merge test only compares the horizontal gap; the next line's first glyph overlaps horizontally (negative gap) and merges; no baseline check. Hyphenated paragraph came out as one run `"This is an exam\u{2}ple of hyphen"` (h=25.1, two lines); a separate BT block 20 pt lower was absorbed too. Fix: end the run (with `eol`) when the glyph's perpendicular centre moves more than ~0.5 × size from the run's, or it jumps backwards along the baseline (`next.left < line.right - size`).
2. **Important — run box height depends on letter content.** Tight glyph boxes are unioned in both axes: 12 pt lines gave h=6.5 ("aceo mnr suv", top at x-height), 8.7 ("Name"), 11.3 ("Typography Q"). The UI cannot place spans consistently. Fix: tight along the baseline, font ascent/descent (loose char box) perpendicular; or add the baseline origin (`FPDFText_GetCharOrigin`) to `TextRun`.
3. **Important — search output and cost unbounded.** "e" over 500 dense pages: 577,500 hits, 102 MB JSON through the Channel, 23.6 s release; mostly snippets (`get_char_near_point` + ~90 FFI char reads per hit ≈ 52M calls). Fix: cap hits per page and in total, report truncation in `done`; build snippets from one `FPDFText_GetText` per page indexed by the result char index (`FPDFText_GetSchResultIndex`).
4. **Important — U+0002 hyphen markers leak** into text and snippets (PDFium's soft-hyphen marker; only `\0` is filtered). Ctrl+C pastes a control char. Fix: map `\u{2}` to `-` and end the line there.
5. **Important — every outline item and internal link loads its target page** (`navigation.rs` `destination()` calls `pages().get(index)` for crop box + rotation). 500 entries = 95 ms on light pages; a 2,000-entry outline costs seconds on the engine thread; TOC pages with hundreds of links do the same on every `getPageLinks`. New instance of foundation #2. Fix: memoize display geometry (crop box + rotation) per page on the document.
6. **Important/minor — leading/trailing whitespace in `text` but outside the box.** `" indented by spaces"` with x at the "i"; "Name " width covers only "Name". A span scaled to `width` squeezes glyphs and shifts the line. Fix: drop whitespace before a line's first glyph; either include space advance in `width` or document that the UI measures `text.trimEnd()`.
7. **Minor (latent) — search ends only on `next == page_count`.** Page deletion (phase 2) could make it run forever. Fix: `>=`.
8. **Minor — searches outlive a webview reload** (`Channel::send` returns Ok into the reloaded page). New instance of foundation #14. Fix: cancel all searches in the close-all-on-load fix.
9. **Minor — new instances of foundation #3 and #8:** PageText, PageLinks, Outline go on the LIFO interactive stack; `reply.is_closed()` never true for `invoke`. Fix in the hardening pass.
10. **Minor — launch filtering drops valid PDFs** without a `.pdf` extension (mail/browser downloads, `.pdf.part`) and paths starting with `-`. Fix: forward any argument naming an existing file; let `openDocument` report `invalidPdf`; treat a leading `-` as a flag only if no such file exists.
11. **Minor (plausible) — paths forwarded during a webview reload are lost** (queue is `None` after the first take). Fix: re-arm the queue on page load.
12. *Not a defect:* `takeLaunchPaths`/`open-paths` wrappers are owned by the UI work (`src/lib/api/launch.ts`) per ARCHITECTURE.
13. **Minor (latent) — link and outline URIs pass unfiltered** (`javascript:`, `file:`, `\\host\share`, custom schemes): a crafted PDF could later launch local files or trigger SMB/NTLM auth. Fix: allow only `http`, `https`, `mailto` in the engine.
14. **Minor — a replaced search ends silently**; the old helper never gets `done`. Fix: send a final `{ kind: "cancelled" }` event or make cleanup mandatory.

Known limitation shown concretely: reading order follows the content stream; interleaved two-column pages produce L0, R0, L1, R1… so a drag down the left column also selects the right.

Missing tests: hyphenated line ends and U+0002; lines without CR/LF; box height and baseline vs letter content; leading/trailing spaces; many-hit search and its cap; outline cycles and depth cap; named destinations and GoTo actions; FitH/FitV/FitR on rotated pages; crop box with non-zero origin.

Checked and sound: page geometry for 0/90/180/270 with crop offsets; text angle and CTM-scaled font size; empty runs on image pages; per-view generations isolated, unknown view rejected, thumbs always background; outline cycles terminate, depth cap, shared subtrees; snippets Unicode-safe; search starts/cancels/closes ordered before slices with renders served between slices; single-instance forwarding, focus, early exit before PDFium loads; TS wrappers match serde output.

## Orchestrator triage (2026-12-17)

All of 1–11, 13, 14 go into the engine hardening pass together with the foundation review (`2026-12-17-foundation.md`). Contract changes decided: `TextRun` gains `baseline`; `SearchEvent` `done` gains `truncated`, plus a final `cancelled` event; engine filters link URIs to http/https/mailto.
