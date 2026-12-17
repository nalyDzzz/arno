// SPDX-License-Identifier: GPL-3.0-or-later
//! Image codecs run off the PDFium queue. JPEG bytes stay intact, including
//! EXIF (the orientation is applied by a PDF matrix around the image).
use super::*;
use crate::engine::{RenderRequest, Tile, View, render};
use image::{
    ImageDecoder, ImageFormat, ImageReader,
    codecs::jpeg::{JpegEncoder, PixelDensity},
};
use std::io::{BufWriter, Cursor, Write};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Size {
    Fit,
    A4,
    Letter,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Orientation {
    Auto,
    Portrait,
    Landscape,
}
#[derive(Deserialize, Copy, Clone)]
#[serde(rename_all = "camelCase")]
pub enum Format {
    Png,
    Jpeg,
}

const MAX_PIXELS: u64 = 64 * 1024 * 1024;
const MAX_BYTES: u64 = 128 * 1024 * 1024;
fn bad(e: impl std::fmt::Display) -> AppError {
    invalid(format!("Image error: {e}"))
}

pub(super) fn jpeg_info(mut data: &[u8]) -> Result<(u8, bool)> {
    let error = || invalid("Invalid or unsupported JPEG");
    let mut adobe = false;
    data = data.strip_prefix(&[255, 216]).ok_or_else(error)?;
    while let Some(rest) = data.strip_prefix(&[255]) {
        if rest.first() == Some(&255) {
            data = rest;
            continue;
        }
        let [marker, hi, lo, ..] = rest else { break };
        let len = u16::from_be_bytes([*hi, *lo]) as usize;
        let segment = rest.get(3..1 + len).ok_or_else(error)?;
        if *marker == 0xee && segment.starts_with(b"Adobe") {
            adobe = true;
        }
        if matches!(*marker, 0xc0..=0xc2) {
            if let [8, _, _, _, _, components, ..] = segment {
                return Ok((*components, adobe));
            }
            break;
        }
        data = &rest[1 + len..];
    }
    Err(error())
}

fn add_image(
    pdf: &mut lopdf::Document,
    path: &str,
    decoded: &mut u64,
) -> Result<(ObjectId, f32, f32, u8)> {
    let mut bytes = vec![];
    File::open(path)?
        .take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err(AppError::new(ErrorCode::TooLarge, "Image exceeds 128 MiB"));
    }
    let mut reader = ImageReader::new(Cursor::new(&bytes)).with_guessed_format()?;
    let mut limits = image::Limits::default();
    limits.max_alloc = Some(MAX_PIXELS * 4);
    limits.max_image_width = Some(65535);
    limits.max_image_height = Some(65535);
    reader.limits(limits);
    let jpeg = reader.format() == Some(ImageFormat::Jpeg);
    let mut decoder = reader.into_decoder().map_err(bad)?;
    let (width, height) = decoder.dimensions();
    if width == 0 || height == 0 || u64::from(width) * u64::from(height) > MAX_PIXELS {
        return Err(AppError::new(
            ErrorCode::TooLarge,
            "Invalid or oversized image",
        ));
    }
    *decoded += u64::from(width) * u64::from(height) * 4;
    if *decoded > MAX_SOURCE {
        return Err(AppError::new(
            ErrorCode::TooLarge,
            "Image batch exceeds 384 MiB decoded. Import fewer images at a time.",
        ));
    }
    let orientation = decoder.orientation().map_err(bad)?.to_exif();
    let mut d = dictionary! {"Type"=>"XObject","Subtype"=>"Image","Width"=>width,"Height"=>height,"BitsPerComponent"=>8};
    let stream = if jpeg {
        // Read entropy data as well as headers so a truncated source cannot
        // become a syntactically valid PDF containing a broken photograph.
        if !bytes.windows(2).rev().any(|m| m == [0xff, 0xd9]) {
            return Err(invalid("Truncated JPEG"));
        }
        drop(image::DynamicImage::from_decoder(decoder).map_err(bad)?);
        let (components, adobe) = jpeg_info(&bytes)?;
        let colors = match components {
            1 => "DeviceGray",
            3 => "DeviceRGB",
            4 => {
                if adobe {
                    d.set(
                        "Decode",
                        vec![
                            1.into(),
                            0.into(),
                            1.into(),
                            0.into(),
                            1.into(),
                            0.into(),
                            1.into(),
                            0.into(),
                        ],
                    );
                }
                "DeviceCMYK"
            }
            _ => return Err(unsupported("Unsupported JPEG color space")),
        };
        d.set("ColorSpace", colors);
        d.set("Filter", "DCTDecode");
        Stream::new(d, bytes)
    } else {
        let rgba = image::DynamicImage::from_decoder(decoder)
            .map_err(bad)?
            .into_rgba8();
        let mut rgb = Vec::with_capacity(rgba.len() / 4 * 3);
        let mut alpha = Vec::with_capacity(rgba.len() / 4);
        for p in rgba.pixels() {
            rgb.extend_from_slice(&p.0[..3]);
            alpha.push(p.0[3]);
        }
        if alpha.iter().any(|&a| a != 255) {
            d.set("ColorSpace", "DeviceGray");
            let mut mask = Stream::new(d.clone(), alpha);
            mask.compress().map_err(bad)?;
            d.set("SMask", pdf.add_object(mask));
        }
        d.set("ColorSpace", "DeviceRGB");
        let mut stream = Stream::new(d, rgb);
        stream.compress().map_err(bad)?;
        stream
    };
    let (w, h) = if orientation >= 5 {
        (height, width)
    } else {
        (width, height)
    };
    Ok((pdf.add_object(stream), w as f32, h as f32, orientation))
}

pub(super) fn create(
    paths: Vec<String>,
    size: Size,
    margin: f32,
    orientation: Orientation,
    progress: &Progress,
) -> Result<lopdf::Document> {
    let mut pdf = lopdf::Document::with_version("1.7");
    let mut pages = vec![];
    if paths.is_empty() || !(0.0..=7200.).contains(&margin) {
        return Err(invalid("Select images and a valid margin"));
    }
    let mut total = 0u64;
    for path in &paths {
        let bytes = std::fs::metadata(path)?.len();
        if bytes > MAX_BYTES {
            return Err(AppError::new(ErrorCode::TooLarge, "Image exceeds 128 MiB"));
        }
        total = total.saturating_add(bytes);
        if total > MAX_SOURCE {
            return Err(AppError::new(
                ErrorCode::TooLarge,
                "Image files exceed 384 MiB. Import fewer images at a time.",
            ));
        }
    }
    let mut decoded = 0;
    for (i, path) in paths.iter().enumerate() {
        progress.report(i, paths.len())?;
        let (key, w, h, exif) = add_image(&mut pdf, path, &mut decoded).map_err(source_error)?;
        let landscape = match orientation {
            Orientation::Auto => w > h,
            Orientation::Portrait => false,
            Orientation::Landscape => true,
        };
        let (mut width, mut height) = match size {
            Size::A4 => (595.28, 841.89),
            Size::Letter => (612., 792.),
            Size::Fit => (w + 2. * margin, h + 2. * margin),
        };
        if landscape != (width > height) {
            std::mem::swap(&mut width, &mut height);
        }
        let scale = ((width - 2. * margin) / w).min((height - 2. * margin) / h);
        if scale <= 0. || width.max(height) > 14400. {
            return Err(invalid("Choose a smaller margin or a different page size"));
        }
        let (dw, dh) = (w * scale, h * scale);
        let (x, y) = ((width - dw) * 0.5, (height - dh) * 0.5);
        let matrix = match exif {
            2 => "-1 0 0 1 1 0",
            3 => "-1 0 0 -1 1 1",
            4 => "1 0 0 -1 0 1",
            5 => "0 -1 -1 0 1 1",
            6 => "0 -1 1 0 0 1",
            7 => "0 1 1 0 0 0",
            8 => "0 1 -1 0 1 0",
            _ => "1 0 0 1 0 0",
        };
        let ops = format!("q {dw} 0 0 {dh} {x} {y} cm {matrix} cm /Im Do Q\n");
        let contents = pdf.add_object(Stream::new(Dictionary::new(), ops.into_bytes()));
        pages.push(pdf.add_object(dictionary! {"Type"=>"Page",
        "MediaBox"=>vec![0.into(),0.into(),width.into(),height.into()],
        "Resources"=>dictionary!{"XObject"=>dictionary!{"Im"=>key}},"Contents"=>contents}));
    }
    progress.report(paths.len(), paths.len())?;
    finish_pdf(pdf, pages, None, Dictionary::new())
}

// Assemble large pages in strips so no PDFium bitmap exceeds the interactive
// budget. Each strip returns to the queue before the next render.
impl Engine {
    pub(super) async fn export(
        &self,
        doc_id: String,
        pages: Option<Vec<usize>>,
        output: (String, String),
        format: Format,
        dpi: u16,
        progress: &Progress,
    ) -> Result<Vec<Staged>> {
        if dpi == 0 {
            return Err(invalid("Enter a positive DPI"));
        }
        let scale = f64::from(dpi) / 72.;
        let (selection, state) = self
            .document(doc_id.clone(), move |doc| {
                require(doc.permissions.copy)?;
                let indexes = organize::selection(doc.pdf.pages().len() as usize, pages)?;
                Ok((indexes, revision(doc)))
            })
            .await?;
        let mut staged = vec![];
        let ext = match format {
            Format::Png => "png",
            Format::Jpeg => "jpg",
        };
        let paths = preflight(
            selection
                .iter()
                .map(|&index| filename(&output.0, &output.1, index, &[index], ext)),
        )?;
        progress.report(0, selection.len())?;
        for (n, (&index, path)) in selection.iter().zip(paths).enumerate() {
            let (width, height) = self
                .document(doc_id.clone(), move |doc| {
                    unchanged(doc, state)?;
                    let page = doc.page(index as u32)?;
                    let width = (f64::from(page.width().value) * scale).round() as u32;
                    let height = (f64::from(page.height().value) * scale).round() as u32;
                    if width == 0
                        || height == 0
                        || width.max(height) > 65535
                        || u64::from(width) * u64::from(height) > MAX_PIXELS
                    {
                        return Err(AppError::new(
                            ErrorCode::TooLarge,
                            "Image too large. Choose a lower DPI.",
                        ));
                    }
                    Ok((width, height))
                })
                .await?;
            let mut rgb = vec![];
            rgb.try_reserve_exact((width * height * 3) as usize)
                .map_err(|_| AppError::new(ErrorCode::TooLarge, "Not enough memory for export"))?;
            let rows = (4 * 1024 * 1024 / width).min(height);
            for y in (0..height).step_by(rows as usize) {
                progress.check()?;
                let req = RenderRequest {
                    doc_id: doc_id.clone(),
                    page_index: index as u32,
                    scale,
                    view: View::Thumbs,
                    generation: 0,
                    hide_annotations: false,
                    tile: Some(Tile {
                        x: 0,
                        y: y as i32,
                        width: width as i32,
                        height: rows.min(height - y) as i32,
                    }),
                };
                let pixels = self
                    .queued_document(doc_id.clone(), Request::JobSlice, move |doc| {
                        unchanged(doc, state)?;
                        render::render(doc, &req)
                    })
                    .await?;
                rgb = background(move || {
                    for px in pixels.rgba.as_chunks::<4>().0 {
                        rgb.extend_from_slice(&px[..3]);
                    }
                    Ok(rgb)
                })
                .await?;
            }
            progress.check()?;
            staged.push(background(move || encode(path, width, height, rgb, format, dpi)).await?);
            progress.report(n + 1, selection.len())?;
        }
        Ok(staged)
    }
}
fn revision(doc: &Document) -> u64 {
    doc.editor.as_ref().map_or(0, |e| e.published)
}
fn unchanged(doc: &Document, state: u64) -> Result<()> {
    if revision(doc) != state {
        return Err(AppError::new(
            ErrorCode::DocumentChanged,
            "Document changed during export. Retry the operation.",
        ));
    }
    Ok(())
}

fn encode(
    path: PathBuf,
    width: u32,
    height: u32,
    rgb: Vec<u8>,
    format: Format,
    dpi: u16,
) -> Result<Staged> {
    let mut temp = temporary(&path)?;
    let mut out = BufWriter::new(temp.as_file_mut());
    match format {
        Format::Jpeg => {
            let mut encoder = JpegEncoder::new_with_quality(&mut out, 92);
            encoder.set_pixel_density(PixelDensity::dpi(dpi));
            encoder
                .encode(&rgb, width, height, image::ExtendedColorType::Rgb8)
                .map_err(bad)?;
        }
        Format::Png => {
            let mut encoder = png::Encoder::new(&mut out, width, height);
            encoder.set_color(png::ColorType::Rgb);
            encoder.set_compression(png::Compression::Fast);
            let ppm = (dpi as f32 / 0.0254).round() as u32;
            encoder.set_pixel_dims(Some(png::PixelDimensions {
                xppu: ppm,
                yppu: ppm,
                unit: png::Unit::Meter,
            }));
            let mut writer = encoder.write_header().map_err(bad)?;
            writer.write_image_data(&rgb).map_err(bad)?;
            writer.finish().map_err(bad)?;
        }
    }
    out.flush()?;
    drop(out);
    drop(rgb);
    temp.as_file().sync_all()?;
    let decoded = ImageReader::open(temp.path())?
        .with_guessed_format()?
        .decode()
        .map_err(bad)?;
    if (decoded.width(), decoded.height()) != (width, height) {
        return Err(invalid("Image verification failed"));
    }
    Ok(Staged {
        temp: temp.into_temp_path(),
        path,
    })
}
