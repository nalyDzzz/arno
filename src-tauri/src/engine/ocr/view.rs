// SPDX-License-Identifier: GPL-3.0-or-later
use super::{OcrPage, OcrWord};
use crate::engine::{Point, SearchHit, SearchOptions, Selection, SelectionEndpoint, TextRun};

impl OcrWord {
    fn run(&self, eol: bool) -> TextRun {
        let [a, b, c, _] = self.quad;
        let height = (c.x - a.x).hypot(c.y - a.y);
        let mut text = self.text.clone();
        if !eol {
            text.push(' ');
        }
        TextRun {
            text,
            glyph_centers: Vec::new(),
            x: a.x,
            y: a.y,
            width: (b.x - a.x).hypot(b.y - a.y),
            height,
            baseline: 0.85 * height,
            font_size: height,
            angle: (b.y - a.y).atan2(b.x - a.x).to_degrees().rem_euclid(360.),
            eol,
        }
    }
    fn distance(&self, p: Point) -> f32 {
        let r = self.rect;
        let x = (r.x - p.x).max(p.x - r.x - r.width).max(0.);
        let y = (r.y - p.y).max(p.y - r.y - r.height).max(0.);
        x * x + y * y
    }
}

impl OcrPage {
    fn words(&self) -> impl Iterator<Item = (&OcrWord, bool)> {
        self.lines.iter().flat_map(|line| {
            line.words
                .iter()
                .enumerate()
                .map(|(i, w)| (w, i + 1 == line.words.len()))
        })
    }
    pub(in crate::engine) fn runs(&self) -> Vec<TextRun> {
        self.words().map(|(word, eol)| word.run(eol)).collect()
    }
    pub(in crate::engine) fn selection(
        &self,
        from: SelectionEndpoint,
        to: SelectionEndpoint,
    ) -> Selection {
        // OCR deliberately snaps to whole words. In a gap, use the
        // boundary beside the nearest word without including that word.
        let span = |endpoint| {
            let p = match endpoint {
                SelectionEndpoint::Caret { run, offset } => {
                    return (run, run.saturating_add(usize::from(offset > 0)));
                }
                SelectionEndpoint::Point(p) => p,
            };
            let Some((i, (word, _))) = self
                .words()
                .enumerate()
                .min_by(|(_, (a, _)), (_, (b, _))| a.distance(p).total_cmp(&b.distance(p)))
            else {
                return (0, 0);
            };
            let [a, b, ..] = word.quad;
            let (dx, dy) = (b.x - a.x, b.y - a.y);
            let u = (p.x - a.x) * dx + (p.y - a.y) * dy;
            if u < 0. {
                (i, i)
            } else if u > dx * dx + dy * dy {
                (i + 1, i + 1)
            } else {
                (i, i + 1)
            }
        };
        let (a, b) = (span(from), span(to));
        let (start, end) = (a.0.min(b.0), a.1.max(b.1));
        let mut result = Selection::default();
        for (i, (word, eol)) in self.words().enumerate().take(end).skip(start) {
            result.quads.push(word.quad);
            result.text.push_str(&word.text);
            if i + 1 < end {
                result.text.push(if eol { '\n' } else { ' ' });
            }
        }
        result
    }

    // Index word ranges in the searched string itself. Lowercasing can
    // change UTF-8 lengths, so keep separate original offsets for snippets.
    pub(in crate::engine) fn search(
        &self,
        query: &str,
        options: &SearchOptions,
        hits: &mut Vec<SearchHit>,
        limit: usize,
    ) -> bool {
        let fold = |s: &str| {
            if options.match_case {
                s.to_owned()
            } else {
                s.to_lowercase()
            }
        };
        let needle = fold(&query.split_whitespace().collect::<Vec<_>>().join(" "));
        if needle.is_empty() {
            return false;
        }
        let mut text = String::new();
        let mut original = String::new();
        let mut spans = Vec::new();
        for (word, _) in self.words() {
            if !text.is_empty() {
                text.push(' ');
                original.push(' ');
            }
            let start = text.len();
            text.push_str(&fold(&word.text));
            spans.push((start..text.len(), word.rect, original.len()));
            original.push_str(&word.text);
        }
        let native = hits.len();
        let boundary = |c: char| c.is_alphanumeric() || c == '_';
        for (start, _) in text.match_indices(&needle) {
            let end = start + needle.len();
            if options.whole_word
                && (text[..start].chars().next_back().is_some_and(boundary)
                    || text[end..].chars().next().is_some_and(boundary))
            {
                continue;
            }
            let first = spans.partition_point(|(range, ..)| range.end <= start);
            let last = spans.partition_point(|(range, ..)| range.start < end);
            let rect = spans[first].1;
            // Avoid duplicating native matches on mixed pages.
            if hits[..native].iter().flat_map(|hit| &hit.rects).any(|r| {
                r.x < rect.x + rect.width
                    && rect.x < r.x + r.width
                    && r.y < rect.y + rect.height
                    && rect.y < r.y + r.height
            }) {
                continue;
            }
            if hits.len() >= limit {
                return true;
            }
            let offset = spans[first].2;
            let left = original[..offset]
                .char_indices()
                .rev()
                .nth(44)
                .map_or(0, |(i, _)| i);
            hits.push(SearchHit {
                rects: spans[first..last].iter().map(|s| s.1).collect(),
                snippet: original[left..].chars().take(90).collect(),
            });
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::{Rect, ocr::OcrLine};
    #[test]
    fn drag_in_word_gaps_omits_outer_words() {
        let point = |x| Point { x, y: 0. };
        let word = |x| OcrWord {
            text: format!("{x}"),
            quad: [point(x), point(x + 10.), point(x), point(x + 10.)],
            rect: Rect {
                x,
                y: 0.,
                width: 10.,
                height: 5.,
            },
        };
        let page = OcrPage {
            page_index: 0,
            revision: 0,
            language: "en-US".into(),
            text_angle: None,
            lines: vec![OcrLine::new(vec![word(0.), word(20.), word(40.)])],
        };
        let select = |a, b| page.selection(point(a).into(), point(b).into()).text;
        assert_eq!(select(11., 39.), "20");
        assert_eq!(select(39., 11.), "20");
        assert_eq!(select(11., 19.), "");
        assert_eq!(select(21., 22.), "20");
    }

    #[test]
    fn search_keeps_unicode_offsets_boundaries_case_and_caps() {
        let word = |text: &str, x: f32| OcrWord {
            text: text.into(),
            quad: [Point { x, y: 0. }; 4],
            rect: Rect {
                x,
                y: 0.,
                width: 10.,
                height: 10.,
            },
        };
        let page = OcrPage {
            page_index: 0,
            revision: 0,
            language: "en-US".into(),
            text_angle: None,
            lines: vec![
                OcrLine::new(vec![word("İ", 0.), word("Ocean", 12.)]),
                OcrLine::new(vec![word("waves", 24.), word("ocean", 36.)]),
            ],
        };
        let mut hits = vec![];
        let mut opts = SearchOptions {
            match_case: false,
            whole_word: true,
        };
        assert!(!page.search("oce", &opts, &mut hits, 1));
        assert!(hits.is_empty());
        assert!(page.search("ocean", &opts, &mut hits, 1));
        assert_eq!(hits[0].rects[0].x, 12.);
        assert_eq!(hits[0].snippet, "İ Ocean waves ocean");
        hits.clear();
        opts.match_case = true;
        assert!(!page.search("ocean", &opts, &mut hits, 1));
        assert_eq!(hits[0].rects[0].x, 36.);
        hits.clear();
        opts.whole_word = false;
        assert!(!page.search("ean  wav", &opts, &mut hits, 1));
        assert_eq!(hits[0].rects.len(), 2);
        assert!(!page.search("Ocean", &opts, &mut hits, 1));
        assert_eq!(hits.len(), 1);
    }
}
