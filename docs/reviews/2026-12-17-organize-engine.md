# Review: phase 3 organize engine (main...feat/organize-engine, head d2e4d86)

Reviewer: Claude Opus 5.5, xhigh (cross-model review of GPT-6.3 Astra's work). Method: adversarial generated PDFs (deep/unbalanced inherited trees, every destination kind, structure trees, optional content, merge sources, dangling/orphan references, unbalanced content, signed files) driven through the real engine; every output compared page by page across qpdf, MuPDF, strict pypdf, PDFium and the engine, with PDFium vs MuPDF render comparison; pyHanko for signatures; memory measured on a 315 MB merge. Reviewer tools, PDFs and outputs: `C:\Users\dylan\AppData\Local\Temp\claude\c268abf151af3857\7f237f47-fe65-4220-9f19-b413baa7bf20\scratchpad\tools\` (with `pdfs\` and `out\` beside it).

**Verdict: not safe to merge yet. 1 blocker, 8 important, 6 minor. Tree surgery itself is sound.**

## Blocker
1. **Hidden-layer content becomes visible after duplicate, extract, split and merge.** `edit/copy.rs:321` deep-copies OCG/OCMD objects; `jobs.rs:468` writes no `/OCProperties`. Copied OCGs are not in `/OCGs` or `/OFF`, so readers show them. A page with an off-by-default layer renders 0 red pixels; its duplicate 29,438 (PDFium and MuPDF). Fix: duplicate maps OCG/OCMD to themselves; merge/extract/split add copied OCGs to the target's `/OCProperties` carrying ON/OFF state and `/Order`.

## Important
2. **Deleted pages remain recoverable in the saved file** (incremental only; original revision intact). Privacy risk, not surfaced. Fix: warn when saving after removing content; qpdf "Save As clean copy" drops prior revisions.
3. **With the override, deleting a signed page removes the signature entirely** (`organize.rs:269` detaches signed `/Sig` fields). pyHanko finds 0 signatures. Fix: never detach signed fields; keep the field and drop only the widget's page reference so validators report "modified after signing".
4. **Page labels not updated** by delete/insert/merge/move (no `/PageLabels` handling). Delete "ii" from i, ii, 1, 2, 3 and "1" becomes "ii". Fix: shift and split number-tree ranges like Acrobat.
5. **Destinations to deleted pages silently go to the first page; links outside an extracted selection go to the first copied page** (`organize.rs:173,324-339`, `copy.rs:325-329`). Bookmarks, links, named destination "chap2" (also used by external GoToR) and OpenAction all open the cover; EditResult says nothing. Fix: remove the action/destination (outline items keep their title), report a count in EditResult.
6. **Stamps misplaced/shrunk when content leaves `q` open after `cm`** (`stamps.rs:126-131` emits a single `Q`). Fix: count unclosed `q` depth across content streams, emit that many `Q`.
7. **Empty signature field triggers the `signedDocument` refusal** (`document.rs:290`, `FPDF_GetSignatureCount` counts unsigned fields). Fix: signed only if some `/V` has `/ByteRange`.
8. **Unbounded memory in merge/split; allocation failure aborts the process** (`jobs.rs:170-181` loads whole source incl. images; `apply` keeps objects and serialized suffix). 315 MB merge holds ~626 MB until save; following split peaks 1.83 GB. Fix: budget and fail cleanly before parsing; stream image data; drop the suffix after commit.
9. **Merge/extract/split/duplicate refuse common valid PDFs** with misleading codes (`copy.rs:215-226`): missing-object refs (valid, mean null) → `invalidEdit`; links to orphaned pages → `unsupported`. Fix: copy dangling refs as null; orphan-page destinations become removed actions.

## Minor
10. Undoing a large merge wipes the whole undo history (redo entry > 32 MiB cap evicts everything, then itself) (`mod.rs:569-582`). Fix: never evict the entry just pushed.
11. Integer page destinations (malformed but followed by PDFium) not updated on move/delete; article-thread beads keep pointing at deleted pages.
12. Merge imports page-level and widget JavaScript (`/AA`) but not document-level JS: source scripts run in Acrobat inside the user's document. Fix: strip or tell the user.
13. Job file publishing lacks the save path's hardening (`jobs.rs:501-531`, `persist_noclobber`): no AV-lock retry, no `\\?\` long paths, visible `.recto-output-*.tmp` after crash; split/export name collisions fail only at publish with raw OS error 183 (`io`).
14. Contract gaps: no `canAssemble`/`canCopy`/`signed` in DocumentInfo; "document changed during import" and source problems both `invalidEdit`; same collision returns `invalidEdit` or `io` by timing; duplicate requiring copy permission undocumented.
15. Duplicate deep-copies fonts and Form XObjects; files grow with each duplicate.

Missing tests: optional content through each copy path; page labels after delete/insert; destinations to deleted pages (outline, Names tree, OpenAction, integer dests); stamps over `cm q`; empty signature field; force-deleting a signed page; dangling and orphan refs; undo of a merge over the history cap; memory budget; pattern collisions; deep/unbalanced inherited trees and pages referenced twice; mixed form/annotation/structural history across saves; encrypted destination allowing assembly; a four-reader render comparison in the suite.

Checked and sound: tree surgery on deep/unbalanced inherited trees, odd origins, shared/array content (all readers agree, renders match, mean diff < 0.4/255), pages referenced twice refused, `/Count` consistent; classic/xref-stream/hybrid/linearized/prior-update/AES-128/AES-256 saves clean; mixed history across saves with stable ids and correct dirty flag; explicit dests, `/Dests`, Names tree, GoTo follow moves and duplicates; structure tree/ParentTree/IDTree pruned; merge field renaming, `/P` and `/Popup` remap, split radio groups kept, DR font aliasing with `/DA` rewrite, signature values stripped; edit during merge aborts cleanly; DocMDP and owner restrictions hold with override; approval signature bytes intact with override; stamps on all rotations and odd CropBox; removal touches only Recto stamps; images (EXIF orientation, progressive, Adobe CMYK, grayscale, PNG eXIf); cancellation and collisions leave no files; TS types match serde.

For the qpdf task: the rewrite is what removes deleted pages, prior revisions, orphaned signatures and pruned tags, so offer it whenever content was removed, and refuse or confirm on signed files; ids/history/`published_pages` are keyed by object number and qpdf renumbers (map or reload); use qpdf to repair/normalize merge sources and stream large merges; re-linearize or drop stale linearization; preserve `/OCProperties` and `/PageLabels`; offer to keep source encryption on extracted files.

## Orchestrator decisions (2026-12-17)

- Fix all of 1–15 on top of `feat/organize-engine` (after merging main, which now has OCR and the reader UI), with the missing tests, before merging.
- Destinations to removed pages are **removed, not retargeted** (outline items keep their title and become inert); `EditResult` reports how many destinations were removed so the UI can say so. Same for links outside an extracted selection.
- Signed fields are never detached; the override only allows "modified after signing".
- `DocumentInfo` gains `signed` (true only when a `/V` carries `/ByteRange`), `permissions.assemble`, `permissions.copy`, and a `removedContentRecoverable` flag (set after deleting pages or content in an incremental session) so the UI can warn before saving and later offer the qpdf clean copy.
- Imported JavaScript (document, page, widget, actions) is stripped on merge and the count reported.
- Job outputs publish through the same hardened path as saves; name collisions are detected before work starts with a stable `pathExists` code.
- Memory: a budget checked before parsing with a stable `tooLarge` code and a clear message; drop the serialized suffix after commit; never evict the newest history entry.
- Bring the reviewer's four-reader render comparison into `scripts/check-pdf.py` (PDFium vs MuPDF render diff) and use it in the organize tests.
