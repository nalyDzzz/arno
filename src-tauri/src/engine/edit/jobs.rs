// SPDX-License-Identifier: GPL-3.0-or-later
//! Jobs own their file handles, snapshots and temporary paths. Only small
//! requests, page probes and publication need to enter the PDFium queue.
use super::*;
mod compress;
mod images;
mod qpdf;
mod rewrite;
use super::save::temporary;
use crate::engine::{Request, document, navigation};
pub use images::{Format as ImageFormat, Orientation as ImageOrientation, Size as ImageSize};
use pdfium_render::prelude::Pdfium;
pub(in crate::engine) use qpdf::Qpdf;
use rewrite::{Encryption, Rewrite, RewriteResult};
use std::{
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};
use tempfile::TempPath;

fn source_error(error: AppError) -> AppError {
    match error.code {
        ErrorCode::InvalidPdf
        | ErrorCode::InvalidEdit
        | ErrorCode::NeedsRepair
        | ErrorCode::Unsupported => AppError::new(ErrorCode::SourceInvalid, error.message),
        _ => error,
    }
}

fn collision(path: &Path) -> AppError {
    AppError::new(
        ErrorCode::PathExists,
        format!("Output name is already in use: {}", path.display()),
    )
}

fn preflight(paths: impl Iterator<Item = Result<PathBuf>>) -> Result<Vec<PathBuf>> {
    let mut seen = BTreeSet::new();
    paths
        .map(|path| {
            let path = path?;
            let key = std::path::absolute(&path)?;
            #[cfg(windows)]
            let key = key.to_string_lossy().to_lowercase();
            if !seen.insert(key) || path.try_exists()? {
                return Err(collision(&path));
            }
            Ok(path)
        })
        .collect()
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum OrganizeJob {
    Rewrite {
        doc_id: DocId,
        options: Rewrite,
    },
    ImagesToPdf {
        paths: Vec<String>,
        path: String,
        size: ImageSize,
        margin: f32,
        orientation: ImageOrientation,
    },
    ExportImages {
        doc_id: DocId,
        pages: Option<Vec<usize>>,
        directory: String,
        pattern: String,
        format: ImageFormat,
        dpi: u16,
    },
    InsertFile {
        doc_id: DocId,
        path: String,
        password: Option<String>,
        pages: Option<Vec<usize>>,
        target: usize,
        #[serde(default)]
        allow_invalidating_signatures: bool,
    },
    Extract {
        #[serde(default)]
        keep_encryption: bool,
        doc_id: DocId,
        pages: Vec<usize>,
        path: String,
    },
    Split {
        #[serde(default)]
        keep_encryption: bool,
        doc_id: DocId,
        split: SplitMode,
        directory: String,
        pattern: String,
    },
}
#[derive(Deserialize)]
#[serde(tag = "mode", rename_all = "camelCase")]
pub enum SplitMode {
    Ranges { ranges: Vec<Vec<usize>> },
    Every { count: usize },
    Bookmarks,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobProgress {
    pub completed: usize,
    pub total: usize,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rewrite: Option<RewriteResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repair_report: Option<rewrite::RepairReport>,
    pub paths: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub edit: Option<EditResult>,
}

#[derive(Clone, Default)]
pub(in crate::engine) struct Jobs(Arc<Mutex<BTreeMap<String, Arc<AtomicBool>>>>);
impl Jobs {
    pub(in crate::engine) fn cancel_all(&self) {
        for flag in self.0.lock().unwrap().values() {
            flag.store(true, Ordering::Release);
        }
    }
}
struct Registration(Jobs, String);
impl Drop for Registration {
    fn drop(&mut self) {
        self.0.0.lock().unwrap().remove(&self.1);
    }
}
#[derive(Clone)]
struct Progress {
    cancelled: Arc<AtomicBool>,
    send: Arc<dyn Fn(JobProgress) -> bool + Send + Sync>,
}
impl Progress {
    fn check(&self) -> Result<()> {
        if self.cancelled.load(Ordering::Acquire) {
            return Err(AppError::new(ErrorCode::Cancelled, "Job cancelled"));
        }
        Ok(())
    }
    fn report(&self, completed: usize, total: usize) -> Result<()> {
        self.check()?;
        if (completed == total || completed.is_multiple_of((total / 200).max(1)))
            && !(self.send)(JobProgress { completed, total })
        {
            self.cancelled.store(true, Ordering::Release);
        }
        self.check()
    }
}

async fn background<T: Send + 'static>(
    f: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(AppError::internal)?
}

const MAX_SOURCE: u64 = 384 * 1024 * 1024;

pub(super) fn budget(bytes: u64) -> Result<()> {
    if bytes > MAX_SOURCE {
        return Err(AppError::new(
            ErrorCode::TooLarge,
            "Organize supports up to 384 MiB of PDF input including unsaved changes and the merge destination. Use a smaller source or destination.",
        ));
    }
    Ok(())
}

struct Source {
    encrypted: bool,
    file: File,
    suffix: preview::Tail,
    password: Option<String>,
    count: usize,
    bookmarks: Vec<usize>,
}

impl Source {
    fn snapshot(doc: &Document, bookmarks: bool) -> Result<Self> {
        require(doc.permissions.copy)?;
        if doc.needs_repair {
            return Err(repair());
        }
        Self::current(doc, bookmarks)
    }

    fn current(doc: &Document, bookmarks: bool) -> Result<Self> {
        if doc.editor.as_ref().is_some_and(|e| e.lock.is_none()) {
            return Err(invalid(
                "Source lock lost. Save As before extracting pages.",
            ));
        }
        Ok(Self {
            encrypted: !matches!(
                doc.pdf.permissions().security_handler_revision(),
                Ok(pdfium_render::prelude::PdfSecurityHandlerRevision::Unprotected)
            ),
            file: match doc.editor.as_ref().and_then(|e| e.repaired.as_ref()) {
                Some(repair) => File::open(&repair.path)?,
                None => locked(&doc.path)?,
            },
            suffix: doc
                .editor
                .as_ref()
                .filter(|_| doc.dirty())
                .map(|e| e.suffix.clone())
                .unwrap_or_default(),
            password: doc.password.clone(),
            count: doc.pdf.pages().len() as usize,
            bookmarks: if bookmarks {
                navigation::outline(doc)
                    .into_iter()
                    .filter_map(|v| Some(v.dest?.page_index as usize))
                    .collect()
            } else {
                vec![]
            },
        })
    }

    async fn load(mut self, engine: &Engine, progress: &Progress) -> Result<Editor> {
        let (mut editor, password) = background(move || {
            use std::io::Seek;
            budget(
                self.file
                    .metadata()?
                    .len()
                    .saturating_add(self.suffix.len as u64),
            )?;
            // Page probes need a seekable prefix. Materialize dirty inputs
            // on disk instead of building a second full Vec for PDFium.
            if self.suffix.len != 0 {
                let mut snapshot = tempfile::tempfile()?;
                std::io::copy(&mut self.file, &mut snapshot)?;
                self.suffix.copy_to(&mut snapshot)?;
                snapshot.rewind()?;
                self.file = snapshot;
            }
            let bytes = read_source(&mut self.file)?;
            let mut ranges = ImageRanges::new();
            let (file, pages) = Editor::parse_objects(
                bytes,
                self.password.as_deref(),
                self.count,
                Some(&mut ranges),
            )?;
            if file.get_prev_documents().was_encrypted() != self.encrypted {
                return Err(save::failed("Readers disagree on source encryption"));
            }
            let mut editor = Editor::from_source(file, pages, Some(self.file));
            editor.deferred_images = ranges;
            Ok((editor, self.password))
        })
        .await?;
        progress.check()?;
        engine
            .pdfium_op(move |pdfium| {
                editor.verify_pages(pdfium, password.as_deref())?;
                Ok(editor)
            })
            .await
    }

    fn parts(&self, mode: SplitMode) -> Result<Vec<Vec<usize>>> {
        let count = self.count;
        match mode {
            SplitMode::Ranges { ranges } if !ranges.is_empty() => ranges
                .into_iter()
                .map(|v| organize::selection(count, Some(v)))
                .collect(),
            SplitMode::Every { count: n } if n > 0 => Ok((0..count)
                .step_by(n)
                .map(|i| (i..i.saturating_add(n).min(count)).collect())
                .collect()),
            SplitMode::Bookmarks if !self.bookmarks.is_empty() => {
                let mut starts = self.bookmarks.clone();
                starts.extend([0, count]);
                starts.sort_unstable();
                starts.dedup();
                Ok(starts
                    .windows(2)
                    .map(|pair| (pair[0]..pair[1]).collect())
                    .collect())
            }
            _ => Err(invalid("No valid split points")),
        }
    }
}

impl Engine {
    async fn pdfium_op<T: Send + 'static>(
        &self,
        f: impl FnOnce(&'static Pdfium) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        self.request(|reply| {
            Request::JobSlice(Box::new(move |worker| {
                let result = worker.guarded(None, |worker| f(worker.pdfium));
                let _ = reply.send(result);
            }))
        })
        .await
    }

    pub async fn save_flattened_copy(&self, id: DocId, path: String) -> Result<()> {
        let path = PathBuf::from(path);
        preflight(std::iter::once(Ok(path.clone())))?;
        // Pin exactly the published bytes (including unsaved edits). Neither
        // flatten operation is allowed to touch the source editor or history.
        let (input, password) = self
            .document(id, move |doc| {
                require(doc.permissions.modify)?;
                if doc.needs_repair {
                    return Err(repair());
                }
                let mut temp = tempfile::NamedTempFile::new()?;
                if let Some(editor) = &doc.editor {
                    editor.write_candidate(temp.as_file_mut())?;
                } else {
                    std::io::copy(&mut locked(&doc.path)?, temp.as_file_mut())?;
                }
                Ok((temp.into_temp_path(), doc.password.clone()))
            })
            .await?;
        let staged = self
            .pdfium_op(move |pdfium| {
                let (mut copy, _) = document::open(
                    pdfium,
                    String::new(),
                    input.to_string_lossy().into_owned(),
                    password.as_deref(),
                )?;
                let editor = copy.editor()?;
                if editor
                    .get(editor.dict(editor.catalog_id()?)?, b"Perms")
                    .and_then(|v| v.as_dict().ok())
                    .is_some_and(|p| p.has(b"DocMDP"))
                {
                    return Err(AppError::new(
                        ErrorCode::Restricted,
                        "Cannot flatten a certified document",
                    ));
                }
                if editor.form()?.is_some() {
                    copy.flatten_form(None)?;
                }
                copy.flatten_comments()?;
                let mut temp = temporary(&path)?;
                copy.editor()?.write_candidate(temp.as_file_mut())?;
                copy.verify_candidate(temp.path())?;
                Ok(Staged {
                    temp: temp.into_temp_path(),
                    path,
                })
            })
            .await?;
        background(move || {
            publish(
                vec![staged],
                &Progress {
                    cancelled: Arc::default(),
                    send: Arc::new(|_| true),
                },
            )
            .map(|_| ())
        })
        .await
    }

    pub fn cancel_organize_job(&self, id: &str) {
        if let Some(flag) = self.jobs.0.lock().unwrap().get(id) {
            flag.store(true, Ordering::Release);
        }
    }

    pub async fn run_organize_job(
        &self,
        id: String,
        job: OrganizeJob,
        send: impl Fn(JobProgress) -> bool + Send + Sync + 'static,
    ) -> Result<JobResult> {
        let progress = Progress {
            cancelled: Arc::default(),
            send: Arc::new(send),
        };
        {
            let mut jobs = self.jobs.0.lock().unwrap();
            if id.is_empty() || jobs.contains_key(&id) {
                return Err(invalid("Invalid job id"));
            }
            jobs.insert(id.clone(), progress.cancelled.clone());
        }
        let _guard = Registration(self.jobs.clone(), id);
        progress.report(0, 0)?;
        let mut staged = Vec::new();
        match job {
            OrganizeJob::Rewrite { doc_id, options } => {
                return self.rewrite(doc_id, options, progress).await;
            }
            OrganizeJob::ImagesToPdf {
                paths,
                path,
                size,
                margin,
                orientation,
            } => {
                preflight(std::iter::once(Ok(path.clone().into())))?;
                let count = paths.len();
                let notify = progress.clone();
                let pdf =
                    background(move || images::create(paths, size, margin, orientation, &notify))
                        .await?;
                staged.push(self.stage_pdf(pdf, path.into(), count, None).await?);
            }
            OrganizeJob::ExportImages {
                doc_id,
                pages,
                directory,
                pattern,
                format,
                dpi,
            } => {
                staged = self
                    .export(doc_id, pages, (directory, pattern), format, dpi, &progress)
                    .await?;
            }
            OrganizeJob::InsertFile {
                doc_id,
                path,
                password,
                pages,
                target,
                allow_invalidating_signatures: allow,
            } => {
                let source_size = std::fs::metadata(&path)?.len();
                budget(source_size)?;
                let (version, destination, current_size) = self
                    .document(doc_id.clone(), move |doc| {
                        let current_size = std::fs::metadata(&doc.path)?
                            .len()
                            .saturating_add(doc.editor.as_ref().map_or(0, |e| e.suffix.len as u64));
                        budget(current_size.saturating_add(source_size))?;
                        doc.allow_organize(allow, false)?;
                        let e = doc.editor()?;
                        if target > e.pages.len() {
                            return Err(invalid("Invalid insert index"));
                        }
                        Ok((e.version(), e.target()?, current_size))
                    })
                    .await?;
                let (source, info) = self
                    .pdfium_op(move |pdfium| {
                        let guard = locked(&path)?;
                        budget(current_size.saturating_add(guard.metadata()?.len()))?;
                        let (doc, info) =
                            document::open(pdfium, String::new(), path, password.as_deref())?;
                        require(doc.permissions.copy && doc.permissions.assemble)?;
                        Ok((Source::current(&doc, false)?, info))
                    })
                    .await
                    .map_err(source_error)?;
                let indexes = organize::selection(source.count, pages)?;
                progress.report(0, indexes.len())?;
                let (editor, repair_report) = source
                    .load_for_merge(self, info, current_size, &progress)
                    .await
                    .map_err(source_error)?;
                let notify = progress.clone();
                let bundle = background(move || {
                    editor.copy_pages(&indexes, destination, false, |n| {
                        notify.report(n, indexes.len())
                    })
                })
                .await
                .map_err(source_error)?;
                let edit = self
                    .queued_document(doc_id, Request::JobSlice, move |doc| {
                        progress.check()?;
                        let e = doc.editor()?;
                        if version != e.version() {
                            return Err(AppError::new(
                                ErrorCode::DocumentChanged,
                                "Document changed during import. Retry the operation.",
                            ));
                        }
                        let mut c = e.change("Insert pages");
                        e.insert(&mut c, bundle, target)?;
                        progress.check()?;
                        doc.apply(c, Step::Edit, Some(&progress.cancelled))
                    })
                    .await?;
                return Ok(JobResult {
                    edit: Some(edit),
                    repair_report,
                    ..Default::default()
                });
            }
            OrganizeJob::Extract {
                keep_encryption,
                doc_id,
                pages,
                path,
            } => {
                preflight(std::iter::once(Ok(path.clone().into())))?;
                let source = self
                    .document(doc_id, |doc| Source::snapshot(doc, false))
                    .await?;
                let indexes = organize::selection(source.count, Some(pages))?;
                let password = source.password.clone().unwrap_or_default();
                let editor = source.load(self, &progress).await.map_err(source_error)?;
                let enc = Encryption::for_subset(&editor, password, keep_encryption)?;
                let len = indexes.len();
                let progress = progress.clone();
                let pdf = background(move || {
                    subset(&editor, &indexes, |n| progress.report(n, indexes.len()))
                })
                .await?;
                staged.push(self.stage_pdf(pdf, path.into(), len, enc).await?);
            }
            OrganizeJob::Split {
                keep_encryption,
                doc_id,
                split,
                directory,
                pattern,
            } => {
                let bookmarks = matches!(split, SplitMode::Bookmarks);
                let source = self
                    .document(doc_id, move |doc| Source::snapshot(doc, bookmarks))
                    .await?;
                let parts = source.parts(split)?;
                let paths = preflight(
                    parts
                        .iter()
                        .enumerate()
                        .map(|(i, indexes)| filename(&directory, &pattern, i, indexes, "pdf")),
                )?;
                let total = parts.len();
                progress.report(0, total)?;
                let password = source.password.clone().unwrap_or_default();
                let editor = Arc::new(source.load(self, &progress).await?);
                let enc = Encryption::for_subset(&editor, password, keep_encryption)?;
                for (i, (indexes, path)) in parts.into_iter().zip(paths).enumerate() {
                    progress.check()?;
                    let len = indexes.len();
                    let src = editor.clone();
                    let cancel = progress.clone();
                    let pdf =
                        background(move || subset(&src, &indexes, |_| cancel.check())).await?;
                    staged.push(self.stage_pdf(pdf, path, len, enc.clone()).await?);
                    progress.report(i + 1, total)?;
                }
            }
        }
        background(move || publish(staged, &progress)).await
    }

    async fn stage_pdf(
        &self,
        mut pdf: lopdf::Document,
        path: PathBuf,
        count: usize,
        encryption: Option<Arc<Encryption>>,
    ) -> Result<Staged> {
        let (staged, password) = background(move || {
            let expected: Vec<_> = pdf.get_pages().into_values().collect();
            let password = encryption.as_ref().map(|e| e.password.clone());
            if let Some(enc) = &encryption {
                enc.apply(&mut pdf)?;
            }
            // The first file opened for writing receives ciphertext directly.
            let mut temp = temporary(&path)?;
            pdf.save_to(temp.as_file_mut())?;
            temp.as_file().sync_all()?;
            drop(pdf);
            let bytes = read_source(&mut temp.reopen()?)?;
            let (file, pages) =
                Editor::parse(bytes, password.as_deref(), count).map_err(|err| {
                    if encryption.is_some() {
                        rewrite::incompatible()
                    } else {
                        err
                    }
                })?;
            if let Some(enc) = encryption {
                enc.verify(file.get_prev_documents())?;
            }
            if pages != expected {
                return Err(AppError::new(
                    ErrorCode::SaveFailed,
                    "Output page tree changed during serialization",
                ));
            }
            Ok((
                Staged {
                    temp: temp.into_temp_path(),
                    path,
                },
                password,
            ))
        })
        .await?;
        self.pdfium_op(move |pdfium| {
            let pdf = pdfium
                .load_pdf_from_reader(File::open(&staged.temp)?, password.as_deref())
                .map_err(|e| AppError::new(ErrorCode::SaveFailed, e.to_string()))?;
            if !document::valid_xref(&pdf)
                || pdf.pages().len() as usize != count
                || (0..count).any(|i| pdf.pages().page_size(i as i32).is_err())
            {
                return Err(AppError::new(
                    ErrorCode::SaveFailed,
                    "Failed to verify new PDF",
                ));
            }
            Ok(staged)
        })
        .await
    }
}

impl Editor {
    fn version(&self) -> (u64, u64, u64, u32) {
        (
            self.published,
            self.next,
            self.saved,
            self.file.new_document.max_id,
        )
    }
}

fn subset(
    editor: &Editor,
    indexes: &[usize],
    progress: impl Fn(usize) -> Result<()>,
) -> Result<lopdf::Document> {
    let copy = editor.copy_pages(indexes, copy::Target::default(), false, progress)?;
    let mut pdf = lopdf::Document::with_version("1.7");
    pdf.objects = copy.objects;
    pdf.max_id = copy.max;
    let mut catalog = Dictionary::new();
    copy.layers.append(editor, &mut catalog);
    labels::apply(&mut catalog, &copy.pages, copy.labels);
    finish_pdf(pdf, copy.pages, copy.form, catalog)
}

fn finish_pdf(
    mut pdf: lopdf::Document,
    pages: Vec<ObjectId>,
    form: Option<Dictionary>,
    mut catalog: Dictionary,
) -> Result<lopdf::Document> {
    let tree = pdf.add_object(dictionary! {"Type"=>"Pages","Count"=>pages.len() as i64,
    "Kids"=>pages.iter().copied().map(Object::Reference).collect::<Vec<_>>()});
    for id in pages {
        pdf.get_dictionary_mut(id)
            .map_err(|_| invalid("Missing page"))?
            .set("Parent", tree);
    }
    catalog.set("Type", "Catalog");
    catalog.set("Pages", tree);
    if let Some(form) = form {
        catalog.set("AcroForm", pdf.add_object(form));
    }
    let root = pdf.add_object(catalog);
    pdf.trailer.set("Root", root);
    Ok(pdf)
}

fn filename(
    directory: &str,
    pattern: &str,
    n: usize,
    indexes: &[usize],
    ext: &str,
) -> Result<PathBuf> {
    let stem = pattern
        .replace("{n}", &(n + 1).to_string())
        .replace("{start}", &(indexes[0] + 1).to_string())
        .replace("{end}", &(indexes[indexes.len() - 1] + 1).to_string());
    if stem.trim().is_empty()
        || stem.contains(['/', '\\', ':', '*', '?', '"', '<', '>', '|'])
        || stem.chars().any(char::is_control)
    {
        return Err(invalid("Use a filename without path separators"));
    }
    Ok(Path::new(directory).join(format!("{stem}.{ext}")))
}

struct Staged {
    temp: TempPath,
    path: PathBuf,
}
fn publish(files: Vec<Staged>, progress: &Progress) -> Result<JobResult> {
    let mut paths = vec![];
    for file in files {
        let result = progress.check().and_then(|_| {
            save::publish_new(file.temp, &file.path).map_err(|error| {
                if error.kind() == std::io::ErrorKind::AlreadyExists
                    || matches!(error.raw_os_error(), Some(80 | 183))
                {
                    collision(&file.path)
                } else {
                    AppError::new(ErrorCode::SaveFailed, error.to_string())
                }
            })
        });
        if let Err(err) = result {
            for path in paths {
                let _ = std::fs::remove_file(path);
            }
            return Err(err);
        }
        paths.push(file.path.to_string_lossy().into_owned());
    }
    Ok(JobResult {
        paths,
        ..Default::default()
    })
}

#[cfg(test)]
#[test]
fn encrypted_staging_needs_no_plaintext_temp_file() {
    // Isolate TEMP in a child test process so even a short-lived system
    // temporary would fail, without changing other tests' environment.
    const DIR: &str = "RECTO_ENCRYPTED_STAGE_TEST";
    let Some(dir) = std::env::var_os(DIR) else {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("missing");
        assert!(
            std::process::Command::new(std::env::current_exe().unwrap())
                .arg("encrypted_staging_needs_no_plaintext_temp_file")
                .env(DIR, dir.path())
                .env("TEMP", &missing)
                .env("TMP", &missing)
                .env("TMPDIR", &missing)
                .status()
                .unwrap()
                .success()
        );
        return;
    };
    assert!(tempfile::NamedTempFile::new().is_err());
    let dir = PathBuf::from(dir);
    let engine = Engine::start_with_recovery(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("vendor"),
        dir.clone(),
    )
    .unwrap();
    let bytes = include_bytes!("../../../../fixtures/password.pdf").to_vec();
    let count =
        lopdf::Document::load_mem_with_options(&bytes, lopdf::LoadOptions::with_password("recto"))
            .unwrap()
            .get_pages()
            .len();
    let (file, pages) = Editor::parse(bytes, Some("recto"), count).unwrap();
    let editor = Editor::from_source(file, pages, None);
    let encryption = Encryption::for_subset(&editor, "recto".into(), true).unwrap();
    let mut pdf = subset(&editor, &[0], |_| Ok(())).unwrap();
    pdf.catalog_mut()
        .unwrap()
        .set("Marker", Object::string_literal("SECRET-CONTENT"));
    let staged =
        tauri::async_runtime::block_on(engine.stage_pdf(pdf, dir.join("part.pdf"), 1, encryption))
            .unwrap();
    let data = std::fs::read(&staged.temp).unwrap();
    assert!(!data.windows(14).any(|w| w == b"SECRET-CONTENT"));
    let check = lopdf::Document::load_with_password(&staged.temp, "recto").unwrap();
    assert_eq!(
        check
            .catalog()
            .unwrap()
            .get(b"Marker")
            .unwrap()
            .as_str()
            .unwrap(),
        b"SECRET-CONTENT"
    );
}
