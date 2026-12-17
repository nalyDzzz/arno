// SPDX-License-Identifier: GPL-3.0-or-later
use recto::{
    engine::{DocId, DocumentInfo, Engine},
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
