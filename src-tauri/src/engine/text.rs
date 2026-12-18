// SPDX-License-Identifier: GPL-3.0-or-later
use super::{Point, Quad, Rect, geometry::Display};
use crate::error::AppError;
use pdfium_render::prelude::PdfPageText;
use serde::Serialize;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageText {
    pub source: TextSource,
    pub runs: Vec<TextRun>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum TextSource {
    Native,
    Ocr,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextRun {
    pub text: String,
    /// Baseline positions relative to the run, one per non-space scalar.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub glyph_centers: Vec<f32>,
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
    pub baseline: f32,
    pub font_size: f32,
    pub angle: f32,
    pub eol: bool,
}

// Project glyph boxes onto the baseline and its perpendicular. Only the
// finished run's top-left corner needs rotating back to display space.
struct Span {
    text: String,
    centers: Vec<f32>,
    font_size: f32,
    angle: f32,
    left: f32,
    right: f32,
    top: f32,
    bottom: f32,
    origin: f32,
}

impl Span {
    fn glyph(rect: Rect, loose: Rect, origin: (f32, f32), font_size: f32, angle: f32) -> Self {
        let (sin, cos) = angle.to_radians().sin_cos();
        let cx = rect.x + rect.width / 2.;
        let cy = rect.y + rect.height / 2.;
        let u = cx * cos + cy * sin;
        let v = (loose.y + loose.height / 2.) * cos - (loose.x + loose.width / 2.) * sin;
        let w = (rect.width * cos.abs() + rect.height * sin.abs()) / 2.;
        let h = (loose.height * cos.abs() + loose.width * sin.abs()) / 2.;
        Self {
            text: String::new(),
            centers: Vec::new(),
            font_size,
            angle,
            left: u - w,
            right: u + w,
            top: v - h,
            bottom: v + h,
            origin: origin.1 * cos - origin.0 * sin,
        }
    }

    fn starts_line(&self, next: &Span) -> bool {
        // Independently fitted word matrices on the same skewed OCR line
        // differ slightly after PDF number rounding and atan2.
        let delta = (self.angle - next.angle).abs();
        delta.min(360. - delta) > 0.01
            || (self.origin - next.origin).abs() > 0.5 * self.font_size.max(next.font_size)
            || next.left < self.right - self.font_size
    }

    fn finish(mut self, eol: bool) -> TextRun {
        if eol && self.text.ends_with(' ') {
            self.text.pop();
        }
        let (sin, cos) = self.angle.to_radians().sin_cos();
        for center in &mut self.centers {
            *center -= self.left;
        }
        TextRun {
            text: self.text,
            glyph_centers: self.centers,
            x: self.left * cos - self.top * sin,
            y: self.left * sin + self.top * cos,
            width: self.right - self.left,
            height: self.bottom - self.top,
            baseline: self.origin - self.top,
            font_size: self.font_size,
            angle: self.angle,
            eol,
        }
    }
}

pub(super) fn extract(doc: &super::document::Document, index: u32) -> Result<PageText, AppError> {
    let page = doc.page(index)?;
    let display = doc.display(index, &page)?;
    let text = page.text().map_err(AppError::internal)?;
    let native = runs(&text, display, 0..=usize::MAX, false);
    #[cfg(windows)]
    if native.runs.is_empty()
        && let Some(page) = doc.recognized(index)
    {
        return Ok(PageText {
            source: TextSource::Ocr,
            runs: page.runs(),
        });
    }
    Ok(native)
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Selection {
    pub text: String,
    pub quads: Vec<Quad>,
}

// A DOM selection already identifies its boundaries. Do not turn those
// back into approximate page coordinates, especially for proportional text.
#[derive(Clone, Copy, serde::Deserialize)]
#[serde(untagged, rename_all = "camelCase")]
pub enum SelectionEndpoint {
    Point(Point),
    Caret { run: usize, offset: usize },
}

impl From<Point> for SelectionEndpoint {
    fn from(point: Point) -> Self {
        Self::Point(point)
    }
}

// Count visible glyphs before the caret. Spaces have no reliable PDFium
// boxes and never bound a selection. The extraction map keeps interior ones.
fn boundary(runs: &[TextRun], endpoint: SelectionEndpoint) -> usize {
    let mut before = 0;
    let mut best = None;
    for (index, run) in runs.iter().enumerate() {
        match endpoint {
            SelectionEndpoint::Caret {
                run: target,
                offset,
            } if target == index => {
                let mut units = 0;
                for ch in run.text.chars() {
                    units += ch.len_utf16();
                    if units > offset {
                        break;
                    }
                    before += usize::from(!ch.is_whitespace());
                }
                return before;
            }
            SelectionEndpoint::Caret { .. } => {}
            SelectionEndpoint::Point(p) => {
                // Match textHit.ts: prefer the line under the pointer,
                // then the closest run in that band (including columns).
                let (sin, cos) = run.angle.to_radians().sin_cos();
                let u = (p.x - run.x) * cos + (p.y - run.y) * sin;
                let v = (p.y - run.y) * cos - (p.x - run.x) * sin;
                let du = (-u).max(u - run.width).max(0.);
                let dv = (-v).max(v - run.height).max(0.);
                let score = (dv > 0., du * du + dv * dv);
                if best.is_none_or(|(prior, _)| score < prior) {
                    let offset = run.glyph_centers.iter().take_while(|&&x| x <= u).count();
                    best = Some((score, before + offset));
                }
            }
        }
        before += run.glyph_centers.len();
    }
    best.map_or(before, |(_, offset)| offset)
}

pub(super) fn selection(
    doc: &super::document::Document,
    index: u32,
    from: SelectionEndpoint,
    to: SelectionEndpoint,
) -> Result<Selection, AppError> {
    let page = doc.page(index)?;
    let display = doc.display(index, &page)?;
    let text = page.text().map_err(AppError::internal)?;
    let mut offsets = Vec::new();
    let native = mapped_runs(&text, display, 0..=usize::MAX, false, Some(&mut offsets));
    #[cfg(windows)]
    if offsets.is_empty()
        && let Some(page) = doc.recognized(index)
    {
        return Ok(page.selection(from, to));
    }
    let a = boundary(&native.runs, from);
    let b = boundary(&native.runs, to);
    let selected_indices = &offsets[a.min(b)..a.max(b)];
    let (Some(&first), Some(&last)) = (selected_indices.first(), selected_indices.last()) else {
        return Ok(Selection::default());
    };
    Ok(selected(runs(&text, display, first..=last, true)))
}

#[derive(Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Anchor {
    pub quote: String,
    pub occurrence: usize,
    pub context: String,
    pub quads: Vec<Quad>,
}

pub(super) fn quote(
    doc: &super::document::Document,
    index: u32,
    quote: &str,
    occurrence: usize,
) -> Result<Anchor, AppError> {
    let page = doc.page(index)?;
    let display = doc.display(index, &page)?;
    let text = page.text().map_err(AppError::internal)?;
    // Use exactly the runs that read_pages exposes. Only visible glyphs need
    // indices: synthetic spaces and line endings never bound a selection.
    let mut offsets = Vec::new();
    let native = mapped_runs(&text, display, 0..=usize::MAX, false, Some(&mut offsets));
    let mut raw = String::new();
    for run in native.runs {
        raw.push_str(&run.text);
        if run.eol {
            raw.push('\n');
        }
    }
    let found = |quads, context| Anchor {
        quote: quote.into(),
        occurrence,
        context,
        quads,
    };
    if let Some((start, _)) = raw.match_indices(quote).nth(occurrence - 1) {
        let end = start + quote.len();
        let visible = |s: &str| s.chars().filter(|c| !c.is_whitespace()).count();
        let a = visible(&raw[..start]);
        let b = a + visible(quote);
        if a < b && b <= offsets.len() {
            let left = raw[..start]
                .char_indices()
                .rev()
                .nth(59)
                .map_or(0, |(i, _)| i);
            let right = raw[end..]
                .char_indices()
                .nth(60)
                .map_or(raw.len(), |(i, _)| end + i);
            let quads = selected(runs(&text, display, offsets[a]..=offsets[b - 1], true)).quads;
            return Ok(found(quads, raw[left..right].into()));
        }
    }
    #[cfg(windows)]
    if raw.is_empty()
        && let Some(page) = doc.recognized(index)
    {
        let mut hits = vec![];
        page.search(
            quote,
            &super::SearchOptions {
                match_case: true,
                whole_word: false,
            },
            &mut hits,
            occurrence,
        );
        if let Some(hit) = hits.get(occurrence - 1)
            && let (Some(a), Some(b)) = (hit.rects.first(), hit.rects.last())
        {
            let center = |r: &Rect| Point {
                x: r.x + r.width / 2.,
                y: r.y + r.height / 2.,
            };
            let selection = page.selection(center(a).into(), center(b).into());
            if selection.text == quote {
                return Ok(found(selection.quads, hit.snippet.clone()));
            }
        }
    }
    Err(AppError::new(
        crate::error::ErrorCode::InvalidEdit,
        "Exact quote not found.",
    ))
}

fn selected(page: PageText) -> Selection {
    let mut result = Selection::default();
    for run in page.runs {
        let (sin, cos) = run.angle.to_radians().sin_cos();
        let point = |u: f32, v: f32| Point {
            x: run.x + u * cos - v * sin,
            y: run.y + u * sin + v * cos,
        };
        result.quads.push([
            point(0., 0.),
            point(run.width, 0.),
            point(0., run.height),
            point(run.width, run.height),
        ]);
        result.text.push_str(&run.text);
        if run.eol {
            result.text.push('\n');
        }
    }
    if result.text.ends_with('\n') {
        result.text.pop();
    }
    result
}

fn runs(
    text: &PdfPageText<'_>,
    display: &Display,
    range: std::ops::RangeInclusive<usize>,
    merge_sizes: bool,
) -> PageText {
    mapped_runs(text, display, range, merge_sizes, None)
}
fn mapped_runs(
    text: &PdfPageText<'_>,
    display: &Display,
    range: std::ops::RangeInclusive<usize>,
    merge_sizes: bool,
    mut offsets: Option<&mut Vec<usize>>,
) -> PageText {
    let mut runs = Vec::new();
    let mut span: Option<Span> = None;
    for (index, glyph) in text.chars().iter().enumerate() {
        if index > *range.end() {
            break;
        }
        if !range.contains(&index) {
            continue;
        }
        let Some(ch) = glyph.unicode_char() else {
            continue;
        };
        match ch {
            '\r' | '\n' => {
                if let Some(line) = span.take() {
                    runs.push(line.finish(true));
                }
                continue;
            }
            '\0' => continue,
            c if c.is_whitespace() => {
                // PDFium also inserts synthetic spaces with no real bounds.
                if let Some(line) = &mut span
                    && !line.text.ends_with(' ')
                {
                    line.text.push(' ');
                }
                continue;
            }
            _ => {}
        }
        let Ok(bounds) = glyph.tight_bounds().or_else(|_| glyph.loose_bounds()) else {
            continue;
        };
        let (rotation, scale) = glyph
            .matrix()
            .map(|m| (m.b().atan2(m.a()).to_degrees(), m.c().hypot(m.d())))
            .unwrap_or((0., 1.));
        let angle = (display.rotation as f32 - rotation).rem_euclid(360.);
        let size = glyph.unscaled_font_size().value.abs() * scale;
        let loose = glyph.loose_bounds().unwrap_or(bounds);
        let Ok((ox, oy)) = glyph.origin() else {
            continue;
        };
        let (x, y) = display.position(Some(ox), Some(oy));
        let mut next = Span::glyph(
            display.rect(bounds),
            display.rect(loose),
            (x.unwrap(), y.unwrap()),
            size,
            angle,
        );
        // Projecting axis-aligned glyph boxes twice inflates skewed text.
        // Arno's invisible CID font has known half-em advances and 80/20
        // metrics, so recover its cell directly from the baseline matrix.
        if glyph.unscaled_font_size().value == 1.
            && matches!(glyph.font_name().as_str(), "ArnoOCR" | "ArnoOCR-Identity-H")
            && let Ok(m) = glyph.matrix()
        {
            let (sin, cos) = angle.to_radians().sin_cos();
            next.left = x.unwrap() * cos + y.unwrap() * sin;
            next.right = next.left + m.a().hypot(m.b()) * 0.5;
            next.top = next.origin - size * 0.8;
            next.bottom = next.origin + size * 0.2;
        }
        let center = (next.left + next.right) * 0.5;
        let hyphen = ch == '\u{2}';
        let ch = if hyphen { '-' } else { ch };
        if let Some(mut line) = span.take() {
            let eol = line.starts_line(&next);
            if !eol
                && (merge_sizes || line.font_size == size)
                && next.left - line.right < 1.5 * size
            {
                line.left = line.left.min(next.left);
                line.right = line.right.max(next.right);
                if merge_sizes {
                    line.top = line.top.min(next.top);
                    line.bottom = line.bottom.max(next.bottom);
                }
                next = line;
            } else {
                runs.push(line.finish(eol));
            }
        }
        if let Some(map) = &mut offsets {
            map.push(index);
        }
        if !merge_sizes {
            next.centers.push(center);
        }
        next.text.push(ch);
        if hyphen {
            runs.push(next.finish(true));
        } else {
            span = Some(next);
        }
    }
    if let Some(last) = span {
        runs.push(last.finish(true));
    }
    PageText {
        source: TextSource::Native,
        runs,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn nearest_edges_in_lines_and_column_gaps() {
        let run = |x, y| TextRun {
            text: "Wi Z".into(),
            glyph_centers: vec![8., 18., 30.],
            x,
            y,
            width: 35.,
            height: 10.,
            baseline: 8.,
            font_size: 10.,
            angle: 0.,
            eol: true,
        };
        let runs = [run(0., 0.), run(0., 14.), run(100., 0.)];
        let hit = |x, y| boundary(&runs, Point { x, y }.into());
        assert_eq!(hit(7., 4.), 0);
        assert_eq!(hit(9., 4.), 1);
        assert_eq!(hit(24., 4.), 2);
        assert_eq!(hit(28., 4.), 2);
        assert_eq!(hit(500., 18.), 6);
        // Reading order continues down the left column, then down the right.
        assert_eq!(hit(41., 4.), 3);
        assert_eq!(hit(95., 4.), 6);
        assert_eq!(hit(110., 4.), 7);
    }

    #[test]
    fn breaks_without_explicit_separators() {
        let span = |x, y| {
            let rect = Rect {
                x,
                y,
                width: 30.,
                height: 12.,
            };
            Span::glyph(rect, rect, (x, y + 9.), 12., 0.)
        };
        let line = span(20., 20.);
        assert!(line.starts_line(&span(25., 20.)));
        assert!(line.starts_line(&span(50., 35.)));
        assert!(!line.starts_line(&span(48., 21.)));
        let mut next = span(48., 21.);
        next.angle = 359.9999;
        assert!(!line.starts_line(&next));
        next.angle = 1.;
        assert!(line.starts_line(&next));
    }
}
