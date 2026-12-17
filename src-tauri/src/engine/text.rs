// SPDX-License-Identifier: GPL-3.0-or-later
use super::Rect;
use crate::error::AppError;
use serde::Serialize;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageText {
    pub runs: Vec<TextRun>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextRun {
    pub text: String,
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
        self.angle != next.angle
            || (self.origin - next.origin).abs() > 0.5 * self.font_size.max(next.font_size)
            || next.left < self.right - self.font_size
    }

    fn finish(mut self, eol: bool) -> TextRun {
        if eol && self.text.ends_with(' ') {
            self.text.pop();
        }
        let (sin, cos) = self.angle.to_radians().sin_cos();
        TextRun {
            text: self.text,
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
    let mut runs = Vec::new();
    let mut span: Option<Span> = None;
    for glyph in text.chars().iter() {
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
        let hyphen = ch == '\u{2}';
        let ch = if hyphen { '-' } else { ch };
        if let Some(mut line) = span.take() {
            let eol = line.starts_line(&next);
            if !eol && line.font_size == size && next.left - line.right < 1.5 * size {
                line.left = line.left.min(next.left);
                line.right = line.right.max(next.right);
                next = line;
            } else {
                runs.push(line.finish(eol));
            }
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
    Ok(PageText { runs })
}

#[cfg(test)]
mod tests {
    use super::*;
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
    }
}
