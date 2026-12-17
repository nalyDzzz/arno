// SPDX-License-Identifier: GPL-3.0-or-later
use super::*;
use crate::engine::DocumentInfo;
use std::io::{Seek, Write};
use tempfile::NamedTempFile;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Rewrite {
    path: Option<String>,
    #[serde(default)]
    linearize: bool,
    #[serde(default)]
    allow_invalidating_signatures: bool,
    #[serde(flatten)]
    action: Action,
}

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Action {
    Repair,
    Clean,
    Compress {
        preset: Preset,
    },
    Encrypt {
        current_owner_password: Option<String>,
        user_password: String,
        owner_password: String,
        permissions: Permissions,
    },
    Decrypt {
        current_owner_password: Option<String>,
    },
}

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
enum Preset {
    Lossless,
    Balanced,
    Strong,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Permissions {
    print: Print,
    copy: bool,
    assemble: bool,
    annotate: bool,
    fill_forms: bool,
    modify: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Print {
    None,
    Low,
    Full,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RewriteResult {
    pub bytes_before: u64,
    pub bytes_after: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compression: Option<compress::CompressionReport>,
    pub kept_original: bool,
    pub usage_rights_removed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub document: Option<DocumentInfo>,
}

fn file_arg(path: &Path) -> Result<String> {
    std::path::absolute(path)?
        .into_os_string()
        .into_string()
        .map_err(|_| invalid("Invalid temporary path"))
}

impl Source {
    // Never give the child the actual source path. The editor may have
    // unsaved changes and qpdf needs a seekable, private input.
    pub(super) fn materialize(mut self, progress: &Progress) -> Result<NamedTempFile> {
        let mut temp = NamedTempFile::new()?;
        let mut buffer = [0; 65536];
        loop {
            progress.check()?;
            let n = self.file.read(&mut buffer)?;
            if n == 0 {
                break;
            }
            temp.write_all(&buffer[..n])?;
        }
        self.suffix.copy_to(temp.as_file_mut())?;
        Ok(temp)
    }
}

impl Qpdf {
    fn require_owner(&self, path: &Path, password: &str, progress: &Progress) -> Result<()> {
        let mut out = tempfile::tempfile()?;
        self.run(
            &[
                "--json".into(),
                "--json-key=encrypt".into(),
                format!("--password={password}"),
                file_arg(path)?,
            ],
            &out,
            progress,
            false,
            std::fs::metadata(path)?.len(),
        )?;
        out.rewind()?;
        let data: serde_json::Value =
            serde_json::from_reader(out.take(65536)).map_err(save::failed)?;
        let security = &data["encrypt"];
        require(security["encrypted"] == false || security["ownerpasswordmatched"] == true)
    }
}

fn structure() -> Vec<String> {
    [
        "--object-streams=generate",
        "--compress-streams=y",
        "--recompress-flate",
        "--compression-level=9",
    ]
    .map(String::from)
    .into()
}

// Process the first strict candidate so this also works when the original
// xref could only be recovered by qpdf. Preserve unrelated /Perms entries.
fn remove_usage_rights(file: &mut IncrementalDocument) -> Result<bool> {
    let pdf = file.get_prev_documents();
    let catalog = pdf.catalog().map_err(save::failed)?;
    let Ok(perms) = catalog.get_deref(b"Perms", pdf).and_then(Object::as_dict) else {
        return Ok(false);
    };
    if !perms.has(b"UR3") {
        return Ok(false);
    }
    let mut perms = perms.clone();
    perms.remove(b"UR3");
    let mut catalog = catalog.clone();
    if perms.is_empty() {
        catalog.remove(b"Perms");
    } else {
        catalog.set("Perms", perms);
    }
    let root = pdf
        .trailer
        .get(b"Root")
        .and_then(Object::as_reference)
        .map_err(save::failed)?;
    file.new_document.set_object(root, catalog);
    Ok(true)
}

struct Candidate {
    usage_rights_removed: bool,
    password: Option<String>,
    encrypted: bool,
    editor: Editor,
    // Drop the exclusive read handle before removing its file on Windows.
    temp: TempPath,
    bytes_before: u64,
}

impl Rewrite {
    fn repair(&self) -> bool {
        matches!(self.action, Action::Repair)
    }

    fn prepare(
        &self,
        source: Source,
        qpdf: &Qpdf,
        target: &Path,
        encrypted: bool,
        progress: &Progress,
    ) -> Result<(Option<Candidate>, Option<compress::CompressionReport>)> {
        let mut compression = None;
        let mut password = source.password.clone();
        let count = source.count;
        let mut input = source.materialize(progress)?;
        let bytes_before = input.as_file().metadata()?.len();
        progress.report(1, 4)?;
        let mut args = structure();
        if self.linearize {
            args.push("--linearize".into());
        }
        let mut output_encrypted = encrypted;
        if let Action::Encrypt {
            current_owner_password,
            ..
        }
        | Action::Decrypt {
            current_owner_password,
        } = &self.action
            && encrypted
        {
            if let Some(owner) = current_owner_password {
                password = Some(owner.clone());
            }
            qpdf.require_owner(
                input.path(),
                password.as_deref().unwrap_or_default(),
                progress,
            )?;
        }
        if let Some(p) = &password {
            args.push(format!("--password={p}"));
        }
        match &self.action {
            Action::Encrypt {
                user_password,
                owner_password,
                permissions: p,
                ..
            } => {
                if owner_password.is_empty()
                    || user_password == owner_password
                    || user_password.len() > 127
                    || owner_password.len() > 127
                {
                    return Err(invalid(
                        "Use a nonempty, distinct owner password and at most 127 UTF-8 bytes per password",
                    ));
                }
                let print = match p.print {
                    Print::None => "none",
                    Print::Low => "low",
                    Print::Full => "full",
                };
                let yn = |v| if v { "y" } else { "n" };
                args.extend([
                    "--encrypt".into(),
                    format!("--user-password={user_password}"),
                    format!("--owner-password={owner_password}"),
                    "--bits=256".into(),
                    format!("--print={print}"),
                    format!("--extract={}", yn(p.copy)),
                    format!("--assemble={}", yn(p.assemble)),
                    format!("--annotate={}", yn(p.annotate)),
                    format!("--form={}", yn(p.fill_forms)),
                    format!("--modify-other={}", yn(p.modify)),
                    "--".into(),
                ]);
                password = Some(owner_password.clone());
                output_encrypted = true;
            }
            Action::Decrypt { .. } => {
                args.push("--decrypt".into());
                password = None;
                output_encrypted = false;
            }
            Action::Compress {
                preset: preset @ (Preset::Balanced | Preset::Strong),
            } => {
                let (dpi, quality) = if matches!(preset, Preset::Balanced) {
                    (180., 82)
                } else {
                    (100., 60)
                };
                let (result, report) = compress::downsample(
                    input,
                    password.as_deref(),
                    count,
                    dpi,
                    quality,
                    progress,
                )?;
                input = result;
                compression = Some(report);
            }
            _ => {}
        }
        progress.report(2, 4)?;
        let mut usage_rights_removed = false;
        loop {
            let out = if self.repair() {
                NamedTempFile::new()?
            } else {
                temporary(target)?
            };
            args.extend([file_arg(input.path())?, "-".into()]);
            qpdf.run(
                &args,
                out.as_file(),
                progress,
                self.repair(),
                input.as_file().metadata()?.len(),
            )?;
            out.as_file().sync_all().map_err(save::io_error)?;
            let size = out.as_file().metadata()?.len();
            budget(size)?;
            let temp = out.into_temp_path();
            let mut lock = locked(
                temp.to_str()
                    .ok_or_else(|| invalid("Invalid temporary path"))?,
            )?;
            let bytes = read_source(&mut lock)?;
            let (mut file, pages) =
                Editor::parse(bytes, password.as_deref(), count).map_err(save::failed)?;
            if remove_usage_rights(&mut file)? {
                if usage_rights_removed {
                    return Err(save::failed("Usage rights survived rewrite"));
                }
                usage_rights_removed = true;
                // Collect the obsolete signature with a second full rewrite,
                // retaining any security change already applied by the first.
                input = NamedTempFile::new()?;
                file.save_to(input.as_file_mut()).map_err(save::failed)?;
                args = structure();
                if let Some(p) = &password {
                    args.push(format!("--password={p}"));
                }
                if self.linearize {
                    args.push("--linearize".into());
                }
                continue;
            }
            progress.report(3, 4)?;
            if matches!(self.action, Action::Compress { .. }) && size >= bytes_before {
                return Ok((None, compression));
            }
            let editor = Editor::from_source(file, pages, Some(lock));
            return Ok((
                Some(Candidate {
                    usage_rights_removed,
                    temp,
                    password,
                    encrypted: output_encrypted,
                    editor,
                    bytes_before,
                }),
                compression,
            ));
        }
    }
}

impl Engine {
    pub(super) async fn rewrite(
        &self,
        id: DocId,
        options: Rewrite,
        progress: Progress,
    ) -> Result<JobResult> {
        let repairing = options.repair();
        if repairing && (options.path.is_some() || options.linearize) {
            return Err(invalid("Repair does not publish a file"));
        }
        if let Some(path) = &options.path {
            preflight(std::iter::once(Ok(path.into())))?;
        }
        let allow = options.allow_invalidating_signatures;
        let lossy = matches!(
            options.action,
            Action::Compress {
                preset: Preset::Balanced | Preset::Strong
            }
        );
        let (source, path, version, encrypted, bytes_before) = self
            .document(id.clone(), move |doc| {
                if doc.signed && !allow {
                    return Err(AppError::new(
                        ErrorCode::SignedDocument,
                        "Rewriting invalidates digital signatures. Confirm to continue.",
                    ));
                }
                // Confirmation covers signature invalidation only. DocMDP
                // never permits rewriting the certified byte ranges.
                require(!doc.certified)?;
                if doc.needs_repair && !repairing {
                    return Err(repair());
                }
                if repairing && !doc.needs_repair && !doc.qpdf_warning {
                    return Err(invalid("This document does not require repair"));
                }
                if lossy {
                    require(doc.permissions.modify)?;
                }
                let source = Source::current(doc, false)?;
                let size = source
                    .file
                    .metadata()?
                    .len()
                    .saturating_add(source.suffix.len as u64);
                budget(size)?;
                if !repairing {
                    doc.editor()?;
                }
                let encrypted = source.encrypted;
                Ok((
                    source,
                    doc.path.clone(),
                    doc.editor.as_ref().map(Editor::version),
                    encrypted,
                    size,
                ))
            })
            .await?;
        let target = options.path.clone().unwrap_or_else(|| path.clone());
        let dest = target.clone();
        let qpdf = self.qpdf.clone();
        let notify = progress.clone();
        let candidate = background(move || {
            options.prepare(source, &qpdf, Path::new(&dest), encrypted, &notify)
        })
        .await;
        let doc_id = id.clone();
        self.queued_document(id, Request::JobSlice, move |doc| {
            progress.check()?;
            if path != doc.path || version != doc.editor.as_ref().map(Editor::version) {
                return Err(AppError::new(
                    ErrorCode::DocumentChanged,
                    "Document changed during rewrite. Retry the operation.",
                ));
            }
            let (candidate, compression) = candidate.inspect_err(|e| {
                if e.code == ErrorCode::QpdfWarning {
                    doc.qpdf_warning = true;
                }
            })?;
            let Some(candidate) = candidate else {
                progress.report(4, 4)?;
                return Ok(JobResult {
                    rewrite: Some(RewriteResult {
                        bytes_before,
                        bytes_after: bytes_before,
                        compression,
                        kept_original: true,
                        usage_rights_removed: false,
                        document: None,
                    }),
                    ..Default::default()
                });
            };
            candidate.install(doc, doc_id, target, repairing, &progress, compression)
        })
        .await
    }
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepairReport {
    pub changed_pages: Vec<u32>,
    pub dropped_annotations: usize,
    pub outline_changed: bool,
}

// PDFium handles stay on the engine thread. Compare one pair at a time
// and treat an unreadable page as a change, never a successful match.
fn compare_views(before: &Document, after: &Document, progress: &Progress) -> Result<RepairReport> {
    use sha2::{Digest, Sha256};
    let mut report = RepairReport {
        outline_changed: navigation::outline(before) != navigation::outline(after),
        ..Default::default()
    };
    for index in 0..before.pdf.pages().len() as u32 {
        progress.check()?;
        let view = |doc: &Document| {
            let page = doc.page(index).ok()?;
            let annotations = page.annotations().len();
            let text = page.text().ok().map(|t| t.all());
            let hash = page
                .render(96, 96, None)
                .ok()
                .map(|bitmap| Sha256::digest(bitmap.as_raw_bytes()));
            Some((annotations, text, hash))
        };
        let old = view(before);
        let new = view(after);
        if let (Some((a, _, _)), Some((b, _, _))) = (&old, &new) {
            report.dropped_annotations += a.saturating_sub(*b);
        }
        if !matches!(&old, Some((_, Some(_), Some(_)))) || old != new {
            report.changed_pages.push(index);
        }
    }
    Ok(report)
}

impl Candidate {
    fn install(
        self,
        doc: &mut Document,
        id: DocId,
        target: String,
        repairing: bool,
        progress: &Progress,
        compression: Option<compress::CompressionReport>,
    ) -> Result<JobResult> {
        let Self {
            usage_rights_removed,
            temp,
            mut editor,
            encrypted,
            password,
            bytes_before,
        } = self;
        let (candidate, mut info) = document::open(
            doc.pdfium,
            id,
            temp.to_string_lossy().into_owned(),
            password.as_deref(),
        )
        .map_err(save::failed)?;
        if info.is_encrypted != encrypted
            || info.needs_repair
            || info.page_count != editor.pages.len()
            || info.pages.iter().any(|p| p.broken)
        {
            return Err(save::failed("Rewritten file failed PDFium validation"));
        }
        for (i, page) in info.pages.iter_mut().enumerate() {
            let old = doc.pdf.pages().page_size(i as i32).map_err(save::failed)?;
            if (page.width - old.width().value).abs() > 0.01
                || (page.height - old.height().value).abs() > 0.01
            {
                return Err(save::failed("Rewrite changed page dimensions"));
            }
            if let Some(previous) = &doc.editor {
                let key = previous.pages[i];
                page.id = previous
                    .initial
                    .get(&key)
                    .cloned()
                    .unwrap_or_else(|| object_id(key));
                editor.initial.insert(editor.pages[i], page.id.clone());
                editor.file.new_document.max_id = editor
                    .file
                    .new_document
                    .max_id
                    .max(previous.file.new_document.max_id);
            }
        }
        // qpdf renumbers objects. Compare the complete set of typed page
        // dictionaries to the validated leaves, including their count.
        let leaves: BTreeSet<_> = editor.pages.iter().copied().collect();
        let dictionaries: BTreeSet<_> = editor
            .file
            .get_prev_documents()
            .objects
            .iter()
            .filter_map(|(&id, o)| o.as_dict().is_ok_and(|d| d.has_type(b"Page")).then_some(id))
            .collect();
        editor.removed_content_recoverable =
            dictionaries.len() != editor.pages.len() || dictionaries != leaves;
        info.removed_content_recoverable = editor.removed_content_recoverable;
        let repair_report = repairing
            .then(|| compare_views(doc, &candidate, progress))
            .transpose()?;
        let certified = candidate.certified;
        drop(candidate);
        editor
            .initialize(doc.pdfium, password.as_deref())
            .map_err(save::failed)?;
        // Invalidate outstanding print, OCR, merge, close and search snapshots.
        let state = doc.editor.as_ref().map_or(1, |e| e.next + 1);
        editor.state = state;
        editor.published = state;
        editor.next = state;
        for i in 0..info.page_count as u32 {
            let revision = doc
                .editor
                .as_ref()
                .and_then(|e| e.revisions.get(&i))
                .copied()
                .unwrap_or_default();
            editor.revisions.insert(i, revision + 1);
        }
        info.path = target.clone();
        info.file_name = Path::new(&target)
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();
        info.dirty = repairing;
        let mut paths = vec![];
        progress.report(4, 4)?;
        let reader = if repairing {
            let reader = File::open(&temp)?;
            editor.repaired = Some(Repaired {
                _lock: editor
                    .lock
                    .take()
                    .ok_or_else(|| save::failed("Missing repair lock"))?,
                path: temp,
            });
            editor.lock = Some(locked(&target)?);
            reader
        } else {
            drop(editor.lock.take());
            let lock = doc.publish_verified(
                temp,
                &target,
                editor.file.get_prev_documents_bytes(),
                target == doc.path,
            )?;
            let reader = lock.try_clone().map_err(save::failed)?;
            editor.lock = Some(lock);
            editor.saved = state;
            paths.push(target.clone());
            reader
        };
        doc.pdf = doc
            .pdfium
            .load_pdf_from_reader(reader, password.as_deref())
            .map_err(save::failed)?;
        doc.password = password;
        doc.path = target;
        doc.signed = info.signed;
        doc.certified = certified;
        doc.needs_repair = false;
        doc.qpdf_warning = false;
        doc.permissions = info.permissions;
        doc.reset_geometry(&info.pages);
        let edit = editor.status(0..info.page_count as u32);
        doc.editor = Some(editor);
        Ok(JobResult {
            paths,
            repair_report,
            edit: Some(edit),
            rewrite: Some(RewriteResult {
                bytes_before,
                bytes_after: info.file_size,
                compression,
                kept_original: false,
                usage_rights_removed,
                document: Some(info),
            }),
        })
    }
}

// A split reuses one immutable encryption source across all output parts.
pub(super) struct Encryption {
    state: lopdf::EncryptionState,
    id: Object,
    pub(super) password: String,
}

pub(super) fn incompatible() -> AppError {
    unsupported("Cannot preserve the source PDF encryption exactly")
}

impl Encryption {
    pub(super) fn for_subset(
        editor: &Editor,
        password: String,
        keep: bool,
    ) -> Result<Option<Arc<Self>>> {
        let pdf = editor.file.get_prev_documents();
        let Some(state) = pdf.encryption_state.as_ref().filter(|_| keep) else {
            return Ok(None);
        };
        // Unknown filter names fall back to RC4 in lopdf. Identity filters
        // would leave strings or streams in cleartext.
        if state.version() >= 4
            && [state.default_stream_filter(), state.default_string_filter()]
                .iter()
                .any(|&name| {
                    !state
                        .crypt_filters()
                        .get(name)
                        .is_some_and(|f| matches!(f.method(), b"AESV2" | b"AESV3" | b"V2"))
                })
        {
            return Err(incompatible());
        }
        let id = pdf.trailer.get(b"ID").map_err(|_| incompatible())?;
        if !matches!(id, Object::Array(items) if items.len()==2 && items.iter().all(|o|o.as_str().is_ok()))
        {
            return Err(incompatible());
        }
        Ok(Some(Arc::new(Self {
            state: state.clone(),
            id: id.clone(),
            password,
        })))
    }

    pub(super) fn apply(&self, pdf: &mut lopdf::Document) -> Result<()> {
        if pdf
            .objects
            .values()
            .filter_map(|o| o.as_stream().ok())
            .any(|s| {
                s.dict.has_type(b"XRef")
                    || s.filters().is_ok_and(|f| f.contains(&b"Crypt".as_slice()))
            })
        {
            return Err(incompatible());
        }
        pdf.trailer.set("ID", self.id.clone());
        pdf.encrypt(&self.state).map_err(|_| incompatible())
    }

    pub(super) fn verify(&self, pdf: &lopdf::Document) -> Result<()> {
        let state = pdf.encryption_state.as_ref().ok_or_else(incompatible)?;
        // encode includes V, R, Length, P, EncryptMetadata, both password
        // entries, crypt filters and the AES-256 encrypted permissions.
        if state.encode().map_err(|_| incompatible())?
            != self.state.encode().map_err(|_| incompatible())?
            || state.file_encryption_key() != self.state.file_encryption_key()
            || state.encrypt_metadata() != self.state.encrypt_metadata()
            || pdf.trailer.get(b"ID").ok() != Some(&self.id)
        {
            return Err(incompatible());
        }
        Ok(())
    }
}

impl Source {
    pub(super) async fn load_for_merge(
        mut self,
        engine: &Engine,
        info: DocumentInfo,
        current_size: u64,
        progress: &Progress,
    ) -> Result<(Editor, Option<RepairReport>)> {
        // Retry parser failures only. Never paper over ambiguous page identity,
        // a permission denial or a mismatch between the readers.
        if !info.needs_repair {
            let attempt = Source {
                encrypted: self.encrypted,
                file: self.file.try_clone()?,
                password: self.password.clone(),
                count: self.count,
                suffix: Default::default(),
                bookmarks: vec![],
            };
            match attempt.load(engine, progress).await {
                Err(e) if matches!(e.code, ErrorCode::SourceInvalid | ErrorCode::NeedsRepair) => {
                    self.file.rewind()?
                }
                other => return other.map(|e| (e, None)),
            }
        }
        // Keep the admitted source locked across qpdf and the comparison.
        let guard = self.file.try_clone()?;
        let qpdf = engine.qpdf.clone();
        let notify = progress.clone();
        let password = self.password.clone();
        let temp = background(move || {
            let mut args = structure();
            if let Some(p) = self.password.as_ref() {
                args.push(format!("--password={p}"));
            }
            let input = self.materialize(&notify)?;
            let out = NamedTempFile::new()?;
            args.extend([file_arg(input.path())?, "-".into()]);
            qpdf.run(
                &args,
                out.as_file(),
                &notify,
                true,
                input.as_file().metadata()?.len(),
            )?;
            budget(current_size.saturating_add(out.as_file().metadata()?.len()))?;
            Ok(out.into_temp_path())
        })
        .await?;
        progress.check()?;
        let cancel = progress.clone();
        let (src, temp, report) = engine
            .pdfium_op(move |pdfium| {
                let (doc, normalized) =
                    document::open(pdfium, String::new(), file_arg(&temp)?, password.as_deref())?;
                require(doc.permissions.copy && doc.permissions.assemble)?;
                if normalized.is_encrypted != info.is_encrypted
                    || normalized.page_count != info.page_count
                    || normalized.pages.iter().zip(info.pages).any(|(a, b)| {
                        a.broken || b.broken || a.width != b.width || a.height != b.height
                    })
                {
                    return Err(invalid("Normalization changed the source pages"));
                }
                let (original, _) =
                    document::open(pdfium, String::new(), info.path, password.as_deref())?;
                let report = compare_views(&original, &doc, &cancel)?;
                drop(guard);
                Ok((Source::snapshot(&doc, false)?, temp, report))
            })
            .await?;
        let mut editor = src.load(engine, progress).await?;
        // Page probes have finished. Release the Windows lock before TempPath.
        editor.lock = None;
        drop(temp);
        Ok((editor, Some(report)))
    }
}

#[cfg(test)]
#[test]
fn changed_repair_candidate_is_reported_and_remains_dirty() {
    crate::engine::tests::with_engine(async |engine, temp| {
        let path = temp.join("original.pdf");
        let bytes = include_bytes!("../../../../../fixtures/classic.pdf");
        let mut original = lopdf::Document::load_mem(bytes).unwrap();
        let pages = original.get_pages();
        let annot=original.add_object(dictionary!{"Type"=>"Annot","Subtype"=>"Text","Rect"=>vec![0.into(),0.into(),20.into(),20.into()]});
        original
            .get_dictionary_mut(pages[&1])
            .unwrap()
            .set("Annots", vec![annot.into()]);
        original.save(&path).unwrap();
        let path = path.to_string_lossy().into_owned();
        let info = engine.open(path.clone(), None).await.unwrap();
        let id = info.doc_id.clone();
        // Inject a reconstructed version that lost an annotation and
        // acquired a painted rectangle, without changing page geometry.
        let mut changed = lopdf::Document::load_mem(bytes).unwrap();
        let paint = changed.add_object(Stream::new(dictionary! {}, b"0 0 300 300 re f".to_vec()));
        changed
            .get_dictionary_mut(pages[&2])
            .unwrap()
            .set("Contents", paint);
        let mut out = NamedTempFile::new().unwrap();
        changed.save_to(out.as_file_mut()).unwrap();
        let lock = File::open(out.path()).unwrap();
        let (file, pages) =
            Editor::parse(std::fs::read(out.path()).unwrap(), None, info.page_count).unwrap();
        let candidate = Candidate {
            usage_rights_removed: false,
            editor: Editor::from_source(file, pages, Some(lock)),
            password: None,
            encrypted: false,
            temp: out.into_temp_path(),
            bytes_before: info.file_size,
        };
        let progress = Progress {
            cancelled: Arc::default(),
            send: Arc::new(|_| true),
        };
        let result = engine
            .document(id.clone(), move |doc| {
                candidate.install(doc, info.doc_id, path, true, &progress, None)
            })
            .await
            .unwrap();
        assert!(result.edit.unwrap().dirty);
        let report = result.repair_report.unwrap();
        assert_eq!(report.changed_pages, [0, 1]);
        assert_eq!(report.dropped_annotations, 1);
        engine.close_document(id, true).await.unwrap();
    });
}
