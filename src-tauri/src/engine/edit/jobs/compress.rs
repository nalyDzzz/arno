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
    forms: BTreeSet<ObjectId>,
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
                            self.forms.insert(id);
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

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompressionReport {
    pub skipped_images: usize,
    pub skipped_by_reason: BTreeMap<&'static str, usize>,
    pub lossless_fallback_pages: Vec<usize>,
}

impl CompressionReport {
    fn skip(&mut self, reason: &'static str) {
        self.skipped_images += 1;
        *self.skipped_by_reason.entry(reason).or_default() += 1;
    }
}

// Follow the graph by *use*, not just object number. A resource dictionary,
// XObject table or form reached again from an appearance, pattern, font,
// soft mask or unknown context must be visited again as unmeasured.
#[derive(Clone, Copy, Eq, Ord, PartialEq, PartialOrd)]
enum Context {
    PageTree,
    Resources,
    XObjects,
    Measured,
    Other,
}

impl Usage<'_> {
    fn unmeasured(&self, pages: &[ObjectId]) -> BTreeSet<ObjectId> {
        use Context::*;
        let mut page_tree = BTreeSet::new();
        for &page in pages {
            let mut node = page;
            while page_tree.insert(node) {
                let Ok(parent) = self
                    .pdf
                    .get_dictionary(node)
                    .and_then(|d| d.get(b"Parent"))
                    .and_then(Object::as_reference)
                else {
                    break;
                };
                node = parent;
            }
        }
        let mut blocked = BTreeSet::new();
        let mut seen = BTreeSet::new();
        let mut todo: Vec<_> = self.pdf.trailer.iter().map(|(_, v)| (v, Other)).collect();
        while let Some((value, context)) = todo.pop() {
            let dict = match value {
                Object::Reference(id) => {
                    let Some(obj) = self.pdf.objects.get(id) else {
                        continue;
                    };
                    let context = if page_tree.contains(id) {
                        // /Parent, /P and destinations point back to page
                        // boundaries. Their content has its own placement scan.
                        PageTree
                    } else if context == Measured
                        && !self.placed.contains_key(id)
                        && !self.forms.contains(id)
                    {
                        Other
                    } else {
                        context
                    };
                    if seen.insert((*id, context)) {
                        if context == Other {
                            blocked.insert(*id);
                        }
                        todo.push((obj, context));
                    }
                    continue;
                }
                Object::Array(items) => {
                    todo.extend(items.iter().map(|v| (v, Other)));
                    continue;
                }
                Object::Stream(s) => &s.dict,
                Object::Dictionary(d) => d,
                _ => continue,
            };
            // Legacy Type3 fonts and forms can use caller resources.
            if context == Other
                && !dict.has(b"Resources")
                && matches!(
                    dict.get(b"Subtype").and_then(Object::as_name),
                    Ok(b"Type3" | b"Form")
                )
            {
                blocked.extend(self.placed.keys().copied());
            }
            for (key, child) in dict.iter() {
                let next = match (context, key.as_slice()) {
                    (PageTree | Measured, b"Resources") => Resources,
                    (Resources, b"XObject") => XObjects,
                    (XObjects, _) => Measured,
                    _ => Other,
                };
                todo.push((child, next));
            }
        }
        blocked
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
) -> Result<(NamedTempFile, CompressionReport)> {
    let bytes = read_source(&mut input.reopen()?)?;
    let mut ranges = ImageRanges::new();
    let (mut file, pages) = Editor::parse_objects(bytes, password, count, Some(&mut ranges))?;
    let pdf = file.get_prev_documents();
    let mut usage = Usage {
        pdf,
        placed: BTreeMap::new(),
        forms: BTreeSet::new(),
        remaining: 128 * 1024 * 1024,
    };
    let mut report = CompressionReport::default();
    for (index, &page) in pages.iter().enumerate() {
        progress.check()?;
        if usage.page(page).is_none() {
            report.lossless_fallback_pages.push(index);
        }
    }
    let blocked = usage.unmeasured(&pages);
    let mut replacements = Vec::new();
    for (&id, object) in &pdf.objects {
        let Ok(stream) = object.as_stream() else {
            continue;
        };
        if stream.dict.get(b"Subtype").and_then(Object::as_name).ok() != Some(b"Image".as_slice()) {
            continue;
        }
        progress.check()?;
        if !report.lossless_fallback_pages.is_empty() {
            report.skip("analysisFailed");
            continue;
        }
        if blocked.contains(&id) || !usage.placed.contains_key(&id) {
            report.skip("unmeasuredContext");
            continue;
        }
        if stream.dict.has(b"SMask")
            && !stream
                .dict
                .get_deref(b"SMask", pdf)
                .and_then(Object::as_stream)
                .is_ok_and(|s| !s.dict.has(b"Matte"))
        {
            report.skip("matteOrInvalidMask");
            continue;
        }
        let placed = &usage.placed[&id];
        let mut restored;
        let stream = if let Some(range) = ranges.get(&id) {
            restored = stream.clone();
            restored.content = file.get_prev_documents_bytes()[range.clone()].to_vec();
            &restored
        } else {
            stream
        };
        if let Some(smaller) = recompress(stream, placed, dpi, quality) {
            replacements.push((id, smaller));
        } else {
            report.skip("unsupportedOrNoSavings");
        }
    }
    for (id, smaller) in replacements {
        file.new_document.set_object(id, smaller);
    }
    if file.new_document.objects.is_empty() {
        return Ok((input, report));
    }
    progress.check()?;
    let mut output = NamedTempFile::new()?;
    file.save_to(output.as_file_mut()).map_err(save::failed)?;
    Ok((output, report))
}
