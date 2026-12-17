// SPDX-License-Identifier: GPL-3.0-or-later
use recto::{engine::*, error::AppError};
use tauri::State;

#[tauri::command(rename = "getEditState")]
pub async fn get_edit_state(
    engine: State<'_, Engine>,
    doc_id: DocId,
) -> Result<EditResult, AppError> {
    engine.get_edit_state(doc_id).await
}

#[tauri::command(rename = "undo")]
pub async fn undo(engine: State<'_, Engine>, doc_id: DocId) -> Result<EditResult, AppError> {
    engine.undo(doc_id).await
}

#[tauri::command(rename = "redo")]
pub async fn redo(engine: State<'_, Engine>, doc_id: DocId) -> Result<EditResult, AppError> {
    engine.redo(doc_id).await
}

#[tauri::command(rename = "saveDocument")]
pub async fn save_document(
    engine: State<'_, Engine>,
    doc_id: DocId,
) -> Result<SaveResult, AppError> {
    engine.save_document(doc_id).await
}

#[tauri::command(rename = "saveDocumentAs")]
pub async fn save_document_as(
    engine: State<'_, Engine>,
    doc_id: DocId,
    path: String,
    options: Option<SaveOptions>,
) -> Result<SaveResult, AppError> {
    engine
        .save_document_as(doc_id, path, options.unwrap_or_default())
        .await
}

#[tauri::command(rename = "listAnnotations")]
pub async fn list_annotations(
    engine: State<'_, Engine>,
    doc_id: DocId,
    page_index: u32,
) -> Result<Vec<Annotation>, AppError> {
    engine.list_annotations(doc_id, page_index).await
}

#[tauri::command(rename = "createAnnotation")]
pub async fn create_annotation(
    engine: State<'_, Engine>,
    doc_id: DocId,
    page_index: u32,
    annotation: NewAnnotation,
) -> Result<EditResult, AppError> {
    engine
        .create_annotation(doc_id, page_index, annotation)
        .await
}

#[tauri::command(rename = "updateAnnotation")]
pub async fn update_annotation(
    engine: State<'_, Engine>,
    doc_id: DocId,
    page_index: u32,
    id: String,
    patch: AnnotationPatch,
) -> Result<EditResult, AppError> {
    engine
        .update_annotation(doc_id, page_index, id, patch)
        .await
}

#[tauri::command(rename = "deleteAnnotation")]
pub async fn delete_annotation(
    engine: State<'_, Engine>,
    doc_id: DocId,
    page_index: u32,
    id: String,
) -> Result<EditResult, AppError> {
    engine.delete_annotation(doc_id, page_index, id).await
}

#[tauri::command(rename = "flattenAnnotation")]
pub async fn flatten_annotation(
    engine: State<'_, Engine>,
    doc_id: DocId,
    page_index: u32,
    id: String,
) -> Result<EditResult, AppError> {
    engine.flatten_annotation(doc_id, page_index, id).await
}

#[tauri::command(rename = "listFormFields")]
pub async fn list_form_fields(
    engine: State<'_, Engine>,
    doc_id: DocId,
    page_index: u32,
) -> Result<Vec<FormField>, AppError> {
    engine.list_form_fields(doc_id, page_index).await
}

#[tauri::command(rename = "setFormValue")]
pub async fn set_form_value(
    engine: State<'_, Engine>,
    doc_id: DocId,
    page_index: u32,
    id: String,
    value: String,
) -> Result<EditResult, AppError> {
    engine.set_form_value(doc_id, page_index, id, value).await
}

#[tauri::command(rename = "resetForm")]
pub async fn reset_form(engine: State<'_, Engine>, doc_id: DocId) -> Result<EditResult, AppError> {
    engine.reset_form(doc_id).await
}

#[tauri::command(rename = "flattenForm")]
pub async fn flatten_form(
    engine: State<'_, Engine>,
    doc_id: DocId,
    page_index: Option<u32>,
) -> Result<EditResult, AppError> {
    engine.flatten_form(doc_id, page_index).await
}

pub fn guard_close(window: &tauri::Window, event: &tauri::WindowEvent) {
    use tauri::{Emitter, Manager};
    if window.label() == "main"
        && let tauri::WindowEvent::CloseRequested { api, .. } = event
    {
        api.prevent_close();
        let window = window.clone();
        tauri::async_runtime::spawn(async move {
            match window.state::<Engine>().request_window_close(None).await {
                Ok(None) => {
                    let _ = window.destroy();
                }
                Ok(Some(prompt)) => {
                    let _ = window.emit("close-requested", prompt);
                }
                Err(e) => eprintln!("Unable to check for unsaved documents: {e}"),
            }
        });
    }
}

#[tauri::command(rename = "confirmWindowClose")]
pub async fn confirm_window_close(
    window: tauri::Window,
    engine: State<'_, Engine>,
    request_id: String,
) -> Result<(), AppError> {
    engine.request_window_close(Some(request_id)).await?;
    window.destroy().map_err(AppError::internal)
}

#[tauri::command(rename = "listRecoveryFiles")]
pub async fn list_recovery_files(engine: State<'_, Engine>) -> Result<Vec<RecoveryFile>, AppError> {
    engine.list_recovery_files().await
}

#[tauri::command(rename = "deleteRecoveryFile")]
pub async fn delete_recovery_file(engine: State<'_, Engine>, path: String) -> Result<(), AppError> {
    engine.delete_recovery_file(path).await
}

#[tauri::command(rename = "defaultCommentAuthor")]
pub async fn default_comment_author() -> String {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Security::Authentication::Identity::{GetUserNameExW, NameDisplay};
        let mut buf = [0u16; 1024];
        let mut length = buf.len() as u32;
        // SAFETY: length is in WCHARs. On success it excludes the terminator.
        if unsafe { GetUserNameExW(NameDisplay, buf.as_mut_ptr(), &mut length) } && length > 0 {
            return String::from_utf16_lossy(&buf[..length as usize]);
        }
    }
    std::env::var("USERNAME")
        .or_else(|_| std::env::var("USER"))
        .unwrap_or_default()
}

#[tauri::command(rename = "saveFlattenedCopy")]
pub async fn save_flattened_copy(
    engine: State<'_, Engine>,
    doc_id: DocId,
    path: String,
) -> Result<(), AppError> {
    engine.save_flattened_copy(doc_id, path).await
}
