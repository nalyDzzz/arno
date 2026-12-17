// SPDX-License-Identifier: GPL-3.0-or-later
use super::*;
use std::{
    io::{self, Write},
    path::Path,
};
use tempfile::NamedTempFile;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(default)]
pub struct SaveOptions {
    pub incremental: bool,
}

impl Default for SaveOptions {
    fn default() -> Self {
        Self { incremental: true }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveResult {
    #[serde(flatten)]
    pub edit: EditResult,
    pub path: String,
    pub file_size: u64,
    pub file_name: String,
}

fn failed(e: impl std::fmt::Display) -> AppError {
    AppError::new(ErrorCode::SaveFailed, e.to_string())
}
fn io_error(e: io::Error) -> AppError {
    if e.kind() == io::ErrorKind::PermissionDenied {
        AppError::new(
            ErrorCode::ReadOnlyFile,
            format!("Cannot write to this location: {e}"),
        )
    } else {
        failed(e)
    }
}

impl Editor {
    pub(super) fn write_incremental(&mut self, out: &mut impl Write) -> Result<()> {
        let base = self.file.get_prev_documents();
        if self.file.new_document.objects.is_empty() {
            return out
                .write_all(self.file.get_prev_documents_bytes())
                .map_err(failed);
        }
        if base.xref_recovery.is_some() || base.xref_start == 0 {
            return Err(unsupported(
                "Cannot append to a repaired cross-reference table",
            ));
        }
        self.file.save_to(out).map_err(failed)
    }
    fn write_candidate(&self, out: &mut File) -> Result<()> {
        use std::io::Seek;
        let base = self.file.get_prev_documents_bytes();
        if let Some(mut lock) = self.lock.as_ref() {
            lock.rewind().map_err(io_error)?;
            if io::copy(&mut lock, out).map_err(io_error)? != base.len() as u64 {
                return Err(failed("Source length changed"));
            }
        } else {
            out.write_all(base).map_err(io_error)?;
        }
        if self.state != self.saved {
            out.write_all(&self.suffix).map_err(io_error)?;
        }
        out.sync_all().map_err(io_error)
    }
}

impl Document {
    fn save(&mut self, path: String, incremental: bool) -> Result<SaveResult> {
        if !incremental {
            return Err(unsupported(
                "Full rewrite is disabled to protect signatures and encryption. Use incremental Save As.",
            ));
        }
        let target = Path::new(&path);
        let file_name = target
            .file_name()
            .ok_or_else(|| failed("Missing target filename"))?
            .to_string_lossy()
            .into_owned();
        if !self.dirty() && path == self.path {
            return Ok(SaveResult {
                edit: self
                    .editor
                    .as_ref()
                    .map(|e| e.status([]))
                    .unwrap_or_default(),
                file_size: target.metadata().map_err(io_error)?.len(),
                path,
                file_name,
            });
        }
        match target.metadata() {
            Ok(m) if !m.is_file() => return Err(failed("Target is not a file")),
            Ok(m) if m.permissions().readonly() => {
                return Err(AppError::new(
                    ErrorCode::ReadOnlyFile,
                    "The destination is read-only",
                ));
            }
            Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(io_error(e)),
            _ => {}
        }
        self.editor()?;
        let editor = self.editor.as_mut().unwrap();
        let mut temp =
            NamedTempFile::new_in(target.parent().unwrap_or(Path::new("."))).map_err(io_error)?;
        editor.write_candidate(temp.as_file_mut())?;
        let bytes = std::fs::read(temp.path()).map_err(io_error)?;
        let file_size = bytes.len() as u64;
        let password = self.password.as_deref();
        let (file, pages) = Editor::parse(bytes, password, editor.pages.len()).map_err(failed)?;
        if pages != editor.pages {
            return Err(failed("Save changed the page tree"));
        }
        let pdf = self
            .pdfium
            .load_pdf_from_reader(File::open(temp.path()).map_err(io_error)?, password)
            .map_err(failed)?;
        if !super::super::document::valid_xref(&pdf) || pdf.pages().len() as usize != pages.len() {
            return Err(failed("Failed to verify saved pages"));
        }
        if editor.lock.is_none() && target == Path::new(&self.path) {
            return Err(failed("Source lock lost. Use Save As to another file."));
        }
        // The verified reader shares delete access, so it survives atomic
        // replacement or temp cleanup on failure. Release both original handles.
        self.pdf = pdf;
        drop(editor.lock.take());
        match temp.persist(target) {
            Ok(handle) => drop(handle),
            Err(err) => {
                editor.lock = locked(&self.path).ok();
                return Err(failed(format!(
                    "Could not replace the destination: {}",
                    err.error
                )));
            }
        }
        // The rename committed. Never report a retryable save failure after this point.
        // If another process wins the reopen race, retain the verified reader.
        editor.lock = locked(&path).ok();
        if let Ok(handle) = locked(&path)
            && let Ok(pdf) = self.pdfium.load_pdf_from_reader(handle, password)
        {
            self.pdf = pdf;
        }
        editor.file = file;
        editor.file.new_document.max_id = editor.file.new_document.max_id.max(
            editor
                .undo
                .iter()
                .chain(&editor.redo)
                .map(|c| c.max_id)
                .max()
                .unwrap_or_default(),
        );
        editor.saved = editor.state;
        editor.suffix = Default::default();
        self.path = path.clone();
        Ok(SaveResult {
            edit: editor.status([]),
            path,
            file_size,
            file_name,
        })
    }
}
impl Engine {
    pub async fn save_document(&self, id: DocId) -> Result<SaveResult> {
        self.document(id, |doc| doc.save(doc.path.clone(), true))
            .await
    }
    pub async fn save_document_as(
        &self,
        id: DocId,
        path: String,
        options: SaveOptions,
    ) -> Result<SaveResult> {
        self.document(id, move |doc| doc.save(path, options.incremental))
            .await
    }
}
