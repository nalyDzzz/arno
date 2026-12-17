// SPDX-License-Identifier: GPL-3.0-or-later
mod document;

use crate::error::AppError;
pub use document::{DocumentInfo, Metadata, PageInfo};
use pdfium_render::prelude::Pdfium;
use std::{collections::HashMap, path::PathBuf, sync::mpsc, thread};
use tokio::sync::oneshot;

pub type DocId = String;
type Reply<T> = oneshot::Sender<Result<T, AppError>>;

enum Request {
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
                run(pdfium, receiver);
            })?;
        ready.recv().map_err(AppError::internal)??;
        Ok(Self { sender })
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

    pub async fn close(&self, doc_id: DocId) -> Result<(), AppError> {
        self.request(|reply| Request::Close { doc_id, reply }).await
    }
}

fn run(pdfium: &'static Pdfium, receiver: mpsc::Receiver<Request>) {
    let mut documents = HashMap::new();
    let mut next_id = 0u64;
    for request in receiver {
        match request {
            Request::Open {
                path,
                password,
                reply,
            } => {
                next_id += 1;
                let id = next_id.to_string();
                match document::open(pdfium, id.clone(), path, password.as_deref()) {
                    Ok((doc, info)) => {
                        if reply.send(Ok(info)).is_ok() {
                            documents.insert(id, doc);
                        }
                    }
                    Err(error) => {
                        let _ = reply.send(Err(error));
                    }
                }
            }
            Request::Close { doc_id, reply } => {
                let result = documents
                    .remove(&doc_id)
                    .map(drop)
                    .ok_or_else(AppError::missing_document);
                let _ = reply.send(result);
            }
        }
    }
}
