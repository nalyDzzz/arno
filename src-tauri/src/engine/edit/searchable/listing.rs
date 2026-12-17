// SPDX-License-Identifier: GPL-3.0-or-later
use super::*;

// Stream dictionaries cannot be compressed into object streams. Scan
// bounded blocks before parsing a page tree for the usual unmarked file.
fn candidate(mut file: File) -> Result<bool> {
    let mut buffer = vec![0; 64 * 1024];
    let mut carry = 0;
    loop {
        let n = file.read(&mut buffer[carry..])?;
        if n == 0 {
            return Ok(false);
        }
        let len = carry + n;
        if buffer[..len]
            .split(|b| *b == b'/')
            .any(|name| name.starts_with(b"RectoOCR"))
        {
            return Ok(true);
        }
        carry = 9.min(len);
        buffer.copy_within(len - carry..len, 0);
    }
}

// Retain the page tree, indirect arrays and marker names. No editor,
// preview, history, image payloads or second PDFium document.
fn keep(id: ObjectId, obj: &mut Object) -> Option<(ObjectId, Object)> {
    match obj {
        Object::Stream(stream) => {
            let name = stream.dict.get(b"RectoOCR").ok()?.as_name().ok()?;
            if !name.starts_with(b"RectoOCR") {
                return None;
            }
            *obj = Object::Name(b"RectoOCR".to_vec());
        }
        Object::Array(_) | Object::Reference(_) => (),
        Object::Dictionary(dict)
            if dict.has(b"Kids")
                || dict.has(b"Pages")
                || dict.has(b"Parent")
                || dict.has(b"Contents") => {}
        _ => return None,
    }
    Some((id, obj.clone()))
}

pub(super) fn layers(doc: &Document) -> Result<Vec<u32>> {
    if !candidate(File::open(&doc.path)?)? {
        return Ok(vec![]);
    }
    let options = lopdf::LoadOptions {
        password: doc.password.clone(),
        filter: Some(keep),
        ..Default::default()
    };
    let file =
        lopdf::Document::load_with_options(&doc.path, options).map_err(AppError::internal)?;
    let marked = |o: &Object| {
        file.dereference(o)
            .is_ok_and(|(_, o)| o.as_name().is_ok_and(|n| n == b"RectoOCR"))
    };
    let mut found = vec![];
    for (i, key) in file.page_iter().enumerate() {
        let Some((_, contents)) = file
            .get_dictionary(key)
            .ok()
            .and_then(|p| p.get(b"Contents").ok())
            .and_then(|o| file.dereference(o).ok())
        else {
            continue;
        };
        if marked(contents) || contents.as_array().is_ok_and(|a| a.iter().any(marked)) {
            found.push(i as u32);
        }
    }
    Ok(found)
}
