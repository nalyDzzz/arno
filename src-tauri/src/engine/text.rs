// SPDX-License-Identifier: GPL-3.0-or-later
use super::{Rect, document, geometry::Display};
use crate::error::AppError;
use pdfium_render::prelude::*;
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
}

impl Span {
    fn glyph(rect: Rect, font_size: f32, angle: f32) -> Self {
        let (sin, cos) = angle.to_radians().sin_cos();
        let cx = rect.x + rect.width / 2.;
        let cy = rect.y + rect.height / 2.;
        let u = cx * cos + cy * sin;
        let v = cy * cos - cx * sin;
        let w = (rect.width * cos.abs() + rect.height * sin.abs()) / 2.;
        let h = (rect.height * cos.abs() + rect.width * sin.abs()) / 2.;
        Self {
            text: String::new(),
            font_size,
            angle,
            left: u - w,
            right: u + w,
            top: v - h,
            bottom: v + h,
        }
    }

    fn finish(self, eol: bool) -> TextRun {
        let (sin, cos) = self.angle.to_radians().sin_cos();
        TextRun {
            text: self.text,
            x: self.left * cos - self.top * sin,
            y: self.left * sin + self.top * cos,
            width: self.right - self.left,
            height: self.bottom - self.top,
            font_size: self.font_size,
            angle: self.angle,
            eol,
        }
    }
}

pub(super) fn extract(doc: &PdfDocument<'_>, index: u32) -> Result<PageText, AppError> {
    let page = document::page(doc, index)?;
    let display = Display::new(&page)?;
    let text = page.text().map_err(AppError::internal)?;
    let mut runs = Vec::new();
    let mut span: Option<Span> = None;
    let mut leading = String::new();
    for glyph in text.chars().iter() {
        let Some(ch) = glyph.unicode_char() else {
            continue;
        };
        match ch {
            '\r' | '\n' => {
                if let Some(line) = span.take() {
                    runs.push(line.finish(true));
                }
                leading.clear();
                continue;
            }
            '\0' => continue,
            c if c.is_whitespace() => {
                // PDFium also inserts synthetic spaces with no real bounds.
                if let Some(line) = &mut span {
                    line.text.push(c);
                } else {
                    leading.push(c);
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
        let mut next = Span::glyph(display.rect(bounds), size, angle);
        if let Some(line) = &mut span {
            let gap = (next.left - line.right).max(line.left - next.right);
            if line.font_size == size && line.angle == angle && gap < 1.5 * size {
                line.left = line.left.min(next.left);
                line.right = line.right.max(next.right);
                line.top = line.top.min(next.top);
                line.bottom = line.bottom.max(next.bottom);
                line.text.push(ch);
                continue;
            }
            runs.push(span.take().unwrap().finish(false));
        }
        next.text = std::mem::take(&mut leading);
        next.text.push(ch);
        span = Some(next);
    }
    if let Some(last) = span {
        runs.push(last.finish(true));
    }
    Ok(PageText { runs })
}
