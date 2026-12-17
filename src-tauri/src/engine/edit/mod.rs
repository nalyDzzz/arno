// SPDX-License-Identifier: GPL-3.0-or-later
//! A staged set of replacements for indirect objects is one user action.
//! The inverse stores just the previous objects, including foreign keys and APs.
mod annotations;
mod appearance;
mod flatten;
mod forms;
mod layout;
mod listing;
pub use forms::{FieldKind, FormField, FormOption};
mod copy;
mod destinations;
mod jobs;
mod labels;
mod layers;
pub use jobs::{
    ImageFormat, ImageOrientation, ImageSize, JobProgress, JobResult, OrganizeJob, SplitMode,
};
pub(super) use jobs::{Jobs, Qpdf};
mod organize;
pub use organize::OrganizeEdit;
mod preview;
mod save;
#[cfg(windows)]
mod searchable;
mod stamps;
mod tags;
pub use annotations::{Annotation, AnnotationPatch, NewAnnotation, StampRole};
pub use save::{SaveOptions, SaveResult};

use super::{
    DocId, Engine,
    document::{Document, locked},
    geometry::{Display, Point, Quad, Rect},
};
use crate::error::{AppError, ErrorCode};
use lopdf::{Dictionary, IncrementalDocument, Object, ObjectId, Stream, dictionary, text_string};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::File,
    io::Read,
};

type Result<T> = std::result::Result<T, AppError>;
fn invalid(message: impl Into<String>) -> AppError {
    AppError::new(ErrorCode::InvalidEdit, message)
}
fn unsupported(message: impl Into<String>) -> AppError {
    AppError::new(ErrorCode::Unsupported, message)
}
fn repair() -> AppError {
    AppError::new(
        ErrorCode::NeedsRepair,
        "This PDF requires cross-reference repair before editing",
    )
}
fn require(allowed: bool) -> Result<()> {
    if !allowed {
        return Err(AppError::new(
            ErrorCode::Restricted,
            "This change is restricted by the PDF owner or certification policy",
        ));
    }
    Ok(())
}
fn object_id(id: ObjectId) -> String {
    format!("{}.{}", id.0, id.1)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageRevision {
    pub page_index: u32,
    pub revision: u64,
}
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditResult {
    pub removed_destinations: usize,
    pub stripped_java_script: usize,
    pub removed_content_recoverable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pages: Option<Vec<super::PageInfo>>,
    pub changed_pages: Vec<PageRevision>,
    pub dirty: bool,
    pub can_undo: bool,
    pub can_redo: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub undo_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub redo_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub annotation_id: Option<String>,
}

const HISTORY_STEPS: usize = 100;
const HISTORY_BYTES: usize = 32 * 1024 * 1024;

// Charge object storage and owned buffers, plus a conservative allowance
// for dictionary entries. Recalculate only the action being swapped.
fn object_bytes(o: &Object) -> usize {
    fn dictionary_bytes(d: &Dictionary) -> usize {
        d.iter().map(|(k, v)| 64 + k.len() + object_bytes(v)).sum()
    }
    size_of::<Object>()
        + match o {
            Object::Name(n) | Object::String(n, _) => n.len(),
            Object::Array(a) => a.iter().map(object_bytes).sum(),
            Object::Dictionary(d) => dictionary_bytes(d),
            Object::Stream(s) => s.content.len() + dictionary_bytes(&s.dict),
            _ => 0,
        }
}

struct Change {
    removed_destinations: usize,
    stripped_java_script: usize,
    removes_content: bool,
    order: Option<Vec<ObjectId>>,
    bytes: usize,
    label: String,
    pages: BTreeSet<u32>,
    objects: BTreeMap<ObjectId, Option<Object>>,
    max_id: u32,
    state: u64,
}

impl Change {
    fn set(&mut self, id: ObjectId, value: impl Into<Object>) {
        self.objects.insert(id, Some(value.into()));
    }
    fn add(&mut self, value: impl Into<Object>) -> ObjectId {
        self.max_id += 1;
        let id = (self.max_id, 0);
        self.set(id, value);
        id
    }
    fn dict(&self, editor: &Editor, id: ObjectId) -> Result<Dictionary> {
        self.objects
            .get(&id)
            .and_then(Option::as_ref)
            .or_else(|| editor.object(id))
            .and_then(|o| o.as_dict().ok())
            .cloned()
            .ok_or_else(|| invalid("Missing PDF dictionary"))
    }
    fn swap(&mut self, editor: &mut Editor) {
        let inc = &mut editor.file;
        for (&id, obj) in &mut self.objects {
            let old = match obj.take() {
                None => inc.new_document.objects.remove(&id),
                Some(value) => inc.new_document.objects.insert(id, value),
            };
            *obj = old.or_else(|| inc.get_prev_documents().objects.get(&id).cloned());
        }
        if let Some(order) = &mut self.order {
            std::mem::swap(&mut editor.pages, order);
        }
        editor.collect_orphans(self);
        self.bytes = self
            .objects
            .values()
            .map(|o| 64 + o.as_ref().map_or(0, object_bytes))
            .sum::<usize>()
            + self
                .order
                .as_ref()
                .map_or(0, |o| o.len() * size_of::<ObjectId>())
            + self.pages.len() * 32
            + self.label.len();
        std::mem::swap(&mut editor.state, &mut self.state);
    }
}

type ImageRanges = BTreeMap<ObjectId, std::ops::Range<usize>>;

// A repaired document keeps two locks until Save: one on the damaged
// original and one here on the prefix used by previews and output jobs.
// Field order releases the Windows lock before attempting deletion.
struct Repaired {
    _lock: File,
    path: tempfile::TempPath,
}

pub(super) struct Editor {
    deferred_images: ImageRanges,
    removed_content_recoverable: bool,
    file: IncrementalDocument,
    ids: BTreeMap<(ObjectId, ObjectId), String>,
    initial: BTreeMap<ObjectId, String>,
    repaired: Option<Repaired>,
    published_pages: Vec<ObjectId>,
    original_max: u32,
    pages: Vec<ObjectId>,
    lock: Option<File>,
    suffix: preview::Tail,
    published: u64,
    undo: Vec<Change>,
    redo: Vec<Change>,
    revisions: BTreeMap<u32, u64>,
    state: u64,
    saved: u64,
    next: u64,
}

fn read_source(file: &mut File) -> Result<Vec<u8>> {
    let len = u32::try_from(file.metadata()?.len())
        .map_err(|_| unsupported("PDF exceeds the incremental size limit"))? as usize;
    let mut bytes = Vec::new();
    bytes.try_reserve_exact(len).map_err(|_| {
        AppError::new(
            ErrorCode::TooLarge,
            "Insufficient memory for editing this PDF",
        )
    })?;
    file.take(len as u64).read_to_end(&mut bytes)?;
    if bytes.len() != len {
        return Err(invalid("PDF size changed"));
    }
    Ok(bytes)
}

// lopdf owns each decoded object as well as the input buffer. In a read-only
// job snapshot, release large image bodies when they exactly match a range of
// that immutable buffer. Encrypted or unusual streams simply stay owned.
fn defer_images(pdf: &mut lopdf::Document, bytes: &[u8], ranges: &mut ImageRanges) {
    for (&key @ (id, _), obj) in &mut pdf.objects {
        let Object::Stream(stream) = obj else {
            continue;
        };
        if stream.content.len() < 64 * 1024
            || stream.dict.get(b"Subtype").and_then(Object::as_name).ok() != Some(b"Image")
            || stream.dict.get(b"Length").and_then(Object::as_i64).ok()
                != Some(stream.content.len() as i64)
        {
            continue;
        }
        let Some(lopdf::xref::XrefEntry::Normal { offset, .. }) = pdf.reference_table.get(id)
        else {
            continue;
        };
        let start = *offset as usize;
        let Some(slice) = bytes.get(start..) else {
            continue;
        };
        // A short, bounded search for the start. Never rely on scanning PDF
        // syntax to choose data: require equality of the entire stream.
        let header = &slice[..slice.len().min(65536)];
        if let Some(pos) = header.windows(16).position(|s| s == &stream.content[..16])
            && slice[pos..].starts_with(&stream.content)
        {
            ranges.insert(key, start + pos..start + pos + stream.content.len());
            stream.content = Vec::new();
        }
    }
}

impl Editor {
    fn parse(
        bytes: Vec<u8>,
        password: Option<&str>,
        count: usize,
    ) -> Result<(IncrementalDocument, Vec<ObjectId>)> {
        Self::parse_objects(bytes, password, count, None)
    }
    fn parse_objects(
        bytes: Vec<u8>,
        password: Option<&str>,
        count: usize,
        images: Option<&mut ImageRanges>,
    ) -> Result<(IncrementalDocument, Vec<ObjectId>)> {
        let mut pdf = lopdf::Document::load_mem_with_options(
            &bytes,
            lopdf::LoadOptions {
                // Page images stay on disk. They are referenced by ID and never
                // changed, flattened or decoded by the object editor.
                filter: if images.is_some() {
                    None
                } else {
                    Some(|id, obj| {
                        if obj.as_stream().is_ok_and(|s| {
                            s.dict.get(b"Subtype").and_then(Object::as_name).ok()
                                == Some(b"Image".as_slice())
                        }) {
                            None
                        } else {
                            Some((id, obj.clone()))
                        }
                    })
                },
                ..lopdf::LoadOptions::with_password(password.unwrap_or_default())
            },
        )
        .map_err(|e| {
            if images.is_some() {
                AppError::new(
                    ErrorCode::SourceInvalid,
                    format!("Cannot parse PDF source: {e}"),
                )
            } else {
                unsupported(format!("Cannot edit this PDF: {e}"))
            }
        })?;
        if !bytes.starts_with(b"%PDF-") || pdf.xref_recovery.is_some() || pdf.xref_start == 0 {
            return Err(repair());
        }
        // Follow Kids in order. Some producers omit Type on leaf pages.
        // Reject duplicate objects, cycles and ambiguous/direct nodes.
        let mut stack = vec![
            pdf.catalog()
                .and_then(|c| c.get(b"Pages"))
                .and_then(Object::as_reference)
                .map_err(|_| invalid("Missing page tree"))?,
        ];
        let mut seen = BTreeSet::new();
        let mut pages = Vec::new();
        while let Some(key) = stack.pop() {
            if !seen.insert(key) || pages.len() > count {
                return Err(unsupported("Ambiguous page tree"));
            }
            let node = pdf
                .get_dictionary(key)
                .map_err(|_| invalid("Missing page dictionary"))?;
            if node.has(b"Kids") {
                let kids = node
                    .get_deref(b"Kids", &pdf)
                    .and_then(Object::as_array)
                    .map_err(|_| invalid("Invalid page tree"))?;
                for child in kids.iter().rev() {
                    stack.push(
                        child
                            .as_reference()
                            .map_err(|_| unsupported("Direct page object"))?,
                    );
                }
            } else if !node.has(b"Type") || node.has_type(b"Page") {
                pages.push(key);
            } else {
                return Err(invalid("Invalid page leaf"));
            }
        }
        if pages.len() != count || pdf.is_encrypted() || pdf.max_id > i32::MAX as u32 {
            return Err(unsupported("Cannot safely identify PDF objects"));
        }
        // Reserve even missing object numbers. Reusing one for a new stream
        // would turn an existing null reference into a live, unrelated object.
        let mut reserved = pdf.max_id;
        let mut refs = Vec::new();
        for obj in pdf.objects.values() {
            refs.clear();
            save::references(obj, &mut refs);
            if let Some(&(id, _)) = refs.iter().max() {
                reserved = reserved.max(id);
            }
        }
        if reserved >= i32::MAX as u32 {
            return Err(unsupported("PDF object numbers exhausted"));
        }
        if let Some(ranges) = images {
            defer_images(&mut pdf, &bytes, ranges);
        }
        let mut file = IncrementalDocument::create_from(bytes, pdf);
        file.new_document.max_id = file.new_document.max_id.max(reserved);
        Ok((file, pages))
    }

    fn new(doc: &Document) -> Result<Self> {
        let mut lock = locked(&doc.path)?;
        let bytes = read_source(&mut lock)?;
        let (file, pages) = Self::parse(
            bytes,
            doc.password.as_deref(),
            doc.pdf.pages().len() as usize,
        )?;
        let mut editor = Self::from_source(file, pages, Some(lock));
        editor.initialize(doc.pdfium, doc.password.as_deref())?;
        Ok(editor)
    }

    fn initialize(
        &mut self,
        pdfium: &'static pdfium_render::prelude::Pdfium,
        password: Option<&str>,
    ) -> Result<()> {
        self.verify_pages(pdfium, password)?;
        let editor = self;
        // Freeze the original ordinal before any insertions or removals.
        let mut ids = BTreeMap::new();
        let mut reserved = editor.file.new_document.max_id;
        for page in 0..editor.pages.len() as u32 {
            let mut seen = BTreeSet::new();
            for (i, obj) in editor.annots(page)?.iter().enumerate() {
                if let Ok(key) = obj.as_reference() {
                    let nm = editor
                        .dict(key)
                        .ok()
                        .and_then(|d| editor.get(d, b"NM"))
                        .map(string_value)
                        .unwrap_or_default();
                    let id = listing::slot(page, i, &nm);
                    // qpdf renumbers indirect objects but keeps Recto /NM.
                    // Never allocate that public ID a second time.
                    if let Some((number, _)) = id.split_once('.')
                        && let Ok(number) = number.parse::<u32>()
                    {
                        if number >= i32::MAX as u32 {
                            return Err(unsupported("Invalid annotation id"));
                        }
                        reserved = reserved.max(number);
                    }
                    if !seen.insert(id.clone())
                        || ids.insert((editor.pages[page as usize], key), id).is_some()
                    {
                        return Err(unsupported("Ambiguous annotation identity"));
                    }
                }
            }
        }
        editor.file.new_document.max_id = reserved;
        editor.ids = ids;
        Ok(())
    }

    fn from_source(file: IncrementalDocument, pages: Vec<ObjectId>, lock: Option<File>) -> Self {
        Self {
            removed_content_recoverable: false,
            deferred_images: Default::default(),
            original_max: file.get_prev_documents().max_id,
            file,
            ids: BTreeMap::new(),
            initial: pages
                .iter()
                .enumerate()
                .map(|(i, &k)| (k, format!("p{i}")))
                .collect(),
            repaired: None,
            published_pages: pages.clone(),
            pages,
            lock,
            suffix: Default::default(),
            published: 0,
            undo: vec![],
            redo: vec![],
            revisions: BTreeMap::new(),
            state: 0,
            saved: 0,
            next: 0,
        }
    }

    fn verify_pages(
        &mut self,
        pdfium: &'static pdfium_render::prelude::Pdfium,
        password: Option<&str>,
    ) -> Result<()> {
        // PDFium exposes no public page object number. In a throwaway
        // revision give each leaf a unique size, even for identical pages.
        // Reading those sizes by index proves both engines address the same
        // indirect objects. Never publish the probe or put it in history.
        let size = |i: usize| (100 + (i % 10000) as i64, 100 + (i / 10000) as i64);
        for (i, &key) in self.pages.iter().enumerate() {
            let (w, h) = size(i);
            let mut page = self.dict(key)?.clone();
            for name in ["MediaBox", "CropBox"] {
                page.set(name, vec![0.into(), 0.into(), w.into(), h.into()]);
            }
            page.set("Rotate", 0);
            self.file.new_document.set_object(key, page);
        }
        let (probe, _) = self.preview(pdfium, password)?;
        self.file.new_document.objects.clear();
        if probe.pages().len() as usize != self.pages.len()
            || (0..self.pages.len()).any(|i| {
                let (w, h) = size(i);
                !probe
                    .pages()
                    .page_size(i as i32)
                    .is_ok_and(|r| r.width().value == w as f32 && r.height().value == h as f32)
            })
        {
            return Err(unsupported("PDF readers disagree on page identity"));
        }
        Ok(())
    }

    fn public_id(&self, page: u32, id: ObjectId) -> String {
        self.ids
            .get(&(self.pages[page as usize], id))
            .cloned()
            .unwrap_or_else(|| object_id(id))
    }
    fn change(&self, label: impl Into<String>) -> Change {
        Change {
            removed_destinations: 0,
            stripped_java_script: 0,
            removes_content: false,
            bytes: 0,
            order: None,
            label: label.into(),
            pages: BTreeSet::new(),
            objects: BTreeMap::new(),
            max_id: self.file.new_document.max_id,
            state: self.next + 1,
        }
    }

    fn object(&self, id: ObjectId) -> Option<&Object> {
        self.file
            .new_document
            .objects
            .get(&id)
            .or_else(|| self.file.get_prev_documents().objects.get(&id))
    }
    fn resolve<'a>(&'a self, obj: &'a Object) -> Option<&'a Object> {
        let mut current = obj;
        for _ in 0..32 {
            match current {
                Object::Reference(id) => current = self.object(*id)?,
                _ => return Some(current),
            }
        }
        None
    }
    fn get<'a>(&'a self, d: &'a Dictionary, key: &[u8]) -> Option<&'a Object> {
        self.resolve(d.get(key).ok()?)
    }
    fn dict(&self, id: ObjectId) -> Result<&Dictionary> {
        self.object(id)
            .and_then(|o| o.as_dict().ok())
            .ok_or_else(|| invalid("Missing PDF dictionary"))
    }
    fn annots(&self, page: u32) -> Result<&[Object]> {
        let dict = self.dict(self.pages[page as usize])?;
        if !dict.has(b"Annots") {
            return Ok(&[]);
        }
        self.get(dict, b"Annots")
            .and_then(|o| o.as_array().ok())
            .map(Vec::as_slice)
            .ok_or_else(|| invalid("Invalid annotation array"))
    }

    fn status(&self, pages: impl IntoIterator<Item = u32>) -> EditResult {
        EditResult {
            changed_pages: pages
                .into_iter()
                .map(|page_index| PageRevision {
                    page_index,
                    revision: self.revisions[&page_index],
                })
                .collect(),
            removed_destinations: 0,
            stripped_java_script: 0,
            removed_content_recoverable: self.removed_content_recoverable,
            dirty: self.state != self.saved,
            can_undo: !self.undo.is_empty(),
            can_redo: !self.redo.is_empty(),
            undo_label: self.undo.last().map(|c| c.label.clone()),
            redo_label: self.redo.last().map(|c| c.label.clone()),
            annotation_id: None,
            pages: None,
        }
    }
}

impl Document {
    fn editor(&mut self) -> Result<&Editor> {
        if self.needs_repair {
            return Err(repair());
        }
        if self.editor.is_none() {
            self.editor = Some(Editor::new(self)?);
        }
        Ok(self.editor.as_ref().unwrap())
    }
    pub(super) fn dirty(&self) -> bool {
        self.dirty_revision().is_some()
    }
    #[cfg(windows)]
    pub(super) fn page_revision(&self, index: u32) -> u64 {
        self.editor
            .as_ref()
            .and_then(|e| e.revisions.get(&index))
            .copied()
            .unwrap_or_default()
    }
    fn check_revision(&self, expected: Option<u64>) -> Result<()> {
        if expected.is_some_and(|revision| self.print_revision() != revision) {
            return Err(AppError::new(
                ErrorCode::DocumentChanged,
                "The PDF changed during approval. Request a new proposal.",
            ));
        }
        Ok(())
    }
    pub(super) fn print_revision(&self) -> u64 {
        self.editor.as_ref().map_or(0, |e| e.published)
    }
    pub(super) fn dirty_revision(&self) -> Option<u64> {
        self.editor
            .as_ref()
            .filter(|e| e.saved != e.published)
            .map(|e| e.published)
    }
    fn geometry(&self, page: u32) -> Result<Display> {
        Ok(*self.display(page, &self.page(page)?)?)
    }

    fn commit(&mut self, change: Change) -> Result<EditResult> {
        self.apply(change, Step::Edit, None)
    }
    fn history(&mut self, step: Step) -> Result<EditResult> {
        let change = self
            .editor
            .as_mut()
            .and_then(|editor| match step {
                Step::Undo => editor.undo.pop(),
                Step::Redo => editor.redo.pop(),
                Step::Edit => None,
            })
            .ok_or_else(|| invalid("No history in this direction"))?;
        self.apply(change, step, None)
    }
    fn apply(
        &mut self,
        mut change: Change,
        step: Step,
        cancelled: Option<&std::sync::atomic::AtomicBool>,
    ) -> Result<EditResult> {
        let editor = self.editor.as_mut().unwrap();
        if change.pages.is_empty() && change.order.is_none() {
            return Ok(editor.status([]));
        }
        let last_id = editor.file.new_document.max_id;
        editor.file.new_document.max_id = last_id.max(change.max_id);
        change.swap(editor);
        let structural = change.order.is_some();
        // Publish the whole action or restore the previous objects and history.
        let preview = editor
            .preview(self.pdfium, self.password.as_deref())
            .and_then(|(pdf, bytes)| {
                if pdf.pages().len() as usize != editor.pages.len()
                    || change
                        .pages
                        .iter()
                        .any(|&p| pdf.pages().get(p as i32).is_err())
                {
                    return Err(invalid("Could not reopen edited pages"));
                }
                let pages = structural.then(|| {
                    super::document::page_infos(&pdf, |index| {
                        let key = editor.pages[index];
                        editor
                            .initial
                            .get(&key)
                            .cloned()
                            .unwrap_or_else(|| object_id(key))
                    })
                });
                if pages
                    .as_ref()
                    .is_some_and(|list| list.iter().any(|p| p.broken))
                {
                    return Err(invalid("Could not verify page sizes"));
                }
                if cancelled.is_some_and(|flag| flag.load(std::sync::atomic::Ordering::Acquire)) {
                    return Err(AppError::new(ErrorCode::Cancelled, "Job cancelled"));
                }
                Ok((pdf, bytes, pages))
            });
        let updated = match preview {
            Ok((pdf, bytes, pages)) => {
                editor.suffix = bytes;
                // Even after an incremental save the previous revisions can
                // be recovered. Keep this warning until the file is reopened.
                editor.removed_content_recoverable |= change.removes_content
                    || change
                        .order
                        .as_ref()
                        .is_some_and(|old| old.len() > editor.pages.len());
                editor.published = editor.state;
                self.pdf = pdf;
                if structural {
                    // Imported appearances can have multiple owners. Only later
                    // private AP streams qualify for in-place reuse.
                    editor.original_max = editor.original_max.max(change.max_id);
                    editor.published_pages.clone_from(&editor.pages);
                }
                pages
            }
            Err(error) => {
                change.swap(editor);
                editor.file.new_document.max_id = last_id;
                match step {
                    Step::Undo => editor.undo.push(change),
                    Step::Redo => editor.redo.push(change),
                    Step::Edit => {}
                }
                return Err(error);
            }
        };
        let pages = if structural {
            (0..editor.pages.len() as u32).collect()
        } else {
            change.pages.clone()
        };
        for &p in &pages {
            *editor.revisions.entry(p).or_default() += 1;
            #[cfg(windows)]
            self.ocr.invalidate(p);
        }

        let counts = if matches!(step, Step::Undo) {
            (0, 0)
        } else {
            (change.removed_destinations, change.stripped_java_script)
        };
        match step {
            Step::Edit => {
                editor.next += 1;
                editor.redo.clear();
                editor.undo.push(change);
            }
            Step::Undo => editor.redo.push(change),
            Step::Redo => editor.undo.push(change),
        }
        let mut total: usize = editor
            .undo
            .iter()
            .chain(&editor.redo)
            .map(|c| c.bytes)
            .sum();
        while editor.undo.len() + editor.redo.len() > 1
            && (total > HISTORY_BYTES || editor.undo.len() + editor.redo.len() > HISTORY_STEPS)
        {
            let oldest = if editor.undo.len() > editor.redo.len()
                || (editor.undo.len() == editor.redo.len() && matches!(step, Step::Undo))
            {
                editor.undo.remove(0)
            } else {
                editor.redo.remove(0)
            };
            total -= oldest.bytes;
        }
        let mut result = editor.status(pages);
        (result.removed_destinations, result.stripped_java_script) = counts;
        if let Some(pages) = updated {
            self.reset_geometry(&pages);
            result.pages = Some(pages);
        }
        Ok(result)
    }
}

enum Step {
    Edit,
    Undo,
    Redo,
}
impl Engine {
    pub async fn get_edit_state(&self, id: DocId) -> Result<EditResult> {
        self.document(id, |doc| {
            Ok(doc
                .editor
                .as_ref()
                .map(|e| {
                    e.status(
                        e.revisions
                            .keys()
                            .copied()
                            .filter(|&i| (i as usize) < e.pages.len()),
                    )
                })
                .unwrap_or_default())
        })
        .await
    }
    pub async fn undo(&self, id: DocId) -> Result<EditResult> {
        self.document(id, |doc| doc.history(Step::Undo)).await
    }
    pub async fn redo(&self, id: DocId) -> Result<EditResult> {
        self.document(id, |doc| doc.history(Step::Redo)).await
    }
}

fn string_value(obj: &Object) -> String {
    match obj {
        Object::Name(v) => String::from_utf8_lossy(v).into_owned(),
        _ => lopdf::decode_text_string(obj).unwrap_or_default(),
    }
}
fn numbers(obj: Option<&Object>) -> Vec<f32> {
    obj.and_then(|o| o.as_array().ok())
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_float().ok())
        .collect()
}
fn valid_rect(r: Rect) -> bool {
    r.x.abs() <= 1e6
        && r.y.abs() <= 1e6
        && (0.001..=1e6).contains(&r.width)
        && (0.001..=1e6).contains(&r.height)
}
fn display_rect(display: Display, obj: Option<&Object>) -> Rect {
    let [x, y, u, v] = numbers(obj).try_into().unwrap_or([0.; 4]);
    let a = display.point(x, y);
    let b = display.point(u, v);
    Rect {
        x: a.x.min(b.x),
        y: a.y.min(b.y),
        width: (a.x - b.x).abs(),
        height: (a.y - b.y).abs(),
    }
}
fn user_box(display: Display, r: Rect) -> [f32; 4] {
    let a = display.user(Point { x: r.x, y: r.y });
    let b = display.user(Point {
        x: r.x + r.width,
        y: r.y + r.height,
    });
    [
        a.x.min(b.x),
        a.y.min(b.y),
        (a.x - b.x).abs(),
        (a.y - b.y).abs(),
    ]
}
