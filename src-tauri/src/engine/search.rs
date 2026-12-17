// SPDX-License-Identifier: GPL-3.0-or-later
use super::{DocId, Rect, document, geometry::Display};
use crate::error::AppError;
use pdfium_render::prelude::*;
use serde::{Deserialize, Serialize};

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
    },
}

pub(super) type Sink = Box<dyn Fn(SearchEvent) -> bool + Send>;

pub(super) struct Search {
    pub id: SearchId,
    pub doc_id: DocId,
    query: String,
    options: PdfSearchOptions,
    send: Sink,
    next: u32,
    total: usize,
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
            options: PdfSearchOptions::new()
                .match_case(opts.match_case)
                .match_whole_word(opts.whole_word),
            send,
            next: 0,
            total: 0,
        }
    }

    // Never retain a native search, page, or text handle across a yield.
    pub fn slice(&mut self, doc: &PdfDocument<'_>) -> bool {
        let page_index = self.next;
        let page_count = doc.pages().len() as u32;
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
        if self.next == page_count {
            (self.send)(SearchEvent::Done {
                total_hits: self.total,
            });
            return false;
        }
        true
    }

    fn page_hits(&self, doc: &PdfDocument<'_>) -> Result<Vec<SearchHit>, AppError> {
        let page = document::page(doc, self.next)?;
        let display = Display::new(&page)?;
        let text = page.text().map_err(AppError::internal)?;
        let search = text
            .search(&self.query, &self.options)
            .map_err(AppError::internal)?;
        let mut hits = Vec::new();
        let mut chars = None;
        while let Some(found) = search.find_next() {
            let mut segments = found.iter().map(|s| s.bounds());
            let Some(first) = segments.next() else {
                continue;
            };
            let rects = std::iter::once(first)
                .chain(segments)
                .map(|r| display.rect(r))
                .collect();
            let snippet = snippet(
                chars.get_or_insert_with(|| text.chars()),
                first,
                &self.query,
            );
            hits.push(SearchHit { rects, snippet });
        }
        Ok(hits)
    }
}

// pdfium-render exposes result rectangles but keeps their character offsets
// private. Locate a nearby glyph on the first segment for a bounded excerpt.
fn snippet(chars: &PdfPageTextChars<'_>, first: PdfRect, query: &str) -> String {
    let center = |a: PdfPoints, b: PdfPoints| PdfPoints::new((a.value + b.value) / 2.);
    let tolerance = PdfPoints::new(2.);
    let Some(anchor) = chars.get_char_near_point(
        center(first.left(), first.right()),
        tolerance,
        center(first.bottom(), first.top()),
        tolerance,
    ) else {
        return query.chars().take(90).collect();
    };
    let start = anchor.index().saturating_sub(45);
    let end = (anchor.index() + 45).min(chars.len());
    (start..end)
        .filter_map(|i| chars.get(i).ok()?.unicode_char())
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}
