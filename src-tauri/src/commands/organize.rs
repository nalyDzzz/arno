// SPDX-License-Identifier: GPL-3.0-or-later
use recto::{
    engine::{DocId, EditResult, Engine, OrganizeEdit},
    error::AppError,
};
use tauri::State;

#[tauri::command]
pub async fn organize(
    engine: State<'_, Engine>,
    doc_id: DocId,
    edit: OrganizeEdit,
) -> Result<EditResult, AppError> {
    engine.organize(doc_id, edit).await
}
