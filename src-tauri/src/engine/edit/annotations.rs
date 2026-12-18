// SPDX-License-Identifier: GPL-3.0-or-later
use super::*;

const MARKUP: [&str; 4] = ["Highlight", "Underline", "StrikeOut", "Squiggly"];
pub(super) const SUPPORTED: [&str; 11] = [
    "Highlight",
    "Underline",
    "StrikeOut",
    "Squiggly",
    "Text",
    "Ink",
    "Square",
    "Circle",
    "Line",
    "FreeText",
    "Stamp",
];

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StampRole {
    Signature,
    Initials,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewAnnotation {
    pub role: Option<StampRole>,
    pub subtype: String,
    #[serde(flatten)]
    pub props: AnnotationPatch,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnnotationPatch {
    pub rect: Option<Rect>,
    pub color: Option<[u8; 3]>,
    pub opacity: Option<f32>,
    pub stroke_width: Option<f32>,
    pub contents: Option<String>,
    pub author: Option<String>,
    pub font_size: Option<f32>,
    pub quads: Option<Vec<Quad>>,
    pub ink_paths: Option<Vec<Vec<Point>>>,
    pub line: Option<[Point; 2]>,
    pub line_endings: Option<[String; 2]>,
    pub icon: Option<String>,
    pub in_reply_to: Option<String>,
    pub image_png: Option<Vec<u8>>,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Editable {
    #[serde(rename = "move")]
    pub movable: bool,
    pub restyle: bool,
    pub contents: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Annotation {
    pub id: String,
    pub subtype: String,
    pub read_only: bool,
    pub editable: Editable,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub locked_reason: Option<&'static str>,
    pub rect: Rect,
    pub color: Option<[u8; 3]>,
    pub opacity: f32,
    pub stroke_width: f32,
    pub contents: String,
    pub author: String,
    pub modified: String,
    pub font_size: f32,
    pub quads: Vec<Quad>,
    pub ink_paths: Vec<Vec<Point>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<[Point; 2]>,
    pub line_endings: [String; 2],
    pub icon: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub in_reply_to: Option<String>,
}

fn unsupported_annotation() -> AppError {
    AppError::new(
        ErrorCode::UnsupportedAnnotation,
        "Unsupported or locked annotation",
    )
}

fn date() -> String {
    let t = time::OffsetDateTime::now_utc();
    format!(
        "D:{:04}{:02}{:02}{:02}{:02}{:02}Z",
        t.year(),
        t.month() as u8,
        t.day(),
        t.hour(),
        t.minute(),
        t.second()
    )
}

pub(super) fn color(data: &[f32]) -> [u8; 3] {
    let rgb = match *data {
        [r, g, b] => [r, g, b],
        [gray] => [gray; 3],
        [c, m, y, k] => [1. - c - k, 1. - m - k, 1. - y - k],
        _ => [0.; 3],
    };
    rgb.map(|v| (v * 255.).round() as u8)
}

pub(super) fn default_style(da: &str) -> (Option<f32>, Option<[u8; 3]>) {
    graphics_style(da, false)
}

pub(super) fn graphics_style(da: &str, stroke: bool) -> (Option<f32>, Option<[u8; 3]>) {
    let mut font = None;
    let mut rgb = None;
    let tokens = da.split_ascii_whitespace().collect::<Vec<_>>();
    for (i, &op) in tokens.iter().enumerate() {
        let count = match (stroke, op) {
            (false, "Tf" | "g") | (true, "w" | "G") => 1,
            (false, "rg") | (true, "RG") => 3,
            (false, "k") | (true, "K") => 4,
            _ => continue,
        };
        if i < count {
            continue;
        }
        let Ok(data) = tokens[i - count..i]
            .iter()
            .map(|v| v.parse::<f32>())
            .collect::<std::result::Result<Vec<_>, _>>()
        else {
            continue;
        };
        if !data.iter().all(|v| v.is_finite()) {
            continue;
        }
        if op == "Tf" || op == "w" {
            font = Some(data[0]);
        } else {
            rgb = Some(color(&data));
        }
    }
    (font, rgb)
}

impl Editor {
    fn access(&self, dict: &Dictionary, subtype: &str) -> (Editable, Option<&'static str>) {
        let flags = self
            .get(dict, b"F")
            .and_then(|o| o.as_i64().ok())
            .unwrap_or(0);
        if !SUPPORTED.contains(&subtype) || flags & (64 | 128 | 512) != 0 {
            return (
                Editable::default(),
                Some("This annotation is locked or unsupported."),
            );
        }
        let foreign = !dict.has(b"RctStyle")
            || dict.has(b"RC")
            || dict.has(b"IC")
            || self
                .get(dict, b"BS")
                .and_then(|o| o.as_dict().ok())
                .is_some_and(|bs| {
                    bs.has(b"D")
                        || bs
                            .get(b"S")
                            .and_then(Object::as_name)
                            .is_ok_and(|s| s != b"S")
                })
            || (subtype == "Stamp" && !dict.has(b"ArnoImage"));
        let contents = !foreign || (subtype != "FreeText" && !dict.has(b"RC"));
        let reason = if !contents {
            Some("Arno can move this annotation but cannot change its text or appearance.")
        } else if foreign {
            Some("Arno preserves the appearance created by another app.")
        } else {
            None
        };
        (
            Editable {
                movable: true,
                restyle: !foreign,
                contents,
            },
            reason,
        )
    }
    fn annotation(&self, display: Display, dict: &Dictionary, id: String) -> Annotation {
        let get = |key: &[u8]| self.get(dict, key);
        let string = |key: &[u8]| get(key).map(string_value).unwrap_or_default();
        let number =
            |key: &[u8], default| get(key).and_then(|o| o.as_float().ok()).unwrap_or(default);
        let coords = |key: &[u8]| points(display, get(key));
        let subtype = string(b"Subtype");
        let (size, rgb) = if subtype == "FreeText" {
            default_style(&string(b"DA"))
        } else {
            (None, None)
        };
        let flags = get(b"F").and_then(|o| o.as_i64().ok()).unwrap_or(0);
        let rect = if flags & 16 != 0 {
            let [x, y, u, v] = numbers(get(b"Rect")).try_into().unwrap_or([0.; 4]);
            let anchor = display.point(x.min(u), y.max(v));
            Rect {
                x: anchor.x,
                y: anchor.y,
                width: (x - u).abs(),
                height: (y - v).abs(),
            }
        } else {
            display_rect(display, get(b"Rect"))
        };
        let endings = get(b"LE").and_then(|o| o.as_array().ok());
        let (editable, locked_reason) = self.access(dict, &subtype);
        Annotation {
            id,
            read_only: !editable.movable,
            editable,
            locked_reason,
            subtype,
            rect,
            color: Some(rgb.unwrap_or_else(|| color(&numbers(get(b"C"))))),
            opacity: number(b"CA", 1.),
            stroke_width: get(b"BS")
                .and_then(|o| o.as_dict().ok())
                .and_then(|bs| bs.get(b"W").ok()?.as_float().ok())
                .unwrap_or(1.),
            contents: string(b"Contents"),
            author: string(b"T"),
            modified: string(b"M"),
            font_size: size.unwrap_or_else(|| number(b"ArnoFontSize", 12.)),
            quads: coords(b"QuadPoints").as_chunks::<4>().0.to_vec(),
            ink_paths: get(b"InkList")
                .and_then(|o| o.as_array().ok())
                .into_iter()
                .flatten()
                .map(|path| points(display, self.resolve(path)))
                .collect(),
            line: coords(b"L").try_into().ok(),
            line_endings: std::array::from_fn(|i| {
                endings
                    .and_then(|v| v.get(i))
                    .map(string_value)
                    .unwrap_or_else(|| "None".into())
            }),
            icon: string(b"Name"),
            in_reply_to: dict
                .get(b"IRT")
                .ok()
                .and_then(|o| o.as_reference().ok())
                .map(object_id),
        }
    }
    fn find(&self, page: u32, id: &str) -> Result<(usize, ObjectId)> {
        self.annots(page)?
            .iter()
            .enumerate()
            .find_map(|(i, o)| {
                let key = o.as_reference().ok()?;
                (self.public_id(page, key) == id).then_some((i, key))
            })
            .ok_or_else(|| {
                if id.starts_with("slot:") {
                    unsupported_annotation()
                } else {
                    invalid("Unknown annotation")
                }
            })
    }
}

fn points(display: Display, array: Option<&Object>) -> Vec<Point> {
    numbers(array)
        .as_chunks::<2>()
        .0
        .iter()
        .map(|v| display.point(v[0], v[1]))
        .collect()
}
fn to_array(display: Display, points: impl IntoIterator<Item = Point>) -> Vec<Object> {
    points
        .into_iter()
        .flat_map(|p| {
            let p = display.user(p);
            [p.x.into(), p.y.into()]
        })
        .collect()
}

impl Annotation {
    fn patch(&mut self, patch: AnnotationPatch, foreign: bool) -> Result<()> {
        let r = patch.rect.unwrap_or(self.rect);
        if !valid_rect(r) {
            return Err(invalid("Invalid annotation rectangle"));
        }
        if r != self.rect && valid_rect(self.rect) {
            let old = self.rect;
            for p in self
                .quads
                .iter_mut()
                .flatten()
                .chain(self.ink_paths.iter_mut().flatten())
                .chain(self.line.iter_mut().flatten())
            {
                p.x = r.x + (p.x - old.x) * r.width / old.width;
                p.y = r.y + (p.y - old.y) * r.height / old.height;
            }
        }
        self.rect = r;
        if let Some(c) = patch.color {
            self.color = Some(c);
        }
        if let Some(v) = patch.opacity {
            self.opacity = v;
        }
        if let Some(v) = patch.stroke_width {
            self.stroke_width = v;
        }
        if let Some(v) = patch.font_size {
            self.font_size = v;
        }
        if let Some(s) = patch.author {
            self.author = s;
        }
        if let Some(s) = patch.contents {
            self.contents = s;
        }
        if let Some(s) = patch.icon {
            self.icon = s;
        }
        if let Some(v) = patch.quads {
            self.quads = v;
        }
        if let Some(v) = patch.ink_paths {
            self.ink_paths = v;
        }
        if let Some(v) = patch.line {
            self.line = Some(v);
        }
        if let Some(v) = patch.line_endings {
            self.line_endings = v;
        }
        if let Some(s) = patch.in_reply_to {
            self.in_reply_to = Some(s);
        }
        self.modified = date();
        if !foreign
            && (!(0.0..=1.).contains(&self.opacity)
                || !(0.05..=200.).contains(&self.stroke_width)
                || !(1.0..=1000.).contains(&self.font_size))
            || self.contents.len() > 65536
            || self.author.len() > 4096
            || self.icon.len() > 128
        {
            return Err(invalid("Invalid annotation style or text length"));
        }
        if MARKUP.contains(&self.subtype.as_str()) && self.quads.is_empty() {
            self.quads.push([
                Point { x: r.x, y: r.y },
                Point {
                    x: r.x + r.width,
                    y: r.y,
                },
                Point {
                    x: r.x,
                    y: r.y + r.height,
                },
                Point {
                    x: r.x + r.width,
                    y: r.y + r.height,
                },
            ]);
        }
        if self.subtype == "Ink"
            && (self.ink_paths.is_empty() || self.ink_paths.iter().any(|p| p.len() < 2))
        {
            return Err(invalid("Ink needs a path with at least two points"));
        }
        if self.subtype == "Line" {
            self.line.get_or_insert([
                Point { x: r.x, y: r.y },
                Point {
                    x: r.x + r.width,
                    y: r.y + r.height,
                },
            ]);
            if !foreign
                && self
                    .line_endings
                    .iter()
                    .any(|s| !matches!(s.as_str(), "None" | "OpenArrow" | "ClosedArrow"))
            {
                return Err(unsupported_annotation());
            }
        }
        let mut all = self
            .quads
            .iter()
            .flatten()
            .chain(self.ink_paths.iter().flatten())
            .chain(self.line.iter().flatten());
        if all.clone().count() > 100000 || all.any(|p| !(p.x.abs() <= 1e6 && p.y.abs() <= 1e6)) {
            return Err(invalid("Invalid or oversized annotation path"));
        }
        Ok(())
    }

    fn write(&self, display: Display, dict: &mut Dictionary) {
        let r = self.rect;
        // Sticky notes are fixed-orientation icons in readers that implicitly
        // apply NoZoom and NoRotate. State both flags and anchor the top left.
        let flags = dict.get(b"F").and_then(Object::as_i64).unwrap_or_default();
        let flags = if self.subtype == "Text" {
            flags | 8 | 16
        } else {
            flags
        };
        dict.set("F", flags);
        let [x, y, w, h] = if flags & 16 != 0 {
            let anchor = display.user(Point { x: r.x, y: r.y });
            [anchor.x, anchor.y - r.height, r.width, r.height]
        } else {
            user_box(display, r)
        };
        dict.set(
            "Rect",
            vec![x.into(), y.into(), (x + w).into(), (y + h).into()],
        );
        dict.set(
            "C",
            self.color
                .unwrap_or_default()
                .map(|v| Object::Real(v as f64 / 255.))
                .to_vec(),
        );
        dict.set("CA", self.opacity);
        dict.set(
            "BS",
            dictionary! {"Type"=>"Border","W"=>self.stroke_width,"S"=>"S"},
        );
        dict.set("Contents", text_string(&self.contents));
        dict.set("M", text_string(&self.modified));
        dict.remove(b"RC");
        if MARKUP.contains(&self.subtype.as_str()) {
            dict.set(
                "QuadPoints",
                to_array(display, self.quads.iter().flatten().copied()),
            );
        }
        match self.subtype.as_str() {
            "Ink" => dict.set(
                "InkList",
                self.ink_paths
                    .iter()
                    .map(|p| Object::Array(to_array(display, p.iter().copied())))
                    .collect::<Vec<_>>(),
            ),
            "Line" => {
                dict.set("L", to_array(display, self.line.unwrap()));
                dict.set(
                    "LE",
                    self.line_endings
                        .iter()
                        .map(|v| Object::Name(v.as_bytes().to_vec()))
                        .collect::<Vec<_>>(),
                );
            }
            "Text" => dict.set(
                "Name",
                Object::Name(if self.icon.is_empty() {
                    b"Note".to_vec()
                } else {
                    self.icon.as_bytes().to_vec()
                }),
            ),
            "FreeText" => {
                dict.set("ArnoFontSize", self.font_size);
                dict.set(
                    "DA",
                    Object::string_literal(format!(
                        "/Helv {} Tf {} rg",
                        self.font_size,
                        appearance::rgb(self.color.unwrap_or_default())
                    )),
                );
            }
            _ => {}
        }
    }
}

enum Action {
    Create(NewAnnotation),
    Update(String, AnnotationPatch),
    Delete(String),
    Flatten(String),
}

impl Document {
    // Only called on a private copy after flatten_form has removed all
    // non-signature widgets. Paint in array order, including imported APs.
    pub(super) fn flatten_comments(&mut self) -> Result<()> {
        let editor = self
            .editor
            .as_ref()
            .ok_or_else(|| invalid("Missing snapshot"))?;
        let mut change = editor.change("Flatten annotations");
        for page in 0..editor.pages.len() as u32 {
            let annots = editor.annots(page)?;
            if annots.is_empty() {
                continue;
            }
            if !editor.only_signature_widgets(page)? {
                return Err(unsupported("Cannot flatten a widget without its form"));
            }
            let mut keep = Vec::new();
            let display = self.geometry(page)?;
            for obj in annots {
                let mut d = editor
                    .resolve(obj)
                    .and_then(|o| o.as_dict().ok())
                    .cloned()
                    .ok_or_else(|| invalid("Invalid annotation"))?;
                let kind = editor
                    .get(&d, b"Subtype")
                    .map(string_value)
                    .unwrap_or_default();
                if kind == "Widget" {
                    keep.push(obj.clone());
                    continue;
                }
                require(self.permissions.annotate)?;
                if kind == "Popup" || (kind == "Link" && !d.has(b"AP")) {
                    continue;
                }
                if !d.has(b"AP") && SUPPORTED.contains(&kind.as_str()) && kind != "Stamp" {
                    let mut a = editor.annotation(display, &d, String::new());
                    if kind == "Text" && !d.has(b"C") {
                        a.color = Some([255, 255, 0]);
                    }
                    a.patch(AnnotationPatch::default(), false)?;
                    let key = appearance::make(editor, &mut change, &a, display, &mut d, None)?;
                    d.set("AP", dictionary! {"N"=>key});
                }
                flatten::paint(editor, &mut change, page, &d, display.rotation)?;
            }
            if keep.len() != annots.len() {
                let key = editor.pages[page as usize];
                let mut d = change.dict(editor, key)?;
                d.set("Annots", keep);
                change.set(key, d);
                change.pages.insert(page);
            }
        }
        self.commit(change)?;
        Ok(())
    }

    fn annotation_action(&mut self, page: u32, action: Action) -> Result<EditResult> {
        require(
            self.permissions.annotate
                && (!matches!(action, Action::Flatten(_)) || self.permissions.modify),
        )?;
        let display = self.geometry(page)?;
        let editor = self.editor()?;
        let page_id = editor.pages[page as usize];
        let mut annots = editor.annots(page)?.to_vec();
        let mut change = editor.change("");
        let updating = matches!(action, Action::Update(..));
        let (key, mut dict, mut patch, remove) = match action {
            Action::Create(new) => {
                if !SUPPORTED.contains(&new.subtype.as_str()) {
                    return Err(unsupported_annotation());
                }
                let key = change.add(Object::Null);
                annots.push(key.into());
                let mut dict = dictionary! {"Type"=>"Annot","Subtype"=>Object::Name(new.subtype.into_bytes()),"F"=>4,
                "P"=>page_id,"NM"=>text_string(&format!("Arno-{}",object_id(key))),"CreationDate"=>text_string(&date())};
                if let Some(role) = new.role {
                    if dict.get(b"Subtype").and_then(Object::as_name).ok() != Some(b"Stamp") {
                        return Err(invalid("Only stamps can be signatures or initials"));
                    }
                    dict.set(
                        "Subj",
                        text_string(match role {
                            StampRole::Signature => "Signature",
                            StampRole::Initials => "Initials",
                        }),
                    );
                }
                change.label = "Add".into();
                (key, dict, new.props, None)
            }
            Action::Update(id, patch) => {
                let (_, key) = editor.find(page, &id)?;
                change.label = "Edit".into();
                (key, editor.dict(key)?.clone(), patch, None)
            }
            Action::Delete(ref id) | Action::Flatten(ref id) => {
                let (i, key) = editor.find(page, id)?;
                let flatten = matches!(action, Action::Flatten(_));
                change.label = if flatten { "Flatten" } else { "Delete" }.into();
                change.removes_content = true;
                annots.remove(i);
                let mut removed = BTreeSet::from([key]);
                let mut descendants: BTreeMap<ObjectId, Vec<ObjectId>> = BTreeMap::new();
                for &id in std::iter::once(&key).chain(annots.iter().filter_map(|obj| {
                    if let Object::Reference(id) = obj {
                        Some(id)
                    } else {
                        None
                    }
                })) {
                    let Ok(dict) = editor.dict(id) else { continue };
                    if let Ok(popup) = dict.get(b"Popup").and_then(Object::as_reference)
                        && editor.dict(popup).is_ok_and(|d| {
                            d.get(b"Subtype").and_then(Object::as_name).ok() == Some(b"Popup")
                        })
                    {
                        descendants.entry(id).or_default().push(popup);
                    }
                    let kind = dict
                        .get(b"Subtype")
                        .and_then(Object::as_name)
                        .unwrap_or_default();
                    if kind == b"Widget" {
                        continue;
                    }
                    let link = if kind == b"Popup" {
                        b"Parent".as_slice()
                    } else {
                        b"IRT"
                    };
                    if let Ok(parent) = dict.get(link).and_then(Object::as_reference) {
                        descendants.entry(parent).or_default().push(id);
                    }
                }
                let mut todo = vec![key];
                while let Some(id) = todo.pop() {
                    for child in descendants.remove(&id).unwrap_or_default() {
                        if removed.insert(child) {
                            todo.push(child);
                        }
                    }
                }
                annots.retain(|obj| !obj.as_reference().is_ok_and(|id| removed.contains(&id)));
                (
                    key,
                    editor.dict(key)?.clone(),
                    AnnotationPatch::default(),
                    Some(flatten),
                )
            }
        };
        let mut a = editor.annotation(display, &dict, editor.public_id(page, key));
        if a.read_only {
            return Err(unsupported_annotation());
        }
        let label = match a.subtype.as_str() {
            "Text" => "note".into(),
            "FreeText" => "text box".into(),
            "Stamp" => match editor.get(&dict, b"Subj").map(string_value).as_deref() {
                Some(role @ ("Signature" | "Initials")) => {
                    if updating && patch.rect.is_some() {
                        change.label = "Move".into();
                    }
                    role.to_lowercase()
                }
                _ => "stamp".into(),
            },
            s => s.to_lowercase(),
        };
        change.label.push_str(&format!(" {label}"));
        if let Some(flatten) = remove {
            if flatten {
                flatten::paint(editor, &mut change, page, &dict, display.rotation)?;
            }
        } else {
            let foreign = updating && !a.editable.restyle;
            if foreign
                && (patch.color.is_some()
                    || patch.opacity.is_some()
                    || patch.stroke_width.is_some()
                    || patch.font_size.is_some()
                    || patch.quads.is_some()
                    || patch.ink_paths.is_some()
                    || patch.line.is_some()
                    || patch.line_endings.is_some()
                    || patch.icon.is_some()
                    || patch.image_png.is_some()
                    || (patch.contents.is_some() && !a.editable.contents))
            {
                return Err(unsupported_annotation());
            }
            let patch_reply = patch.in_reply_to.is_some();
            let author = patch.author.is_some();
            let contents = patch.contents.is_some();
            let png = patch.image_png.take();
            a.patch(patch, foreign)?;
            if let Some(reply) = &a.in_reply_to
                && (!dict.has(b"IRT") || patch_reply)
            {
                let (_, parent) = editor.find(page, reply)?;
                if parent == key {
                    return Err(invalid("An annotation cannot reply to itself"));
                }
                dict.set("IRT", parent);
            }
            // Preserve existing /T objects verbatim on unrelated edits.
            if author {
                if a.author.trim().is_empty() {
                    dict.remove(b"T");
                } else {
                    dict.set("T", text_string(&a.author));
                }
            }
            if foreign {
                // A normal appearance maps to Rect. Preserve the exact stream,
                // its resources, rich text, fills and border style.
                let mut geometry = dict.clone();
                a.write(display, &mut geometry);
                for k in ["Rect", "QuadPoints", "InkList", "L", "M"] {
                    if let Ok(value) = geometry.get(k.as_bytes()) {
                        dict.set(k, value.clone());
                    }
                }
                if contents {
                    dict.set("Contents", text_string(&a.contents));
                }
            } else {
                a.write(display, &mut dict);
                // PDFium does not expose /LE or /BS and cannot read /C with an AP.
                let style = serde_json::to_string(&(a.color, a.stroke_width, &a.line_endings))
                    .map_err(|_| invalid("Invalid style"))?;
                dict.set("RctStyle", text_string(&style));
                let ap = appearance::make(editor, &mut change, &a, display, &mut dict, png)?;
                dict.set("AP", dictionary! {"N"=>ap});
            }
            change.set(key, dict);
        }
        let mut page_dict = change.dict(editor, page_id)?;
        page_dict.set("Annots", annots);
        change.set(page_id, page_dict);
        change.pages.insert(page);
        let mut result = self.commit(change)?;
        result.annotation_id = Some(a.id);
        Ok(result)
    }
}

impl Engine {
    pub async fn list_annotations(&self, doc_id: DocId, page: u32) -> Result<Vec<Annotation>> {
        self.document(doc_id, move |doc| {
            let (mut list, _) = doc.list(page, false)?;
            // PDFium cannot inspect nested border styles or distinguish direct
            // objects. Resolve those against the same object table used for edits.
            if list.iter().any(|a| !a.read_only) {
                let permitted = doc.permissions.annotate && !doc.needs_repair;
                let editor = if permitted { doc.editor().ok() } else { None };
                let objects: BTreeMap<_, _> = editor
                    .into_iter()
                    .flat_map(|e| {
                        e.annots(page)
                            .unwrap_or_default()
                            .iter()
                            .filter_map(move |o| {
                                let key = o.as_reference().ok()?;
                                Some((e.public_id(page, key), e.dict(key).ok()?))
                            })
                    })
                    .collect();
                for a in &mut list {
                    if !permitted {
                        a.locked_reason = Some("This document does not allow annotation changes.");
                    } else if let (Some(e), Some(dict)) = (editor, objects.get(&a.id)) {
                        (a.editable, a.locked_reason) = e.access(dict, &a.subtype);
                    }
                    a.read_only = !a.editable.movable;
                }
            }
            Ok(list)
        })
        .await
    }
    pub async fn create_annotation(
        &self,
        doc_id: DocId,
        page: u32,
        annotation: NewAnnotation,
    ) -> Result<EditResult> {
        self.create_annotation_at(doc_id, page, annotation, None)
            .await
    }
    pub(crate) async fn create_annotation_at(
        &self,
        doc_id: DocId,
        page: u32,
        annotation: NewAnnotation,
        expected: Option<(u64, Option<crate::engine::Anchor>)>,
    ) -> Result<EditResult> {
        self.document(doc_id, move |doc| {
            if let Some((revision, anchor)) = expected {
                doc.check_revision(Some(revision))?;
                if let Some(anchor) = anchor
                    && !crate::engine::text::quote(doc, page, &anchor.quote, anchor.occurrence)
                        .is_ok_and(|current| current == anchor)
                {
                    return Err(AppError::new(
                        ErrorCode::DocumentChanged,
                        "The quote changed during approval.",
                    ));
                }
            }
            doc.annotation_action(page, Action::Create(annotation))
        })
        .await
    }
    pub async fn update_annotation(
        &self,
        doc_id: DocId,
        page: u32,
        id: String,
        patch: AnnotationPatch,
    ) -> Result<EditResult> {
        self.document(doc_id, move |doc| {
            doc.annotation_action(page, Action::Update(id, patch))
        })
        .await
    }
    pub async fn delete_annotation(
        &self,
        doc_id: DocId,
        page: u32,
        id: String,
    ) -> Result<EditResult> {
        self.document(doc_id, move |doc| {
            doc.annotation_action(page, Action::Delete(id))
        })
        .await
    }
    pub async fn flatten_annotation(
        &self,
        doc_id: DocId,
        page: u32,
        id: String,
    ) -> Result<EditResult> {
        self.document(doc_id, move |doc| {
            doc.annotation_action(page, Action::Flatten(id))
        })
        .await
    }
}
