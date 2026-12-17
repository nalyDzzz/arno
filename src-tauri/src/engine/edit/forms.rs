// SPDX-License-Identifier: GPL-3.0-or-later
use super::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FieldKind {
    Text,
    Checkbox,
    Radio,
    Combo,
    List,
    Button,
    Signature,
    Unknown,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FormOption {
    pub value: String,
    pub label: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FormField {
    pub id: String,
    pub name: String,
    pub rect: Rect,
    pub kind: FieldKind,
    pub value: String,
    pub options: Vec<FormOption>,
    pub read_only: bool,
    pub required: bool,
    pub multiline: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_length: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub export_value: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checked: Option<bool>,
}

struct Widget {
    key: ObjectId,
    owner: ObjectId,
    page: u32,
    field: FormField,
    flags: i64,
    default_value: String,
    font_size: f32,
}

fn reference(dict: &Dictionary, key: &[u8]) -> Option<ObjectId> {
    dict.get(key).ok()?.as_reference().ok()
}

impl Editor {
    fn catalog_id(&self) -> Result<ObjectId> {
        reference(&self.file.new_document.trailer, b"Root")
            .ok_or_else(|| invalid("Missing catalog"))
    }

    fn form(&self) -> Result<Option<&Dictionary>> {
        let catalog = self.dict(self.catalog_id()?)?;
        let Some(obj) = self.get(catalog, b"AcroForm") else {
            return Ok(None);
        };
        let form = obj.as_dict().map_err(AppError::internal)?;
        if form.has(b"XFA") {
            return Err(AppError::new(
                ErrorCode::UnsupportedXfa,
                "XFA forms are not supported",
            ));
        }
        Ok(Some(form))
    }

    fn set_form(&self, change: &mut Change, mut form: Dictionary) -> Result<()> {
        form.set("NeedAppearances", false);
        let root = self.catalog_id()?;
        let mut catalog = self.dict(root)?.clone();
        if let Some(key) = reference(&catalog, b"AcroForm") {
            change.set(key, form);
        } else {
            catalog.set("AcroForm", form);
            change.set(root, catalog);
        }
        Ok(())
    }

    fn widgets(&self, page: u32, display: Option<Display>) -> Result<Vec<Widget>> {
        let mut result = Vec::new();
        for obj in self.annots(page)? {
            let Some(dict) = self.resolve(obj).and_then(|o| o.as_dict().ok()) else {
                continue;
            };
            if self.get(dict, b"Subtype").and_then(|o| o.as_name().ok()) != Some(b"Widget") {
                continue;
            }
            let key = obj
                .as_reference()
                .map_err(|_| unsupported("Direct form widget"))?;
            result.push(self.widget(page, key, dict, display)?);
        }
        Ok(result)
    }

    fn widget(
        &self,
        page: u32,
        key: ObjectId,
        dict: &Dictionary,
        display: Option<Display>,
    ) -> Result<Widget> {
        use FieldKind::*;
        // /V, /Ff, /DA etc. can live on any ancestor. The nearest named
        // field owns /V, while each widget controls its own /AS and /AP.
        let mut chain = vec![(key, dict)];
        let mut current = dict;
        while let Some(parent) = reference(current, b"Parent") {
            if chain.len() >= 64 || chain.iter().any(|(id, _)| *id == parent) {
                return Err(invalid("Invalid field tree"));
            }
            current = self.dict(parent)?;
            chain.push((parent, current));
        }
        let owner = chain
            .iter()
            .find(|(_, d)| d.has(b"T"))
            .map(|v| v.0)
            .unwrap_or_else(|| reference(dict, b"Parent").unwrap_or(key));
        let get = |k: &[u8]| chain.iter().find_map(|(_, d)| self.get(d, k));
        let name = chain
            .iter()
            .rev()
            .filter_map(|(_, d)| self.get(d, b"T").map(string_value))
            .collect::<Vec<_>>()
            .join(".");
        let flags = get(b"Ff").and_then(|o| o.as_i64().ok()).unwrap_or(0);
        let has = |bit: u32| flags & (1i64 << bit) != 0;
        let kind = match get(b"FT").and_then(|o| o.as_name().ok()) {
            Some(b"Tx") => Text,
            Some(b"Btn") if has(16) => Button,
            Some(b"Btn") if has(15) => Radio,
            Some(b"Btn") => Checkbox,
            Some(b"Ch") if has(17) => Combo,
            Some(b"Ch") => List,
            Some(b"Sig") => Signature,
            _ => Unknown,
        };
        let state = self.get(dict, b"AS").map(string_value);
        let export_value = if matches!(kind, Checkbox | Radio) {
            let on_state = self
                .get(dict, b"AP")
                .and_then(|o| self.get(o.as_dict().ok()?, b"N"))
                .and_then(|o| o.as_dict().ok())
                .and_then(|d| d.iter().find(|(k, _)| k.as_slice() != b"Off"))
                .map(|(key, _)| String::from_utf8_lossy(key).into_owned());
            Some(
                on_state
                    .or_else(|| state.clone().filter(|v| v != "Off"))
                    .unwrap_or_else(|| "Yes".into()),
            )
        } else {
            None
        };
        let fallback = if export_value.is_some() { "Off" } else { "" };
        let value = get(b"V")
            .map(string_value)
            .or_else(|| state.clone())
            .unwrap_or_else(|| fallback.into());
        let default_value = get(b"DV")
            .map(string_value)
            .unwrap_or_else(|| fallback.into());
        let checked = export_value
            .as_ref()
            .map(|export| state.as_ref().unwrap_or(&value) == export);
        let options = get(b"Opt")
            .and_then(|o| o.as_array().ok())
            .into_iter()
            .flatten()
            .filter_map(|o| {
                let o = self.resolve(o)?;
                if let Object::Array(pair) = o {
                    Some(FormOption {
                        value: string_value(self.resolve(pair.first()?)?),
                        label: string_value(self.resolve(pair.get(1)?)?),
                    })
                } else {
                    let value = string_value(o);
                    Some(FormOption {
                        label: value.clone(),
                        value,
                    })
                }
            })
            .collect();
        let max_length = get(b"MaxLen")
            .and_then(|o| usize::try_from(o.as_i64().ok()?).ok())
            .filter(|n| *n > 0);
        let font_size = get(b"DA")
            .map(string_value)
            .and_then(|s| {
                s.split_whitespace()
                    .collect::<Vec<_>>()
                    .windows(2)
                    .find(|w| w[1] == "Tf")?[0]
                    .parse::<f32>()
                    .ok()
            })
            .filter(|s| (1.0..=500.).contains(s))
            .unwrap_or(12.);
        let rect = display
            .map(|d| display_rect(d, self.get(dict, b"Rect")))
            .unwrap_or(Rect {
                x: 0.,
                y: 0.,
                width: 0.,
                height: 0.,
            });
        let field = FormField {
            id: self.public_id(page, key),
            name,
            rect,
            kind,
            value,
            options,
            read_only: has(0)
                || matches!(kind, Button | Signature | Unknown)
                || (kind == List && has(21)),
            required: has(1),
            multiline: kind == Text && has(12),
            max_length,
            group_id: (kind == Radio || owner != key).then(|| object_id(owner)),
            export_value,
            checked,
        };
        Ok(Widget {
            key,
            owner,
            page,
            field,
            flags,
            default_value,
            font_size,
        })
    }
}

impl Widget {
    fn validate(&self, value: &str) -> Result<()> {
        use FieldKind::*;
        if self.field.read_only {
            return Err(invalid("Field is read-only"));
        }
        if value.len() > 65536
            || value.contains('\0')
            || self
                .field
                .max_length
                .is_some_and(|max| value.chars().count() > max)
        {
            return Err(invalid("Invalid field value or length"));
        }
        if self.field.kind == Text && !self.field.multiline && value.contains(['\r', '\n']) {
            return Err(invalid("Single-line field"));
        }
        if matches!(self.field.kind, List | Combo)
            && !value.is_empty()
            && self.flags & (1 << 18) == 0
            && !self.field.options.iter().any(|o| o.value == value)
        {
            return Err(invalid("Unknown choice"));
        }
        Ok(())
    }

    fn dimensions(&self, editor: &Editor, d: &Dictionary) -> Result<(f32, f32)> {
        let [x, y, u, v]: [f32; 4] = numbers(editor.get(d, b"Rect"))
            .try_into()
            .map_err(|_| invalid("Invalid widget bounds"))?;
        let (w, h) = ((u - x).abs(), (v - y).abs());
        if w <= 0. || h <= 0. || w > 1e6 || h > 1e6 {
            return Err(invalid("Invalid widget size"));
        }
        Ok((w, h))
    }

    fn appearance(
        &self,
        editor: &Editor,
        change: &mut Change,
        d: &mut Dictionary,
        value: &str,
    ) -> Result<()> {
        let (w, h) = self.dimensions(editor, d)?;
        let mk = editor.get(d, b"MK").and_then(|o| o.as_dict().ok());
        let mut ops = String::new();
        if let Some(mk) = mk {
            if let Some(color) = editor.get(mk, b"BG") {
                let rgb = appearance::rgb(annotations::color(&numbers(Some(color))));
                ops += &format!("{rgb} rg 0 0 {w} {h} re f ");
            }
            if let Some(color) = editor.get(mk, b"BC") {
                let rgb = appearance::rgb(annotations::color(&numbers(Some(color))));
                ops += &format!("{rgb} RG .5 .5 {} {} re S ", w - 1., h - 1.);
            }
        }
        if let Some(export) = &self.field.export_value {
            let state = if value == export {
                export.as_str()
            } else {
                "Off"
            };
            d.set("AS", Object::Name(state.as_bytes().to_vec()));
            // Preserve the author's graphics whenever the named state exists.
            if flatten::selected(editor, d).is_some() {
                return Ok(());
            }
            let off = change.add(appearance::form(w, h, 0, Dictionary::new(), ops.clone()));
            ops += &format!("0 G {w} 0 0 {h} 0 0 cm .1 w .2 .5 m .4 .75 l .8 .2 l S");
            let on = change.add(appearance::form(w, h, 0, Dictionary::new(), ops));
            let mut states = dictionary! {"Off"=>off};
            states.set(export.as_bytes(), on);
            d.set("AP", dictionary! {"N"=>states});
        } else {
            let label = self
                .field
                .options
                .iter()
                .find(|o| o.value == value)
                .map(|o| o.label.as_str())
                .unwrap_or(value);
            let label = if self.field.kind == FieldKind::Text && self.flags & (1 << 13) != 0 {
                "*".repeat(label.chars().count())
            } else {
                label.replace("\r\n", "\n").replace('\r', "\n")
            };
            let size = self.font_size.min((h - 2.).max(1.));
            let y = if self.field.multiline {
                size + 1.
            } else {
                (h + size * 0.7) / 2.
            };
            let mut resources = Dictionary::new();
            ops += "0 g ";
            ops += &appearance::text(&mut resources, &label, size, y)?;
            let ap = change.add(appearance::form(w, h, 0, resources, ops));
            d.set("AP", dictionary! {"N"=>ap});
        }
        Ok(())
    }

    fn fill(&self, editor: &Editor, change: &mut Change, value: &str) -> Result<()> {
        self.validate(value)?;
        let mut owner = change.dict(editor, self.owner)?;
        owner.set(
            "V",
            if self.field.export_value.is_some() {
                Object::Name(value.as_bytes().to_vec())
            } else {
                text_string(value)
            },
        );
        if matches!(self.field.kind, FieldKind::Combo | FieldKind::List) {
            owner.remove(b"I");
            if let Some(index) = self.field.options.iter().position(|o| o.value == value) {
                owner.set("I", vec![Object::Integer(index as i64)]);
            }
        }
        owner.remove(b"RV");
        change.set(self.owner, owner);
        let mut d = change.dict(editor, self.key)?;
        if self.key != self.owner {
            d.remove(b"V");
        }
        self.appearance(editor, change, &mut d, value)?;
        change.set(self.key, d);
        change.pages.insert(self.page);
        Ok(())
    }
}

impl Document {
    fn fill(&mut self, mut target: Option<(u32, String, String)>) -> Result<EditResult> {
        require(self.permissions.fill_forms)?;
        if let Some((page, _, _)) = &target {
            self.page(*page)?;
        }
        let editor = self.editor()?;
        let form = editor.form()?.ok_or_else(|| unsupported("No AcroForm"))?;
        let mut change = editor.change(if target.is_some() {
            "Fill form field"
        } else {
            "Reset form"
        });
        // PDFium exposes choice labels. Resolve the submitted label to
        // the actual export value, rejecting ambiguous choices.
        let owner = if let Some((page, id, value)) = &mut target {
            let widget = editor
                .widgets(*page, None)?
                .into_iter()
                .find(|w| w.field.id == *id)
                .ok_or_else(|| invalid("Unknown widget"))?;
            let mut matches = widget.field.options.iter().filter(|o| o.label == *value);
            if let Some(choice) = matches.next() {
                if matches.next().is_some() {
                    return Err(invalid("Ambiguous choice label"));
                }
                *value = choice.value.clone();
            }
            if let Some(export) = widget.field.export_value
                && value == "On"
            {
                *value = export;
            }
            Some(widget.owner)
        } else {
            None
        };
        // A merged widget/field without kids is local to the requested page.
        let only = match (&target, owner) {
            (Some((page, _, _)), Some(key)) if !editor.dict(key)?.has(b"Kids") => Some(*page),
            _ => None,
        };
        let mut matched = false;
        let range = only
            .map(|page| page..page + 1)
            .unwrap_or(0..editor.pages.len() as u32);
        for page in range {
            for w in editor.widgets(page, None)? {
                let value = match &target {
                    Some((_, _, value)) if owner == Some(w.owner) => value,
                    Some(_) => continue,
                    None if w.field.read_only => continue,
                    None => &w.default_value,
                };
                matched |= w
                    .field
                    .export_value
                    .as_ref()
                    .is_none_or(|s| s == value || value == "Off");
                if w.field.value == *value
                    && w.field
                        .export_value
                        .as_ref()
                        .is_none_or(|v| w.field.checked == Some(v == value))
                {
                    continue;
                }
                w.fill(editor, &mut change, value)?;
            }
        }
        if target.is_some() && !matched {
            return Err(invalid("Unknown button export value"));
        }
        editor.set_form(&mut change, form.clone())?;
        self.commit(change)
    }
}

impl Engine {
    pub async fn list_form_fields(&self, id: DocId, page: u32) -> Result<Vec<FormField>> {
        self.document(id, move |doc| doc.list(page, true).map(|v| v.1))
            .await
    }
    pub async fn set_form_value(
        &self,
        doc_id: DocId,
        page: u32,
        id: String,
        value: String,
    ) -> Result<EditResult> {
        self.document(doc_id, move |doc| doc.fill(Some((page, id, value))))
            .await
    }
    pub async fn reset_form(&self, id: DocId) -> Result<EditResult> {
        self.document(id, |doc| doc.fill(None)).await
    }
    pub async fn flatten_form(&self, id: DocId, page: Option<u32>) -> Result<EditResult> {
        self.document(id, move |doc| doc.flatten_form(page)).await
    }
}

// Remove a flattened widget from its parent. Prune empty ancestors but
// retain siblings, including other pages' widgets of the same field.
fn detach(
    editor: &Editor,
    change: &mut Change,
    mut key: ObjectId,
    removed: &mut BTreeSet<ObjectId>,
) -> Result<()> {
    for _ in 0..64 {
        removed.insert(key);
        let Some(parent) = reference(editor.dict(key)?, b"Parent") else {
            return Ok(());
        };
        let mut dict = change.dict(editor, parent)?;
        let mut kids = editor
            .get(&dict, b"Kids")
            .and_then(|o| o.as_array().ok())
            .cloned()
            .ok_or_else(|| invalid("Invalid parent field"))?;
        kids.retain(|k| k.as_reference().ok() != Some(key));
        if !kids.is_empty() {
            dict.set("Kids", kids);
            change.set(parent, dict);
            return Ok(());
        }
        key = parent;
    }
    Err(invalid("Invalid field hierarchy"))
}
impl Document {
    fn flatten_form(&mut self, page: Option<u32>) -> Result<EditResult> {
        require(self.permissions.modify && self.permissions.fill_forms)?;
        if let Some(index) = page {
            self.page(index)?;
        }
        let editor = self.editor()?;
        let mut form = editor
            .form()?
            .ok_or_else(|| unsupported("No AcroForm"))?
            .clone();
        let mut change = editor.change("Flatten form");
        let mut removed = BTreeSet::new();
        for index in 0..editor.pages.len() as u32 {
            if page.is_some_and(|p| p != index) {
                continue;
            }
            let widgets = editor.widgets(index, None)?;
            if widgets.is_empty() {
                continue;
            }
            for w in widgets {
                let mut d = editor.dict(w.key)?.clone();
                let flags = editor
                    .get(&d, b"F")
                    .and_then(|o| o.as_i64().ok())
                    .unwrap_or_default();
                if flags & (1 | 2 | 32) == 0 {
                    if flatten::selected(editor, &d).is_none()
                        && !matches!(
                            w.field.kind,
                            FieldKind::Signature | FieldKind::Button | FieldKind::Unknown
                        )
                    {
                        w.appearance(editor, &mut change, &mut d, &w.field.value)?;
                    }
                    flatten::paint(editor, &mut change, index, &d, 0)?;
                }
                detach(editor, &mut change, w.key, &mut removed)?;
            }
            let mut annots = editor.annots(index)?.to_vec();
            annots.retain(|item| !item.as_reference().is_ok_and(|id| removed.contains(&id)));
            let key = editor.pages[index as usize];
            let mut page_dict = change.dict(editor, key)?;
            page_dict.set("Annots", annots);
            change.set(key, page_dict);
            change.pages.insert(index);
        }
        for name in [b"Fields".as_slice(), b"CO"] {
            if let Some(Object::Array(items)) = editor.get(&form, name) {
                let mut items = items.clone();
                items.retain(|item| !item.as_reference().is_ok_and(|id| removed.contains(&id)));
                form.set(name, items);
            }
        }
        if matches!(form.get(b"Fields"),Ok(Object::Array(fields)) if fields.is_empty()) {
            let root = editor.catalog_id()?;
            let mut catalog = editor.dict(root)?.clone();
            catalog.remove(b"AcroForm");
            change.set(root, catalog);
        } else {
            editor.set_form(&mut change, form)?;
        }
        self.commit(change)
    }
}
