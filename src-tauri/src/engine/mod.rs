// SPDX-License-Identifier: GPL-3.0-or-later
mod assistant;
pub(crate) use assistant::Snapshot;
pub(crate) use text::Anchor;
mod document;
mod edit;
pub use edit::{
    Annotation, AnnotationPatch, EditResult, FieldKind, FormField, FormOption, ImageFormat,
    ImageOrientation, ImageSize, JobProgress, JobResult, NewAnnotation, OrganizeEdit, OrganizeJob,
    PageRevision, SaveOptions, SaveResult, SplitMode, StampRole,
};
mod lifecycle;
pub use lifecycle::{CloseRequest, RecoveryFile};
mod geometry;
mod navigation;
#[cfg(windows)]
pub mod ocr;
#[cfg(windows)]
pub mod print;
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
pub use text::{PageText, Selection, SelectionEndpoint, TextRun, TextSource};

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

type Operation = Box<dyn FnOnce(&mut Worker<'_>) + Send>;
enum Request {
    Document(Operation),
    JobSlice(Operation),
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
    #[cfg(windows)]
    OcrRender(Box<dyn FnOnce(&mut Worker<'_>) + Send>),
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
    jobs: edit::Jobs,
    qpdf: edit::Qpdf,
    sender: mpsc::Sender<Request>,
    generations: Arc<Generations>,
}

impl Engine {
    pub fn start(resources: PathBuf) -> Result<Self, AppError> {
        let dir = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir)
            .join("Arno/recovery");
        Self::start_with_recovery(resources, dir)
    }
    pub fn start_with_recovery(resources: PathBuf, recovery: PathBuf) -> Result<Self, AppError> {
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
            .name("arno-pdfium".into())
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
                run(pdfium, receiver, &worker_generations, recovery);
            })?;
        ready.recv().map_err(AppError::internal)??;
        Ok(Self {
            jobs: Default::default(),
            qpdf: edit::Qpdf::new(&resources),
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
        self.queued_document(id, Request::Document, operation).await
    }

    // Job work that can span many pages yields to main-view renders.
    async fn queued_document<T: Send + 'static>(
        &self,
        id: DocId,
        queue: fn(Operation) -> Request,
        operation: impl FnOnce(&mut document::Document) -> Result<T, AppError> + Send + 'static,
    ) -> Result<T, AppError> {
        self.request(|reply| {
            queue(Box::new(move |worker| {
                let result = worker.guarded(Some(&id), |worker| {
                    let doc = worker
                        .documents
                        .get_mut(&id)
                        .ok_or_else(AppError::missing_document)?;
                    let epoch = doc.page_epoch;
                    let result = operation(doc);
                    if epoch != doc.page_epoch {
                        worker.scheduler.cancel_searches(|s| s.doc_id == id);
                    }
                    result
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
        from: impl Into<SelectionEndpoint>,
        to: impl Into<SelectionEndpoint>,
    ) -> Result<Selection, AppError> {
        let (from, to) = (from.into(), to.into());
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
        self.jobs.cancel_all();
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

type Prompt = (String, Vec<(DocId, u64)>);
struct Worker<'a> {
    #[cfg(windows)]
    prints: HashMap<String, Arc<print::Control>>,
    prompt: Option<Prompt>,
    recovery: PathBuf,
    originals: HashMap<PathBuf, String>,
    pending: std::collections::BTreeSet<DocId>,
    pdfium: &'static Pdfium,
    documents: HashMap<DocId, document::Document>,
    generations: &'a Generations,
    scheduler: Scheduler,
    next_id: u64,
}

fn run(
    pdfium: &'static Pdfium,
    receiver: mpsc::Receiver<Request>,
    generations: &Generations,
    recovery: PathBuf,
) {
    let mut worker = Worker {
        #[cfg(windows)]
        prints: HashMap::new(),
        prompt: None,
        originals: HashMap::new(),
        recovery,
        pending: Default::default(),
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
        self.pending.remove(id);
        self.generations.remove(id);
        self.scheduler.cancel_searches(|job| job.doc_id == id);
        #[cfg(windows)]
        for job in self.prints.values().filter(|job| job.doc_id == id) {
            job.cancel();
        }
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
        if id.is_some_and(|id| self.pending.contains(id)) {
            return Err(AppError::new(
                crate::error::ErrorCode::SaveFailed,
                "Document awaiting recovery. Check available disk space and retry listRecoveryFiles.",
            ));
        }
        match catch_unwind(AssertUnwindSafe(|| operation(self))) {
            Ok(result) => result,
            Err(_) => {
                if let Some(id) = id
                    && !matches!(
                        catch_unwind(AssertUnwindSafe(|| self.recover_and_close(id))),
                        Ok(Ok(()))
                    )
                {
                    self.pending.insert(id.to_string());
                    return Err(AppError::new(
                        crate::error::ErrorCode::SaveFailed,
                        "Panic recovery failed. Document retained for retry.",
                    ));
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
            Request::Document(run) | Request::JobSlice(run) => run(self),
            #[cfg(windows)]
            Request::OcrRender(run) => run(self),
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
                self.prompt = None;
                for id in self.documents.keys().cloned().collect::<Vec<_>>() {
                    if !matches!(
                        catch_unwind(AssertUnwindSafe(|| self.recover_and_close(&id))),
                        Ok(Ok(()))
                    ) {
                        self.pending.insert(id);
                    }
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
#[path = "../../tests/common/mod.rs"]
mod common;
#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::error::ErrorCode;
    use tauri::async_runtime::block_on;

    // PDFium has one binding per test process. Serialize these tests since
    // the recovery test deliberately closes every open document.
    pub(crate) fn with_engine(run: impl AsyncFnOnce(&Engine, &std::path::Path)) {
        static ENGINE: std::sync::OnceLock<std::sync::Mutex<Engine>> = std::sync::OnceLock::new();
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("recovery");
        let engine = ENGINE
            .get_or_init(|| {
                let vendor = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("vendor");
                std::sync::Mutex::new(Engine::start_with_recovery(vendor, dir.clone()).unwrap())
            })
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        block_on(engine.request(|reply| {
            Request::Document(Box::new(move |worker| {
                worker.recovery = dir;
                let _ = reply.send(Ok(()));
            }))
        }))
        .unwrap();
        block_on(run(&engine, temp.path()));
    }

    #[test]
    fn closed_worker_channel_is_unavailable() {
        let (sender, rx) = mpsc::channel();
        drop(rx);
        let engine = Engine {
            jobs: Default::default(),
            qpdf: edit::Qpdf::new(&PathBuf::new()),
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
        with_engine(async |engine, temp| {
            let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
            let dir = temp.join("recovery");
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

            let square = || NewAnnotation {
                role: None,
                subtype: "Square".into(),
                props: AnnotationPatch {
                    rect: Some(Rect {
                        x: 20.,
                        y: 20.,
                        width: 20.,
                        height: 20.,
                    }),
                    ..Default::default()
                },
            };
            let a = open().await.unwrap().doc_id;
            let b = open().await.unwrap().doc_id;
            engine.list_annotations(a.clone(), 0).await.unwrap();
            engine.list_form_fields(a.clone(), 0).await.unwrap();
            engine
                .document(a.clone(), |doc| {
                    assert!(doc.editor.is_none());
                    Ok(())
                })
                .await
                .unwrap();
            for id in [&a, &b] {
                engine
                    .create_annotation(id.clone(), 0, square())
                    .await
                    .unwrap();
            }
            let prompt =
                serde_json::to_value(engine.request_window_close(None).await.unwrap()).unwrap();
            assert_eq!(prompt["docIds"].as_array().unwrap().len(), 2);
            engine
                .create_annotation(a.clone(), 0, square())
                .await
                .unwrap();
            let stale = prompt["requestId"].as_str().unwrap().to_string();
            assert_eq!(
                engine
                    .request_window_close(Some(stale))
                    .await
                    .unwrap_err()
                    .code,
                ErrorCode::UnsavedChanges
            );
            let error = engine
                .request(|reply| Request::Panic {
                    doc_id: a.clone(),
                    reply,
                })
                .await
                .unwrap_err();
            assert_eq!(error.code, ErrorCode::Internal);
            let files = engine.list_recovery_files().await.unwrap();
            assert_eq!(files.len(), 1);
            common::check(&files[0].path, "", false);
            let recovered = engine.open(files[0].path.clone(), None).await.unwrap();
            assert_eq!(
                engine
                    .list_annotations(recovered.doc_id.clone(), 0)
                    .await
                    .unwrap()
                    .len(),
                2
            );
            engine.close(recovered.doc_id).await.unwrap();
            assert!(files[0].size > 0 && files[0].modified.ends_with('Z'));
            assert!(
                files[0]
                    .original_path
                    .as_ref()
                    .unwrap()
                    .ends_with("text.pdf")
            );
            let outside = temp.join("Arno-recovery-outside.pdf");
            std::fs::write(&outside, b"keep").unwrap();
            for bad in [&outside, &dir] {
                assert_eq!(
                    engine
                        .delete_recovery_file(bad.to_string_lossy().into_owned())
                        .await
                        .unwrap_err()
                        .code,
                    ErrorCode::InvalidEdit
                );
            }
            assert!(outside.exists());
            engine
                .delete_recovery_file(files[0].path.clone())
                .await
                .unwrap();
            assert!(engine.list_recovery_files().await.unwrap().is_empty());
            // A failed disk write must leave the editor available for retry.
            let moved = temp.join("saved");
            std::fs::rename(&dir, &moved).unwrap();
            std::fs::write(&dir, b"blocked").unwrap();
            engine.close_all().unwrap();
            assert_eq!(
                engine.list_recovery_files().await.unwrap_err().code,
                ErrorCode::SaveFailed
            );
            std::fs::remove_file(&dir).unwrap();
            let files = engine.list_recovery_files().await.unwrap();
            assert_eq!(files.len(), 1);
            common::check(&files[0].path, "", false);
            let recovered = engine.open(files[0].path.clone(), None).await.unwrap();
            assert_eq!(
                engine
                    .list_annotations(recovered.doc_id.clone(), 0)
                    .await
                    .unwrap()
                    .len(),
                1
            );
            engine
                .create_annotation(recovered.doc_id.clone(), 0, square())
                .await
                .unwrap();
            let prompt =
                serde_json::to_value(engine.request_window_close(None).await.unwrap()).unwrap();
            assert!(
                engine
                    .request_window_close(Some(prompt["requestId"].as_str().unwrap().into()))
                    .await
                    .unwrap()
                    .is_none()
            );
            assert_eq!(
                engine
                    .get_edit_state(recovered.doc_id)
                    .await
                    .unwrap_err()
                    .code,
                ErrorCode::DocNotFound
            );
            assert!(engine.request_window_close(None).await.unwrap().is_none());
        });
    }
}
