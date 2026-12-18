// SPDX-License-Identifier: GPL-3.0-or-later
mod layout;
#[cfg(test)]
mod tests;
mod windows_print;

use super::{DocId, Engine, Request, document::Document};
use crate::error::{AppError, ErrorCode};
use layout::Range;
use pdfium_render::prelude::PdfiumLibraryBindingsAccessor;
use serde::{Deserialize, Serialize};
use std::sync::{
    Arc,
    atomic::{AtomicBool, AtomicU32, Ordering},
    mpsc,
};
use windows_print::{Bitmap, Printer};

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
}

pub(super) struct Control {
    pub doc_id: DocId,
    cancelled: AtomicBool,
    thread: AtomicU32,
}

impl Control {
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
        windows_print::dismiss(self.thread.load(Ordering::Acquire));
    }
    fn check(&self) -> Result<(), AppError> {
        if self.cancelled.load(Ordering::Acquire) {
            Err(AppError::new(ErrorCode::Cancelled, "Printing cancelled"))
        } else {
            Ok(())
        }
    }
}

trait PrintSink: Send + 'static {
    fn start(&mut self, control: &Arc<Control>) -> Result<layout::Paper, AppError>;
    fn page(&mut self, bitmap: Bitmap) -> Result<(), AppError>;
    fn finish(&mut self) -> Result<(), AppError>;
    fn abort(&mut self) -> Result<(), AppError>;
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
        self.start_print(selection.ticket, selection.printer, send)
            .await
    }

    async fn start_print(
        &self,
        ticket: Ticket,
        mut sink: impl PrintSink,
        send: impl Fn(PrintEvent) -> bool + Send + 'static,
    ) -> Result<PrintOutcome, AppError> {
        let engine = self.sender.clone();
        self.request(|reply| {
            Request::Document(Box::new(move |worker| {
                if !worker.documents.contains_key(&ticket.doc_id) {
                    let _ = reply.send(Err(AppError::missing_document()));
                    return;
                }
                let id = worker.id();
                let job_id = id.clone();
                let control = Arc::new(Control {
                    doc_id: ticket.doc_id.clone(),
                    cancelled: AtomicBool::new(false),
                    thread: AtomicU32::new(0),
                });
                worker.prints.insert(id.clone(), control.clone());
                let active = control.clone();
                let started =
                    std::thread::Builder::new()
                        .name("arno-print".into())
                        .spawn(move || {
                            let result =
                                std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                                    spool(&engine, &active, ticket, &mut sink, &send)
                                }))
                                .unwrap_or_else(|_| Err(AppError::internal("Printer failed")));
                            active.cancelled.store(true, Ordering::Release);
                            let event = match result {
                                Ok(()) => PrintEvent::Done,
                                Err(error) => {
                                    let error = sink.abort().err().unwrap_or(error);
                                    if error.code == ErrorCode::Cancelled {
                                        PrintEvent::Cancelled
                                    } else {
                                        PrintEvent::Error { error }
                                    }
                                }
                            };
                            active.thread.store(0, Ordering::Release);
                            drop(sink);
                            let _ = engine.send(Request::Document(Box::new(move |worker| {
                                worker.prints.remove(&job_id);
                            })));
                            send(event);
                        });
                if let Err(e) = started {
                    worker.prints.remove(&id);
                    let _ = reply.send(Err(e.into()));
                } else if reply
                    .send(Ok(PrintOutcome::Started { job_id: id }))
                    .is_err()
                {
                    control.cancel();
                }
            }))
        })
        .await
    }

    pub async fn cancel_print(&self, id: String) -> Result<(), AppError> {
        self.request(|reply| {
            Request::Document(Box::new(move |worker| {
                if let Some(job) = worker.prints.get(&id) {
                    job.cancel();
                }
                let _ = reply.send(Ok(()));
            }))
        })
        .await
    }
}

// Two credits, each returned only when the printer consumes a page.
// Never wait for capacity or a driver call on the engine. The last empty
// slice checks the source revision again before committing the spool job.
fn spool(
    engine: &mpsc::Sender<Request>,
    control: &Arc<Control>,
    ticket: Ticket,
    sink: &mut impl PrintSink,
    send: &impl Fn(PrintEvent) -> bool,
) -> Result<(), AppError> {
    control.check()?;
    let paper = sink.start(control)?;
    let mut pages = ticket.ranges.iter().flat_map(|&(a, b)| a - 1..b);
    let count = ticket.ranges.iter().map(|(a, b)| b - a + 1).sum();
    let source = Arc::new(ticket.source);
    let options = Arc::new(ticket.options);
    let request = |page: Option<u32>| {
        let (tx, rx) = mpsc::sync_channel(1);
        let source = source.clone();
        let control = control.clone();
        let options = options.clone();
        engine
            .send(Request::JobSlice(Box::new(move |worker| {
                let id = &control.doc_id;
                let result = worker.guarded(Some(id), |worker| {
                    control.check()?;
                    let doc = worker
                        .documents
                        .get(id)
                        .ok_or_else(AppError::missing_document)?;
                    if *source != Source::read(doc)? {
                        return Err(AppError::new(
                            ErrorCode::InvalidEdit,
                            "The document changed during printing",
                        ));
                    }
                    page.map(|i| windows_print::render(paper, doc, i, &options, source.degraded))
                        .transpose()
                });
                let _ = tx.send(result);
            })))
            .map_err(|_| AppError::engine_unavailable())?;
        Ok::<_, AppError>(rx)
    };
    let mut pending = std::collections::VecDeque::new();
    for i in pages.by_ref().take(2) {
        pending.push_back(request(Some(i))?);
    }
    let mut printed = 0;
    while let Some(rx) = pending.pop_front() {
        let page = rx.recv().map_err(|_| AppError::engine_unavailable())??;
        control.check()?;
        sink.page(page.ok_or_else(|| AppError::internal("Missing print page"))?)?;
        printed += 1;
        if !send(PrintEvent::Progress {
            pages_printed: printed,
            page_count: count,
        }) {
            control.cancel();
        }
        control.check()?;
        if let Some(i) = pages.next() {
            pending.push_back(request(Some(i))?);
        }
    }
    request(None)?
        .recv()
        .map_err(|_| AppError::engine_unavailable())??;
    control.check()?;
    sink.finish()
}
