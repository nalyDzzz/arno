// SPDX-License-Identifier: GPL-3.0-or-later
mod layout;
#[cfg(test)]
mod tests;
mod windows_print;

use super::{DocId, Engine, Request, Worker, document::Document};
use crate::error::{AppError, ErrorCode};
use layout::Range;
use pdfium_render::prelude::PdfiumLibraryBindingsAccessor;
use serde::{Deserialize, Serialize};
use windows_print::Printer;

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Scaling {
    #[default]
    Fit,
    ActualSize,
    Shrink,
}

#[derive(Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct PrintOptions {
    range: String,
    current_page_index: Option<u32>,
    scaling: Scaling,
    auto_rotate: bool,
    center: bool,
    include_annotations: bool,
    print_as_image: bool,
}
impl Default for PrintOptions {
    fn default() -> Self {
        Self {
            range: "all".into(),
            current_page_index: None,
            scaling: Scaling::Fit,
            auto_rotate: true,
            center: true,
            include_annotations: true,
            print_as_image: false,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum PrintOutcome {
    Started { job_id: String },
    Cancelled,
}
#[derive(Debug, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum PrintEvent {
    Progress { pages_printed: u32, page_count: u32 },
    Done,
    Cancelled,
    Error { error: AppError },
}

fn degraded(bits: u32, revision: i32) -> Result<bool, AppError> {
    if bits & 4 == 0 {
        return Err(AppError::new(
            ErrorCode::Restricted,
            "The PDF owner disabled printing",
        ));
    }
    Ok(revision >= 3 && bits & (1 << 11) == 0)
}

#[derive(PartialEq)]
struct Source {
    count: u32,
    revision: u64,
    degraded: bool,
}

impl Source {
    fn read(doc: &Document) -> Result<Self, AppError> {
        let api = doc.pdf.bindings();
        let handle = api.get_handle_from_document(&doc.pdf);
        // SAFETY: effective permissions for this live document and password,
        // including handler revisions newer than the wrapper's enum.
        let degraded = unsafe {
            degraded(
                api.FPDF_GetDocPermissions(handle),
                api.FPDF_GetSecurityHandlerRevision(handle),
            )?
        };
        Ok(Self {
            count: doc.pdf.pages().len() as u32,
            revision: doc.print_revision(),
            degraded,
        })
    }
}

pub struct Ticket {
    doc_id: DocId,
    source: Source,
    options: PrintOptions,
    ranges: Vec<Range>,
}

pub struct Selection {
    ticket: Ticket,
    printer: Printer,
    #[cfg(test)]
    output: std::path::PathBuf,
}

type Sink = Box<dyn Fn(PrintEvent) -> bool + Send>;
pub(super) struct Job {
    pub doc_id: DocId,
    pub id: String,
    source: Source,
    options: PrintOptions,
    printer: Printer,
    pages: std::vec::IntoIter<u32>,
    count: u32,
    send: Sink,
}

impl Engine {
    pub async fn prepare_print(
        &self,
        doc_id: DocId,
        options: PrintOptions,
    ) -> Result<Ticket, AppError> {
        self.document(doc_id.clone(), move |doc| {
            let source = Source::read(doc)?;
            let ranges = layout::parse(&options, source.count)?;
            Ok(Ticket {
                doc_id,
                source,
                options,
                ranges,
            })
        })
        .await
    }

    pub async fn print(
        &self,
        selection: Selection,
        send: impl Fn(PrintEvent) -> bool + Send + 'static,
    ) -> Result<PrintOutcome, AppError> {
        let Some(Selection {
            ticket, printer, ..
        }) = selection.start().await?
        else {
            send(PrintEvent::Cancelled);
            return Ok(PrintOutcome::Cancelled);
        };
        let Ticket {
            doc_id,
            source,
            options,
            ranges,
        } = ticket;
        let pages: Vec<_> = ranges
            .into_iter()
            .flat_map(|(from, to)| from - 1..to)
            .collect();
        self.request(|reply| {
            Request::Document(Box::new(move |worker| {
                let id = worker.id();
                let job = Job {
                    doc_id,
                    id: id.clone(),
                    source,
                    options,
                    printer,
                    count: pages.len() as u32,
                    pages: pages.into_iter(),
                    send: Box::new(send),
                };
                if reply.send(Ok(PrintOutcome::Started { job_id: id })).is_ok() {
                    worker.scheduler.push(Request::PrintPage(Box::new(job)));
                }
            }))
        })
        .await
    }

    pub async fn cancel_print(&self, id: String) -> Result<(), AppError> {
        self.request(|reply| {
            Request::Document(Box::new(move |worker| {
                let result =
                    worker.guarded(None, |w| w.scheduler.cancel_prints(|job| job.id == id));
                let _ = reply.send(result);
            }))
        })
        .await
    }
}

impl Job {
    fn slice(&mut self, doc: &Document) -> Result<bool, AppError> {
        if self.source != Source::read(doc)? {
            return Err(AppError::new(
                ErrorCode::InvalidEdit,
                "The document changed during printing",
            ));
        }
        let Some(index) = self.pages.next() else {
            self.printer.finish()?;
            (self.send)(PrintEvent::Done);
            return Ok(false);
        };
        self.printer
            .page(doc, index, &self.options, self.source.degraded)?;
        if !(self.send)(PrintEvent::Progress {
            pages_printed: self.count - self.pages.len() as u32,
            page_count: self.count,
        }) {
            self.printer.abort()?;
            return Ok(false);
        }
        // Even the last page yields before committing the job, so cancellation
        // queued during that page has a chance to reach AbortDoc.
        Ok(true)
    }

    pub fn cancel(&mut self) -> Result<(), AppError> {
        match self.printer.abort() {
            Ok(()) => {
                (self.send)(PrintEvent::Cancelled);
                Ok(())
            }
            Err(error) => {
                (self.send)(PrintEvent::Error {
                    error: AppError::new(error.code, &error.message),
                });
                Err(error)
            }
        }
    }
}

impl Worker<'_> {
    pub(super) fn print_page(&mut self, mut job: Box<Job>) {
        let id = job.doc_id.clone();
        match self.guarded(Some(&id), |worker| {
            let doc = worker
                .documents
                .get(&id)
                .ok_or_else(AppError::missing_document)?;
            job.slice(doc)
        }) {
            Ok(true) => self.scheduler.push(Request::PrintPage(job)),
            Ok(false) => {}
            Err(error) => {
                let error = job.printer.abort().err().unwrap_or(error);
                (job.send)(PrintEvent::Error { error });
            }
        }
    }
}
