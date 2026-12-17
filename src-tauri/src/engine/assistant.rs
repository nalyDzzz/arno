// SPDX-License-Identifier: GPL-3.0-or-later
use super::*;
use crate::error::ErrorCode;

pub(crate) struct Snapshot {
    pub title: String,
    pub pages: u32,
    pub extract: bool,
    pub revision: u64,
    pub closed: tokio::sync::watch::Receiver<()>,
}

impl Engine {
    pub(crate) async fn snapshot(&self, id: DocId) -> Result<Snapshot, AppError> {
        self.document(id, |doc| {
            Ok(Snapshot {
                title: doc.title.clone(),
                pages: doc.pdf.pages().len() as u32,
                extract: doc.permissions.extract,
                revision: doc.print_revision(),
                closed: doc.lifetime.subscribe(),
            })
        })
        .await
    }

    async fn slice<T: Send + 'static>(
        &self,
        id: DocId,
        op: impl FnOnce(&document::Document) -> Result<T, AppError> + Send + 'static,
    ) -> Result<T, AppError> {
        self.queued_document(id, Request::JobSlice, move |doc| {
            if !doc.permissions.extract {
                return Err(AppError::new(ErrorCode::Restricted, "Extraction forbidden"));
            }
            op(doc)
        })
        .await
    }

    pub(crate) async fn background_text(
        &self,
        id: DocId,
        page: u32,
    ) -> Result<(Option<String>, PageText), AppError> {
        self.slice(id, move |doc| {
            Ok((
                document::page_label(&doc.pdf, page as i32),
                text::extract(doc, page)?,
            ))
        })
        .await
    }
    pub(crate) async fn background_search(
        &self,
        id: DocId,
        page: u32,
        query: String,
        opts: SearchOptions,
    ) -> Result<Vec<SearchHit>, AppError> {
        self.slice(id, move |doc| {
            search::Search::single(doc, page, query, opts)
        })
        .await
    }
    pub(crate) async fn background_fields(
        &self,
        id: DocId,
        page: u32,
    ) -> Result<Vec<FormField>, AppError> {
        self.slice(id, move |doc| doc.list(page, true).map(|v| v.1))
            .await
    }
    pub(crate) async fn quote_quads(
        &self,
        id: DocId,
        page: u32,
        quote: String,
        occurrence: usize,
    ) -> Result<Vec<Quad>, AppError> {
        self.slice(id, move |doc| text::quote(doc, page, &quote, occurrence))
            .await
    }
    pub(crate) async fn page_preview(&self, id: DocId, page: u32) -> Result<Pixels, AppError> {
        self.slice(id.clone(), move |doc| {
            let size = doc
                .pdf
                .pages()
                .page_size(page as i32)
                .map_err(AppError::internal)?;
            let scale = 1568. / f64::from(size.width().value.max(size.height().value));
            render::render(
                doc,
                &RenderRequest {
                    doc_id: id,
                    page_index: page,
                    scale,
                    view: View::Thumbs,
                    generation: 0,
                    hide_annotations: false,
                    tile: None,
                },
            )
        })
        .await
    }
}
