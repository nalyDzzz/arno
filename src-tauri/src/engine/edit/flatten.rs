// SPDX-License-Identifier: GPL-3.0-or-later
use super::*;

pub(super) fn selected(editor: &Editor, d: &Dictionary) -> Option<ObjectId> {
    let ap = editor.get(d, b"AP")?.as_dict().ok()?;
    let normal = ap.get(b"N").ok()?;
    if let Ok(key) = normal.as_reference()
        && editor.object(key).is_none()
    {
        return Some(key);
    }
    match editor.resolve(normal)? {
        Object::Dictionary(states) => {
            let name = editor.get(d, b"AS")?.as_name().ok()?;
            states.get(name).ok()?.as_reference().ok()
        }
        Object::Stream(_) => normal.as_reference().ok(),
        _ => None,
    }
}

pub(super) fn resources(editor: &Editor, page: &Dictionary) -> Result<Dictionary> {
    let mut current = page;
    for _ in 0..64 {
        if current.has(b"Resources") {
            return editor
                .get(current, b"Resources")
                .and_then(|o| o.as_dict().ok())
                .cloned()
                .ok_or_else(|| invalid("Invalid page resources"));
        }
        let Some(parent) = editor.get(current, b"Parent") else {
            return Ok(Dictionary::new());
        };
        current = parent
            .as_dict()
            .map_err(|_| invalid("Malformed PDF dictionary"))?;
    }
    Err(invalid("Invalid page tree"))
}

// Fit the transformed appearance box to /Rect just as an annotation renderer does.
pub(super) fn placement(editor: &Editor, d: &Dictionary, stream: &Stream) -> Result<[f32; 4]> {
    let [l, b, r, t]: [f32; 4] = numbers(editor.get(&stream.dict, b"BBox"))
        .try_into()
        .map_err(|_| invalid("Missing appearance bounds"))?;
    let [a, u, c, v, e, f] = numbers(editor.get(&stream.dict, b"Matrix"))
        .try_into()
        .unwrap_or([1., 0., 0., 1., 0., 0.]);
    let [x, y, z, w]: [f32; 4] = numbers(editor.get(d, b"Rect"))
        .try_into()
        .map_err(|_| invalid("Missing annotation bounds"))?;
    let bx = e + (a * l).min(a * r) + (c * b).min(c * t);
    let by = f + (u * l).min(u * r) + (v * b).min(v * t);
    let sx = (z - x).abs() / ((a * (r - l)).abs() + (c * (t - b)).abs());
    let sy = (w - y).abs() / ((u * (r - l)).abs() + (v * (t - b)).abs());
    let matrix = [sx, sy, x.min(z) - sx * bx, y.min(w) - sy * by];
    if matrix.iter().any(|n| !n.is_finite()) {
        return Err(invalid("Invalid appearance transform"));
    }
    Ok(matrix)
}

pub(super) fn paint(
    editor: &Editor,
    change: &mut Change,
    page: u32,
    d: &Dictionary,
    rotation: u16,
) -> Result<()> {
    let key =
        selected(editor, d).ok_or_else(|| unsupported("Cannot flatten a missing appearance"))?;
    let stream = change
        .objects
        .get(&key)
        .and_then(Option::as_ref)
        .or_else(|| editor.object(key))
        .and_then(|o| o.as_stream().ok())
        .ok_or_else(|| invalid("Invalid normal appearance"))?;
    let [sx, sy, x, y] = placement(editor, d, stream)?;
    let page_id = editor.pages[page as usize];
    let mut dict = change.dict(editor, page_id)?;
    let mut resources = resources(editor, &dict)?;
    let mut xobjects = match editor.get(&resources, b"XObject") {
        Some(o) => o
            .as_dict()
            .map_err(|_| invalid("Malformed PDF dictionary"))?
            .clone(),
        None => Dictionary::new(),
    };
    let mut name = format!("Recto{}", key.0);
    while xobjects.has(name.as_bytes()) {
        name.push('_');
    }
    xobjects.set(name.as_bytes(), key);
    resources.set("XObject", xobjects);
    dict.set("Resources", resources);
    // Isolate page content that leaves a modified CTM or clipping path.
    let mut contents = vec![Object::Reference(
        change.add(Stream::new(Dictionary::new(), b"q\n".to_vec())),
    )];
    if let Ok(old) = dict.get(b"Contents") {
        match editor.resolve(old) {
            Some(Object::Array(items)) => contents.extend_from_slice(items),
            Some(Object::Stream(_)) => contents.push(old.clone()),
            Some(Object::Null) => {}
            _ => return Err(invalid("Invalid page contents")),
        }
    }
    let mut turn = String::new();
    if rotation != 0 && d.get(b"F").and_then(Object::as_i64).unwrap_or(0) & 16 != 0 {
        let [l, b, r, t]: [f32; 4] = numbers(editor.get(d, b"Rect"))
            .try_into()
            .map_err(|_| invalid("Missing annotation bounds"))?;
        let (ax, ay) = (l.min(r), b.max(t));
        turn = match rotation {
            90 => format!("0 1 -1 0 {} {} cm ", ax + ay, ay - ax),
            180 => format!("-1 0 0 -1 {} {} cm ", ax * 2., ay * 2.),
            270 => format!("0 -1 1 0 {} {} cm ", ax - ay, ay + ax),
            _ => String::new(),
        }
    }
    let draw = format!("\nQ q {turn}{sx} 0 0 {sy} {x} {y} cm /{name} Do Q\n");
    contents.push(
        change
            .add(Stream::new(Dictionary::new(), draw.into_bytes()))
            .into(),
    );
    dict.set("Contents", contents);
    change.set(page_id, dict);
    Ok(())
}
