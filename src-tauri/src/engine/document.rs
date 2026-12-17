// SPDX-License-Identifier: GPL-3.0-or-later
use super::{DocId, geometry::Display};
use crate::error::{AppError, ErrorCode};
use pdfium_render::prelude::*;
use serde::Serialize;
use std::{cell::OnceCell, fs::File, path::Path};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentInfo {
    pub signed: bool,
    pub removed_content_recoverable: bool,
    pub needs_repair: bool,
    pub permissions: Permissions,
    pub dirty: bool,
    pub doc_id: DocId,
    pub path: String,
    pub file_name: String,
    pub file_size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pdf_version: Option<String>,
    pub page_count: usize,
    pub pages: Vec<PageInfo>,
    pub metadata: Metadata,
    pub is_encrypted: bool,
    pub has_form: bool,
    pub has_outline: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageInfo {
    pub id: String,
    pub width: f32,
    pub height: f32,
    pub broken: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Metadata {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub keywords: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub creator: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub producer: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub creation_date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mod_date: Option<String>,
}

fn version(version: PdfDocumentVersion) -> Option<String> {
    use PdfDocumentVersion::*;
    let number = match version {
        Unset => return None,
        Pdf1_0 => 10,
        Pdf1_1 => 11,
        Pdf1_2 => 12,
        Pdf1_3 => 13,
        Pdf1_4 => 14,
        Pdf1_5 => 15,
        Pdf1_6 => 16,
        Pdf1_7 => 17,
        Pdf2_0 => 20,
        Other(value) => value,
    };
    Some(format!("{}.{}", number / 10, number % 10))
}

fn open_error(error: PdfiumError, supplied: bool) -> AppError {
    use PdfiumError::PdfiumLibraryInternalError as Library;
    use PdfiumInternalError::*;
    match error {
        Library(PasswordError) if supplied => {
            AppError::new(ErrorCode::InvalidPassword, "Incorrect password")
        }
        Library(PasswordError) => AppError::new(ErrorCode::PasswordRequired, "Password required"),
        Library(SecurityError) => {
            AppError::new(ErrorCode::Unsupported, "Unsupported PDF security settings")
        }
        PdfiumError::IoError(error) => error.into(),
        Library(FileError) => AppError::new(ErrorCode::Io, "Could not read PDF"),
        _ => AppError::new(ErrorCode::InvalidPdf, "Cannot open this PDF"),
    }
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Permissions {
    pub assemble: bool,
    pub copy: bool,
    pub extract: bool,
    pub annotate: bool,
    pub fill_forms: bool,
    pub modify: bool,
}

pub(super) fn valid_xref(pdf: &PdfDocument<'_>) -> bool {
    let api = pdf.bindings();
    // SAFETY: the document is live on the engine thread.
    unsafe { api.FPDF_DocumentHasValidCrossReferenceTable(api.get_handle_from_document(pdf)) != 0 }
}

fn needs_repair(file: &File, password: Option<&str>) -> bool {
    #[cfg(windows)]
    // SAFETY: locked() denies writes and deletion until this read-only map is dropped.
    let Ok(bytes) = (unsafe { memmap2::Mmap::map(file) }) else {
        return true;
    };
    #[cfg(not(windows))]
    let bytes = {
        use std::io::{Read, Seek};
        let mut reader = file;
        let mut bytes = Vec::new();
        if reader.read_to_end(&mut bytes).is_err() || reader.rewind().is_err() {
            return true;
        }
        bytes
    };
    // lopdf counts offsets from %PDF-, but its incremental writer counts
    // from byte zero. Never mix both conventions in the same revision chain.
    !bytes.starts_with(b"%PDF-")
        || lopdf::Document::load_metadata_mem_with_password(&bytes, password.unwrap_or_default())
            .is_ok_and(|meta| meta.xref_recovery.is_some())
}

pub(super) struct Document {
    pub certified: bool,
    pub lifetime: tokio::sync::watch::Sender<()>,
    pub title: String,
    pub signed: bool,
    pub page_epoch: u64,
    #[cfg(windows)]
    pub ocr: super::ocr::Cache,
    #[cfg(windows)]
    pub active_ocr: Option<super::ocr::Active>,
    pub qpdf_warning: bool,
    #[cfg(windows)]
    pub active_searchable: Option<super::ocr::Active>,
    pub needs_repair: bool,
    pub permissions: Permissions,
    pub pdfium: &'static Pdfium,
    pub path: String,
    pub password: Option<String>,
    pub editor: Option<super::edit::Editor>,
    pub pdf: PdfDocument<'static>,
    pages: Vec<PageState>,
}

struct PageState {
    broken: bool,
    geometry: OnceCell<Option<Display>>,
}

impl Document {
    pub fn reset_geometry(&mut self, pages: &[PageInfo]) {
        self.page_epoch += 1;
        #[cfg(windows)]
        {
            // Queued OCR jobs use page indices from the previous tree.
            self.active_ocr = None;
            self.ocr.clear_viewer();
        }
        self.pages = pages
            .iter()
            .map(|p| PageState {
                broken: p.broken,
                geometry: OnceCell::new(),
            })
            .collect();
    }
    pub fn page(&self, index: u32) -> Result<PdfPage<'_>, AppError> {
        let state = self
            .pages
            .get(index as usize)
            .ok_or_else(|| AppError::new(ErrorCode::PageOutOfRange, "Page does not exist"))?;
        let broken = || {
            AppError::new(
                ErrorCode::BrokenPage,
                format!("Cannot load page {}", index + 1),
            )
        };
        if state.broken {
            return Err(broken());
        }
        self.pdf.pages().get(index as i32).map_err(|_| broken())
    }

    pub fn display(&self, index: u32, page: &PdfPage<'_>) -> Result<&Display, AppError> {
        let cache = &self.pages[index as usize].geometry;
        if cache.get().is_none() {
            let _ = cache.set(Some(Display::new(page)?));
        }
        cache
            .get()
            .and_then(Option::as_ref)
            .ok_or_else(|| AppError::new(ErrorCode::BrokenPage, "Missing page geometry"))
    }

    // Load each coordinate target at most once for its crop box and rotation.
    pub fn target_display(&self, index: u32) -> Option<&Display> {
        self.pages
            .get(index as usize)?
            .geometry
            .get_or_init(|| Display::new(&self.page(index).ok()?).ok())
            .as_ref()
    }
}

// The wrapper exposes labels only on loaded pages. Read the document's
// page label number tree through the underlying binding instead.
pub(super) fn page_label(doc: &PdfDocument<'_>, index: i32) -> Option<String> {
    let bindings = doc.bindings();
    let handle = bindings.get_handle_from_document(doc);
    // SAFETY: the document remains live for both calls. Query the byte count
    // first, then provide that many bytes of aligned storage, including NUL.
    let bytes = unsafe { bindings.FPDF_GetPageLabel(handle, index, std::ptr::null_mut(), 0) };
    if bytes < 2 || !bytes.is_multiple_of(2) {
        return None;
    }
    let mut label = vec![0u16; bytes as usize / 2];
    let actual =
        unsafe { bindings.FPDF_GetPageLabel(handle, index, label.as_mut_ptr().cast(), bytes) };
    (actual == bytes).then(|| String::from_utf16_lossy(&label[..label.len() - 1]))
}

pub(super) fn locked(path: &str) -> std::io::Result<File> {
    let mut options = File::options();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(1);
    }
    options.open(path)
}

pub(super) fn page_infos(
    doc: &PdfDocument<'_>,
    identity: impl Fn(usize) -> String,
) -> Vec<PageInfo> {
    let mut pages = Vec::new();
    for index in 0..doc.pages().len() {
        // PDFium's width and height already include the page's intrinsic rotation.
        let size = doc
            .pages()
            .page_size(index)
            .ok()
            .map(|r| (r.width().value, r.height().value))
            .filter(|(w, h)| w.is_finite() && h.is_finite() && *w > 0. && *h > 0.);
        let (width, height) = size.unwrap_or((612., 792.));
        pages.push(PageInfo {
            id: identity(index as usize),
            width,
            height,
            broken: size.is_none(),
            label: page_label(doc, index),
        });
    }
    pages
}

pub(super) fn open(
    pdfium: &'static Pdfium,
    doc_id: DocId,
    path: String,
    password: Option<&str>,
) -> Result<(Document, DocumentInfo), AppError> {
    use PdfDocumentMetadataTagType as Tag;
    let file = locked(&path)?;
    let file_size = file.metadata()?.len();
    if password.is_some_and(|value| value.contains('\0')) {
        return Err(AppError::new(
            ErrorCode::InvalidPassword,
            "Invalid password",
        ));
    }
    let doc = pdfium
        .load_pdf_from_reader(file.try_clone()?, password)
        .map_err(|e| open_error(e, password.is_some()))?;
    let pages = page_infos(&doc, |i| format!("p{i}"));
    if pages.is_empty() {
        return Err(AppError::new(ErrorCode::InvalidPdf, "PDF has no pages"));
    }
    let tag = |kind| {
        doc.metadata()
            .get(kind)
            .map(|value| value.value().to_owned())
    };
    let api = doc.bindings();
    let handle = api.get_handle_from_document(&doc);
    // SAFETY: querying effective permissions with the current (possibly owner) password.
    let bits = unsafe { api.FPDF_GetDocPermissions(handle) };
    // Certification permissions restrict later revisions even when the
    // original signed byte ranges would remain intact. A normal approval
    // signature without DocMDP reports zero.
    let mut policy = 4;
    let mut signed = false;
    // SAFETY: the signature handles are borrowed from this live document.
    unsafe {
        for i in 0..api.FPDF_GetSignatureCount(handle) {
            let sig = api.FPDF_GetSignatureObject(handle, i);
            if !sig.is_null() && api.FPDFSignatureObj_GetByteRange(sig, std::ptr::null_mut(), 0) > 0
            {
                signed = true;
                let level = api.FPDFSignatureObj_GetDocMDPPermission(sig);
                if (1..=3).contains(&level) {
                    policy = policy.min(level);
                }
            }
        }
    }
    let info = DocumentInfo {
        signed,
        removed_content_recoverable: false,
        needs_repair: !valid_xref(&doc) || needs_repair(&file, password),
        permissions: Permissions {
            copy: bits & 16 != 0,
            extract: bits & 16 != 0,
            // Security handler revision 2 predates the assembly bit.
            // Read effective permissions for revisions 5/6 too.
            assemble: policy == 4
                && match doc.permissions().security_handler_revision() {
                    Ok(PdfSecurityHandlerRevision::Revision2) => bits & 8 != 0,
                    _ => bits & 1024 != 0,
                },
            annotate: policy >= 3 && bits & 32 != 0,
            fill_forms: policy >= 2 && bits & (32 | 256) != 0,
            modify: policy == 4 && bits & 8 != 0,
        },
        dirty: false,
        doc_id,
        file_name: Path::new(&path)
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned(),
        path,
        file_size,
        pdf_version: version(doc.version()),
        page_count: pages.len(),
        pages,
        metadata: Metadata {
            title: tag(Tag::Title),
            author: tag(Tag::Author),
            subject: tag(Tag::Subject),
            keywords: tag(Tag::Keywords),
            creator: tag(Tag::Creator),
            producer: tag(Tag::Producer),
            creation_date: tag(Tag::CreationDate),
            mod_date: tag(Tag::ModificationDate),
        },
        // The wrapper only names revisions 2-4. Newer encrypted files return an unknown revision.
        is_encrypted: !matches!(
            doc.permissions().security_handler_revision(),
            Ok(PdfSecurityHandlerRevision::Unprotected)
        ),
        has_form: doc.form().is_some(),
        has_outline: doc.bookmarks().root().is_some(),
    };
    let pages = info
        .pages
        .iter()
        .map(|page| PageState {
            broken: page.broken,
            geometry: OnceCell::new(),
        })
        .collect();
    Ok((
        Document {
            certified: policy < 4,
            lifetime: tokio::sync::watch::channel(()).0,
            title: info
                .metadata
                .title
                .clone()
                .unwrap_or_else(|| info.file_name.clone()),
            signed,
            page_epoch: 0,
            #[cfg(windows)]
            ocr: Default::default(),
            #[cfg(windows)]
            active_ocr: None,
            #[cfg(windows)]
            active_searchable: None,
            pdfium,
            needs_repair: info.needs_repair,
            qpdf_warning: false,
            permissions: info.permissions,
            path: info.path.clone(),
            password: password.map(str::to_owned),
            editor: None,
            pdf: doc,
            pages,
        },
        info,
    ))
}
