// SPDX-License-Identifier: GPL-3.0-or-later
mod coverage;
mod font;
mod listing;

use super::*;
use crate::engine::ocr::{OcrPage, PageResult, Pages, RemovalResult, SkipReason};
use sha2::{Digest, Sha256};
use std::{
    fmt::Write,
    sync::{Arc, atomic::AtomicBool},
};

fn compressed(change: &mut Change, dict: Dictionary, bytes: Vec<u8>) -> Result<ObjectId> {
    let mut stream = Stream::new(dict, bytes);
    stream
        .compress()
        .map_err(|_| invalid("Cannot compress OCR layer"))?;
    Ok(change.add(stream))
}

fn marker<'a>(editor: &'a Editor, obj: &'a Object) -> Option<(&'a [u8], &'a Stream)> {
    let stream = editor.resolve(obj)?.as_stream().ok()?;
    let name = stream.dict.get(b"RectoOCR").ok()?.as_name().ok()?;
    name.starts_with(b"RectoOCR").then_some((name, stream))
}

// Some PDF editors concatenate contents but retain the first stream's
// dictionary. Never remove a stream that may now contain the original scan.
fn verify_stream(stream: &Stream) -> Result<()> {
    let changed = || invalid("The marked OCR stream has been modified externally");
    let bytes;
    let data = if stream.dict.has(b"Filter") {
        bytes = stream
            .decompressed_content_with_limit(128 * 1024 * 1024)
            .map_err(|_| changed())?;
        &bytes
    } else {
        &stream.content
    };
    let digest = stream
        .dict
        .get(b"RectoOCRHash")
        .and_then(Object::as_str)
        .map_err(|_| changed())?;
    if digest != Sha256::digest(data).as_slice() {
        return Err(changed());
    }
    Ok(())
}

fn is_stamp(editor: &Editor, item: &Object) -> bool {
    editor
        .resolve(item)
        .and_then(|o| o.as_stream().ok())
        .and_then(|s| s.dict.get(b"RectoStamp").ok()?.as_name().ok())
        .is_some_and(|n| n.starts_with(b"RectoStamp"))
}

fn has_layer(editor: &Editor, key: ObjectId) -> Result<bool> {
    Ok(stamps::contents(editor, editor.dict(key)?)?
        .iter()
        .any(|o| marker(editor, o).is_some()))
}

fn valid_cell(text: &str, quad: Quad) -> bool {
    let [tl, tr, bl, _] = quad;
    let det = (tr.x - tl.x) * (bl.y - tl.y) - (tr.y - tl.y) * (bl.x - tl.x);
    !text.trim().is_empty()
        && quad.iter().all(|p| p.x.is_finite() && p.y.is_finite())
        && det.is_finite()
        && det.abs() > f32::EPSILON
}

fn layer(display: Display, page: &OcrPage, font: &font::Font, name: &str) -> Vec<u8> {
    let mut ops = format!("q\nBT\n3 Tr\n/{name} 1 Tf\n");
    for line in &page.lines {
        for (i, word) in line.words.iter().enumerate() {
            // Quads already include Windows' per-tile rotation. The font's
            // advance is half an em and its baseline is 80% down the box.
            let quad = word.quad.map(|p| display.user(p));
            if !valid_cell(&word.text, quad) {
                continue;
            }
            let [tl, tr, bl, _] = quad;
            let scale = 2. / word.text.chars().count() as f32;
            let (a, b) = ((tr.x - tl.x) * scale, (tr.y - tl.y) * scale);
            let (c, d) = (tl.x - bl.x, tl.y - bl.y);
            let (x, y) = (bl.x + 0.2 * c, bl.y + 0.2 * d);
            if ![a, b, c, d, x, y].iter().all(|n| n.is_finite()) {
                continue;
            }
            write!(ops, "{a:.6} {b:.6} {c:.6} {d:.6} {x:.5} {y:.5} Tm <").unwrap();
            for ch in word.text.chars() {
                write!(ops, "{:04X}", font.codes[&ch]).unwrap();
            }
            if i + 1 < line.words.len() {
                ops.push_str("0020");
            }
            ops.push_str("> Tj\n");
        }
    }
    ops.push_str("ET\nQ\n");
    ops.into_bytes()
}

// Keep inherited/shared resource dictionaries indirect. Intern direct
// subdictionaries once per owner and isolate the modified font dictionary.
type SharedResources = BTreeMap<(ObjectId, Vec<u8>), ObjectId>;
fn page_resources(
    editor: &Editor,
    change: &mut Change,
    key: ObjectId,
    shared: &mut SharedResources,
) -> Result<Dictionary> {
    let mut owner = key;
    for _ in 0..64 {
        let page = editor.dict(owner)?;
        if let Ok(raw) = page.get(b"Resources") {
            let source = raw.as_reference().unwrap_or(owner);
            let resources = editor
                .resolve(raw)
                .and_then(|o| o.as_dict().ok())
                .ok_or_else(|| invalid("Invalid page resources"))?;
            let mut out = Dictionary::new();
            for (name, value) in resources.iter() {
                if name != b"Font" && matches!(value, Object::Dictionary(_) | Object::Array(_)) {
                    let id = shared
                        .entry((source, name.clone()))
                        .or_insert_with(|| change.add(value.clone()));
                    out.set(name.clone(), *id);
                } else {
                    out.set(name.clone(), value.clone());
                }
            }
            return Ok(out);
        }
        let Some(parent) = page.get(b"Parent").ok().and_then(|o| o.as_reference().ok()) else {
            return Ok(Dictionary::new());
        };
        owner = parent;
    }
    Err(invalid("Invalid resource inheritance"))
}

fn replace(
    editor: &Editor,
    change: &mut Change,
    shared: &mut SharedResources,
    index: u32,
    new: Option<(Display, &OcrPage, &font::Font)>,
) -> Result<()> {
    let key = editor.pages[index as usize];
    let mut page = change.dict(editor, key)?;
    let mut items = Vec::new();
    let mut removed = BTreeSet::new();
    for item in stamps::contents(editor, &page)? {
        if let Some((name, stream)) = marker(editor, &item) {
            verify_stream(stream)?;
            removed.insert(name.to_vec());
        } else {
            items.push(item);
        }
    }
    if new.is_none() && removed.is_empty() {
        return Ok(());
    }
    let mut res = page_resources(editor, change, key, shared)?;
    let mut fonts = if res.has(b"Font") {
        editor
            .get(&res, b"Font")
            .and_then(|o| o.as_dict().ok())
            .ok_or_else(|| invalid("Invalid font resources"))?
            .clone()
    } else {
        Dictionary::new()
    };
    for name in removed {
        if editor
            .get(&fonts, &name)
            .and_then(|f| f.as_dict().ok())
            .is_none_or(|font| !font.has(b"RectoAlphabet"))
        {
            return Err(invalid("Missing OCR font resource"));
        }
        change.removes_content = true;
        fonts.remove(&name);
    }
    if let Some((display, ocr, font)) = new {
        let mut name = format!("RectoOCR{}", font.id.0);
        while fonts.has(name.as_bytes()) {
            name.push('_');
        }
        fonts.set(name.as_bytes(), font.id);
        let data = layer(display, ocr, font, &name);
        let marker = dictionary! {
            "RectoOCR"=>Object::Name(name.as_bytes().to_vec()),
            "RectoOCRHash"=>Object::String(Sha256::digest(&data).to_vec(),lopdf::StringFormat::Hexadecimal)
        };
        // Start in default graphics state, even on unbalanced originals.
        items.insert(0, compressed(change, marker, data)?.into());
    }
    res.set("Font", fonts);
    page.set("Resources", res);
    page.set("Contents", items);
    change.set(key, page);
    change.pages.insert(index);
    Ok(())
}

impl Document {
    pub(in crate::engine) fn allow_ocr_edit(&mut self) -> Result<()> {
        self.allow_organize(false, true)
    }

    pub(in crate::engine) fn ocr_status(&self, pages: Vec<u32>) -> Result<EditResult> {
        Ok(self.editor.as_ref().unwrap().status(pages))
    }

    pub(in crate::engine) fn ocr_fingerprint(&self, index: u32) -> Result<[u8; 32]> {
        self.fingerprint(index, false)
    }

    // Stamps and invisible layers change publication safety but do not
    // affect the unstamped pixels sent to Windows. Reuse those pixels' OCR.
    pub(in crate::engine) fn recognition_key(&self, index: u32) -> Result<[u8; 32]> {
        self.fingerprint(index, true)
    }

    fn fingerprint(&self, index: u32, recognition: bool) -> Result<[u8; 32]> {
        let editor = self.editor.as_ref().unwrap();
        let Some(&key) = editor.pages.get(index as usize) else {
            return Ok([0; 32]);
        };
        let page = editor.dict(key)?;
        let mut hash = Sha256::new();
        hash.update(key.0.to_le_bytes());
        hash.update(key.1.to_le_bytes());
        if recognition {
            for item in stamps::contents(editor, page)? {
                if !is_stamp(editor, &item) && marker(editor, &item).is_none() {
                    hash.update(format!("{item:?}"));
                }
            }
        } else {
            hash.update(format!("{:?}", page.get(b"Contents").ok()));
            if let Some(Object::Array(items)) = editor.get(page, b"Contents") {
                hash.update(format!("{items:?}"));
            }
        }
        for name in [
            b"MediaBox".as_slice(),
            b"CropBox",
            b"BleedBox",
            b"TrimBox",
            b"ArtBox",
            b"Rotate",
            b"UserUnit",
        ] {
            let mut current = page;
            for _ in 0..64 {
                if let Some(value) = editor.get(current, name) {
                    hash.update(name);
                    if let Object::Array(values) = value {
                        for item in values {
                            hash.update(format!("{:?}", editor.resolve(item)));
                        }
                    } else {
                        hash.update(format!("{value:?}"));
                    }
                    break;
                }
                let Some(parent) = editor
                    .get(current, b"Parent")
                    .and_then(|o| o.as_dict().ok())
                else {
                    break;
                };
                current = parent;
            }
        }
        Ok(hash.finalize().into())
    }

    // None means at least one marker is unsafe. Never partially remove a page.
    pub(in crate::engine) fn ocr_markers(&self, index: u32) -> Result<Option<(bool, bool)>> {
        let editor = self.editor.as_ref().unwrap();
        let page = editor.dict(editor.pages[index as usize])?;
        let mut layer = false;
        let mut stamp = false;
        let resources = flatten::resources(editor, page)?;
        let fonts = editor
            .get(&resources, b"Font")
            .and_then(|o| o.as_dict().ok());
        if resources.has(b"Font") && fonts.is_none() {
            return Err(invalid("Invalid font resources"));
        }
        for item in stamps::contents(editor, page)? {
            if let Some((name, stream)) = marker(editor, &item) {
                if verify_stream(stream).is_err()
                    || fonts
                        .and_then(|fonts| editor.get(fonts, name))
                        .and_then(|o| o.as_dict().ok())
                        .is_none_or(|font| !font.has(b"RectoAlphabet"))
                {
                    return Ok(None);
                }
                layer = true;
            }
            stamp |= is_stamp(editor, &item);
        }
        Ok(Some((layer, stamp)))
    }

    // Inspect and recognize unstamped content. Restore the object immediately
    // after creating a private PDFium preview. History and suffix stay intact.
    pub(in crate::engine) fn without_stamps<T>(
        &mut self,
        index: u32,
        read: impl FnOnce(&Document) -> Result<T>,
    ) -> Result<T> {
        let editor = self.editor.as_mut().unwrap();
        let key = editor.pages[index as usize];
        let page = editor.dict(key)?;
        let mut items = stamps::contents(editor, page)?;
        let count = items.len();
        items.retain(|o| !is_stamp(editor, o));
        if items.len() == count {
            return read(self);
        }
        let mut page = page.clone();
        page.set("Contents", items);
        let old = editor
            .file
            .new_document
            .objects
            .insert(key, Object::Dictionary(page));
        let preview = editor.preview(self.pdfium, self.password.as_deref());
        if let Some(obj) = old {
            editor.file.new_document.objects.insert(key, obj);
        } else {
            editor.file.new_document.objects.remove(&key);
        }
        let original = std::mem::replace(&mut self.pdf, preview?.0);
        let result = read(self);
        self.pdf = original;
        result
    }

    pub(in crate::engine) fn stamp_ocr(
        &mut self,
        pages: &[Arc<OcrPage>],
        flag: &AtomicBool,
    ) -> Result<EditResult> {
        self.allow_ocr_edit()?;
        let editor = self.editor.as_ref().unwrap();
        let mut change = editor.change("Make searchable");
        if let (Some(first), Some(last)) = (pages.first(), pages.last()) {
            change.label = format!(
                "Make searchable (pages {}–{})",
                first.page_index + 1,
                last.page_index + 1
            );
        }
        if !pages.is_empty() {
            let font = font::shared(editor, &mut change, pages)?;
            let mut shared = SharedResources::new();
            for page in pages {
                let i = page.page_index;
                replace(
                    editor,
                    &mut change,
                    &mut shared,
                    i,
                    Some((self.geometry(i)?, page, &font)),
                )?;
            }
        }
        self.apply(change, Step::Edit, Some(flag))
    }
}

impl Engine {
    pub async fn ocr_layer_pages(&self, id: DocId) -> Result<Vec<u32>> {
        self.document(id, |doc| {
            let Some(editor) = doc.editor.as_ref() else {
                return listing::layers(doc);
            };
            let mut found = Vec::new();
            for (i, &key) in editor.pages.iter().enumerate() {
                if has_layer(editor, key)? {
                    found.push(i as u32);
                }
            }
            Ok(found)
        })
        .await
    }

    pub async fn remove_ocr_layer(&self, id: DocId, pages: Pages) -> Result<RemovalResult> {
        self.document(id, move |doc| {
            let indices = pages.edit_indices(doc.pdf.pages().len() as u32)?;
            doc.allow_ocr_edit()?;
            let editor = doc.editor.as_ref().unwrap();
            let mut change = editor.change("Remove OCR layer");
            let mut shared = SharedResources::new();
            let mut results = vec![];
            for i in indices {
                let mut result = PageResult::new(i);
                match doc.ocr_markers(i) {
                    Ok(None) => result.skip_reason = Some(SkipReason::ModifiedLayer),
                    Ok(Some((false, _))) => result.skip_reason = Some(SkipReason::NoLayer),
                    Ok(Some((true, _))) => {
                        if let Err(error) = replace(editor, &mut change, &mut shared, i, None) {
                            result.fail(error);
                        }
                    }
                    Err(error) => result.fail(error),
                }
                results.push(result);
            }
            Ok(RemovalResult {
                edit: doc.commit(change)?,
                results,
            })
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn supplementary_text_round_trip() {
        use crate::engine::{
            ocr::{OcrLine, OcrWord},
            tests::with_engine,
        };
        with_engine(async |engine, temp| {
            let path = temp.join("unicode.pdf").to_string_lossy().into_owned();
            let input =
                std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../fixtures/scan.pdf");
            let id = engine
                .open(input.to_string_lossy().into(), None)
                .await
                .unwrap()
                .doc_id;
            engine
                .document(id.clone(), |doc| {
                    let p = |x, y| Point { x, y };
                    let rect = Rect {
                        x: 10.,
                        y: 10.,
                        width: 80.,
                        height: 20.,
                    };
                    let word = OcrWord {
                        text: "A🦀B".into(),
                        rect,
                        quad: [p(10., 10.), p(90., 10.), p(10., 30.), p(90., 30.)],
                    };
                    let page = OcrPage {
                        page_index: 0,
                        revision: 0,
                        language: "en".into(),
                        text_angle: None,
                        lines: vec![OcrLine {
                            text: word.text.clone(),
                            rect,
                            words: vec![word],
                        }],
                    };
                    doc.stamp_ocr(&[Arc::new(page)], &AtomicBool::new(false))
                })
                .await
                .unwrap();
            engine
                .save_document_as(id.clone(), path.clone(), SaveOptions::default())
                .await
                .unwrap();
            engine.close(id).await.unwrap();
            let result = std::process::Command::new("python")
                .args(["-I", "../scripts/check-searchable.py", "unicode", &path])
                .current_dir(env!("CARGO_MANIFEST_DIR"))
                .status();
            match result {
                Ok(s) if s.code() == Some(77) => eprintln!("Install scripts/requirements.txt"),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => eprintln!("Install Python"),
                status => assert!(status.unwrap().success()),
            }
        });
    }

    #[test]
    fn rejects_invalid_words() {
        let p = |x, y| Point { x, y };
        let mut q = [p(0., 0.), p(1., 0.), p(0., 1.), p(1., 1.)];
        assert!(valid_cell("ok", q));
        assert!(!valid_cell("", q));
        assert!(!valid_cell("bad", [q[0]; 4]));
        q[3].x = f32::NAN;
        assert!(!valid_cell("bad", q));
        q[3].x = f32::INFINITY;
        assert!(!valid_cell("bad", q));
    }

    #[test]
    fn reject_concatenated_contents_even_if_marker_survives() {
        let original = b"q BT 3 Tr ET Q";
        let mut stream = Stream::new(
            dictionary! {
                "RectoOCRHash"=>Object::string_literal(Sha256::digest(original).to_vec())
            },
            original.to_vec(),
        );
        verify_stream(&stream).unwrap();
        stream.content.extend_from_slice(b" /Scan Do");
        assert!(verify_stream(&stream).is_err());
    }
}
