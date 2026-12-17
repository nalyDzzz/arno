// SPDX-License-Identifier: GPL-3.0-or-later
use super::*;
use crate::engine::EditResult;

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SearchableOptions {
    pub language: Option<String>,
    pub skip_pages_with_text: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SkipReason {
    NativeText,
    NoImage,
    NoLayer,
    ModifiedLayer,
    Implausible,
    Stale,
    Failed,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageResult {
    pub page_index: u32,
    pub cached: bool,
    pub skip_reason: Option<SkipReason>,
    pub error: Option<AppError>,
}
impl PageResult {
    pub(in crate::engine) fn new(page_index: u32) -> Self {
        Self {
            page_index,
            cached: false,
            skip_reason: None,
            error: None,
        }
    }
    pub(in crate::engine) fn fail(&mut self, error: AppError) {
        self.skip_reason = Some(SkipReason::Failed);
        self.error = Some(error);
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemovalResult {
    #[serde(flatten)]
    pub edit: EditResult,
    pub results: Vec<PageResult>,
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
        skip_reason: Option<SkipReason>,
    },
    Chunk {
        edit: EditResult,
    },
    Done {
        edit: EditResult,
        results: Vec<PageResult>,
        chunks: Vec<Vec<u32>>,
    },
    Error {
        error: AppError,
        results: Vec<PageResult>,
        chunks: Vec<Vec<u32>>,
    },
    Cancelled {
        results: Vec<PageResult>,
        chunks: Vec<Vec<u32>>,
    },
}

impl Pages {
    pub(in crate::engine) fn edit_indices(self, count: u32) -> Result<Vec<u32>, AppError> {
        let mut list = match self {
            Pages::Range(all) if all == "all" => (0..count).collect(),
            Pages::Indices(list) => list,
            _ => vec![],
        };
        if list.is_empty() {
            return Err(AppError::new(
                ErrorCode::InvalidEdit,
                "Specify page indices or all",
            ));
        }
        list.sort_unstable();
        list.dedup();
        if list.last().is_some_and(|i| *i >= count) {
            return Err(AppError::new(ErrorCode::PageOutOfRange, "Invalid OCR page"));
        }
        Ok(list)
    }
}

impl Engine {
    pub async fn make_searchable(
        &self,
        doc_id: DocId,
        pages: Pages,
        options: SearchableOptions,
        send: impl Fn(SearchableEvent) -> bool + Send + 'static,
    ) -> Result<String, AppError> {
        let skip = options.skip_pages_with_text.unwrap_or(true);
        let opts = OcrOptions {
            language: options.language,
            dpi: None,
        };
        let (job_id, job, pages) = self.start_ocr(doc_id, pages, opts, true).await?;
        tauri::async_runtime::spawn(async move {
            let mut report = Report::default();
            let mut send = send;
            let outcome = job.stamp(pages, skip, &mut report, &mut send).await;
            let Report { results, chunks } = report;
            send(match outcome {
                Ok(edit) => SearchableEvent::Done {
                    edit,
                    results,
                    chunks,
                },
                Err(error)
                    if error.code == ErrorCode::Cancelled
                        || job.cancelled.load(Ordering::Acquire) =>
                {
                    SearchableEvent::Cancelled { results, chunks }
                }
                Err(error) => SearchableEvent::Error {
                    error,
                    results,
                    chunks,
                },
            });
        });
        Ok(job_id)
    }
}

#[derive(Default)]
struct Report {
    results: Vec<PageResult>,
    chunks: Vec<Vec<u32>>,
}

const MAX_BYTES: usize = 64 * 1024 * 1024;
const MAX_PAGES: usize = 32;
type Staged = (usize, [u8; 32], Arc<OcrPage>);

fn fits(bytes: usize, count: usize, next: usize) -> Result<bool, AppError> {
    if next > MAX_BYTES {
        return Err(AppError::new(
            ErrorCode::TooLarge,
            "One OCR page exceeds 64 MiB",
        ));
    }
    Ok(count < MAX_PAGES && bytes <= MAX_BYTES - next)
}

fn emit(
    send: &mut impl FnMut(SearchableEvent) -> bool,
    event: SearchableEvent,
) -> Result<(), AppError> {
    if send(event) {
        Ok(())
    } else {
        Err(AppError::new(ErrorCode::Cancelled, "OCR channel closed"))
    }
}

impl Job {
    async fn stage(
        &self,
        index: u32,
        skip: bool,
        result: &mut PageResult,
    ) -> Result<Option<Arc<OcrPage>>, AppError> {
        let language = self.language.clone();
        let flag = self.cancelled.clone();
        let fingerprint = self.fingerprints[&index];
        let info = self
            .engine
            .queued_document(self.doc_id.clone(), Request::OcrRender, move |doc| {
                check(&flag)?;
                if doc.ocr_fingerprint(index)? != fingerprint {
                    return Ok(Err(SkipReason::Stale));
                }
                let Some((layer, stamped)) = doc.ocr_markers(index)? else {
                    return Ok(Err(SkipReason::ModifiedLayer));
                };
                let native =
                    match doc.without_stamps(index, |doc| doc.ocr_coverage(index, skip, layer))? {
                        Ok(native) => native,
                        Err(reason) => return Ok(Err(reason)),
                    };
                let revision = doc.page_revision(index);
                let key = doc.recognition_key(index)?;
                let cached = doc.ocr.reuse(index, key, &language).or_else(|| {
                    doc.ocr
                        .get(index, revision)
                        .filter(|p| !stamped && p.language == language && p.quality().strong())
                        .cloned()
                });
                Ok(Ok((native, revision, cached, key)))
            })
            .await?;
        let (native, revision, cached, key) = match info {
            Ok(info) => info,
            Err(reason) => {
                result.skip_reason = Some(reason);
                return Ok(None);
            }
        };
        result.cached = cached.is_some();
        let mut page = match cached {
            Some(page) => page,
            None => {
                let page = Arc::new(self.recognize(index, revision).await?);
                check(&self.cancelled)?;
                let copy = page.clone();
                self.engine
                    .document(self.doc_id.clone(), move |doc| {
                        doc.ocr.remember(key, copy);
                        Ok(())
                    })
                    .await?;
                page
            }
        };
        if !page.quality().plausible() {
            result.skip_reason = Some(SkipReason::Implausible);
            return Ok(None);
        }
        if !native.is_empty() {
            let filtered = Arc::make_mut(&mut page);
            for line in &mut filtered.lines {
                line.words
                    .retain(|w| !native.iter().any(|r| overlaps(*r, w.rect)));
            }
            filtered.lines.retain(|line| !line.words.is_empty());
            if filtered.lines.is_empty() {
                result.skip_reason = Some(SkipReason::NativeText);
                return Ok(None);
            }
        }
        Ok(Some(page))
    }

    async fn publish(
        &self,
        pending: &mut Vec<Staged>,
        report: &mut Report,
        send: &mut impl FnMut(SearchableEvent) -> bool,
    ) -> Result<(), AppError> {
        if pending.is_empty() {
            return Ok(());
        }
        let batch = std::mem::take(pending);
        let flag = self.cancelled.clone();
        let (edit, skipped) = self
            .engine
            .queued_document(self.doc_id.clone(), Request::OcrRender, move |doc| {
                check(&flag)?;
                let mut fresh = vec![];
                let mut skipped = vec![];
                for (pos, key, page) in batch {
                    match doc.ocr_fingerprint(page.page_index) {
                        Ok(current) if current == key => fresh.push(page),
                        Ok(_) => skipped.push((pos, None)),
                        Err(error) => skipped.push((pos, Some(error))),
                    }
                }
                let edit = doc.stamp_ocr(&fresh, &flag)?;
                Ok((edit, skipped))
            })
            .await?;
        for (pos, error) in skipped {
            if let Some(error) = error {
                report.results[pos].fail(error);
            } else {
                report.results[pos].skip_reason = Some(SkipReason::Stale);
            }
        }
        if !edit.changed_pages.is_empty() {
            report
                .chunks
                .push(edit.changed_pages.iter().map(|p| p.page_index).collect());
            emit(send, SearchableEvent::Chunk { edit })?;
        }
        Ok(())
    }

    async fn stamp(
        &self,
        pages: Vec<(u32, u64)>,
        skip: bool,
        report: &mut Report,
        send: &mut (impl Fn(SearchableEvent) -> bool + Send),
    ) -> Result<EditResult, AppError> {
        let mut batch = Vec::new();
        let mut bytes = 0;
        for (i, &(index, _)) in pages.iter().enumerate() {
            check(&self.cancelled)?;
            let mut result = PageResult::new(index);
            match self.stage(index, skip, &mut result).await {
                Ok(Some(page)) => {
                    let storage = page.storage();
                    match fits(bytes, batch.len(), storage) {
                        Err(error) => result.fail(error),
                        Ok(fits) => {
                            if !fits {
                                self.publish(&mut batch, report, send).await?;
                                bytes = 0;
                            }
                            bytes += storage;
                            batch.push((i, self.fingerprints[&index], page));
                        }
                    }
                }
                Ok(None) => (),
                Err(error) if error.code == ErrorCode::DocumentChanged => {
                    result.skip_reason = Some(SkipReason::Stale)
                }
                Err(error) => result.fail(error),
            }
            check(&self.cancelled)?;
            let event = SearchableEvent::Progress {
                page_index: index,
                pages_processed: i as u32 + 1,
                page_count: pages.len() as u32,
                cached: result.cached,
                skipped: result.skip_reason.is_some(),
                skip_reason: result.skip_reason,
            };
            report.results.push(result);
            emit(send, event)?;
            if batch.len() == MAX_PAGES {
                self.publish(&mut batch, report, send).await?;
                bytes = 0;
            }
        }
        self.publish(&mut batch, report, send).await?;
        let published = report.chunks.iter().flatten().copied().collect::<Vec<_>>();
        self.engine
            .document(self.doc_id.clone(), move |doc| doc.ocr_status(published))
            .await
    }
}

fn overlaps(a: Rect, b: Rect) -> bool {
    a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn chunk_limits() {
        assert!(fits(MAX_BYTES - 1, 1, 1).unwrap());
        assert!(!fits(MAX_BYTES - 1, 1, 2).unwrap());
        assert!(!fits(0, MAX_PAGES, 1).unwrap());
        assert_eq!(
            fits(0, 0, MAX_BYTES + 1).unwrap_err().code,
            ErrorCode::TooLarge
        );
    }
}
