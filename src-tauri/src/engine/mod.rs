// SPDX-License-Identifier: GPL-3.0-or-later
mod document;
mod geometry;
mod navigation;
pub use geometry::Rect;
pub use navigation::{Destination, OutlineItem, PageLink};
mod render;
mod scheduler;
mod text;
pub use render::{Pixels, RenderRequest, Tile, View};
pub use scheduler::Priority;
use scheduler::{Generations, Scheduler};
use std::sync::Arc;
pub use text::{PageText, TextRun};

use crate::error::AppError;
pub use document::{DocumentInfo, Metadata, PageInfo};
use pdfium_render::prelude::Pdfium;
use std::{collections::HashMap, path::PathBuf, sync::mpsc, thread};
use tokio::sync::oneshot;

pub type DocId = String;
type Reply<T> = oneshot::Sender<Result<T, AppError>>;

enum Request {
    PageText {
        doc_id: DocId,
        page_index: u32,
        reply: Reply<PageText>,
    },
    PageLinks {
        doc_id: DocId,
        page_index: u32,
        reply: Reply<Vec<PageLink>>,
    },
    Outline {
        doc_id: DocId,
        reply: Reply<Vec<OutlineItem>>,
    },
    Render {
        job: RenderRequest,
        priority: Priority,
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

    pub async fn render(&self, job: RenderRequest, priority: Priority) -> Result<Pixels, AppError> {
        self.generations.submit(&job)?;
        self.request(|reply| Request::Render {
            job,
            priority,
            reply,
        })
        .await
    }

    pub async fn outline(&self, doc_id: DocId) -> Result<Vec<OutlineItem>, AppError> {
        self.request(|reply| Request::Outline { doc_id, reply })
            .await
    }

    pub async fn page_links(
        &self,
        doc_id: DocId,
        page_index: u32,
    ) -> Result<Vec<PageLink>, AppError> {
        self.request(|reply| Request::PageLinks {
            doc_id,
            page_index,
            reply,
        })
        .await
    }

    pub async fn page_text(&self, doc_id: DocId, page_index: u32) -> Result<PageText, AppError> {
        self.request(|reply| Request::PageText {
            doc_id,
            page_index,
            reply,
        })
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
            Request::PageText {
                doc_id,
                page_index,
                reply,
            } => {
                if !reply.is_closed() {
                    let result = documents
                        .get(&doc_id)
                        .ok_or_else(AppError::missing_document)
                        .and_then(|doc| text::extract(doc, page_index));
                    let _ = reply.send(result);
                }
            }
            Request::PageLinks {
                doc_id,
                page_index,
                reply,
            } => {
                if !reply.is_closed() {
                    let result = documents
                        .get(&doc_id)
                        .ok_or_else(AppError::missing_document)
                        .and_then(|doc| navigation::links(doc, page_index));
                    let _ = reply.send(result);
                }
            }
            Request::Outline { doc_id, reply } => {
                if !reply.is_closed() {
                    let result = documents
                        .get(&doc_id)
                        .ok_or_else(AppError::missing_document)
                        .map(navigation::outline);
                    let _ = reply.send(result);
                }
            }
            Request::Render { job, reply, .. } => {
                if reply.is_closed() {
                    continue;
                }
                let result = generations.check(&job).and_then(|()| {
                    let doc = documents
                        .get(&job.doc_id)
                        .ok_or_else(AppError::missing_document)?;
                    let pixels = render::render(doc, &job)?;
                    generations.check(&job)?;
                    Ok(pixels)
                });
                let _ = reply.send(result);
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
