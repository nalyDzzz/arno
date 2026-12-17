// SPDX-License-Identifier: GPL-3.0-or-later
use super::{DocId, Rect, geometry::Display};
use crate::error::AppError;
use pdfium_render::prelude::*;
use serde::{Deserialize, Serialize};
use std::ffi::c_ulong;

const PAGE_LIMIT: usize = 1_000;
const TOTAL_LIMIT: usize = 10_000;

pub type SearchId = String;

#[derive(Default, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchOptions {
    pub match_case: bool,
    pub whole_word: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub rects: Vec<Rect>,
    pub snippet: String,
}

#[derive(Debug, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum SearchEvent {
    Hits {
        page_index: u32,
        hits: Vec<SearchHit>,
    },
    Progress {
        pages_searched: u32,
        page_count: u32,
    },
    Done {
        total_hits: usize,
        truncated: bool,
    },
    Cancelled,
}

pub(super) type Sink = Box<dyn Fn(SearchEvent) -> bool + Send>;

pub(super) struct Search {
    pub id: SearchId,
    pub doc_id: DocId,
    query: String,
    options: SearchOptions,
    send: Sink,
    next: u32,
    total: usize,
    truncated: bool,
}

impl Search {
    pub fn new(
        id: SearchId,
        doc_id: DocId,
        query: String,
        opts: SearchOptions,
        send: Sink,
    ) -> Self {
        Self {
            id,
            doc_id,
            query,
            options: opts,
            send,
            next: 0,
            total: 0,
            truncated: false,
        }
    }

    pub fn cancel(&self) {
        // A broken sink must not prevent cleanup of other documents.
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            (self.send)(SearchEvent::Cancelled)
        }));
    }

    fn finish(&self) {
        (self.send)(SearchEvent::Done {
            total_hits: self.total,
            truncated: self.truncated,
        });
    }

    // Never retain a native search, page, or text handle across a yield.
    pub fn slice(&mut self, doc: &super::document::Document) -> bool {
        let page_index = self.next;
        let page_count = doc.pdf.pages().len() as u32;
        if page_index >= page_count {
            self.finish();
            return false;
        }
        // There is no page-error variant in the stream. Continue past unreadable pages.
        let hits = self.page_hits(doc).unwrap_or_default();
        self.total += hits.len();
        if !hits.is_empty() && !(self.send)(SearchEvent::Hits { page_index, hits }) {
            return false;
        }
        self.next += 1;
        if !(self.send)(SearchEvent::Progress {
            pages_searched: self.next,
            page_count,
        }) {
            return false;
        }
        if self.next >= page_count || self.total >= TOTAL_LIMIT {
            self.truncated |= self.next < page_count;
            self.finish();
            return false;
        }
        true
    }

    pub(super) fn single(
        doc: &super::document::Document,
        page: u32,
        query: String,
        options: SearchOptions,
    ) -> Result<Vec<SearchHit>, AppError> {
        let mut search = Self::new(
            String::new(),
            String::new(),
            query,
            options,
            Box::new(|_| true),
        );
        search.next = page;
        search.total = TOTAL_LIMIT - 50;
        search.page_hits(doc)
    }

    fn page_hits(&mut self, doc: &super::document::Document) -> Result<Vec<SearchHit>, AppError> {
        let page = doc.page(self.next)?;
        let display = doc.display(self.next, &page)?;
        let search = PageSearch::new(&page, &self.query, &self.options)?;
        let limit = PAGE_LIMIT.min(TOTAL_LIMIT - self.total);
        let mut hits = Vec::new();
        let mut text = None;
        while let Some((start, count)) = search.next() {
            if hits.len() >= limit {
                self.truncated = true;
                break;
            }
            let rects = search.rects(display, start, count);
            if rects.is_empty() {
                continue;
            }
            let page_text = text.get_or_insert_with(|| search.text());
            let snippet = snippet(page_text, search.text_index(start));
            hits.push(SearchHit { rects, snippet });
        }
        #[cfg(windows)]
        if let Some(page) = doc.recognized(self.next) {
            self.truncated |= page.search(&self.query, &self.options, &mut hits, limit);
        }
        Ok(hits)
    }
}

// pdfium-render's search results expose rectangles but hide the character
// index. Keep both native handles scoped to the borrowed page, on this thread.
struct PageSearch<'a> {
    bindings: &'a dyn PdfiumLibraryBindings,
    text: FPDF_TEXTPAGE,
    find: FPDF_SCHHANDLE,
}

impl<'a> PageSearch<'a> {
    fn new(page: &'a PdfPage<'_>, query: &str, options: &SearchOptions) -> Result<Self, AppError> {
        let bindings = page.bindings();
        // SAFETY: the page outlives this guard. Drop closes the search before
        // its text page, including on failure to start a search or unwinding.
        let text = unsafe { bindings.FPDFText_LoadPage(bindings.get_handle_from_page(page)) };
        if text.is_null() {
            return Err(AppError::internal("Cannot load page text"));
        }
        let mut search = Self {
            bindings,
            text,
            find: std::ptr::null_mut(),
        };
        // FPDF_MATCHCASE | FPDF_MATCHWHOLEWORD in fpdf_text.h
        let flags = c_ulong::from(options.match_case) | (c_ulong::from(options.whole_word) << 1);
        search.find = unsafe { bindings.FPDFText_FindStart_str(text, query, flags, 0) };
        if search.find.is_null() {
            return Err(AppError::internal("Cannot search page"));
        }
        Ok(search)
    }

    fn next(&self) -> Option<(i32, i32)> {
        // SAFETY: both offsets refer to the current successful find.
        unsafe {
            if self.bindings.FPDFText_FindNext(self.find) == 0 {
                return None;
            }
            let start = self.bindings.FPDFText_GetSchResultIndex(self.find);
            let count = self.bindings.FPDFText_GetSchCount(self.find);
            (start >= 0 && count > 0).then_some((start, count))
        }
    }

    fn text(&self) -> Vec<u16> {
        // SAFETY: GetText writes at most count UCS-2 units plus a terminator.
        let count = unsafe { self.bindings.FPDFText_CountChars(self.text) };
        if count <= 0 {
            return vec![];
        }
        let mut text = vec![0; count as usize + 1];
        let len = unsafe {
            self.bindings
                .FPDFText_GetText(self.text, 0, count, text.as_mut_ptr())
        };
        text.truncate((len.max(1) - 1) as usize);
        text
    }

    fn text_index(&self, start: i32) -> usize {
        // SAFETY: GetText skips unmapped characters, so translate PDFium's
        // character offset from this same text page before indexing the string.
        let index = unsafe {
            self.bindings
                .FPDFText_GetTextIndexFromCharIndex(self.text, start)
        };
        usize::try_from(index).unwrap_or(start as usize)
    }

    fn rects(&self, display: &Display, start: i32, count: i32) -> Vec<Rect> {
        // SAFETY: CountRects caches the current result's rectangles. Read only
        // those indices and provide four valid output addresses.
        let n = unsafe { self.bindings.FPDFText_CountRects(self.text, start, count) };
        (0..n)
            .filter_map(|index| {
                let (mut left, mut top, mut right, mut bottom) = (0., 0., 0., 0.);
                let ok = unsafe {
                    self.bindings.FPDFText_GetRect(
                        self.text,
                        index,
                        &mut left,
                        &mut top,
                        &mut right,
                        &mut bottom,
                    )
                };
                (ok != 0).then(|| {
                    display.rect(PdfRect::new_from_values(
                        bottom as f32,
                        left as f32,
                        top as f32,
                        right as f32,
                    ))
                })
            })
            .collect()
    }
}

impl Drop for PageSearch<'_> {
    fn drop(&mut self) {
        // SAFETY: this guard exclusively owns both handles.
        unsafe {
            if !self.find.is_null() {
                self.bindings.FPDFText_FindClose(self.find);
            }
            self.bindings.FPDFText_ClosePage(self.text);
        }
    }
}

fn snippet(text: &[u16], index: usize) -> String {
    let index = index.min(text.len());
    let mut start = index.saturating_sub(45);
    let mut end = (start + 90).min(text.len());
    if matches!(text.get(start), Some(0xDC00..=0xDFFF)) {
        start += 1;
    }
    if end > start && matches!(text[end - 1], 0xD800..=0xDBFF) {
        end -= 1;
    }
    String::from_utf16_lossy(&text[start..end])
        // Bulk extraction substitutes U+FFFE for the U+0002 glyph marker.
        .replace(['\u{2}', '\u{fffe}'], "-")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn snippet_respects_utf16_boundaries_and_hyphens() {
        let text = format!("😀{}exam\u{2}ple{}😀", "a".repeat(43), "b".repeat(37));
        let units = text.encode_utf16().collect::<Vec<_>>();
        let result = snippet(&units, 46);
        assert!(result.contains("exam-ple"));
        assert!(!result.contains('\u{FFFD}'));
    }
}
