// SPDX-License-Identifier: GPL-3.0-or-later
use super::*;

const MARKUP: [&str; 4] = ["Highlight", "Underline", "StrikeOut", "Squiggly"];
const SUPPORTED: [&str; 11] = [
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

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewAnnotation {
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

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Annotation {
    pub id: String,
    pub subtype: String,
    pub read_only: bool,
    pub rect: Rect,
    pub color: [u8; 3],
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

impl Editor {
    fn annotation(
        &self,
        display: Display,
        dict: &Dictionary,
        id: String,
        direct: bool,
    ) -> Annotation {
        let get = |key: &[u8]| self.get(dict, key);
        let string = |key: &[u8]| get(key).map(string_value).unwrap_or_default();
        let number =
            |key: &[u8], default| get(key).and_then(|o| o.as_float().ok()).unwrap_or(default);
        let coords = |key: &[u8]| points(display, get(key));
        let subtype = string(b"Subtype");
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
        let read_only =
            direct || !SUPPORTED.contains(&subtype.as_str()) || flags & (64 | 128 | 512) != 0;
        Annotation {
            id,
            read_only,
            subtype,
            rect,
            color: color(&numbers(get(b"C"))),
            opacity: number(b"CA", 1.),
            stroke_width: get(b"BS")
                .and_then(|o| o.as_dict().ok())
                .and_then(|bs| bs.get(b"W").ok()?.as_float().ok())
                .unwrap_or(1.),
            contents: string(b"Contents"),
            author: string(b"T"),
            modified: string(b"M"),
            font_size: number(b"RectoFontSize", 12.),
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
                (object_id(key) == id).then_some((i, key))
            })
            .ok_or_else(|| {
                if id.starts_with("direct:") {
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
    fn patch(&mut self, patch: AnnotationPatch) -> Result<()> {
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
            self.color = c;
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
        if !(0.0..=1.).contains(&self.opacity)
            || !(0.05..=200.).contains(&self.stroke_width)
            || !(1.0..=1000.).contains(&self.font_size)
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
            if self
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
            self.color.map(|v| Object::Real(v as f64 / 255.)).to_vec(),
        );
        dict.set("CA", self.opacity);
        dict.set(
            "BS",
            dictionary! {"Type"=>"Border","W"=>self.stroke_width,"S"=>"S"},
        );
        dict.set("Contents", text_string(&self.contents));
        dict.set("T", text_string(&self.author));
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
                dict.set("RectoFontSize", self.font_size);
                dict.set(
                    "DA",
                    Object::string_literal(format!(
                        "/Helv {} Tf {} rg",
                        self.font_size,
                        appearance::rgb(self.color)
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
        let (key, mut dict, mut patch, remove) = match action {
            Action::Create(new) => {
                if !SUPPORTED.contains(&new.subtype.as_str()) {
                    return Err(unsupported_annotation());
                }
                let key = change.add(Object::Null);
                annots.push(key.into());
                let dict = dictionary! {"Type"=>"Annot","Subtype"=>Object::Name(new.subtype.into_bytes()),"F"=>4,
                "P"=>page_id,"NM"=>text_string(&format!("Recto-{}",object_id(key))),"CreationDate"=>text_string(&date())};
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
                annots.remove(i);
                (
                    key,
                    editor.dict(key)?.clone(),
                    AnnotationPatch::default(),
                    Some(flatten),
                )
            }
        };
        let mut a = editor.annotation(display, &dict, object_id(key), false);
        if a.read_only {
            return Err(unsupported_annotation());
        }
        let label = match a.subtype.as_str() {
            "Text" => "note".into(),
            "FreeText" => "text box".into(),
            s => s.to_lowercase(),
        };
        change.label.push_str(&format!(" {label}"));
        if let Some(flatten) = remove {
            if flatten {
                flatten::paint(editor, &mut change, page, &dict, display.rotation)?;
            }
        } else {
            let png = patch.image_png.take();
            a.patch(patch)?;
            if let Some(reply) = &a.in_reply_to {
                let (_, parent) = editor.find(page, reply)?;
                if parent == key {
                    return Err(invalid("An annotation cannot reply to itself"));
                }
                dict.set("IRT", parent);
            }
            a.write(display, &mut dict);
            let ap = appearance::make(editor, &mut change, &a, display, &mut dict, png)?;
            dict.set("AP", dictionary! {"N"=>ap});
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
            let display = doc.geometry(page)?;
            let editor = doc.editor()?;
            // Only indirect entries are mutable. The ordinal among direct
            // entries therefore survives insertion and removal of other notes.
            let mut direct = 0;
            Ok(editor
                .annots(page)?
                .iter()
                .filter_map(|o| {
                    let key = o.as_reference().ok();
                    let id = key.map(object_id).unwrap_or_else(|| {
                        direct += 1;
                        format!("direct:{page}:{direct}")
                    });
                    Some(editor.annotation(
                        display,
                        editor.resolve(o)?.as_dict().ok()?,
                        id,
                        key.is_none(),
                    ))
                })
                .collect())
        })
        .await
    }
    pub async fn create_annotation(
        &self,
        doc_id: DocId,
        page: u32,
        annotation: NewAnnotation,
    ) -> Result<EditResult> {
        self.document(doc_id, move |doc| {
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
