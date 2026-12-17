# Review: qpdf rewrite, compression, passwords, repair (main...feat/qpdf-engine, head 7fd41f3)

Reviewer: Claude Opus 5.5, high (cross-model review of GPT-6.3 Astra's work). Method: crafted PDFs driven through the real engine (scratch test file, removed afterwards), qpdf JSON and PDFium checks of permission bits, render comparison of lossless output, failure injection on the in-place path. All suites passed on the branch: `cargo test` (with qpdf and the Python checker), `pnpm typecheck`, `pnpm lint`, `pnpm test` (223).

**Verdict: safe in-place save path; 0 blockers, 4 important, 10 minor. Merge after the fix pass.**

## Important

1. **Clean can leave deleted page content in the file but clears the warning** (`rewrite.rs:396-409`, reset at `:499`). qpdf keeps everything still referenced. A Popup on page 1 whose `/P` points to deleted page 2 keeps page 2 alive: Clean in place reports `removedContentRecoverable=false` while `SECRETPAGE` is still in the output. Form fields, structure tree, named destinations, outline, OpenAction and links were checked and are pruned correctly; only this back-pointer leaked. Fix: count `/Type /Page` dictionaries in the candidate against `pages.len()` and keep the flag if they differ; clear annotation `/P` back-pointers to deleted pages.
2. **Lossy compression measures only page-content placements** (`compress.rs:115-140, 263-305`). Images drawn by annotation appearances, tiling patterns, Type3 glyphs or soft-mask groups are not measured, so a small page placement decides resolution. A JPEG drawn at 100×75 pt on the page and 560×420 pt by a Stamp is cut from 1200 to 250 px under "balanced", so the stamp shows at about 32 DPI. Fix: an image reachable from any context that is not scanned is left alone (or scan every appearance state and patterns with their matrix).
3. **`keepEncryption` writes a decrypted copy of extracted pages to `%TEMP%`** (`jobs.rs:535-553`, `rewrite.rs:554-563`). `NamedTempFile::new()` plus `sync_all`, removed only on drop, so a crash, kill or power loss leaves plaintext on disk. qpdf cannot read from stdin (`qpdf -` tested). Fix: encrypt in process with lopdf 0.48 `Document::encrypt(&EncryptionState)` using the source's state and `/ID`, then run the existing checks; add a test that no plaintext file is written.
4. **Repair can silently change content** (`rewrite.rs:403-416`; `qpdf.rs:99` accepts warnings during repair). Acceptance checks page count, page sizes and encryption only. qpdf may choose other object versions, blank an unreadable stream, or drop annotations or the outline, and the user then replaces a damaged original that other tools could still recover. The repaired document does stay dirty until an explicit Save. `load_for_merge` uses the same weak check. Fix: compare each page with PDFium's pre-repair view (text, annotation count or a coarse render hash) and return `repairWarnings` / `changedPages` for the UI.

## Minor

5. Owner password not required to change or remove security when nothing is restricted (`rewrite.rs:122-129`); confirmed on AES-256 with user `u`, owner `o`. Restricted fixtures (rc4, aes128, password, owner, aes256_owner_only) correctly return `restricted`; a wrong owner password returns `invalidPassword`.
6. `--remove-unreferenced-resources=yes` has no effect without `--pages` (`rewrite.rs:139`); ARCHITECTURE claims unused page resources are discarded.
7. Downsampling a parent whose SMask has `/Matte` leaves mismatched dimensions (`compress.rs:236-243`): fringing, and contrary to the spec.
8. Lossy presets fall back to lossless silently when any page cannot be analysed (`compress.rs:265-269, 306`).
9. Files qpdf warns about (exit 3, `qpdfWarning`) can be neither rewritten nor repaired, since `needsRepair` is false when PDFium and lopdf accept them (`rewrite.rs:319-324`).
10. In-place Clean of a never-edited document builds `Editor::new` only after qpdf ran (`rewrite.rs:459-461`), so it fails late with `unsupported` when lopdf cannot parse the original.
11. qpdf hardening: hash checked only at fetch time, not at runtime, in a user-writable folder (`qpdf.rs:58`); no job-object memory limit (`qpdf.rs:144`); fixed 120 s timeout may be short near the 384 MiB input budget. All fail safely.
12. UR3 usage-rights signatures in `/Perms` are not detected; a rewrite drops Reader extensions without saying so.
13. Docs and notices: literal `\n` at `ARCHITECTURE.md:576`; merge normalisation claims a permission recheck the code does not do (`rewrite.rs:611-620`); GCC runtime and winpthreads license texts not bundled; `fetch-qpdf.ps1` picks GNU `tar` under Git Bash (fails safely).
14. Test gaps: images shared with annotations or patterns; lossy compression of encrypted files (works when run by hand); no plaintext from `keepEncryption`; content-changing repair; `qpdfWarning` mapping; encrypt/decrypt failure injection; `qpdf --check-linearization` on linearized output; all-permission files and `aes256_owner_only` in rewrite tests.

## Checked and sound

- In-place save: qpdf reads a private `%TEMP%` copy (original plus unsaved changes) and writes to stdout; output goes to a hidden temp file in the target folder, verified (strict lopdf, PDFium, page count and sizes, `initialize`) before `ReplaceFileW` without backup; relocked and SHA-256 compared afterwards. Crash, timeout, cancel, missing qpdf, mid-job edits and late name collisions leave the original untouched with no temp files. Page-id mapping by position is correct (qpdf keeps order; count checked); history, state and revisions reset.
- Child process: arguments through `@-` on stdin, no shell; passwords with spaces, tabs, `#`, leading `-`, Cyrillic and accented letters work for AES-256, as do Unicode, emoji and leading-dash paths; the job object kills qpdf on close; raw stderr never returned; exit codes mapped as documented.
- Encryption: AES-256 is R6; permission bits exactly as requested (qpdf JSON and PDFium); re-encryption reopens as owner; clean and compress keep RC4, AES-128 and AES-256; lossy compression writes encrypted incremental objects; repair and merge-normalisation temp files stay encrypted.
- Compression: only 8-bit DeviceRGB/DeviceGray images are touched (Indexed, ICC, CMYK, `Decode`, 16-bit, masks, JPX, JBIG2, CCITT skipped); soft masks kept; nested forms, `UserUnit` and the largest placement handled; output never larger than input; lossless output renders identically.
- Preservation of optional content, page labels, outlines and destinations, structure tree, forms, annotations and linearization; signed files refused unless overridden, certified files always refused. TS types match serde; error codes stable.

## For phase 4 redaction

Always finish with a full rewrite, but prune everything still reachable first (back-pointers as in 1, field values shared through other widgets, `/Thumb`, XMP and Info metadata, attachments, `/Alt` and `/ActualText`), then scan the output for removed text, images and objects instead of trusting `removedContentRecoverable`. Remove image resources whose `Do` was removed (6). Never write decrypted intermediates (3). Refuse on qpdf warnings. Keep refusing signed and certified files. Reorder or delete pages in the editor before the rewrite, since page-id mapping relies on qpdf keeping order.

## Orchestrator decisions (2026-12-17)

- Fix all of 1–14 on a branch from `feat/qpdf-engine` (already based on current main), with the missing tests, before merging.
- 1: both the page-dictionary count check and pruning `/P` back-pointers. More generally, `removedContentRecoverable` is cleared only after the candidate is verified to contain no page object that was removed.
- 2: conservative rule. An image reachable from any context the analysis does not scan (annotation appearances, patterns, Type3 glyphs, soft-mask groups, anything not reached from page content) is left untouched, and the result reports how many images were skipped and why.
- 3: encrypt in process. If lopdf cannot reproduce the source's encryption exactly (handler revision, key length, permissions, `/ID`, metadata encryption), `keepEncryption` is refused for that file with `unsupported` rather than writing plaintext anywhere.
- 4: per-page comparison of repaired output against PDFium's pre-repair view (text, annotation count, coarse render hash), reported as a `repairReport` (changed pages, dropped annotations, outline changed) on the result, for repair and for merge normalisation. Nothing is refused on differences; the UI warns before Save.
- 5: changing or removing security requires the owner password whenever the file has one, unless the document was opened with it. Keeping encryption through clean and compress does not.
- 6: correct the doc; pruning unused resources is phase 4 work.
- 7: skip images whose soft mask has `/Matte`.
- 8: the result says when a lossy preset fell back to lossless and for which pages.
- 9: a `qpdfWarning` file may be repaired; the error tells the UI to offer Repair.
- 10: check that lopdf can load the original before running qpdf.
- 11: verify qpdf's SHA-256 before first use in each session; job memory limit; timeout scaled with input size.
- 12: detect UR3 usage rights; a full rewrite removes `/Perms` `/UR3` deliberately (it is invalidated anyway) and reports `usageRightsRemoved`.
- 13: fix the docs; implement the merge permission recheck the docs describe (a source that disallows copying or assembly needs its owner password); bundle the GCC runtime and winpthreads license texts; use `%SystemRoot%\System32\tar.exe`.
