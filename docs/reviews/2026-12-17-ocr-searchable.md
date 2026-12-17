# Review: make searchable OCR layer (main...feat/ocr-searchable, head c930be6)

Reviewer: Claude Opus 5.5, high (cross-model review of GPT-6.3 Astra's work). Method: adversarial PDFs (shared content stream and Resources, indirect shared content array, content arrays with unbalanced q/Q and an operator split across streams, Form XObject scans, non-zero MediaBox origin with inset CropBox at every rotation, UserUnit 2, tagged scan, mixed scan with typed header, 200-page letter scan) driven through the real engine with real Windows OCR (en-US). Outputs checked with qpdf (pikepdf 10.18 / libqpdf 12.4.2), MuPDF, strict pypdf, pdfminer.six, pdftotext and PDFium, with renders compared in MuPDF and PDFium. Stamped files were rewritten by other tools (qpdf normalize, QDF, coalesce, MuPDF clean/wrap, an underlay, a merge into the marker stream, Contents replaced) and fed back to Recto. Encrypted round trips used AES-128, AES-256 and RC4. Reviewer files: `C:\Users\dylan\AppData\Local\Temp\claude\5bbeff1926b98be8\5a31d6e7-2af3-42ea-8d37-3f66c98bed5b\scratchpad\` (`tools\gen.py`, `tools\check.py`, `tools\ext.py`, `tools\zz_review_ocr.rs`, `pdfs\`, `out\`, `ext\`).

**Verdict: no data-safety blocker. 0 blockers, 4 important, 11 minor. In every case, removal and replacement left the original content byte-identical, and renders matched exactly.**

## Important

1. **Any edit to a selected page during a job throws away the whole batch, including unrelated annotations.** Files: `ocr/searchable.rs:85` and `:131-136` (revision checks), and `:102` (fresh results are never cached). Scenario: a job runs over 5 pages and the user adds a Square annotation to page 4. The job ends with `invalidEdit "Page changed during recognition"`, and every recognized page is lost. Rerunning starts from zero. Confirmed by running it. Fix: when publishing, compare a per-page fingerprint of `/Contents` refs, boxes, `/Rotate` and `/UserUnit` instead of the revision number. Alternatively, drop and report only the stale pages, or keep fresh results so a rerun is instant.
2. **The default skip treats any native text as "already searchable". That includes Recto's own page-number or Bates stamps, a typed header on a scan, and whitespace-only text.** Files: `edit/searchable.rs:150-160` and `ocr/searchable.rs:89`. Scenario: stamp "Page {n}" on a 3-page scan, then run Make searchable. All 3 pages report `skipped: true` and `Done` has an empty `changedPages`. The page with the typed header is skipped the same way, so the scanned body stays unsearchable. A page that already has a Recto layer plus a stamp can no longer be redone. Confirmed by running it (whitespace-only: read only, since non-layered pages use `!text.is_empty()` at `:155`). Fix: ignore text inside `RectoStamp` XObjects and whitespace. Use coverage: OCR the page when native characters cover little of the image area, and drop OCR words that overlap native character boxes. That would also make `skipPagesWithText: false` safe; today it doubles hits ("Typed Header" gives 2 hits, confirmed). Report the reason for each skip.
3. **After another tool re-serializes a layer stream, that layer can be neither removed nor replaced, and the whole job fails at the end.** Files: `edit/searchable.rs:28-48` and `:92-93`, raised at `ocr/searchable.rs:137`. Scenario: `qpdf --normalize-content=y` (pikepdf `save(normalize_content=True)`) keeps the `/RectoOCR` keys but changes whitespace. `removeOcrLayer("all")` then fails, and Make searchable OCRs every page before failing with `invalidEdit`. Confirmed by running it. Refusing to touch the stream is the correct choice: a layer merged into the marker stream was also refused. Fix: check the markers during staging, then skip and report those pages instead of failing the batch, and do the same for removal of "all". Optionally, accept streams whose parsed operator sequence matches the digest of the operators.
4. **Sideways and upside-down scans get garbage text stamped into them.** Files: `ocr/searchable.rs:105-115` (only empty results are rejected). Scenario: scans at 90°, 180° and 270° produce layers like "19!n0 / serxem ueeoo", "o" and "0 / 0", which MuPDF, pypdf, pdfminer and pdftotext all extract. Acrobat and OCRmyPDF (without redo) then treat these pages as already having text, so the garbage stays. Confirmed by running it. Fix: detect orientation, for example by recognizing the frame at 4 rotations when the result is poor and keeping the best one by letter and word-length score. Otherwise skip pages that fail a plausibility check and report them.

## Minor

5. Error codes differ for the same mistake. `makeSearchable([9])` returns `pageOutOfRange`, `makeSearchable([])` returns `unsupported`, and `removeOcrLayer([9])` or `([])` returns `invalidEdit` (`edit/searchable.rs:208-214` vs `ocr/mod.rs:294-303`). Confirmed. Fix: return one code for both and document it.
6. If recognition or rendering fails on one page, the whole batch aborts (`ocr/searchable.rs:102`, `?`). Read only. Fix: report the error per page and continue.
7. The 64 MiB staging limit is only hit after the work is done (`ocr/searchable.rs:107-113`). At an estimated ~30 KB per dense page, an "all" run on a scan of about 2,000 pages fails only after OCRing them all, and discards everything. Read only. Fix: commit in chunks (one undo step each) or estimate up front.
8. `ocrLayerPages` loads the full lopdf editor (budget check, refuses `needsRepair`) just to list pages (`edit/searchable.rs:187-201`). Read only. Fix: list cheaply, or call it only on demand.
9. An empty word text or a degenerate quad writes `inf` or `NaN` into the content stream (`edit/searchable.rs:63`, no finiteness check). Read only; Windows OCR should not produce this. Fix: skip such words.
10. Font details. Descriptor `Flags 5` claims FixedPitch while `post.isFixedPitch=0`. OS/2 `fsSelection` lacks the REGULAR bit. The 2-point contour gets flagged by font validators. The Type0 `BaseFont` is conventionally `RectoOCR-Identity-H`. Private keys `/RectoOCR*` and `/RectoAlphabet` are not Annex E second-class names (`font.rs:15`, `build-ocr-font.py:16-26`). Checked with fontTools. None of these cause problems in qpdf, MuPDF, pypdf, pdfminer or PDFium. Acrobat and veraPDF were not tested.
11. In tagged PDFs, the layer is neither tagged nor an Artifact (`edit/searchable.rs:57`). The tagged scan came out with untagged text and an unchanged structure tree, which fails PDF/UA. Confirmed (structure only). Fix: when `/MarkInfo /Marked` is true, tie the text to structure, or at least document the limitation.
12. Starting viewer recognition cancels a running Make searchable (`ocr/mod.rs:309`). Confirmed. No UI caller exists yet, but a reader that auto-OCRs visible pages would kill long jobs. Fix: don't let viewer recognition supersede an editing job.
13. Recto's own selection quads on skewed OCR text are off by up to 2.64 pt, while MuPDF's boxes are exact (0.0001 pt). The test tolerance of 4 pt (`tests/searchable.rs:199`) hides any regression. Confirmed from the branch's test output.
14. Removal and replacement copy inherited or shared `/Resources` into each page (`edit/searchable.rs:102`, `:137-138`). Scanner output that shares one resource dictionary across pages grows by pages × entries. Read only. Fix: copy only the `/Font` subdictionary, and keep other subdictionaries indirect where possible.
15. ARCHITECTURE does not say that Recto's own stamps count as native text for the skip check, or which error code invalid selections return.

## Missing tests

- Shared content streams, shared Resources and indirect content arrays.
- Form XObject scans, and unbalanced `q`/`Q` or an operator split across streams.
- A non-zero MediaBox origin with CropBox, and UserUnit.
- Layers changed by external tools (normalize, merged into the marker stream), with an integration test showing the refusal leaves the document unchanged.
- Mixed pages and duplicate hits with `skip=false`.
- Recto stamp and OCR together in either order.
- Partial removal, and removal on duplicated pages.
- Edits other than stamps during a job; closing the document mid-job; being superseded by `recognizePages`.
- AES-128 and AES-256 round trips of the hash and alphabet strings.
- Empty signature field and owner restrictions.
- The `tooLarge` path and the alphabet limit.
- pdfminer and pdftotext in `check-searchable.py`.
- fontTools validation of `RectoOCR.ttf`.
- Surrogate pairs through readers (today there is only a CMap unit test).
- A selection tolerance tight enough to catch regressions.

## Checked and sound

- **Original content is never altered.** This held for shared streams, shared and indirect arrays, Form XObjects, unbalanced originals, operators split across streams, rotation, crop, non-zero origin, UserUnit and tagged files. Non-layer streams stayed byte-identical, MuPDF and PDFium renders had zero pixel difference, and the original revision was kept as a byte prefix.
- **Removal takes out exactly Recto's stream and font key.** Shared streams survive on the other pages. Partial removal works. Recto stamps and flatten streams are untouched.
- **External changes are refused.** A merge into the marker stream and a qpdf-normalized stream are both refused. Coalesced, MuPDF-cleaned, underlaid and rewritten pages lose their marker and are then safely skipped. QDF and MuPDF wrap still verify, and removal from them leaves byte-identical original content.
- **Graphics state is isolated.** The layer stream is first and `q BT 3 Tr … ET Q` resets text state.
- **Undo, redo, cancel and close work.** Undo and redo restore exact renders and empty text. Cancel and close mid-job emit `Cancelled` and leave the document clean. Signed, certified and AES-256 owner-restricted files are refused, an empty signature field is allowed, and AES-128 and AES-256 round trips keep the hash and alphabet.
- **Output is valid.** qpdf reports clean, there are no MuPDF warnings, and strict pypdf passes. One shared font exists across 200 pages. The CIDToGIDMap maps everything to GID 1. `DW 500` matches `hmtx`. `FontFile2` has the right `Length1`. The font rebuilds byte-identically with fontTools 4.69.1.
- **The ToUnicode CMap is correct**, including surrogate pairs and multi-codepoint destinations, in MuPDF, pypdf and pdfminer.
- **Extraction is correct in every reader**, with words in order and correct spaces and line breaks.
- **Word boxes are accurate.** MuPDF word boxes match the OCR rects to within 0.0003 pt at every rotation, with crop and non-zero origin (UserUnit scales consistently).
- **200-page scan:** 46.6 s in a debug build, 135 MB peak working set, 76 ms save, 10 ms undo, 75 ms redo, 160 ms removal.
- **The TypeScript types match serde.**
- **Quality gates pass:** fmt, clippy `-D warnings`, Rust unit tests, `tests/searchable.rs`, typecheck, lint, and 223 UI tests.

## Orchestrator decisions (2026-12-17)

- Fix 1–15 on a branch from `feat/ocr-searchable` (merge `main` first; it now has the phase 2 UI), with every missing test listed, before merging.
- 1: publish by a per-page fingerprint (`/Contents` references, page boxes, `/Rotate`, `/UserUnit`), not the revision. Pages whose fingerprint changed are dropped and reported; the rest publish. Fresh recognition results go into the recognition cache so a rerun of the dropped pages does not repeat OCR when the render is unchanged.
- 2: coverage-based skipping. Ignore text inside Recto stamps, whitespace, and Recto's own OCR layer when replacing. OCR a page when native characters cover little of its image area; drop OCR words that overlap native character boxes, so `skipPagesWithText: false` never duplicates hits. Every skipped page reports a reason (for example `nativeText`, `noImage`, `modifiedLayer`, `implausible`, `failed`). Tune the thresholds with tests on mixed pages.
- 3: check the markers while staging; layers re-serialized by other tools are skipped and reported per page, for make-searchable and for removal (including "all"). No digest of parsed operators.
- 4: when a result is poor, recognize at the other three orientations and keep the most plausible (letter and word-length score); if none is plausible, skip the page as `implausible`. Never stamp implausible text.
- 5: out-of-range pages return `pageOutOfRange` and an empty selection returns `invalidEdit`, for both commands; documented.
- 6: per-page failures are reported and the job continues.
- 7: publish in chunks under the staging limit, one undo step per chunk labelled with its page range. A cancel keeps the chunks already published and the done/cancelled event says which pages they cover.
- 8: `ocrLayerPages` lists markers without loading the full editor, and works on view-only files.
- 9: skip words with non-finite geometry or empty text.
- 10: fix the descriptor flags, `fsSelection`, the contour warning if a valid empty glyph works in every reader, and `BaseFont` naming; keep the private keys and document them.
- 11: document that the layer is untagged in tagged PDFs; tagging OCR text belongs to the later accessibility work.
- 12: viewer recognition and editing jobs use separate slots; viewer OCR never cancels Make searchable.
- 13: fix Recto's selection quads on skewed text and tighten the test tolerance to what the fix reaches (target 0.5 pt).
- 14: copy only the `/Font` subdictionary into the page; keep the other resources shared.
- 15: update ARCHITECTURE.