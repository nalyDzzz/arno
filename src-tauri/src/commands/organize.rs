// SPDX-License-Identifier: GPL-3.0-or-later
use recto::{
    engine::{DocId, EditResult, Engine, JobProgress, JobResult, OrganizeEdit, OrganizeJob},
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

#[tauri::command(rename = "runOrganizeJob")]
pub async fn run_organize_job(
    engine: State<'_, Engine>,
    job_id: String,
    job: OrganizeJob,
    on_progress: tauri::ipc::Channel<JobProgress>,
) -> Result<JobResult, AppError> {
    engine
        .run_organize_job(job_id, job, move |progress| {
            on_progress.send(progress).is_ok()
        })
        .await
}
#[tauri::command(rename = "cancelOrganizeJob")]
pub fn cancel_organize_job(engine: State<'_, Engine>, job_id: String) {
    engine.cancel_organize_job(&job_id)
}
