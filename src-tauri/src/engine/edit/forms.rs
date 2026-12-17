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

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FormOption {
    pub value: String,
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FormField {
    pub tab_order: u64,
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
    color: [u8; 3],
    alignment: i64,
    list_font: Option<Object>,
    top: usize,
}

fn reference(dict: &Dictionary, key: &[u8]) -> Option<ObjectId> {
    dict.get(key).ok()?.as_reference().ok()
}

impl Editor {
    pub(super) fn catalog_id(&self) -> Result<ObjectId> {
        reference(&self.file.new_document.trailer, b"Root")
            .ok_or_else(|| invalid("Missing catalog"))
    }

    pub(super) fn form(&self) -> Result<Option<&Dictionary>> {
        let catalog = self.dict(self.catalog_id()?)?;
        let Some(obj) = self.get(catalog, b"AcroForm") else {
            return Ok(None);
        };
        let form = obj
            .as_dict()
            .map_err(|_| invalid("Malformed PDF dictionary"))?;
        if form.has(b"XFA") {
            return Err(AppError::new(
                ErrorCode::UnsupportedXfa,
                "XFA forms are not supported",
            ));
        }
        Ok(Some(form))
    }

    pub(super) fn set_form(&self, change: &mut Change, form: Dictionary) -> Result<()> {
        let root = self.catalog_id()?;
        let mut catalog = change.dict(self, root)?;
        if let Some(key) = reference(&catalog, b"AcroForm") {
            change.set(key, form);
        } else {
            catalog.set("AcroForm", form);
            change.set(root, catalog);
        }
        Ok(())
    }

    pub(super) fn only_signature_widgets(&self, page: u32) -> Result<bool> {
        Ok(self
            .widgets(page, None)?
            .iter()
            .all(|w| w.field.kind == FieldKind::Signature))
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
        let form = self.form()?;
        let inherited = |key: &[u8]| get(key).or_else(|| self.get(form?, key));
        let da = inherited(b"DA").map(string_value).unwrap_or_default();
        let (size, rgb) = annotations::default_style(&da);
        let list_font = (kind == List)
            .then(|| {
                let tokens: Vec<_> = da.split_whitespace().collect();
                let name = tokens.windows(3).rev().find(|t| t[2] == "Tf")?[0].strip_prefix('/')?;
                let dr = inherited(b"DR")?.as_dict().ok()?;
                let fonts = self.get(dr, b"Font")?.as_dict().ok()?;
                let font = fonts.get(name.as_bytes()).ok()?;
                // Only simple fonts can consume the single-byte WinAnsi encoder.
                let dict = self.resolve(font)?.as_dict().ok()?;
                matches!(
                    self.get(dict, b"Subtype")?.as_name().ok()?,
                    b"Type1" | b"TrueType"
                )
                .then(|| font.clone())
            })
            .flatten();
        let font_size = size.filter(|s| (0.0..=500.).contains(s)).unwrap_or(12.);
        let alignment = inherited(b"Q").and_then(|o| o.as_i64().ok()).unwrap_or(0);
        let rect = display
            .map(|d| display_rect(d, self.get(dict, b"Rect")))
            .unwrap_or(Rect {
                x: 0.,
                y: 0.,
                width: 0.,
                height: 0.,
            });
        let field = FormField {
            tab_order: 0,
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
            color: rgb.unwrap_or([0; 3]),
            alignment,
            list_font,
            top: get(b"TI")
                .and_then(|o| usize::try_from(o.as_i64().ok()?).ok())
                .unwrap_or(0),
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
        flatten: bool,
    ) -> Result<()> {
        let (w, h) = self.dimensions(editor, d)?;
        let mk = editor.get(d, b"MK").and_then(|o| o.as_dict().ok());
        let rotation = mk
            .and_then(|m| editor.get(m, b"R"))
            .and_then(|v| v.as_i64().ok())
            .unwrap_or_default()
            .rem_euclid(360) as u16;
        if !rotation.is_multiple_of(90) {
            return Err(invalid("Invalid widget rotation"));
        }
        let (w, h) = if rotation == 90 || rotation == 270 {
            (h, w)
        } else {
            (w, h)
        };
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
            let mut ap = editor
                .get(d, b"AP")
                .and_then(|o| o.as_dict().ok())
                .cloned()
                .unwrap_or_default();
            let mut states = editor
                .get(&ap, b"N")
                .and_then(|o| o.as_dict().ok())
                .cloned()
                .unwrap_or_default();
            if state != "Off" {
                ops += &format!("0 G {w} 0 0 {h} 0 0 cm .1 w .2 .5 m .4 .75 l .8 .2 l S");
            }
            let mut stream = appearance::form(w, h, rotation, Dictionary::new(), ops);
            stream
                .compress()
                .map_err(|_| invalid("Cannot compress button appearance"))?;
            states.set(state.as_bytes(), change.add(stream));
            ap.set("N", states);
            d.set("AP", ap);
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
            let mut resources = Dictionary::new();
            appearance::font(&mut resources);
            ops += &format!("{} rg ", appearance::rgb(self.color));
            if self.field.kind == FieldKind::List {
                if let Some(font) = &self.list_font {
                    resources.set("Font", dictionary! {"Helv"=>font.clone()});
                }
                let size = if self.font_size == 0. {
                    12.
                } else {
                    self.font_size
                };
                let row = size * 1.2;
                let count = (((h - 2.) / row).floor() as usize).max(1);
                let options = &self.field.options;
                let selected = options.iter().position(|o| o.value == value);
                let mut top = self.top.min(options.len().saturating_sub(count));
                if let Some(i) = selected {
                    top = top.clamp((i + 1).saturating_sub(count), i);
                } else if flatten && !value.is_empty() {
                    return Err(invalid("Unknown list selection"));
                }
                if !flatten {
                    if self.key == self.owner {
                        d.set("TI", top as i64);
                    } else {
                        let mut owner = change.dict(editor, self.owner)?;
                        owner.set("TI", top as i64);
                        change.set(self.owner, owner);
                    }
                }
                ops += &format!("0 0 {w} {h} re W n ");
                for (i, option) in options.iter().enumerate().skip(top).take(count) {
                    let y = 1. + (i - top) as f32 * row;
                    if selected == Some(i) {
                        if flatten
                            && (y + row > h
                                || layout::advance(
                                    &appearance::encode(&option.label.replace(['\r', '\n'], " "))?,
                                    size,
                                ) > w - 4.)
                        {
                            return Err(invalid("The selected option must fit before flattening"));
                        }
                        ops += &format!("q 0.6 0.75 0.86 rg 1 {y} {} {row} re f Q ", w - 2.);
                    }
                    ops += &appearance::text_ops(
                        &option.label.replace(['\r', '\n'], " "),
                        size,
                        y + size * 0.94,
                    )?;
                    ops.push(' ');
                }
            } else {
                let cells = if self.field.kind == FieldKind::Text && self.flags & (1 << 24) != 0 {
                    Some(
                        self.field
                            .max_length
                            .ok_or_else(|| invalid("A comb field needs MaxLen"))?,
                    )
                } else {
                    None
                };
                ops += &layout::Layout {
                    width: w,
                    height: h,
                    font_size: self.font_size,
                    alignment: self.alignment,
                    multiline: self.field.multiline,
                    cells,
                }
                .draw(&label, flatten)?;
            }
            let ap = appearance::store(
                editor,
                change,
                d,
                appearance::form(w, h, rotation, resources, ops),
            )?;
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
        self.appearance(editor, change, &mut d, value, false)?;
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
        let refresh = editor
            .get(form, b"NeedAppearances")
            .and_then(|o| o.as_bool().ok())
            == Some(true);
        let only = match (&target, owner) {
            (Some((page, _, _)), Some(key)) if !refresh && !editor.dict(key)?.has(b"Kids") => {
                Some(*page)
            }
            _ => None,
        };
        let mut matched = false;
        let range = only
            .map(|page| page..page + 1)
            .unwrap_or(0..editor.pages.len() as u32);
        for page in range {
            for w in editor.widgets(page, None)? {
                if refresh
                    && (owner.is_some_and(|o| o != w.owner) || w.field.read_only)
                    && matches!(
                        w.field.kind,
                        FieldKind::Text
                            | FieldKind::Combo
                            | FieldKind::List
                            | FieldKind::Radio
                            | FieldKind::Checkbox
                    )
                {
                    let mut d = change.dict(editor, w.key)?;
                    w.appearance(editor, &mut change, &mut d, &w.field.value, false)?;
                    change.set(w.key, d);
                    change.pages.insert(page);
                    continue;
                }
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
                if !refresh
                    && w.field.value == *value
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
        let mut form = form.clone();
        form.set("NeedAppearances", false);
        editor.set_form(&mut change, form)?;
        self.commit(change)
    }
}

// Keep the annotation array intact for painting and IDs. Only rank the
// widgets. Sparse page prefixes avoid opening preceding pages on every Tab.
fn tab_order(editor: Option<&Editor>, page: u32, fields: &mut [FormField]) {
    let mut order: Vec<_> = (0..fields.len()).collect();
    let tabs = editor.and_then(|e| {
        e.get(e.dict(e.pages[page as usize]).ok()?, b"Tabs")?
            .as_name()
            .ok()
    });
    match tabs {
        Some(b"R" | b"C") => {
            let rows = tabs == Some(b"R");
            let coords = |i: usize| {
                let r = fields[i].rect;
                if rows {
                    (r.y, r.x, r.height)
                } else {
                    (r.x, r.y, r.width)
                }
            };
            order.sort_by(|&a, &b| coords(a).0.total_cmp(&coords(b).0));
            let mut rest = order.as_mut_slice();
            while let Some(&first) = rest.first() {
                let (start, _, extent) = coords(first);
                let end = rest
                    .partition_point(|&i| coords(i).0 < start + extent * 0.5)
                    .max(1);
                rest[..end].sort_by(|&a, &b| coords(a).1.total_cmp(&coords(b).1));
                rest = &mut rest[end..];
            }
        }
        Some(b"S") => {
            if let Some(e) = editor {
                let ranks = e.structure_order(page);
                order.sort_by_key(|&i| ranks.get(&fields[i].id).copied().unwrap_or(usize::MAX));
            }
        }
        _ => {}
    }
    for (rank, i) in order.into_iter().enumerate() {
        fields[i].tab_order = (u64::from(page) << 32) + rank as u64;
    }
}

impl Editor {
    // /StructParent is a lookup key, not an ordinal. Walk /K in document
    // order, following OBJR references and ignoring cycles and marked text.
    fn structure_order(&self, page: u32) -> BTreeMap<String, usize> {
        let mut ranks = BTreeMap::new();
        let mut seen = BTreeSet::new();
        let root = self
            .catalog_id()
            .and_then(|id| self.dict(id))
            .ok()
            .and_then(|d| d.get(b"StructTreeRoot").ok());
        let mut stack: Vec<_> = root.into_iter().collect();
        while let Some(obj) = stack.pop() {
            if let Object::Reference(id) = obj
                && !seen.insert(*id)
            {
                continue;
            }
            match self.resolve(obj) {
                Some(Object::Array(arr)) => stack.extend(arr.iter().rev()),
                Some(Object::Dictionary(d)) => {
                    if let Some(key) = reference(d, b"Obj") {
                        let n = ranks.len();
                        ranks.entry(self.public_id(page, key)).or_insert(n);
                    }
                    if let Ok(k) = d.get(b"K") {
                        stack.push(k);
                    }
                }
                _ => {}
            }
        }
        ranks
    }
}

impl Engine {
    pub async fn list_form_fields(&self, id: DocId, page: u32) -> Result<Vec<FormField>> {
        self.document(id, move |doc| {
            let mut fields = doc.list(page, true)?.1;
            if !fields.is_empty() {
                tab_order(doc.editor().ok(), page, &mut fields);
            }
            Ok(fields)
        })
        .await
    }
    pub async fn set_form_value(
        &self,
        doc_id: DocId,
        page: u32,
        id: String,
        value: String,
    ) -> Result<EditResult> {
        self.set_form_value_at(doc_id, page, id, value, None).await
    }
    pub(crate) async fn set_form_value_at(
        &self,
        doc_id: DocId,
        page: u32,
        id: String,
        value: String,
        expected: Option<(u64, FormField)>,
    ) -> Result<EditResult> {
        self.document(doc_id, move |doc| {
            if let Some((revision, field)) = expected {
                doc.check_revision(Some(revision))?;
                if field.id != id || !doc.list(page, true)?.1.contains(&field) {
                    return Err(AppError::new(
                        ErrorCode::DocumentChanged,
                        "The form field changed during approval.",
                    ));
                }
            }
            doc.fill(Some((page, id, value)))
        })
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
pub(super) fn detach(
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
    pub(super) fn flatten_form(&mut self, page: Option<u32>) -> Result<EditResult> {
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
        change.removes_content = true;
        let mut removed = BTreeSet::new();
        for index in 0..editor.pages.len() as u32 {
            if page.is_some_and(|p| p != index) {
                continue;
            }
            let widgets: Vec<_> = editor
                .widgets(index, None)?
                .into_iter()
                .filter(|w| w.field.kind != FieldKind::Signature)
                .collect();
            if widgets.is_empty() {
                continue;
            }
            for w in widgets {
                let mut d = editor.dict(w.key)?.clone();
                let flags = editor
                    .get(&d, b"F")
                    .and_then(|o| o.as_i64().ok())
                    .unwrap_or_default();
                if flags & (1 | 2 | 32) != 0
                    || w.field.kind == FieldKind::Unknown
                    || (w.field.kind == FieldKind::Text && w.flags & (1 << 13) != 0)
                    || (w.field.kind == FieldKind::List && w.flags & (1 << 21) != 0)
                {
                    return Err(unsupported(
                        "Cannot safely flatten a hidden, masked, multi-select or unknown field",
                    ));
                }
                if w.field.kind != FieldKind::Button {
                    // Rebuild from /V, never bake stale or clipped AP text.
                    w.appearance(editor, &mut change, &mut d, &w.field.value, true)?;
                }
                flatten::paint(editor, &mut change, index, &d, 0)?;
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
