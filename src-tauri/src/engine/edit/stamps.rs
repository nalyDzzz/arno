// SPDX-License-Identifier: GPL-3.0-or-later
use super::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Position {
    TopLeft,
    TopCenter,
    TopRight,
    Center,
    BottomLeft,
    BottomCenter,
    BottomRight,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Stamp {
    text: String,
    position: Position,
    font_size: f32,
    color: [u8; 3],
    opacity: f32,
    #[serde(default)]
    rotation: f32,
    start: Option<u32>,
}

pub(super) fn contents(editor: &Editor, page: &Dictionary) -> Result<Vec<Object>> {
    let Ok(obj) = page.get(b"Contents") else {
        return Ok(vec![]);
    };
    match editor.resolve(obj) {
        Some(Object::Stream(_)) => Ok(vec![obj.clone()]),
        Some(Object::Array(items)) => Ok(items.clone()),
        Some(Object::Null) => Ok(vec![]),
        _ => Err(invalid("Invalid page contents")),
    }
}
fn resources(editor: &Editor, page: &Dictionary) -> Result<(Dictionary, Dictionary)> {
    let res = flatten::resources(editor, page)?;
    let objects = if res.has(b"XObject") {
        editor
            .get(&res, b"XObject")
            .and_then(|o| o.as_dict().ok())
            .ok_or_else(|| invalid("Invalid page XObjects"))?
            .clone()
    } else {
        Dictionary::new()
    };
    Ok((res, objects))
}

// Protect our initial save even if the input has unmatched restores.
// Decode operators, so strings, comments and inline images do not count.
fn graphics_stack(editor: &Editor, items: &[Object]) -> Result<(usize, usize)> {
    let mut bytes = Vec::new();
    for item in items {
        let Some(Object::Stream(stream)) = editor.resolve(item) else {
            return Err(invalid("Missing content stream"));
        };
        if stream.dict.has(b"Filter") {
            bytes.extend(
                stream
                    .decompressed_content()
                    .map_err(|_| invalid("Cannot decode page contents"))?,
            );
        } else {
            bytes.extend_from_slice(&stream.content);
        }
        bytes.push(b'\n');
    }
    let mut saves = 1;
    let mut depth = 1;
    for op in lopdf::content::Content::decode(&bytes)
        .map_err(|_| invalid("Cannot parse page contents"))?
        .operations
    {
        match op.operator.as_str() {
            "q" => depth += 1,
            "Q" if depth == 1 => saves += 1,
            "Q" => depth -= 1,
            _ => {}
        }
    }
    Ok((saves, depth))
}

impl Stamp {
    pub(super) fn apply(
        &self,
        doc: &Document,
        editor: &Editor,
        c: &mut Change,
        pages: &[usize],
    ) -> Result<()> {
        use Position::*;
        let size = self.font_size;
        if !(1.0..=1000.).contains(&size)
            || !(0.0..=1.).contains(&self.opacity)
            || !self.rotation.is_finite()
            || self.text.trim().is_empty()
            || self.text.contains('\n')
            || self.text.len() > 4096
        {
            return Err(invalid("Invalid stamp settings"));
        }
        for (n, &index) in pages.iter().enumerate() {
            let page = doc.page(index as u32)?;
            let d = *doc.display(index as u32, &page)?;
            let (w, h) = (page.width().value, page.height().value);
            let number = u64::from(self.start.unwrap_or(1)) + n as u64;
            let text = self
                .text
                .replace("{n}", &number.to_string())
                .replace("{total}", &pages.len().to_string());
            let width = layout::advance(&appearance::encode(&text)?, size);
            let x = match self.position {
                TopLeft | BottomLeft => 18. + width / 2.,
                TopRight | BottomRight => w - 18. - width / 2.,
                _ => w / 2.,
            };
            let y = match self.position {
                TopLeft | TopCenter | TopRight => 18. + size / 2.,
                Center => h / 2.,
                _ => h - 18. - size / 2.,
            };
            let mut local =
                dictionary! {"ExtGState"=>dictionary!{"GS"=>dictionary!{"ca"=>self.opacity}}};
            let (s, cos) = self.rotation.to_radians().sin_cos();
            let text = appearance::text(&mut local, &text, size, size * 0.35)?;
            let ops = format!(
                "/GS gs {} rg {cos:.7} {s:.7} {:.7} {cos:.7} {x} {y} cm 1 0 0 1 {} 0 cm {text}",
                appearance::rgb(self.color),
                -s,
                -width / 2. - 2.
            );
            let form = c.add(appearance::form(w, h, d.rotation, local, ops));
            let key = editor.pages[index];
            let mut dict = c.dict(editor, key)?;
            let (mut res, mut objects) = resources(editor, &dict)?;
            let mut name = format!("RectoStamp{}", form.0);
            while objects.has(name.as_bytes()) {
                name.push('_');
            }
            objects.set(name.as_bytes(), form);
            res.set("XObject", objects);
            dict.set("Resources", res);
            let mut items = contents(editor, &dict)?;
            // Preserve the graphics state even if the original changed the CTM.
            let [left, bottom, ..] = user_box(
                d,
                Rect {
                    x: 0.,
                    y: 0.,
                    width: w,
                    height: h,
                },
            );
            let marker = dictionary! {"RectoStamp"=>Object::Name(name.as_bytes().to_vec())};
            let (saves, restores) = graphics_stack(editor, &items)?;
            items.insert(
                0,
                c.add(Stream::new(marker.clone(), b"q\n".repeat(saves)))
                    .into(),
            );
            let ops = format!(
                "\n{}q 1 0 0 1 {left} {bottom} cm /{name} Do Q\n",
                "Q ".repeat(restores)
            );
            items.push(c.add(Stream::new(marker, ops.into_bytes())).into());
            dict.set("Contents", items);
            c.set(key, dict);
            c.pages.insert(index as u32);
        }
        Ok(())
    }
}

pub(super) fn remove(editor: &Editor, c: &mut Change, index: usize) -> Result<()> {
    let key = editor.pages[index];
    let mut page = c.dict(editor, key)?;
    let mut items = contents(editor, &page)?;
    let mut removed = BTreeSet::new();
    items.retain(|obj| {
        if let Some(Object::Stream(s)) = editor.resolve(obj)
            && let Ok(name) = s.dict.get(b"RectoStamp").and_then(Object::as_name)
            && name.starts_with(b"RectoStamp")
        {
            removed.insert(name.to_vec());
            return false;
        }
        true
    });
    if !removed.is_empty() {
        let (mut res, mut objects) = resources(editor, &page)?;
        for name in removed {
            objects.remove(&name);
        }
        res.set("XObject", objects);
        page.set("Resources", res);
        page.set("Contents", items);
        c.set(key, page);
        c.pages.insert(index as u32);
    }
    Ok(())
}
