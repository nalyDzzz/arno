// SPDX-License-Identifier: GPL-3.0-or-later
mod font;

use super::*;
use crate::engine::ocr::{OcrPage, Pages};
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

fn has_layer(editor: &Editor, key: ObjectId) -> Result<bool> {
    Ok(stamps::contents(editor, editor.dict(key)?)?
        .iter()
        .any(|o| marker(editor, o).is_some()))
}

fn layer(display: Display, page: &OcrPage, font: &font::Font, name: &str) -> Vec<u8> {
    let mut ops = format!("q\nBT\n3 Tr\n/{name} 1 Tf\n");
    for line in &page.lines {
        for (i, word) in line.words.iter().enumerate() {
            // Quads already include Windows' per-tile rotation. The font's
            // advance is half an em and its baseline is 80% down the box.
            let [tl, tr, bl, _] = word.quad.map(|p| display.user(p));
            let scale = 2. / word.text.chars().count() as f32;
            let (a, b) = ((tr.x - tl.x) * scale, (tr.y - tl.y) * scale);
            let (c, d) = (tl.x - bl.x, tl.y - bl.y);
            let (x, y) = (bl.x + 0.2 * c, bl.y + 0.2 * d);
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

fn replace(
    editor: &Editor,
    change: &mut Change,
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
    let mut res = flatten::resources(editor, &page)?;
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

    pub(in crate::engine) fn has_non_ocr_text(&self, index: u32) -> Result<bool> {
        let editor = self.editor.as_ref().unwrap();
        let page = self.page(index)?;
        let text = page.text().map_err(AppError::internal)?;
        if !has_layer(editor, editor.pages[index as usize])? {
            return Ok(!text.is_empty());
        }
        Ok(text.chars().iter().any(|ch| {
            ch.unicode_char().is_some_and(|c| !c.is_whitespace()) && ch.font_name() != font::NAME
        }))
    }

    pub(in crate::engine) fn stamp_ocr(
        &mut self,
        pages: &[Arc<OcrPage>],
        flag: &AtomicBool,
    ) -> Result<EditResult> {
        self.allow_ocr_edit()?;
        let editor = self.editor.as_ref().unwrap();
        let mut change = editor.change("Make searchable");
        if !pages.is_empty() {
            let font = font::shared(editor, &mut change, pages)?;
            for page in pages {
                let i = page.page_index;
                replace(
                    editor,
                    &mut change,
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
            if doc.editor.is_none() {
                jobs::budget(std::fs::metadata(&doc.path)?.len())?;
            }
            let editor = doc.editor()?;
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

    pub async fn remove_ocr_layer(&self, id: DocId, pages: Pages) -> Result<EditResult> {
        self.document(id, move |doc| {
            doc.allow_ocr_edit()?;
            let editor = doc.editor.as_ref().unwrap();
            let indices = match pages {
                Pages::Range(all) if all == "all" => None,
                Pages::Indices(list) => Some(list.into_iter().map(|i| i as usize).collect()),
                _ => return Err(invalid("Specify page indices or all")),
            };
            let mut change = editor.change("Remove OCR layer");
            for i in organize::selection(editor.pages.len(), indices)? {
                replace(editor, &mut change, i as u32, None)?;
            }
            doc.commit(change)
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
