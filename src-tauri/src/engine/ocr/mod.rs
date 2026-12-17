// SPDX-License-Identifier: GPL-3.0-or-later
mod cache;
mod layout;
mod orientation;
mod searchable;
pub use searchable::{PageResult, RemovalResult, SearchableEvent, SearchableOptions, SkipReason};
mod view;
mod windows_ocr;
pub(super) use cache::Cache;
pub use windows_ocr::ocr_languages;

use super::{
    DocId, Engine, Pixels, Quad, Rect, RenderRequest, Request, View, document::Document, render,
};
use crate::error::{AppError, ErrorCode};
use pdfium_render::prelude::*;
use serde::{Deserialize, Serialize};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use tokio::sync::Semaphore;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrLanguage {
    pub tag: String,
    pub name: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrLanguages {
    pub languages: Vec<OcrLanguage>,
    pub default_language: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OcrOptions {
    pub language: Option<String>,
    pub dpi: Option<u32>,
}

#[derive(Debug, Deserialize)]
#[serde(untagged, rename_all = "camelCase")]
pub enum Pages {
    Range(String),
    Indices(Vec<u32>),
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrWord {
    pub text: String,
    pub rect: Rect,
    pub quad: Quad,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrLine {
    pub text: String,
    pub rect: Rect,
    pub words: Vec<OcrWord>,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrPage {
    pub page_index: u32,
    pub revision: u64,
    pub language: String,
    pub text_angle: Option<f32>,
    pub lines: Vec<OcrLine>,
}

#[derive(Debug, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum OcrEvent {
    Page {
        page: Arc<OcrPage>,
    },
    Error {
        page_index: u32,
        error: AppError,
    },
    Progress {
        pages_processed: u32,
        page_count: u32,
    },
    Done,
    Cancelled,
}

fn unsupported(message: impl Into<String>) -> AppError {
    AppError::new(ErrorCode::Unsupported, message)
}
fn stale() -> AppError {
    AppError::new(ErrorCode::InvalidEdit, "Page changed during recognition")
}

pub(super) struct Active {
    id: String,
    cancelled: Arc<AtomicBool>,
}
impl Drop for Active {
    fn drop(&mut self) {
        self.cancelled.store(true, Ordering::Release);
    }
}

struct Frame {
    pixels: Pixels,
    smooth: bool,
    size: [f32; 2],
    page_index: u32,
    revision: u64,
}

impl Document {
    fn frame(&self, page_index: u32, revision: u64, dpi: Option<u32>) -> Result<Frame, AppError> {
        if revision != self.page_revision(page_index) {
            return Err(stale());
        }
        let (size, source_dpi) = {
            let page = self.page(page_index)?;
            let objects = page.objects();
            // An existing invisible layer must not change the single-image
            // DPI heuristic or smoothing when recognition is repeated.
            let mut visible = objects.iter().filter(|obj| {
                !obj.as_text_object()
                    .is_some_and(|t| matches!(t.render_mode(), PdfPageTextRenderMode::Invisible))
            });
            let source = visible
                .next()
                .and_then(|obj| {
                    let image = obj.as_image_object()?;
                    if visible.next().is_some() {
                        return None;
                    }
                    Some(image.horizontal_dpi().ok()?.max(image.vertical_dpi().ok()?))
                })
                .filter(|d| *d > 0. && d.is_finite());
            ([page.width().value, page.height().value], source)
        };
        // Enlarging blocky low-resolution scans too far confuses the
        // recognizer. Keep explicit DPI overrides and the hard raster limits.
        let dpi = dpi.unwrap_or_else(|| {
            source_dpi.map_or(300, |d| (2.5 * d).round().clamp(144., 300.) as u32)
        });
        let scale = layout::scale(size, dpi);
        let pixels = render::render(
            self,
            &RenderRequest {
                doc_id: String::new(),
                page_index,
                scale,
                view: View::Thumbs,
                generation: 0,
                hide_annotations: true,
                tile: None,
            },
        )?;
        Ok(Frame {
            pixels,
            smooth: source_dpi.is_some_and(|d| scale * 72. >= 2. * f64::from(d)),
            size,
            page_index,
            revision,
        })
    }

    fn needs_ocr(&self, index: u32) -> Result<bool, AppError> {
        let page = self.page(index)?;
        if self.recognized(index).is_some() || !page.text().map_err(AppError::internal)?.is_empty()
        {
            return Ok(false);
        }
        let display = self.display(index, &page)?;
        let (w, h) = (page.width().value, page.height().value);
        // Sample coverage instead of summing overlapping image areas. No
        // image decoding or rasterization required, even for strip scans.
        let mut mask = [0u16; 16];
        for object in page.objects().iter().take(2048) {
            if object.as_image_object().is_none() {
                continue;
            }
            let Ok(bounds) = object.bounds() else {
                continue;
            };
            let r = display.rect(bounds.to_rect());
            let covers = |i: usize, size: f32, start: f32, length: f32| {
                (start..start + length).contains(&((i as f32 + 0.5) * size / 16.))
            };
            let mut bits = 0;
            for x in 0..16 {
                if covers(x, w, r.x, r.width) {
                    bits |= 1 << x;
                }
            }
            for (y, row) in mask.iter_mut().enumerate() {
                if covers(y, h, r.y, r.height) {
                    *row |= bits;
                }
            }
            if mask.iter().map(|r| r.count_ones()).sum::<u32>() >= 128 {
                return Ok(true);
            }
        }
        Ok(false)
    }
}

impl Engine {
    pub async fn page_needs_ocr(&self, id: DocId, index: u32) -> Result<bool, AppError> {
        self.document(id, move |doc| doc.needs_ocr(index)).await
    }

    pub async fn recognize_pages(
        &self,
        doc_id: DocId,
        pages: Pages,
        options: OcrOptions,
        send: impl Fn(OcrEvent) -> bool + Send + 'static,
    ) -> Result<String, AppError> {
        let (job_id, job, pages) = self.start_ocr(doc_id, pages, options, false).await?;
        tauri::async_runtime::spawn(async move {
            let page_count = pages.len() as u32;
            for (i, (page_index, revision)) in pages.into_iter().enumerate() {
                let result = job.page(page_index, revision).await;
                if job.cancelled.load(Ordering::Acquire) {
                    send(OcrEvent::Cancelled);
                    return;
                }
                let event = match result {
                    Ok(page) => OcrEvent::Page { page },
                    Err(error) => OcrEvent::Error { page_index, error },
                };
                if !send(event)
                    || !send(OcrEvent::Progress {
                        pages_processed: i as u32 + 1,
                        page_count,
                    })
                {
                    return;
                }
            }
            send(OcrEvent::Done);
        });
        Ok(job_id)
    }

    async fn start_ocr(
        &self,
        doc_id: DocId,
        pages: Pages,
        options: OcrOptions,
        editing: bool,
    ) -> Result<(String, Job, Vec<(u32, u64)>), AppError> {
        let dpi = options.dpi;
        if dpi == Some(0) {
            return Err(unsupported("DPI must be positive"));
        }
        let available = ocr_languages().await?;
        let language = match options.language {
            Some(tag) => available
                .languages
                .into_iter()
                .find(|l| l.tag.eq_ignore_ascii_case(&tag))
                .map(|l| l.tag),
            None => available.default_language,
        }
        .ok_or_else(|| unsupported("Install the requested Windows OCR language pack"))?;
        let cancelled = Arc::new(AtomicBool::new(false));
        let flag = cancelled.clone();
        let id = doc_id.clone();
        let (job_id, pages, fingerprints) = self
            .request(|reply| {
                Request::Document(Box::new(move |worker| {
                    let result = worker.guarded(Some(&id), |worker| {
                        let job_id = worker.id();
                        let doc = worker
                            .documents
                            .get_mut(&id)
                            .ok_or_else(AppError::missing_document)?;
                        let count = doc.pdf.pages().len() as u32;
                        let indices = if editing {
                            let indices = pages.edit_indices(count)?;
                            doc.allow_ocr_edit()?;
                            indices
                        } else {
                            match pages {
                                Pages::Range(all) if all == "all" => (0..count).collect(),
                                Pages::Indices(indices) if !indices.is_empty() => indices,
                                _ => return Err(unsupported("Specify page indices or all")),
                            }
                        };
                        let mut fingerprints = std::collections::BTreeMap::new();
                        if editing {
                            for &index in &indices {
                                fingerprints.insert(index, doc.ocr_fingerprint(index)?);
                            }
                        }
                        let pages = indices
                            .into_iter()
                            .map(|p| (p, doc.page_revision(p)))
                            .collect::<Vec<_>>();
                        let slot = if editing {
                            &mut doc.active_searchable
                        } else {
                            &mut doc.active_ocr
                        };
                        *slot = Some(Active {
                            id: job_id.clone(),
                            cancelled: flag,
                        });
                        Ok((job_id, pages, fingerprints))
                    });
                    let _ = reply.send(result);
                }))
            })
            .await?;
        let job = Job {
            engine: self.clone(),
            doc_id,
            cancelled,
            dpi,
            editing,
            fingerprints,
            language,
        };
        Ok((job_id, job, pages))
    }

    pub async fn cancel_ocr(&self, id: String) -> Result<(), AppError> {
        self.request(|reply| {
            Request::Document(Box::new(move |worker| {
                for doc in worker.documents.values_mut() {
                    if doc
                        .active_searchable
                        .as_ref()
                        .is_some_and(|job| job.id == id)
                    {
                        doc.active_searchable = None;
                        break;
                    }
                    if doc.active_ocr.as_ref().is_some_and(|job| job.id == id) {
                        doc.active_ocr = None;
                        break;
                    }
                }
                let _ = reply.send(Ok(()));
            }))
        })
        .await
    }
}

struct Job {
    engine: Engine,
    doc_id: DocId,
    cancelled: Arc<AtomicBool>,
    dpi: Option<u32>,
    editing: bool,
    fingerprints: std::collections::BTreeMap<u32, [u8; 32]>,
    language: String,
}

fn check(flag: &AtomicBool) -> Result<(), AppError> {
    if flag.load(Ordering::Acquire) {
        Err(AppError::new(ErrorCode::Cancelled, "OCR cancelled"))
    } else {
        Ok(())
    }
}

impl Job {
    async fn recognize(&self, index: u32, revision: u64) -> Result<OcrPage, AppError> {
        // Bound peak raster memory across tabs. Release between pages so
        // another job can make progress, without tying up a worker thread.
        static SLOT: Semaphore = Semaphore::const_new(1);
        let _slot = SLOT.acquire().await.map_err(AppError::internal)?;
        check(&self.cancelled)?;
        let flag = self.cancelled.clone();
        let dpi = self.dpi;
        let key = self.fingerprints.get(&index).copied();
        let frame = self
            .engine
            .queued_document(self.doc_id.clone(), Request::OcrRender, move |doc| {
                check(&flag)?;
                if let Some(key) = key {
                    if doc.ocr_fingerprint(index)? != key {
                        return Err(AppError::new(
                            ErrorCode::DocumentChanged,
                            "OCR source changed",
                        ));
                    }
                    doc.without_stamps(index, |doc| doc.frame(index, doc.page_revision(index), dpi))
                } else {
                    doc.frame(index, revision, dpi)
                }
            })
            .await?;
        check(&self.cancelled)?;
        let flag = self.cancelled.clone();
        let language = self.language.clone();
        let editing = self.editing;
        windows_ocr::run(move || windows_ocr::recognize(frame, language, &flag, editing)).await
    }

    async fn page(&self, index: u32, revision: u64) -> Result<Arc<OcrPage>, AppError> {
        let page = self.recognize(index, revision).await?;
        let flag = self.cancelled.clone();
        self.engine
            .document(self.doc_id.clone(), move |doc| {
                check(&flag)?;
                if doc.page_revision(index) != revision {
                    return Err(stale());
                }
                let page = Arc::new(page);
                if !doc.ocr.insert(page.clone()) {
                    return Err(unsupported("OCR result exceeds cache limit"));
                }
                Ok(page)
            })
            .await
    }
}
