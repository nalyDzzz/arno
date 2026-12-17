// SPDX-License-Identifier: GPL-3.0-or-later
use recto::{
    engine::{DocId, DocumentInfo, Engine, OutlineItem, PageLink, PageText},
    error::AppError,
};
use tauri::State;

#[tauri::command(rename = "openDocument")]
pub async fn open_document(
    engine: State<'_, Engine>,
    path: String,
    password: Option<String>,
) -> Result<DocumentInfo, AppError> {
    engine.open(path, password).await
}

#[tauri::command(rename = "closeDocument")]
pub async fn close_document(engine: State<'_, Engine>, doc_id: DocId) -> Result<(), AppError> {
    engine.close(doc_id).await
}

pub mod render;

#[cfg(feature = "transport-bench")]
pub mod benchmark;

#[tauri::command(rename = "getOutline")]
pub async fn get_outline(
    engine: State<'_, Engine>,
    doc_id: DocId,
) -> Result<Vec<OutlineItem>, AppError> {
    engine.outline(doc_id).await
}

#[tauri::command(rename = "getPageLinks")]
pub async fn get_page_links(
    engine: State<'_, Engine>,
    doc_id: DocId,
    page_index: u32,
) -> Result<Vec<PageLink>, AppError> {
    engine.page_links(doc_id, page_index).await
}

#[tauri::command(rename = "getPageText")]
pub async fn get_page_text(
    engine: State<'_, Engine>,
    doc_id: DocId,
    page_index: u32,
) -> Result<PageText, AppError> {
    engine.page_text(doc_id, page_index).await
}
