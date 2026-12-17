// SPDX-License-Identifier: GPL-3.0-or-later
use super::*;
use sha2::{Digest, Sha256};
use std::{
    io::{self, Write},
    path::Path,
};
use tempfile::NamedTempFile;

const PREFIX: &str = ".recto-save-";
const EXT: &str = ".tmp";

pub(super) fn temporary(target: &Path) -> Result<NamedTempFile> {
    let dir = target
        .parent()
        .filter(|s| !s.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    // Only remove old regular files in our exact random namespace.
    if let Ok(entries) = std::fs::read_dir(dir) {
        for item in entries.flatten() {
            let name = item.file_name();
            let Some(token) = name
                .to_str()
                .and_then(|n| n.strip_prefix(PREFIX))
                .and_then(|n| n.strip_suffix(EXT))
            else {
                continue;
            };
            if token.len() == 16
                && token.bytes().all(|c| c.is_ascii_alphanumeric())
                && item.file_type().is_ok_and(|t| t.is_file())
                && item.path() != target
                && item
                    .metadata()
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(|m| m.elapsed().ok())
                    .is_some_and(|age| age.as_secs() > 86400)
            {
                let _ = std::fs::remove_file(item.path());
            }
        }
    }
    let file = tempfile::Builder::new()
        .prefix(PREFIX)
        .rand_bytes(16)
        .suffix(EXT)
        .tempfile_in(dir)
        .map_err(io_error)?;
    #[cfg(windows)]
    windows::attributes(
        file.path(),
        windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_HIDDEN,
    )
    .map_err(io_error)?;
    Ok(file)
}

#[cfg(windows)]
mod windows {
    use super::*;
    use std::{
        os::windows::{ffi::OsStrExt, fs::MetadataExt},
        ptr::null,
    };
    use windows_sys::Win32::Storage::FileSystem::*;

    fn wide(path: &Path) -> io::Result<Vec<u16>> {
        let mut absolute = std::path::absolute(path)?;
        // Canonicalize just the parent for verbatim drive and UNC paths,
        // including Save As targets that do not yet exist.
        if let (Some(dir), Some(name)) = (absolute.parent(), absolute.file_name()) {
            absolute = dir.canonicalize()?.join(name);
        }
        Ok(absolute.as_os_str().encode_wide().chain([0]).collect())
    }
    pub(super) fn attributes(path: &Path, flags: u32) -> io::Result<()> {
        let path = wide(path)?;
        // SAFETY: NUL terminated, live UTF-16 buffer.
        if unsafe { SetFileAttributesW(path.as_ptr(), flags) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
    pub(super) fn replace(temp: &Path, target: &Path, overwrite: bool) -> io::Result<()> {
        let old = match target.metadata() {
            Ok(_) if !overwrite => return Err(io::ErrorKind::AlreadyExists.into()),
            Ok(m) => Some(m.file_attributes()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => None,
            Err(e) => return Err(e),
        };
        let attrs = old.unwrap_or_default()
            & (FILE_ATTRIBUTE_HIDDEN
                | FILE_ATTRIBUTE_ARCHIVE
                | FILE_ATTRIBUTE_SYSTEM
                | FILE_ATTRIBUTE_NOT_CONTENT_INDEXED);
        attributes(
            temp,
            if attrs == 0 {
                FILE_ATTRIBUTE_NORMAL
            } else {
                attrs
            },
        )?;
        let src = wide(temp)?;
        let dst = wide(target)?;
        retry(|| {
            // SAFETY: both paths stay live. Do not suppress stream/ACL merge
            // errors or overwrite a file created during a Save As race.
            let ok = unsafe {
                if old.is_some() {
                    ReplaceFileW(dst.as_ptr(), src.as_ptr(), null(), 0, null(), null())
                } else {
                    MoveFileExW(src.as_ptr(), dst.as_ptr(), MOVEFILE_WRITE_THROUGH)
                }
            };
            if ok == 0 {
                Err(io::Error::last_os_error())
            } else {
                Ok(())
            }
        })
    }
}

// Job outputs always use the no-overwrite branch, even if another
// process creates a file after preflight.
pub(super) fn publish_new(temp: tempfile::TempPath, path: &Path) -> io::Result<()> {
    #[cfg(windows)]
    {
        windows::replace(&temp, path, false)
    }
    #[cfg(not(windows))]
    {
        temp.persist_noclobber(path).map_err(|e| e.error)
    }
}

fn retry<T>(mut op: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    for ms in [15, 35, 75, 150] {
        match op() {
            Err(e) if matches!(e.raw_os_error(), Some(32 | 33 | 5)) => {
                std::thread::sleep(std::time::Duration::from_millis(ms))
            }
            result => return result,
        }
    }
    op()
}

pub(super) fn fingerprint(mut file: &File) -> Result<(u64, sha2::digest::Output<Sha256>)> {
    use std::io::Seek;
    file.rewind().map_err(failed)?;
    let mut digest = Sha256::new();
    let mut buffer = [0; 64 * 1024];
    loop {
        let count = file.read(&mut buffer).map_err(failed)?;
        if count == 0 {
            break;
        }
        digest.update(&buffer[..count]);
    }
    Ok((file.metadata().map_err(failed)?.len(), digest.finalize()))
}

fn relock(path: &str, expected: &[u8]) -> Result<File> {
    let file = retry(|| locked(path)).map_err(failed)?;
    if fingerprint(&file)? != (expected.len() as u64, Sha256::digest(expected)) {
        return Err(failed(
            "File changed during replacement. Use Save As to a different file.",
        ));
    }
    Ok(file)
}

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

pub(super) fn failed(e: impl std::fmt::Display) -> AppError {
    AppError::new(ErrorCode::SaveFailed, e.to_string())
}
pub(super) fn io_error(e: io::Error) -> AppError {
    if e.kind() == io::ErrorKind::PermissionDenied {
        AppError::new(
            ErrorCode::ReadOnlyFile,
            format!("Cannot write to this location: {e}"),
        )
    } else {
        failed(e)
    }
}

pub(super) fn references(obj: &Object, ids: &mut Vec<ObjectId>) {
    match obj {
        Object::Reference(id) => ids.push(*id),
        Object::Array(items) => items.iter().for_each(|o| references(o, ids)),
        Object::Dictionary(d) | Object::Stream(Stream { dict: d, .. }) => {
            d.iter().for_each(|(_, o)| references(o, ids))
        }
        _ => {}
    }
}

impl Editor {
    pub(super) fn collect_orphans(&mut self, inverse: &mut Change) {
        let base = self.file.get_prev_documents();
        // Only new objects reachable through replacements can be part of
        // this revision. Retain orphans in history for undo, never on disk.
        let max = base.max_id;
        let objects = &self.file.new_document.objects;
        let mut todo: Vec<_> = objects.keys().copied().filter(|id| id.0 <= max).collect();
        let mut live = BTreeSet::new();
        while let Some(id) = todo.pop() {
            if live.insert(id)
                && let Some(obj) = objects.get(&id)
            {
                references(obj, &mut todo);
            }
        }
        let skipped: Vec<_> = objects
            .keys()
            .filter(|k| !live.contains(k))
            .copied()
            .collect();
        for id in skipped {
            if let Some(obj) = self.file.new_document.objects.remove(&id) {
                // A later save rebases the editor onto a PDF that omits this
                // object. Store its body with the inverse that makes it live.
                inverse.objects.entry(id).or_insert(Some(obj));
            }
        }
    }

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
        let max = base.max_id;
        let reserved = self.file.new_document.max_id;
        // Classic trailers end at the highest serialized id. Stream
        // writers allocate another object, above even reserved history ids.
        if matches!(
            self.file
                .get_prev_documents()
                .reference_table
                .cross_reference_type,
            lopdf::xref::XrefType::CrossReferenceTable
        ) {
            self.file.new_document.max_id = max.max(
                self.file
                    .new_document
                    .objects
                    .keys()
                    .map(|k| k.0)
                    .max()
                    .unwrap_or_default(),
            );
        }
        let result = self.file.save_to(out).map_err(failed);
        self.file.new_document.max_id = reserved;
        result
    }
    pub(super) fn write_candidate(&self, out: &mut File) -> Result<()> {
        use std::io::Seek;
        let base = self.file.get_prev_documents_bytes();
        if let Some(mut lock) = self.lock.as_ref().filter(|_| self.repaired.is_none()) {
            lock.rewind().map_err(io_error)?;
            if io::copy(&mut lock, out).map_err(io_error)? != base.len() as u64 {
                return Err(failed("Source length changed"));
            }
        } else {
            out.write_all(base).map_err(io_error)?;
        }
        if self.published != self.saved {
            self.suffix.copy_to(out).map_err(io_error)?;
        }
        out.sync_all().map_err(io_error)
    }
}

impl Document {
    pub(super) fn verify_candidate(&self, path: &Path) -> Result<IncrementalDocument> {
        let editor = self
            .editor
            .as_ref()
            .ok_or_else(|| failed("Missing edit state"))?;
        let bytes = read_source(&mut File::open(path).map_err(io_error)?).map_err(failed)?;
        let base = editor.file.get_prev_documents_bytes();
        let suffix = if editor.published != editor.saved {
            editor.suffix.clone()
        } else {
            preview::Tail::default()
        };
        if !bytes.starts_with(base) || !suffix.matches(&bytes[base.len()..]).map_err(io_error)? {
            return Err(failed("Candidate does not match the verified revision"));
        }
        let password = self.password.as_deref();
        let (file, pages) =
            Editor::parse(bytes, password, editor.published_pages.len()).map_err(failed)?;
        if pages != editor.published_pages {
            return Err(failed("Save changed the page tree"));
        }
        let pdf = self
            .pdfium
            .load_pdf_from_reader(File::open(path).map_err(io_error)?, password)
            .map_err(failed)?;
        if !super::super::document::valid_xref(&pdf) || pdf.pages().len() as usize != pages.len() {
            return Err(failed("Failed to verify saved pages"));
        }
        Ok(file)
    }

    // Use the last published suffix, even during unwinding of a later edit.
    // Never serialize a half-swapped object graph or use a failed page handle.
    pub(in crate::engine) fn recover(&self, dir: &Path) -> Result<Option<std::path::PathBuf>> {
        let Some(editor) = self.editor.as_ref().filter(|_| self.dirty()) else {
            return Ok(None);
        };
        std::fs::create_dir_all(dir).map_err(io_error)?;
        let name = Path::new(&self.path)
            .file_stem()
            .unwrap_or_default()
            .to_string_lossy()
            .chars()
            .take(60)
            .collect::<String>();
        let mut tmp = tempfile::Builder::new()
            .prefix(&format!("Recto-recovery-{name}-"))
            .rand_bytes(16)
            .suffix(".tmp")
            .tempfile_in(dir)
            .map_err(io_error)?;
        editor.write_candidate(tmp.as_file_mut())?;
        self.verify_candidate(tmp.path())?;
        let destination = tmp.path().with_extension("pdf");
        tmp.persist_noclobber(&destination)
            .map_err(|e| failed(e.error))?;
        Ok(Some(destination))
    }

    pub(super) fn publish_verified(
        &mut self,
        temp: tempfile::TempPath,
        path: &str,
        expected: &[u8],
        overwrite: bool,
    ) -> Result<File> {
        let target = Path::new(path);
        if !overwrite {
            // A clean Save As only creates a new file. Keep the old lock until
            // publication succeeds, including on a collision after preflight.
            publish_new(temp, target).map_err(|err| {
                if err.kind() == io::ErrorKind::AlreadyExists
                    || matches!(err.raw_os_error(), Some(80 | 183))
                {
                    AppError::new(ErrorCode::PathExists, "Destination already exists")
                } else {
                    io_error(err)
                }
            })?;
            return relock(path, expected);
        }
        let editor = self.editor.as_ref().unwrap();
        if editor.lock.is_none() && target == Path::new(&self.path) {
            return Err(failed("Source lock lost. Use Save As to another file."));
        }
        // ReplaceFileW requires exclusive access to the replacement. Keep
        // the live preview backed by the old source with delete sharing.
        if editor.lock.is_some() {
            let editor = self.editor.as_ref().unwrap();
            self.pdf = editor.shared_reader(self)?;
        }
        let editor = self.editor.as_mut().unwrap();
        // A repaired prefix differs from the damaged original. Compare
        // against the original on failed replacement before permitting retry.
        let original = if editor.repaired.is_some() {
            editor.lock.as_ref().map(fingerprint).transpose()?
        } else {
            None
        };
        drop(editor.lock.take());
        #[cfg(windows)]
        let result = windows::replace(&temp, target, true);
        #[cfg(not(windows))]
        let result = std::fs::rename(&temp, target);
        if let Err(err) = result {
            editor.lock = if let Some(digest) = original {
                retry(|| locked(&self.path))
                    .ok()
                    .filter(|f| fingerprint(f).is_ok_and(|value| value == digest))
            } else {
                relock(&self.path, editor.file.get_prev_documents_bytes()).ok()
            };
            return Err(failed(format!("Could not replace the destination: {err}")));
        }
        // Keep the last good preview and dirty state if the destination was
        // changed or became inaccessible during the unlocked interval.
        relock(path, expected).map_err(|e| {
            failed(format!(
                "Replacement completed but verification failed: {e}. Use Save As."
            ))
        })
    }

    fn save(&mut self, path: String, incremental: bool) -> Result<SaveResult> {
        if !incremental {
            return Err(unsupported("Use the rewrite job for a clean copy."));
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
        let editor = self.editor.as_ref().unwrap();
        let mut temp = temporary(target)?;
        editor.write_candidate(temp.as_file_mut())?;
        let file = self.verify_candidate(temp.path())?;
        let file_size = file.get_prev_documents_bytes().len() as u64;
        let lock = self.publish_verified(
            temp.into_temp_path(),
            &path,
            file.get_prev_documents_bytes(),
            true,
        )?;
        let password = self.password.as_deref();
        let editor = self.editor.as_mut().unwrap();
        self.pdf = self
            .pdfium
            .load_pdf_from_reader(lock.try_clone().map_err(failed)?, password)
            .map_err(failed)?;
        editor.repaired = None;
        editor.lock = Some(lock);
        let reserved = editor.file.new_document.max_id;
        editor.file = file;
        editor.file.new_document.max_id = reserved.max(editor.file.new_document.max_id).max(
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
