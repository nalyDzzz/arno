// SPDX-License-Identifier: GPL-3.0-or-later
use arno::{
    engine::{
        DocId, DocumentInfo, Engine, OutlineItem, PageLink, PageText, SearchEvent, SearchId,
        SearchOptions, View, ViewGeneration,
    },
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
pub async fn close_document(
    engine: State<'_, Engine>,
    doc_id: DocId,
    force: Option<bool>,
) -> Result<(), AppError> {
    engine.close_document(doc_id, force.unwrap_or(false)).await
}

pub mod ai;
pub mod edit;
pub mod launch;
#[cfg(windows)]
pub mod ocr;
pub mod organize;
#[cfg(windows)]
pub mod print;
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
    view: Option<View>,
    generation: Option<u64>,
) -> Result<Vec<PageLink>, AppError> {
    engine
        .page_links(
            doc_id,
            page_index,
            generation.map(|generation| ViewGeneration {
                view: view.unwrap_or_default(),
                generation,
            }),
        )
        .await
}

#[tauri::command(rename = "getPageText")]
pub async fn get_page_text(
    engine: State<'_, Engine>,
    doc_id: DocId,
    page_index: u32,
    view: Option<View>,
    generation: Option<u64>,
) -> Result<PageText, AppError> {
    engine
        .page_text(
            doc_id,
            page_index,
            generation.map(|generation| ViewGeneration {
                view: view.unwrap_or_default(),
                generation,
            }),
        )
        .await
}

#[tauri::command(rename = "searchDocument")]
pub async fn search_document(
    engine: State<'_, Engine>,
    doc_id: DocId,
    query: String,
    opts: SearchOptions,
    on_event: tauri::ipc::Channel<SearchEvent>,
) -> Result<SearchId, AppError> {
    engine
        .search(doc_id, query, opts, move |event| {
            on_event.send(event).is_ok()
        })
        .await
}

#[tauri::command(rename = "cancelSearch")]
pub async fn cancel_search(engine: State<'_, Engine>, search_id: SearchId) -> Result<(), AppError> {
    engine.cancel_search(search_id).await
}

#[tauri::command(rename = "getSelection")]
pub async fn get_selection(
    engine: State<'_, Engine>,
    doc_id: DocId,
    page_index: u32,
    from: arno::engine::SelectionEndpoint,
    to: arno::engine::SelectionEndpoint,
) -> Result<arno::engine::Selection, AppError> {
    engine.selection(doc_id, page_index, from, to).await
}
