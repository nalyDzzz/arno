// SPDX-License-Identifier: GPL-3.0-or-later
//! Lossy presets only replace well-understood image XObjects in a private
//! incremental revision. The final qpdf rewrite discards the old streams.
use super::*;
use image::{
    DynamicImage, GrayImage, ImageDecoder, RgbImage,
    codecs::jpeg::{JpegDecoder, JpegEncoder},
    imageops::FilterType,
};
use lopdf::{Document as Pdf, content::Content};
use std::io::Cursor;
use tempfile::NamedTempFile;

const CONTENT_LIMIT: usize = 4 * 1024 * 1024;
const PIXELS: u64 = 32 * 1024 * 1024;

// Translation and page rotation do not affect lengths. Retain the entire
// linear transform for nested rotations, reflections and shears.
#[derive(Clone, Copy)]
struct Matrix(f64, f64, f64, f64);
impl Matrix {
    fn concat(self, operands: &[Object]) -> Option<Self> {
        let [a, b, c, d, _, _] = operands else {
            return None;
        };
        let number = |o: &Object| o.as_float().ok().map(f64::from);
        let (a, b, c, d) = (number(a)?, number(b)?, number(c)?, number(d)?);
        Some(Self(
            self.0 * a + self.2 * b,
            self.1 * a + self.3 * b,
            self.0 * c + self.2 * d,
            self.1 * c + self.3 * d,
        ))
    }
}

#[derive(Default)]
struct Placement {
    width: f64,
    height: f64,
}

struct Usage<'a> {
    pdf: &'a Pdf,
    placed: BTreeMap<ObjectId, Placement>,
    remaining: usize,
}
impl Usage<'_> {
    fn scan(
        &mut self,
        bytes: &[u8],
        resources: &Dictionary,
        mut matrix: Matrix,
        depth: usize,
    ) -> Option<()> {
        if depth > 12 {
            return None;
        }
        self.remaining = self.remaining.checked_sub(bytes.len() + 1)?;
        let mut stack = vec![];
        for op in Content::decode(bytes).ok()?.operations {
            match op.operator.as_str() {
                "q" => stack.push(matrix),
                "Q" => matrix = stack.pop()?,
                "cm" => matrix = matrix.concat(&op.operands)?,
                "Do" => {
                    let name = op.operands.first()?.as_name().ok()?;
                    let objects = resources
                        .get_deref(b"XObject", self.pdf)
                        .ok()?
                        .as_dict()
                        .ok()?;
                    let id = objects.get(name).ok()?.as_reference().ok()?;
                    let x = self.pdf.get_object(id).ok()?.as_stream().ok()?;
                    match x.dict.get(b"Subtype").ok()?.as_name().ok()? {
                        b"Image" => {
                            let p = self.placed.entry(id).or_default();
                            p.width = p.width.max(matrix.0.hypot(matrix.1));
                            p.height = p.height.max(matrix.2.hypot(matrix.3));
                        }
                        b"Form" => {
                            let mut nested = matrix;
                            if x.dict.has(b"Matrix") {
                                nested = nested.concat(
                                    x.dict
                                        .get_deref(b"Matrix", self.pdf)
                                        .ok()?
                                        .as_array()
                                        .ok()?,
                                )?;
                            }
                            let local = if x.dict.has(b"Resources") {
                                x.dict
                                    .get_deref(b"Resources", self.pdf)
                                    .ok()?
                                    .as_dict()
                                    .ok()?
                            } else {
                                resources
                            };
                            let content = x
                                .get_plain_content_with_limit(CONTENT_LIMIT.min(self.remaining))
                                .ok()?;
                            self.scan(&content, local, nested, depth + 1)?;
                        }
                        _ => {}
                    }
                }
                _ => {}
            }
        }
        Some(())
    }

    fn page(&mut self, id: ObjectId) -> Option<()> {
        let page = self.pdf.get_dictionary(id).ok()?;
        let (inline, refs) = self.pdf.get_page_resources(id).ok()?;
        let Some(resources) = inline.or_else(|| self.pdf.get_dictionary(*refs.first()?).ok())
        else {
            return Some(());
        };
        let unit = if page.has(b"UserUnit") {
            f64::from(
                page.get_deref(b"UserUnit", self.pdf)
                    .ok()?
                    .as_float()
                    .ok()?,
            )
        } else {
            1.
        };
        if !unit.is_finite() || unit <= 0. {
            return None;
        }
        let bytes = self
            .pdf
            .get_page_content_with_limit(id, CONTENT_LIMIT)
            .ok()?;
        self.scan(&bytes, resources, Matrix(unit, 0., 0., unit), 0)
    }
}

fn recompress(stream: &Stream, placed: &Placement, dpi: f64, quality: u8) -> Option<Stream> {
    let dict = &stream.dict;
    let integer = |key: &[u8]| u32::try_from(dict.get(key).ok()?.as_i64().ok()?).ok();
    let (w, h) = (integer(b"Width")?, integer(b"Height")?);
    if w == 0
        || h == 0
        || w > u16::MAX as u32
        || h > u16::MAX as u32
        || u64::from(w) * u64::from(h) > PIXELS
        || integer(b"BitsPerComponent")? != 8
        || [
            "Decode",
            "Mask",
            "ImageMask",
            "SMaskInData",
            "F",
            "Alternates",
        ]
        .iter()
        .any(|key| dict.has(key.as_bytes()))
    {
        return None;
    }
    let channels = match dict.get(b"ColorSpace").ok()?.as_name().ok()? {
        b"DeviceRGB" => 3,
        b"DeviceGray" => 1,
        _ => return None,
    };
    let scale = (placed.width / w as f64).max(placed.height / h as f64) * dpi / 72.;
    if !scale.is_finite() || scale <= 0. || scale >= 1. {
        return None;
    }
    let tw = (w as f64 * scale).ceil() as u32;
    let th = (h as f64 * scale).ceil() as u32;
    let pixels = match stream.filters().ok()?.as_slice() {
        [b"DCTDecode" | b"DCT"] if !dict.has(b"DecodeParms") => {
            if images::jpeg_info(&stream.content).ok()?.0 as usize != channels {
                return None;
            }
            let decoder = JpegDecoder::new(Cursor::new(&stream.content)).ok()?;
            if decoder.dimensions() != (w, h) {
                return None;
            }
            DynamicImage::from_decoder(decoder).ok()?
        }
        [b"FlateDecode" | b"Fl"] => {
            // Do not silently treat unresolved predictor parameters as
            // plain pixels. TIFF horizontal differencing has the same length.
            if let Ok(params) = dict.get(b"DecodeParms") {
                let d = match params {
                    Object::Dictionary(d) => d,
                    Object::Array(a) if a.len() == 1 => a[0].as_dict().ok()?,
                    _ => return None,
                };
                if d.has(b"Predictor") {
                    let predictor = d.get(b"Predictor").ok()?.as_i64().ok()?;
                    if predictor != 1
                        && (!(10..=15).contains(&predictor)
                            || d.get(b"Columns").ok()?.as_i64().ok()? != i64::from(w)
                            || d.get(b"Colors").and_then(Object::as_i64).unwrap_or(1)
                                != channels as i64
                            || d.get(b"BitsPerComponent")
                                .and_then(Object::as_i64)
                                .unwrap_or(8)
                                != 8)
                    {
                        return None;
                    }
                }
            }
            let expected = w as usize * h as usize * channels;
            let raw = stream
                .decompressed_content_with_limit(expected + h as usize)
                .ok()?;
            if raw.len() != expected {
                return None;
            }
            if channels == 3 {
                DynamicImage::ImageRgb8(RgbImage::from_raw(w, h, raw)?)
            } else {
                DynamicImage::ImageLuma8(GrayImage::from_raw(w, h, raw)?)
            }
        }
        _ => return None,
    };
    let reduced = pixels.resize_exact(tw, th, FilterType::Triangle);
    let mut data = Vec::new();
    JpegEncoder::new_with_quality(&mut data, quality)
        .encode_image(&reduced)
        .ok()?;
    if data.len() >= stream.content.len() {
        return None;
    }
    // Preserve the original soft mask at full resolution. It has its own
    // sample grid in the image unit square and can be shared across images.
    let mut dict = dict.clone();
    dict.remove(b"DecodeParms");
    dict.set("Filter", "DCTDecode");
    dict.set("Width", tw);
    dict.set("Height", th);
    Some(Stream::new(dict, data))
}

pub(super) fn downsample(
    input: NamedTempFile,
    password: Option<&str>,
    count: usize,
    dpi: f64,
    quality: u8,
    progress: &Progress,
) -> Result<NamedTempFile> {
    let bytes = read_source(&mut input.reopen()?)?;
    let mut ranges = ImageRanges::new();
    let (mut file, pages) = Editor::parse_objects(bytes, password, count, Some(&mut ranges))?;
    let pdf = file.get_prev_documents();
    let mut usage = Usage {
        pdf,
        placed: BTreeMap::new(),
        remaining: 128 * 1024 * 1024,
    };
    for page in pages {
        progress.check()?;
        if usage.page(page).is_none() {
            // An unknown placement might be the largest use of a shared
            // image. Fall back to a lossless rewrite rather than guess.
            return Ok(input);
        }
    }
    let masks: BTreeSet<_> = pdf
        .objects
        .values()
        .filter_map(|o| o.as_stream().ok())
        .flat_map(|s| {
            [b"SMask".as_slice(), b"Mask"]
                .into_iter()
                .filter_map(|key| s.dict.get(key).ok()?.as_reference().ok())
        })
        .collect();
    for (id, placed) in usage.placed {
        progress.check()?;
        if masks.contains(&id) {
            continue;
        }
        let Some(stream) = file
            .get_prev_documents()
            .objects
            .get(&id)
            .and_then(|o| o.as_stream().ok())
        else {
            continue;
        };
        let mut restored;
        let stream = if let Some(range) = ranges.get(&id) {
            restored = stream.clone();
            restored.content = file.get_prev_documents_bytes()[range.clone()].to_vec();
            &restored
        } else {
            stream
        };
        if let Some(smaller) = recompress(stream, &placed, dpi, quality) {
            file.new_document.set_object(id, smaller);
        }
    }
    if file.new_document.objects.is_empty() {
        return Ok(input);
    }
    progress.check()?;
    let mut output = NamedTempFile::new()?;
    file.save_to(output.as_file_mut()).map_err(save::failed)?;
    Ok(output)
}
