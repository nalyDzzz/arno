// SPDX-License-Identifier: GPL-3.0-or-later
mod document;
mod geometry;
mod navigation;
mod render;
mod scheduler;
mod search;
mod text;

pub use document::{DocumentInfo, Metadata, PageInfo};
pub use geometry::Rect;
pub use navigation::{Destination, OutlineItem, PageLink};
pub use render::{Pixels, RenderRequest, Tile, View};
pub use scheduler::ViewGeneration;
pub use search::{SearchEvent, SearchHit, SearchId, SearchOptions};
pub use text::{PageText, TextRun};

use crate::error::AppError;
use pdfium_render::prelude::Pdfium;
use scheduler::{Generations, Scheduler};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, mpsc},
    thread,
};
use tokio::sync::oneshot;

pub type DocId = String;
type Reply<T> = oneshot::Sender<Result<T, AppError>>;

enum Request {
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
        self.sender.send(make(reply)).map_err(AppError::internal)?;
        receiver.await.map_err(AppError::internal)?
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

    pub async fn close(&self, doc_id: DocId) -> Result<(), AppError> {
        self.request(|reply| Request::Close { doc_id, reply }).await
    }
}

fn run(pdfium: &'static Pdfium, receiver: mpsc::Receiver<Request>, generations: &Generations) {
    let mut documents = HashMap::new();
    let mut next_id = 0u64;
    let mut scheduler = Scheduler::default();
    while let Some(request) = scheduler.next(&receiver) {
        match request {
            Request::StartSearch {
                doc_id,
                query,
                opts,
                send,
                reply,
            } => {
                if !documents.contains_key(&doc_id) {
                    let _ = reply.send(Err(AppError::missing_document()));
                    continue;
                }
                next_id += 1;
                let id = next_id.to_string();
                if reply.send(Ok(id.clone())).is_ok() {
                    scheduler.cancel_searches(|job| job.doc_id == doc_id);
                    scheduler.push(Request::SearchPage(search::Search::new(
                        id, doc_id, query, opts, send,
                    )));
                }
            }
            Request::CancelSearch { id, reply } => {
                scheduler.cancel_searches(|job| job.id == id);
                let _ = reply.send(Ok(()));
            }
            Request::SearchPage(mut job) => {
                if let Some(doc) = documents.get(&job.doc_id)
                    && job.slice(doc)
                {
                    scheduler.push(Request::SearchPage(job));
                }
            }
            Request::PageText {
                doc_id,
                page_index,
                stamp,
                reply,
            } => {
                read(&documents, generations, &doc_id, stamp, reply, |doc| {
                    text::extract(doc, page_index)
                });
            }
            Request::PageLinks {
                doc_id,
                page_index,
                stamp,
                reply,
            } => {
                read(&documents, generations, &doc_id, stamp, reply, |doc| {
                    navigation::links(doc, page_index)
                });
            }
            Request::Outline { doc_id, reply } => {
                read(&documents, generations, &doc_id, None, reply, |doc| {
                    Ok(navigation::outline(doc))
                });
            }
            Request::Render { job, reply } => {
                read(
                    &documents,
                    generations,
                    &job.doc_id,
                    Some((&job).into()),
                    reply,
                    |doc| render::render(doc, &job),
                );
            }
            Request::Open {
                path,
                password,
                reply,
            } => {
                next_id += 1;
                let id = next_id.to_string();
                match document::open(pdfium, id.clone(), path, password.as_deref()) {
                    Ok((doc, info)) => {
                        generations.register(id.clone());
                        if reply.send(Ok(info)).is_ok() {
                            documents.insert(id, doc);
                        } else {
                            generations.remove(&id);
                        }
                    }
                    Err(error) => {
                        let _ = reply.send(Err(error));
                    }
                }
            }
            Request::Close { doc_id, reply } => {
                scheduler.cancel_searches(|job| job.doc_id == doc_id);
                generations.remove(&doc_id);
                let result = documents
                    .remove(&doc_id)
                    .map(drop)
                    .ok_or_else(AppError::missing_document);
                let _ = reply.send(result);
            }
        }
    }
}

fn read<T>(
    documents: &HashMap<DocId, document::Document>,
    generations: &Generations,
    id: &str,
    stamp: Option<ViewGeneration>,
    reply: Reply<T>,
    operation: impl FnOnce(&document::Document) -> Result<T, AppError>,
) {
    if reply.is_closed() {
        return;
    }
    let check = || stamp.map_or(Ok(()), |stamp| generations.check(id, stamp));
    let result = check().and_then(|()| {
        let doc = documents.get(id).ok_or_else(AppError::missing_document)?;
        let result = operation(doc);
        check()?;
        result
    });
    let _ = reply.send(result);
}
