// SPDX-License-Identifier: GPL-3.0-or-later
mod document;
mod edit;
pub use edit::{
    Annotation, AnnotationPatch, EditResult, FieldKind, FormField, FormOption, NewAnnotation,
    PageRevision, SaveOptions, SaveResult,
};
mod geometry;
mod navigation;
mod render;
mod scheduler;
mod search;
mod text;

pub use document::{DocumentInfo, Metadata, PageInfo, Permissions};
pub use geometry::{Point, Quad, Rect};
pub use navigation::{Destination, OutlineItem, PageLink};
pub use render::{Pixels, RenderRequest, Tile, View};
pub use scheduler::ViewGeneration;
pub use search::{SearchEvent, SearchHit, SearchId, SearchOptions};
pub use text::{PageText, Selection, TextRun};

use crate::error::AppError;
use pdfium_render::prelude::Pdfium;
use scheduler::{Generations, Scheduler};
use std::{
    collections::HashMap,
    panic::{AssertUnwindSafe, catch_unwind},
    path::PathBuf,
    sync::{Arc, mpsc},
    thread,
};
use tokio::sync::oneshot;

pub type DocId = String;
type Reply<T> = oneshot::Sender<Result<T, AppError>>;

enum Request {
    Document(Box<dyn FnOnce(&mut Worker<'_>) + Send>),
    CloseAll,
    #[cfg(test)]
    Panic {
        doc_id: DocId,
        reply: Reply<()>,
    },
    StartSearch {
        doc_id: DocId,
        query: String,
        opts: SearchOptions,
        send: search::Sink,
        reply: Reply<SearchId>,
    },
    CancelSearch {
        id: SearchId,
        reply: Reply<()>,
    },
    SearchPage(search::Search),
    PageText {
        doc_id: DocId,
        page_index: u32,
        stamp: Option<ViewGeneration>,
        reply: Reply<PageText>,
    },
    PageLinks {
        doc_id: DocId,
        page_index: u32,
        stamp: Option<ViewGeneration>,
        reply: Reply<Vec<PageLink>>,
    },
    Outline {
        doc_id: DocId,
        reply: Reply<Vec<OutlineItem>>,
    },
    Render {
        job: RenderRequest,
        reply: Reply<Pixels>,
    },
    Open {
        path: String,
        password: Option<String>,
        reply: Reply<DocumentInfo>,
    },
    Close {
        force: bool,
        doc_id: DocId,
        reply: Reply<()>,
    },
}

#[derive(Clone)]
pub struct Engine {
    sender: mpsc::Sender<Request>,
    generations: Arc<Generations>,
}

impl Engine {
    pub fn start(resources: PathBuf) -> Result<Self, AppError> {
        let library = resources.join("pdfium/bin/pdfium.dll");
        #[cfg(debug_assertions)]
        let library = if library.is_file() {
            library
        } else {
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("vendor/pdfium/bin/pdfium.dll")
        };
        let generations = Arc::new(Generations::default());
        let worker_generations = generations.clone();
        let (sender, receiver) = mpsc::channel();
        let (started, ready) = mpsc::sync_channel(1);
        thread::Builder::new()
            .name("recto-pdfium".into())
            .spawn(move || {
                let bindings = match Pdfium::bind_to_library(&library) {
                    Ok(bindings) => bindings,
                    Err(error) => {
                        let _ = started.send(Err(AppError::internal(format!(
                            "Cannot load {}: {error}",
                            library.display()
                        ))));
                        return;
                    }
                };
                // Exactly one binding per process. Documents borrow it until closed on this thread.
                let pdfium = Box::leak(Box::new(Pdfium::new(bindings)));
                let _ = started.send(Ok(()));
                run(pdfium, receiver, &worker_generations);
            })?;
        ready.recv().map_err(AppError::internal)??;
        Ok(Self {
            sender,
            generations,
        })
    }

    async fn request<T>(&self, make: impl FnOnce(Reply<T>) -> Request) -> Result<T, AppError> {
        let (reply, receiver) = oneshot::channel();
        self.sender
            .send(make(reply))
            .map_err(|_| AppError::engine_unavailable())?;
        receiver.await.map_err(|_| AppError::engine_unavailable())?
    }

    // Capture only owned command arguments and a typed reply. The document
    // stays on the engine thread and shares the normal FIFO and panic guard.
    async fn document<T: Send + 'static>(
        &self,
        id: DocId,
        operation: impl FnOnce(&mut document::Document) -> Result<T, AppError> + Send + 'static,
    ) -> Result<T, AppError> {
        self.request(|reply| {
            Request::Document(Box::new(move |worker| {
                let result = worker.guarded(Some(&id), |worker| {
                    operation(
                        worker
                            .documents
                            .get_mut(&id)
                            .ok_or_else(AppError::missing_document)?,
                    )
                });
                let _ = reply.send(result);
            }))
        })
        .await
    }

    pub async fn selection(
        &self,
        id: DocId,
        index: u32,
        from: Point,
        to: Point,
    ) -> Result<Selection, AppError> {
        self.document(id, move |doc| text::selection(doc, index, from, to))
            .await
    }

    pub async fn open(
        &self,
        path: String,
        password: Option<String>,
    ) -> Result<DocumentInfo, AppError> {
        self.request(|reply| Request::Open {
            path,
            password,
            reply,
        })
        .await
    }

    pub async fn render(&self, job: RenderRequest) -> Result<Pixels, AppError> {
        self.generations.submit(&job.doc_id, (&job).into())?;
        self.request(|reply| Request::Render { job, reply }).await
    }

    pub async fn outline(&self, doc_id: DocId) -> Result<Vec<OutlineItem>, AppError> {
        self.request(|reply| Request::Outline { doc_id, reply })
            .await
    }

    pub async fn page_links(
        &self,
        doc_id: DocId,
        page_index: u32,
        stamp: Option<ViewGeneration>,
    ) -> Result<Vec<PageLink>, AppError> {
        if let Some(stamp) = stamp {
            self.generations.submit(&doc_id, stamp)?;
        }
        self.request(|reply| Request::PageLinks {
            doc_id,
            page_index,
            stamp,
            reply,
        })
        .await
    }

    pub async fn page_text(
        &self,
        doc_id: DocId,
        page_index: u32,
        stamp: Option<ViewGeneration>,
    ) -> Result<PageText, AppError> {
        if let Some(stamp) = stamp {
            self.generations.submit(&doc_id, stamp)?;
        }
        self.request(|reply| Request::PageText {
            doc_id,
            page_index,
            stamp,
            reply,
        })
        .await
    }

    pub async fn search(
        &self,
        doc_id: DocId,
        query: String,
        opts: SearchOptions,
        send: impl Fn(SearchEvent) -> bool + Send + 'static,
    ) -> Result<SearchId, AppError> {
        if query.trim().is_empty() || query.contains('\0') {
            return Err(AppError::new(
                crate::error::ErrorCode::Unsupported,
                "Invalid search query",
            ));
        }
        self.request(|reply| Request::StartSearch {
            doc_id,
            query,
            opts,
            send: Box::new(send),
            reply,
        })
        .await
    }

    pub async fn cancel_search(&self, id: SearchId) -> Result<(), AppError> {
        self.request(|reply| Request::CancelSearch { id, reply })
            .await
    }

    // Enqueue synchronously from the page-load callback before the new UI
    // can submit commands. The engine owns and drops the actual documents.
    pub fn close_all(&self) -> Result<(), AppError> {
        self.sender
            .send(Request::CloseAll)
            .map_err(|_| AppError::engine_unavailable())
    }

    pub async fn close(&self, doc_id: DocId) -> Result<(), AppError> {
        self.close_document(doc_id, false).await
    }

    pub async fn close_document(&self, doc_id: DocId, force: bool) -> Result<(), AppError> {
        self.request(|reply| Request::Close {
            doc_id,
            force,
            reply,
        })
        .await
    }
}

struct Worker<'a> {
    pdfium: &'static Pdfium,
    documents: HashMap<DocId, document::Document>,
    generations: &'a Generations,
    scheduler: Scheduler,
    next_id: u64,
}

fn run(pdfium: &'static Pdfium, receiver: mpsc::Receiver<Request>, generations: &Generations) {
    let mut worker = Worker {
        pdfium,
        documents: HashMap::new(),
        generations,
        scheduler: Scheduler::default(),
        next_id: 0,
    };
    while let Some(request) = worker.scheduler.next(&receiver) {
        worker.dispatch(request);
    }
}

impl Worker<'_> {
    fn id(&mut self) -> String {
        self.next_id += 1;
        self.next_id.to_string()
    }

    fn close(&mut self, id: &str) -> Result<(), AppError> {
        self.generations.remove(id);
        self.scheduler.cancel_searches(|job| job.doc_id == id);
        self.documents
            .remove(id)
            .map(drop)
            .ok_or_else(AppError::missing_document)
    }

    // Keep the reply outside the unwind boundary. No PDFium objects from
    // a failed operation may be reused by a subsequent request.
    fn guarded<T>(
        &mut self,
        id: Option<&str>,
        operation: impl FnOnce(&mut Self) -> Result<T, AppError>,
    ) -> Result<T, AppError> {
        match catch_unwind(AssertUnwindSafe(|| operation(self))) {
            Ok(result) => result,
            Err(_) => {
                if let Some(id) = id {
                    let _ = catch_unwind(AssertUnwindSafe(|| self.close(id)));
                }
                Err(AppError::internal("PDF engine request failed"))
            }
        }
    }

    fn read<T>(
        &mut self,
        id: &str,
        stamp: Option<ViewGeneration>,
        reply: Reply<T>,
        operation: impl FnOnce(&document::Document) -> Result<T, AppError>,
    ) {
        if reply.is_closed() {
            return;
        }
        let result = self.guarded(Some(id), |worker| {
            let check = || stamp.map_or(Ok(()), |stamp| worker.generations.check(id, stamp));
            check()?;
            let doc = worker
                .documents
                .get(id)
                .ok_or_else(AppError::missing_document)?;
            let result = operation(doc);
            check()?;
            result
        });
        let _ = reply.send(result);
    }

    fn dispatch(&mut self, request: Request) {
        match request {
            Request::Document(run) => run(self),
            Request::Open {
                path,
                password,
                reply,
            } => {
                let id = self.id();
                let result = self.guarded(Some(&id), |worker| {
                    let (doc, info) =
                        document::open(worker.pdfium, id.clone(), path, password.as_deref())?;
                    worker.generations.register(id.clone());
                    worker.documents.insert(id.clone(), doc);
                    Ok(info)
                });
                if reply.send(result).is_err() {
                    let _ = self.guarded(Some(&id), |worker| worker.close(&id));
                }
            }
            Request::Close {
                doc_id,
                force,
                reply,
            } => {
                let _ = reply.send(self.guarded(Some(&doc_id), |worker| {
                    if !force && worker.documents.get(&doc_id).is_some_and(|doc| doc.dirty()) {
                        return Err(AppError::new(
                            crate::error::ErrorCode::UnsavedChanges,
                            "Save or discard changes before closing",
                        ));
                    }
                    worker.close(&doc_id)
                }));
            }
            Request::CloseAll => {
                for id in self.documents.keys().cloned().collect::<Vec<_>>() {
                    let _ = self.guarded(Some(&id), |worker| worker.close(&id));
                }
            }
            Request::StartSearch {
                doc_id,
                query,
                opts,
                send,
                reply,
            } => {
                if reply.is_closed() {
                    return;
                }
                let result = self.guarded(Some(&doc_id), |worker| {
                    if !worker.documents.contains_key(&doc_id) {
                        return Err(AppError::missing_document());
                    }
                    let id = worker.id();
                    worker.scheduler.cancel_searches(|job| job.doc_id == doc_id);
                    worker
                        .scheduler
                        .push(Request::SearchPage(search::Search::new(
                            id.clone(),
                            doc_id.clone(),
                            query,
                            opts,
                            send,
                        )));
                    Ok(id)
                });
                if let Err(Ok(id)) = reply.send(result) {
                    self.scheduler.cancel_searches(|job| job.id == id);
                }
            }
            Request::CancelSearch { id, reply } => {
                let _ = reply.send(self.guarded(None, |worker| {
                    worker.scheduler.cancel_searches(|job| job.id == id);
                    Ok(())
                }));
            }
            Request::SearchPage(mut job) => {
                let doc_id = job.doc_id.clone();
                match self.guarded(Some(&doc_id), |worker| {
                    let doc = worker
                        .documents
                        .get(&doc_id)
                        .ok_or_else(AppError::missing_document)?;
                    Ok(job.slice(doc))
                }) {
                    Ok(true) => self.scheduler.push(Request::SearchPage(job)),
                    Ok(false) => {}
                    Err(_) => job.cancel(),
                }
            }
            Request::PageText {
                doc_id,
                page_index,
                stamp,
                reply,
            } => {
                self.read(&doc_id, stamp, reply, |doc| text::extract(doc, page_index));
            }
            Request::PageLinks {
                doc_id,
                page_index,
                stamp,
                reply,
            } => {
                self.read(&doc_id, stamp, reply, |doc| {
                    navigation::links(doc, page_index)
                });
            }
            Request::Outline { doc_id, reply } => {
                self.read(&doc_id, None, reply, |doc| Ok(navigation::outline(doc)));
            }
            Request::Render { job, reply } => {
                self.read(&job.doc_id, Some((&job).into()), reply, |doc| {
                    render::render(doc, &job)
                });
            }
            #[cfg(test)]
            Request::Panic { doc_id, reply } => {
                self.read(&doc_id, None, reply, |_| panic!("test failure"))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::ErrorCode;
    use tauri::async_runtime::block_on;

    #[test]
    fn closed_worker_channel_is_unavailable() {
        let (sender, rx) = mpsc::channel();
        drop(rx);
        let engine = Engine {
            sender,
            generations: Arc::default(),
        };
        assert_eq!(
            block_on(engine.close("1".into())).unwrap_err().code,
            ErrorCode::EngineUnavailable
        );
    }

    #[test]
    fn panic_is_isolated_and_reload_cancels_search_and_closes_all() {
        block_on(async {
            let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
            let engine = Engine::start(root.join("vendor")).unwrap();
            let open = || {
                engine.open(
                    root.join("../fixtures/text.pdf")
                        .to_string_lossy()
                        .into_owned(),
                    None,
                )
            };
            let affected = open().await.unwrap().doc_id;
            let survivor = open().await.unwrap().doc_id;
            let error = engine
                .request(|reply| Request::Panic {
                    doc_id: affected.clone(),
                    reply,
                })
                .await
                .unwrap_err();
            assert_eq!(error.code, ErrorCode::Internal);
            assert_eq!(
                engine.outline(affected).await.unwrap_err().code,
                ErrorCode::DocNotFound
            );
            engine.page_text(survivor.clone(), 0, None).await.unwrap();
            let another = open().await.unwrap().doc_id;
            let (tx, rx) = mpsc::channel();
            let reload = engine.clone();
            engine
                .search(
                    survivor.clone(),
                    "Station".into(),
                    SearchOptions::default(),
                    move |event| {
                        if matches!(event, SearchEvent::Progress { .. }) {
                            reload.close_all().unwrap();
                        }
                        tx.send(event).is_ok()
                    },
                )
                .await
                .unwrap();
            assert!(matches!(
                rx.recv_timeout(std::time::Duration::from_secs(5)),
                Ok(SearchEvent::Hits { .. })
            ));
            assert!(matches!(rx.recv().unwrap(), SearchEvent::Progress { .. }));
            assert!(matches!(rx.recv().unwrap(), SearchEvent::Cancelled));
            for id in [survivor, another] {
                assert_eq!(
                    engine.outline(id).await.unwrap_err().code,
                    ErrorCode::DocNotFound
                );
            }
            engine.close(open().await.unwrap().doc_id).await.unwrap();
        });
    }
}
