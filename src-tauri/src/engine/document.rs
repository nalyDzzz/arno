// SPDX-License-Identifier: GPL-3.0-or-later
use super::DocId;
use crate::error::{AppError, ErrorCode};
use pdfium_render::prelude::*;
use serde::Serialize;
use std::{fs::File, path::Path};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentInfo {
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
    pub width: f32,
    pub height: f32,
    pub rotation: u16,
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

pub(super) fn open(
    pdfium: &'static Pdfium,
    doc_id: DocId,
    path: String,
    password: Option<&str>,
) -> Result<(PdfDocument<'static>, DocumentInfo), AppError> {
    use PdfDocumentMetadataTagType as Tag;
    let file = File::open(&path)?;
    let file_size = file.metadata()?.len();
    if password.is_some_and(|value| value.contains('\0')) {
        return Err(AppError::new(
            ErrorCode::InvalidPassword,
            "Invalid password",
        ));
    }
    let doc = pdfium
        .load_pdf_from_reader(file, password)
        .map_err(|e| open_error(e, password.is_some()))?;
    let mut pages = Vec::new();
    for index in 0..doc.pages().len() {
        // PDFium's width and height already include the page's intrinsic rotation.
        let page = doc.pages().get(index).map_err(|e| open_error(e, false))?;
        pages.push(PageInfo {
            width: page.width().value,
            height: page.height().value,
            rotation: page.rotation().map_err(AppError::internal)?.as_degrees() as u16,
            label: page.label().map(str::to_owned),
        });
    }
    if pages.is_empty() {
        return Err(AppError::new(ErrorCode::InvalidPdf, "PDF has no pages"));
    }
    let tag = |kind| {
        doc.metadata()
            .get(kind)
            .map(|value| value.value().to_owned())
    };
    let info = DocumentInfo {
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
    Ok((doc, info))
}

pub(super) fn page<'a>(doc: &'a PdfDocument<'_>, page_index: u32) -> Result<PdfPage<'a>, AppError> {
    let out_of_range = || AppError::new(ErrorCode::PageOutOfRange, "Page does not exist");
    let index = i32::try_from(page_index).map_err(|_| out_of_range())?;
    if index >= doc.pages().len() {
        return Err(out_of_range());
    }
    let page = doc.pages().get(index).map_err(AppError::internal)?;
    Ok(page)
}
