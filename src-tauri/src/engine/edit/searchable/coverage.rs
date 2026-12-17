// SPDX-License-Identifier: GPL-3.0-or-later
use super::*;
use pdfium_render::prelude::*;

// Sampling the union avoids double counting overlapping objects.
struct Mask([u128; 128]);
impl Mask {
    fn mark(&mut self, r: Rect, w: f32, h: f32) {
        let cell = |v: f32, span: f32| (v * 128. / span).round().clamp(0., 128.) as usize;
        let (x, right) = (cell(r.x, w), cell(r.x + r.width, w));
        if right <= x {
            return;
        }
        let bits = (u128::MAX >> (128 - (right - x))) << x;
        for row in self
            .0
            .iter_mut()
            .take(cell(r.y + r.height, h))
            .skip(cell(r.y, h))
        {
            *row |= bits;
        }
    }
    fn covered(&self, text: &Self) -> bool {
        let image: u32 = self.0.iter().map(|r| r.count_ones()).sum();
        let covered: u32 = self
            .0
            .iter()
            .zip(text.0)
            .map(|(a, b)| (a & b).count_ones())
            .sum();
        image > 0 && covered * 20 >= image
    }
}

fn image(object: &PdfPageObject<'_>, depth: usize) -> bool {
    object.as_image_object().is_some()
        || (depth < 16
            && object
                .as_x_object_form_object()
                .is_some_and(|form| form.iter().any(|child| image(&child, depth + 1))))
}

impl Document {
    pub(in crate::engine) fn ocr_coverage(
        &self,
        index: u32,
        skip: bool,
        layer: bool,
    ) -> Result<std::result::Result<Vec<Rect>, SkipReason>> {
        let page = self.page(index)?;
        let display = self.display(index, &page)?;
        let (w, h) = (page.width().value, page.height().value);
        let mut images = Mask([0; 128]);
        let mut found = false;
        for object in page.objects().iter() {
            if image(&object, 0) {
                found = true;
                if let Ok(b) = object.bounds() {
                    images.mark(display.rect(b.to_rect()), w, h);
                }
            }
        }
        if !found {
            return Ok(Err(SkipReason::NoImage));
        }
        let text = page.text().map_err(AppError::internal)?;
        let mut native = Vec::new();
        let mut mask = Mask([0; 128]);
        for ch in text.chars().iter() {
            if ch
                .unicode_char()
                .is_none_or(|c| c.is_whitespace() || c == '\0')
                || (layer && matches!(ch.font_name().as_str(), "RectoOCR" | "RectoOCR-Identity-H"))
            {
                continue;
            }
            if let Ok(b) = ch.tight_bounds().or_else(|_| ch.loose_bounds()) {
                let r = display.rect(b);
                mask.mark(r, w, h);
                native.push(r);
            }
        }
        if skip && images.covered(&mask) {
            return Ok(Err(SkipReason::NativeText));
        }
        Ok(Ok(native))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sparse_header_and_dense_text() {
        let mut image = Mask([0; 128]);
        let mut text = Mask([0; 128]);
        let mark = |mask: &mut Mask, height| {
            mask.mark(
                Rect {
                    x: 0.,
                    y: 0.,
                    width: 128.,
                    height,
                },
                128.,
                128.,
            )
        };
        mark(&mut image, 128.);
        mark(&mut text, 6.);
        assert!(!image.covered(&text));
        mark(&mut text, 7.);
        assert!(image.covered(&text));
    }
}
