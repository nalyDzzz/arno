// SPDX-License-Identifier: GPL-3.0-or-later
use recto::{
    engine::{
        DocId, Engine,
        print::{PrintEvent, PrintOptions, PrintOutcome},
    },
    error::{AppError, ErrorCode},
};
use tauri::{State, WebviewWindow, ipc::Channel};

#[tauri::command(rename = "printDocument")]
pub async fn print_document(
    window: WebviewWindow,
    engine: State<'_, Engine>,
    doc_id: DocId,
    options: PrintOptions,
    on_event: Channel<PrintEvent>,
) -> Result<PrintOutcome, AppError> {
    if window.label() != "main" {
        return Err(AppError::new(
            ErrorCode::Restricted,
            "Print from the main window",
        ));
    }
    let ticket = engine.prepare_print(doc_id, options).await?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    let owner = window.clone();
    window
        .run_on_main_thread(move || {
            let _ = tx.send(
                owner
                    .hwnd()
                    .map_err(AppError::internal)
                    .and_then(|hwnd| ticket.show(hwnd)),
            );
        })
        .map_err(AppError::internal)?;
    if let Some(selection) = rx.await.map_err(AppError::internal)?? {
        return engine
            .print(selection, move |event| on_event.send(event).is_ok())
            .await;
    }
    let _ = on_event.send(PrintEvent::Cancelled);
    Ok(PrintOutcome::Cancelled)
}

#[tauri::command(rename = "cancelPrint")]
pub async fn cancel_print(engine: State<'_, Engine>, job_id: String) -> Result<(), AppError> {
    engine.cancel_print(job_id).await
}
