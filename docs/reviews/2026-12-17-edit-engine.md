# Review: phase 2 edit engine (main...feat/edit-engine, head e8c83d7)

Reviewer: Claude Opus 5.5, xhigh (cross-model review of GPT-6.3 Astra's work). Method: 25 generated PDFs driven through the real engine; every saved file checked with qpdf 12.4 (pikepdf), MuPDF 1.28 and strict pypdf; signatures checked with pyHanko; 6,000 mutated files fuzzed. Reviewer tools (generators, three-reader checker, signing scripts, scratch test `zz_review.rs`): `C:\Users\dylan\AppData\Local\Temp\claude\f8592aa6f3cdb566\a32fd7b2-f60d-44f7-b119-9ad98cf1e2b7\scratchpad\tools\`.

**Verdict: can damage files. 2 blockers, 8 important, 10 minor. The core design is sound and stays.**

## Blockers
1. **Corruption: incremental save on files with bytes before `%PDF-`** (HTTP header, BOM; common in downloads). lopdf offsets are header-relative but the new section's offsets/startxref are file-relative. Save reports success; qpdf then says "file is damaged … reconstructing"; next edit fails. `edit/mod.rs:118-127`, `save.rs:40-53,106`. Post-save validation never checks xref recovery.
2. **Signature loss: Save As defaults to a full rewrite**, invalidating digital signatures (pyHanko `intact=False`). `save.rs:9-13`, `commands/edit.rs:39`. ARCHITECTURE intended full rewrite only for "Save As optimized".

## Important
3. **Stale values shown:** filling one field sets NeedAppearances false, so untouched fields with stale appearances show old values (and flatten bakes them in). `forms.rs:81-82`.
4. **Signature loss: Flatten form removes signature fields, including signed ones**; drops `/AcroForm` when empty. `forms.rs:533-550,567-571`.
5. **Foreign annotations lose their look on any update** (even rect-only): font size defaults to 12, `/C` misused as text colour for FreeText, `/IC` fill and `/BS` dashes dropped, `/RC` deleted. `annotations.rs:144,319-398`, `appearance.rs:154-268`.
6. **Memory:** first `listAnnotations` loads the whole file into lopdf (314 MB PDF: 10 MB → 613 MB, held until close); save peaks at 1.43 GB (~4–5 copies). Allocation failure aborts the process, losing unsaved edits in every tab.
7. **Unbounded growth:** every update adds a new uncompressed appearance object; replaced ones are still written; undo history uncapped. 100 moves of a 20k-point ink: 1.3 KB file → 19.3 MB save.
8. **Repaired-xref files cannot be edited at all** (preview goes through `write_incremental`, which rejects repaired tables). Fails safely but locks out many real files.
9. **Form appearances ignore `/MK /R` rotation, multiline wrapping, auto size (`Tf 0`), `/Q` alignment, comb fields**; flatten then bakes in clipped or sideways text.
10. **Unsaved edits discarded without asking:** a caught panic closes the dirty document; webview load closes every document (F5/Ctrl+R plausible in release since browser accelerator keys are enabled); no close-requested guard.

## Minor
11. Save replaces the file: loses Mark of the Web, Hidden attribute, creation time, likely ACLs/ADS; hard links detach. Use `ReplaceFileW`.
12. Paths > 260 chars open but never save (non-`\\?\` path to `MoveFileExW`; manifest not `longPathAware`).
13. Unchecking a checkbox with no `/Off` appearance replaces the author's checked graphic with a fallback tick.
14. No retry when AV/indexer/OneDrive briefly locks the file during rename; temp files are visible `.tmpXXXXXX` in the user's folder and left after a crash.
15. Brief unlocked window after rename; no length/hash check after re-locking.
16. Error codes: malformed dictionaries, compression and preview load failures return `internal`; non-WinAnsi characters return `unsupported` (same as "can't edit this PDF").
17. Saving with no changes still loads lopdf and replaces the file.
18. Owner-password permissions ignored (AES-256 file disallowing annotations was edited).
19. Page identity check is only a count; untyped pages block editing; index N can map to different objects in PDFium vs lopdf.
20. Deleting/flattening an annotation leaves its `/Popup` and replies in `/Annots`.

Missing tests: leading junk + "re-reads without repair" assertion on every save; signed files with default Save As and with Flatten; NeedAppearances with stale appearances; `/MK /R` on rotated pages; multiline and auto size; checkbox without Off; foreign FreeText/fill/dash through update; appearance growth and undo cap; long and Unicode path saves; Mark of the Web and attributes after save; fixtures for object/xref streams, linearized, hybrid, prior-update, AES-256; repaired-file editing path; an independent reader check in the test suite.

Checked and sound: incremental save clean in qpdf/MuPDF/strict pypdf for classic xref, xref/object streams, linearized, hybrid, prior updates, trailing junk, AES-256/AES-128/RC4 (appended objects correctly encrypted); every failure before rename leaves the original untouched; per-edit cost 1–5 ms on 2,000 pages and on 314 MB; lopdf nesting/deref/decompression limits hold, 6,000 mutated files gave no panic or crash; undo/redo branching, dirty marker across save, monotonic object numbers; rotation matrices; PNG stamps; WinAnsi failures clean; close refuses unsaved docs; TS types match serde.

## Orchestrator decisions (2026-12-17)

- **Keep PDFium (view/preview) + lopdf (object edits, incremental serialization).** Move all read-only listing to PDFium; create the lopdf editor lazily on the first edit.
- **Every save re-reads the candidate and fails if it needs repair** (lopdf without `xref_recovery` and PDFium's valid-xref check) before replacing anything. This is the universal guard.
- **Save and Save As are incremental only for now.** The full-rewrite path is disabled until phase 3 brings **qpdf as the full-rewrite, repair and encryption engine** (also required for phase 4 redaction, which must garbage-collect earlier revisions). Files whose xref needed repair are **view-only** with a stable `needsRepair` code until then.
- **Signatures are never touched:** flatten skips `/Sig` fields; nothing that invalidates a signature happens without an explicit, forced option.
- **Owner-password permissions are respected:** expose them in `DocumentInfo`; disallowed edits fail with a stable `restricted` code; the UI explains.
- **Unsaved work survives:** browser accelerator keys off in release; window close is guarded while anything is dirty (event to the UI, explicit confirm command); a panic or webview reload with dirty documents writes a recovery copy before anything is discarded.
- All important and minor findings are fixed in one pass on top of `feat/edit-engine`, with the missing tests and the reviewer's independent three-reader check brought into the repo as a test tool.
