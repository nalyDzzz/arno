// SPDX-License-Identifier: GPL-3.0-or-later
use recto::{
    engine::{
        DocId, Engine,
        ocr::{self, OcrEvent, OcrLanguages, OcrOptions, Pages},
    },
    error::AppError,
};
use tauri::{State, ipc::Channel};

#[tauri::command(rename = "ocrLanguages")]
pub async fn ocr_languages() -> Result<OcrLanguages, AppError> {
    ocr::ocr_languages().await
}

#[tauri::command(rename = "recognizePages")]
pub async fn recognize_pages(
    engine: State<'_, Engine>,
    doc_id: DocId,
    pages: Pages,
    options: OcrOptions,
    on_event: Channel<OcrEvent>,
) -> Result<String, AppError> {
    engine
        .recognize_pages(doc_id, pages, options, move |e| on_event.send(e).is_ok())
        .await
}

#[tauri::command(rename = "cancelOcr")]
pub async fn cancel_ocr(engine: State<'_, Engine>, job_id: String) -> Result<(), AppError> {
    engine.cancel_ocr(job_id).await
}

#[tauri::command(rename = "pageNeedsOcr")]
pub async fn page_needs_ocr(
    engine: State<'_, Engine>,
    doc_id: DocId,
    page_index: u32,
) -> Result<bool, AppError> {
    engine.page_needs_ocr(doc_id, page_index).await
}
