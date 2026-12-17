// SPDX-License-Identifier: GPL-3.0-or-later
use super::*;
use crate::error::ErrorCode;
use serde::Serialize;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloseRequest {
    doc_ids: Vec<DocId>,
    request_id: String,
}

impl Engine {
    /// Run at the same FIFO boundary as edits. A stale confirmation must
    /// never discard work completed after the user saw the prompt.
    pub async fn request_window_close(
        &self,
        confirm: Option<String>,
    ) -> Result<Option<CloseRequest>, AppError> {
        self.request(|reply| {
            Request::Document(Box::new(move |worker| {
                let result = worker.guarded(None, |w| {
                    let mut dirty: Vec<_> = w
                        .documents
                        .iter()
                        .filter_map(|(id, d)| Some((id.clone(), d.dirty_revision()?)))
                        .collect();
                    dirty.sort_unstable();
                    if !dirty.is_empty() {
                        if let Some(token) = confirm {
                            if w.prompt.as_ref() != Some(&(token, dirty)) {
                                return Err(AppError::new(
                                    ErrorCode::UnsavedChanges,
                                    "The document changed. Request close again.",
                                ));
                            }
                        } else {
                            let request_id = w.id();
                            let doc_ids = dirty.iter().map(|(id, _)| id.clone()).collect();
                            w.prompt = Some((request_id.clone(), dirty));
                            return Ok(Some(CloseRequest {
                                doc_ids,
                                request_id,
                            }));
                        }
                    }
                    w.prompt = None;
                    for id in w.documents.keys().cloned().collect::<Vec<_>>() {
                        w.close(&id)?;
                    }
                    Ok(None)
                });
                let _ = reply.send(result);
            }))
        })
        .await
    }

    pub async fn list_recovery_files(&self) -> Result<Vec<String>, AppError> {
        self.request(|reply| {
            Request::Document(Box::new(move |worker| {
                let result = worker.guarded(None, |worker| {
                    for id in worker.pending.clone() {
                        worker.recover_and_close(&id)?;
                    }
                    worker.recovery_files()
                });
                let _ = reply.send(result);
            }))
        })
        .await
    }
}

impl Worker<'_> {
    pub(super) fn recover_and_close(&mut self, id: &str) -> Result<(), AppError> {
        if let Some(doc) = self.documents.get(id)
            && doc.dirty()
        {
            doc.recover(&self.recovery)?;
        }
        self.close(id)
    }

    fn recovery_files(&self) -> Result<Vec<String>, AppError> {
        let entries = match std::fs::read_dir(&self.recovery) {
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
            result => result?,
        };
        let mut files = vec![];
        for entry in entries {
            let entry = entry?;
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if name.starts_with("Recto-recovery-")
                && name.ends_with(".pdf")
                && entry.file_type()?.is_file()
            {
                files.push(entry.path().to_string_lossy().into_owned());
            }
        }
        files.sort();
        Ok(files)
    }
}
