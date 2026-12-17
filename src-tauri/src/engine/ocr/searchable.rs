// SPDX-License-Identifier: GPL-3.0-or-later
use super::*;
use crate::engine::EditResult;

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SearchableOptions {
    pub language: Option<String>,
    pub skip_pages_with_text: Option<bool>,
}

#[derive(Debug, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum SearchableEvent {
    Progress {
        page_index: u32,
        pages_processed: u32,
        page_count: u32,
        cached: bool,
        skipped: bool,
    },
    Done {
        edit: EditResult,
    },
    Error {
        error: AppError,
    },
    Cancelled,
}

impl Engine {
    pub async fn make_searchable(
        &self,
        doc_id: DocId,
        pages: Pages,
        options: SearchableOptions,
        mut send: impl Fn(SearchableEvent) -> bool + Send + 'static,
    ) -> Result<String, AppError> {
        let skip = options.skip_pages_with_text.unwrap_or(true);
        let opts = OcrOptions {
            language: options.language,
            dpi: None,
        };
        let (job_id, job, pages) = self.start_ocr(doc_id, pages, opts, true).await?;
        tauri::async_runtime::spawn(async move {
            let result = job.stamp(pages, skip, &mut send).await;
            send(match result {
                Ok(edit) => SearchableEvent::Done { edit },
                Err(error)
                    if error.code == ErrorCode::Cancelled
                        || job.cancelled.load(Ordering::Acquire) =>
                {
                    SearchableEvent::Cancelled
                }
                Err(error) => SearchableEvent::Error { error },
            });
        });
        Ok(job_id)
    }
}

impl Job {
    async fn stamp(
        &self,
        pages: Vec<(u32, u64)>,
        skip: bool,
        send: &mut (impl Fn(SearchableEvent) -> bool + Send),
    ) -> Result<EditResult, AppError> {
        // Stage only recognition results. Never evict or publish viewer cache
        // entries for an edit that can still fail or be cancelled.
        let mut results = Vec::new();
        let mut storage = 0;
        for (i, &(index, revision)) in pages.iter().enumerate() {
            check(&self.cancelled)?;
            let language = self.language.clone();
            let flag = self.cancelled.clone();
            let (native, cached) = self
                .engine
                .queued_document(self.doc_id.clone(), Request::OcrRender, move |doc| {
                    check(&flag)?;
                    if doc.page_revision(index) != revision {
                        return Err(stale());
                    }
                    Ok((
                        skip && doc.has_non_ocr_text(index)?,
                        doc.ocr
                            .get(index, revision)
                            .filter(|p| p.language == language && p.quality().strong())
                            .cloned(),
                    ))
                })
                .await?;
            let reused = !native && cached.is_some();
            let mut skipped = native;
            if !native {
                let page = match cached {
                    Some(page) => page,
                    None => Arc::new(self.recognize(index, revision).await?),
                };
                check(&self.cancelled)?;
                skipped = !page.quality().plausible();
                if !skipped {
                    storage += page.storage();
                    if storage > 64 * 1024 * 1024 {
                        return Err(AppError::new(
                            ErrorCode::TooLarge,
                            "OCR results exceed 64 MiB. Select fewer pages.",
                        ));
                    }
                    results.push(page);
                }
            }
            if !send(SearchableEvent::Progress {
                page_index: index,
                pages_processed: i as u32 + 1,
                page_count: pages.len() as u32,
                cached: reused,
                skipped,
            }) {
                return Err(AppError::new(ErrorCode::Cancelled, "OCR channel closed"));
            }
        }
        let flag = self.cancelled.clone();
        self.engine
            .queued_document(self.doc_id.clone(), Request::OcrRender, move |doc| {
                check(&flag)?;
                if pages
                    .iter()
                    .any(|&(i, r)| i >= doc.pdf.pages().len() as u32 || doc.page_revision(i) != r)
                {
                    return Err(stale());
                }
                doc.stamp_ocr(&results, &flag)
            })
            .await
    }
}
