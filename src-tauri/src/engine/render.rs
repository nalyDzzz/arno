// SPDX-License-Identifier: GPL-3.0-or-later
use super::DocId;
use crate::error::{AppError, ErrorCode};
use pdfium_render::prelude::*;

// Limit destination allocation independently of the virtual page size.
const MAX_PIXELS: i64 = 16 * 1024 * 1024;
const MAX_AXIS: f64 = 1_000_000.;

#[derive(Clone, Copy, Debug)]
pub struct Tile {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum View {
    #[default]
    Main,
    Thumbs,
}

#[derive(Clone, Debug)]
pub struct RenderRequest {
    pub doc_id: DocId,
    pub page_index: u32,
    pub scale: f64,
    pub view: View,
    pub generation: u64,
    pub tile: Option<Tile>,
}

#[derive(Debug)]
pub struct Pixels {
    pub width: i32,
    pub height: i32,
    pub rgba: Vec<u8>,
    #[cfg(feature = "transport-bench")]
    pub elapsed: std::time::Duration,
}

fn invalid() -> AppError {
    AppError::new(ErrorCode::Unsupported, "Invalid or oversized render area")
}

fn dimension(points: f32, scale: f64) -> Result<i32, AppError> {
    let px = (f64::from(points) * scale).round();
    if !(1.0..=MAX_AXIS).contains(&px) {
        return Err(invalid());
    }
    Ok(px as i32)
}

pub(super) fn render(doc: &PdfDocument<'_>, job: &RenderRequest) -> Result<Pixels, AppError> {
    #[cfg(feature = "transport-bench")]
    let start = std::time::Instant::now();
    let out_of_range = || AppError::new(ErrorCode::PageOutOfRange, "Page does not exist");
    let index = i32::try_from(job.page_index).map_err(|_| out_of_range())?;
    if index >= doc.pages().len() {
        return Err(out_of_range());
    }
    let page = doc.pages().get(index).map_err(AppError::internal)?;
    let width = dimension(page.width().value, job.scale)?;
    let height = dimension(page.height().value, job.scale)?;
    let tile = job.tile.unwrap_or(Tile {
        x: 0,
        y: 0,
        width,
        height,
    });
    if tile.x < 0
        || tile.y < 0
        || tile.width <= 0
        || tile.height <= 0
        || tile.x > width - tile.width
        || tile.y > height - tile.height
        || i64::from(tile.width) * i64::from(tile.height) > MAX_PIXELS
    {
        return Err(invalid());
    }

    // The full page defines the scale. Translate it into a tile-sized bitmap so
    // PDFium clips at the bitmap edge and still paints form widgets.
    let config = PdfRenderConfig::new()
        .set_target_size(width, height)
        .set_origin(-tile.x, -tile.y)
        .set_reverse_byte_order(true);
    let mut bitmap = PdfBitmap::empty(tile.width, tile.height, PdfBitmapFormat::BGRA)
        .map_err(AppError::internal)?;
    page.render_into_bitmap_with_config(&mut bitmap, &config)
        .map_err(AppError::internal)?;
    Ok(Pixels {
        width: tile.width,
        height: tile.height,
        rgba: bitmap.as_rgba_bytes(),
        #[cfg(feature = "transport-bench")]
        elapsed: start.elapsed(),
    })
}
