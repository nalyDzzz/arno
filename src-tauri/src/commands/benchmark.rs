// SPDX-License-Identifier: GPL-3.0-or-later
use super::render::response;
use recto::{engine::Pixels, error::AppError};
use std::time::Duration;
use tauri::http::{Response, response::Builder};

pub fn timings(builder: Builder, render: Duration, encode: Duration, bytes: usize) -> Builder {
    builder
        .header("X-Render-Us", render.as_micros() as u64)
        .header("X-Encode-Us", encode.as_micros() as u64)
        .header("X-Bytes", bytes)
        .header(
            "Access-Control-Expose-Headers",
            "X-Width, X-Height, X-Render-Us, X-Encode-Us, X-Bytes",
        )
}

pub fn raw(pixels: Pixels) -> Response<Vec<u8>> {
    timings(
        response(),
        pixels.elapsed,
        Duration::ZERO,
        pixels.rgba.len(),
    )
    .header("Content-Type", "application/octet-stream")
    .header("X-Width", pixels.width)
    .header("X-Height", pixels.height)
    .body(pixels.rgba)
    .unwrap()
}

#[tauri::command]
pub fn record_samples(app: tauri::AppHandle, report: serde_json::Value) -> Result<(), AppError> {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("target/transport.json");
    std::fs::write(
        path,
        serde_json::to_vec_pretty(&report).map_err(AppError::internal)?,
    )?;
    app.exit(if report.get("error").is_some() { 1 } else { 0 });
    Ok(())
}
