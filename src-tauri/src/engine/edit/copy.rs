// SPDX-License-Identifier: GPL-3.0-or-later
//! Copy the transitive closure of selected leaves, never the source page
//! tree or catalog. Reserve identities before traversing cyclic graphs.
use super::*;

#[derive(Default)]
pub(super) struct Target {
    max: u32,
    form: Dictionary,
    names: BTreeSet<String>,
}

pub(super) struct Copied {
    pub removed_destinations: usize,
    pub stripped_java_script: usize,
    pub layers: layers::Layers,
    pub labels: labels::Labels,
    pub objects: BTreeMap<ObjectId, Object>,
    pub pages: Vec<ObjectId>,
    pub form: Option<Dictionary>,
    pub max: u32,
}

impl Editor {
    pub(super) fn target(&self) -> Result<Target> {
        let mut form = self.form()?.cloned().unwrap_or_default();
        let mut names = BTreeSet::new();
        if let Some(fields) = self.get(&form, b"Fields") {
            let fields = fields
                .as_array()
                .map_err(|_| invalid("Invalid field list"))?
                .clone();
            for item in &fields {
                if let Some(Object::Dictionary(d)) = self.resolve(item)
                    && let Some(name) = self.get(d, b"T")
                {
                    names.insert(string_value(name));
                }
            }
            form.set("Fields", fields);
        }
        if let Some(Object::Dictionary(dr)) = self.get(&form, b"DR") {
            let mut dr = dr.clone();
            if let Some(Object::Dictionary(fonts)) = self.get(&dr, b"Font") {
                dr.set("Font", fonts.clone());
            }
            form.set("DR", dr);
        }
        Ok(Target {
            max: self.file.new_document.max_id,
            form,
            names,
        })
    }

    pub(super) fn insert(&self, c: &mut Change, bundle: Copied, target: usize) -> Result<()> {
        if target > self.pages.len() {
            return Err(invalid("Invalid insertion index"));
        }
        let mut order = self.pages.clone();
        order.splice(target..target, bundle.pages);
        c.max_id = bundle.max;
        c.removed_destinations = bundle.removed_destinations;
        c.stripped_java_script = bundle.stripped_java_script;
        for (id, obj) in bundle.objects {
            c.set(id, obj);
        }
        if let Some(form) = bundle.form {
            self.set_form(c, form)?;
        }
        let root = self.catalog_id()?;
        let mut catalog = c.dict(self, root)?;
        bundle.layers.append(self, &mut catalog);
        if catalog != c.dict(self, root)? {
            c.set(root, catalog);
        }
        self.reorder(c, order, bundle.labels)
    }

    // Resolve source-local destination names to explicit arrays before
    // copying. Separate catalogs can use the same name for unrelated pages.
    pub(super) fn destinations(&self) -> Result<destinations::Names> {
        let catalog = self.dict(self.catalog_id()?)?;
        let mut map = BTreeMap::new();
        let mut add = |name: &[u8], value: &Object| {
            let Some(value) = self.resolve(value) else {
                return;
            };
            let value = if let Object::Dictionary(d) = value {
                self.get(d, b"D")
            } else {
                Some(value)
            };
            if let Some(Object::Array(v)) = value {
                map.insert(name.to_vec(), Object::Array(v.clone()));
            }
        };
        let mut legacy = BTreeMap::new();
        if let Some(Object::Dictionary(d)) = self.get(catalog, b"Dests") {
            for (k, v) in d.iter() {
                legacy.insert(k.clone(), v.clone());
            }
        }
        if let Some(Object::Dictionary(names)) = self.get(catalog, b"Names")
            && let Some(root) = self.get(names, b"Dests")
        {
            let mut stack = vec![root];
            let mut seen = BTreeSet::new();
            while let Some(node) = stack.pop() {
                let Some(Object::Dictionary(node)) = self.resolve(node) else {
                    continue;
                };
                if !seen.insert(std::ptr::from_ref(node)) {
                    continue;
                }
                if let Some(Object::Array(pairs)) = self.get(node, b"Names") {
                    for pair in pairs.as_chunks::<2>().0 {
                        if let Ok(name) = pair[0].as_str() {
                            add(name, &pair[1]);
                        }
                    }
                }
                if let Some(Object::Array(kids)) = self.get(node, b"Kids") {
                    stack.extend(kids);
                }
            }
        }
        Ok(destinations::Names { legacy, tree: map })
    }

    pub(super) fn copy_pages(
        &self,
        indexes: &[usize],
        mut target: Target,
        duplicate: bool,
        progress: impl Fn(usize) -> Result<()>,
    ) -> Result<Copied> {
        let mut copy = Copier {
            src: self,
            duplicate,
            map: BTreeMap::new(),
            queue: Vec::new(),
            max: target.max,
            fields: BTreeSet::new(),
            signatures: BTreeSet::new(),
            destinations: destinations::Destinations::new(
                self,
                indexes
                    .iter()
                    .map(|&i| self.pages[i])
                    .chain(self.pages.iter().copied().filter(|_| duplicate)),
                true,
            )?,
            scripts: if duplicate {
                0
            } else {
                self.document_scripts()?
            },
            aliases: Vec::new(),
        };
        let mut pages = vec![];
        let mut roots = BTreeSet::new();
        for &i in indexes {
            let id = self.pages[i];
            let new = copy.reserve()?;
            copy.map.insert(id, new);
            pages.push(new);
            for annot in self.annots(i as u32)? {
                let Some(Object::Dictionary(d)) = self.resolve(annot) else {
                    continue;
                };
                if self.get(d, b"Subtype").and_then(|v| v.as_name().ok()) != Some(b"Widget") {
                    continue;
                }
                let mut key = annot
                    .as_reference()
                    .map_err(|_| unsupported("Direct widget"))?;
                let mut chain = vec![];
                loop {
                    if chain.len() >= 64 || chain.contains(&key) {
                        return Err(invalid("Invalid field tree"));
                    }
                    chain.push(key);
                    let field = self.dict(key)?;
                    let Ok(parent) = field.get(b"Parent").and_then(Object::as_reference) else {
                        break;
                    };
                    key = parent;
                }
                roots.insert(key);
                if chain.iter().any(|&k| {
                    self.dict(k)
                        .ok()
                        .and_then(|d| self.get(d, b"FT"))
                        .and_then(|o| o.as_name().ok())
                        == Some(b"Sig")
                }) {
                    copy.signatures.extend(chain.iter().copied());
                }
                copy.fields.extend(chain);
            }
        }
        if duplicate {
            for &id in &self.pages {
                copy.map.entry(id).or_insert(id);
            }
        }
        let form = self.form()?;
        let mut fields = target
            .form
            .get(b"Fields")
            .and_then(Object::as_array)
            .cloned()
            .unwrap_or_default();
        let mut objects = BTreeMap::new();
        if !roots.is_empty() {
            if let Some(form) = form
                && !duplicate
            {
                copy.merge_fonts(form, &mut target.form)?;
            }
            for &id in &roots {
                fields.push(copy.reference(id)?.into());
            }
            target.form.set("Fields", fields);
        }
        for (n, &index) in indexes.iter().enumerate() {
            progress(n)?;
            let mut page = self.leaf(self.pages[index])?;
            // Article beads belong to the source thread, not the duplicate.
            page.remove(b"B");
            copy.visit(&mut page)?;
            objects.insert(pages[n], Object::Dictionary(page));
        }
        while let Some(id) = copy.queue.pop() {
            let new = copy.map[&id];
            let mut obj = self
                .object(id)
                .ok_or_else(|| invalid("Missing source object"))?
                .clone();
            if let Object::Stream(stream) = &mut obj
                && let Some(range) = self.deferred_images.get(&id)
            {
                // The range was checked against the entire image at load time.
                let bytes = &self.file.get_prev_documents_bytes()[range.clone()];
                stream.content.try_reserve_exact(bytes.len()).map_err(|_| {
                    AppError::new(ErrorCode::TooLarge, "Not enough memory for copied image")
                })?;
                stream.content.extend_from_slice(bytes);
            }
            if let Object::Dictionary(d) = &mut obj {
                if d.has_type(b"Catalog")
                    || d.has_type(b"Pages")
                    || d.has_type(b"Page")
                    || d.has(b"ByteRange")
                {
                    return Err(unsupported("Unexpected reference outside selected pages"));
                }
                if let Some(nm) = self.get(d, b"NM")
                    && string_value(nm).starts_with("Recto-")
                {
                    d.set("NM", text_string(&format!("Recto-{}", object_id(new))));
                }
                if copy.fields.contains(&id) {
                    if let Some(Object::Array(items)) = self.get(d, b"Kids") {
                        let kids = items
                            .iter()
                            .filter(|v| v.as_reference().is_ok_and(|k| copy.fields.contains(&k)))
                            .cloned()
                            .collect::<Vec<_>>();
                        d.set("Kids", kids);
                    }
                    if copy.signatures.contains(&id) {
                        for k in ["V", "DV", "AP", "AS", "Lock", "SV"] {
                            d.remove(k.as_bytes());
                        }
                    }
                    if roots.contains(&id) {
                        let name = self
                            .get(d, b"T")
                            .map(string_value)
                            .filter(|s| !s.is_empty())
                            .unwrap_or_else(|| "Field".into());
                        let mut unique = name.clone();
                        let mut i = 2;
                        while !target.names.insert(unique.clone()) {
                            unique = format!("{name}_{i}");
                            i += 1;
                        }
                        d.set("T", text_string(&unique));
                        if let Some(f) = form {
                            for k in ["DA", "Q"] {
                                if !d.has(k.as_bytes())
                                    && let Some(value) = self.get(f, k.as_bytes())
                                {
                                    d.set(k, value.clone());
                                }
                            }
                        }
                    }
                    if let Some(Object::String(bytes, fmt)) = self.get(d, b"DA") {
                        let mut bytes = bytes.clone();
                        for (from, to) in &copy.aliases {
                            let mut start = 0;
                            while let Some(offset) =
                                bytes[start..].windows(from.len()).position(|v| v == from)
                            {
                                let pos = start + offset;
                                start = pos + from.len();
                                if bytes.get(start).is_none_or(u8::is_ascii_whitespace) {
                                    bytes.splice(pos..start, to.iter().copied());
                                    start = pos + to.len();
                                }
                            }
                        }
                        d.set("DA", Object::String(bytes, *fmt));
                    }
                }
            }
            copy.remap(&mut obj)?;
            objects.insert(new, obj);
        }
        progress(indexes.len())?;
        let labels = self.labels(indexes.iter().copied().zip(pages.iter().copied()))?;
        Ok(Copied {
            removed_destinations: copy.destinations.removed,
            stripped_java_script: copy.scripts,
            layers: if duplicate {
                Default::default()
            } else {
                self.layers(&copy.map)?
            },
            labels,
            pages,
            objects,
            form: (!roots.is_empty()).then_some(target.form),
            max: copy.max,
        })
    }
}

struct Copier<'a> {
    src: &'a Editor,
    duplicate: bool,
    map: BTreeMap<ObjectId, ObjectId>,
    queue: Vec<ObjectId>,
    fields: BTreeSet<ObjectId>,
    signatures: BTreeSet<ObjectId>,
    max: u32,
    destinations: destinations::Destinations<'a>,
    scripts: usize,
    aliases: Vec<(Vec<u8>, Vec<u8>)>,
}
impl Copier<'_> {
    fn reserve(&mut self) -> Result<ObjectId> {
        if self.max >= i32::MAX as u32 {
            return Err(unsupported("Too many objects"));
        }
        self.max += 1;
        Ok((self.max, 0))
    }
    fn reference(&mut self, id: ObjectId) -> Result<ObjectId> {
        if let Some(&key) = self.map.get(&id) {
            return Ok(key);
        }
        // Preserve layer identity and share read-only resources within a file.
        if self.duplicate
            && self.src.object(id).is_some_and(|o| match o {
                Object::Dictionary(d) => {
                    d.has_type(b"OCG") || d.has_type(b"OCMD") || d.has_type(b"Font")
                }
                Object::Stream(s) => matches!(
                    s.dict.get(b"Subtype").and_then(Object::as_name).ok(),
                    Some(b"Form" | b"Image")
                ),
                _ => false,
            })
        {
            self.map.insert(id, id);
            return Ok(id);
        }
        // Lazy image streams in a duplicate already belong to this file.
        if self.duplicate && self.src.object(id).is_none() {
            return Ok(id);
        }
        let key = self.reserve()?;
        self.map.insert(id, key);
        self.queue.push(id);
        Ok(key)
    }
    fn remap(&mut self, obj: &mut Object) -> Result<()> {
        match obj {
            Object::Reference(key) => {
                let source = self.src.object(*key);
                let lazy_image = self.duplicate
                    && matches!(self.src.file.get_prev_documents().reference_table.get(key.0),Some(lopdf::xref::XrefEntry::Normal { generation, .. }) if *generation==key.1);
                if (source.is_none() && !lazy_image)
                    || (!self.map.contains_key(key)
                        && source.is_some_and(|o| o.as_dict().is_ok_and(|d| d.has_type(b"Page"))))
                {
                    *obj = Object::Null;
                } else {
                    *key = self.reference(*key)?;
                }
            }
            Object::Dictionary(d) => self.visit(d)?,
            Object::Stream(s) => self.visit(&mut s.dict)?,
            Object::Array(items) => {
                if !self.duplicate {
                    let n = items.len();
                    items.retain(|o| !self.src.is_script(o));
                    self.scripts += n - items.len();
                }
                for item in items {
                    self.remap(item)?;
                }
            }
            _ => {}
        }
        Ok(())
    }
    fn visit(&mut self, d: &mut Dictionary) -> Result<()> {
        for key in ["StructParents", "StructParent"] {
            if matches!(self.src.get(d, key.as_bytes()), Some(Object::Integer(_))) {
                d.remove(key.as_bytes());
            }
        }
        self.destinations.rewrite(d);
        if !self.duplicate {
            let keys: Vec<_> = d
                .iter()
                .filter(|(_, v)| self.src.is_script(v))
                .map(|(k, _)| k.clone())
                .collect();
            self.scripts += keys.len();
            for key in keys {
                d.remove(&key);
            }
        }
        for (_, value) in d.iter_mut() {
            self.remap(value)?;
        }
        Ok(())
    }

    fn merge_fonts(&mut self, form: &Dictionary, target: &mut Dictionary) -> Result<()> {
        let Some(Object::Dictionary(dr)) = self.src.get(form, b"DR") else {
            return Ok(());
        };
        let Some(Object::Dictionary(fonts)) = self.src.get(dr, b"Font") else {
            return Ok(());
        };
        let mut res = target
            .get(b"DR")
            .and_then(Object::as_dict)
            .cloned()
            .unwrap_or_default();
        let mut out = res
            .get(b"Font")
            .and_then(Object::as_dict)
            .cloned()
            .unwrap_or_default();
        for (name, v) in fonts.iter() {
            let mut key = name.clone();
            while out.has(&key) || (key != *name && fonts.has(&key)) {
                key.push(b'_');
            }
            if key != *name {
                self.aliases.push((
                    [b"/", name.as_slice()].concat(),
                    [b"/", key.as_slice()].concat(),
                ));
            }
            let mut obj = v.clone();
            self.remap(&mut obj)?;
            out.set(key, obj);
        }
        res.set("Font", out);
        target.set("DR", res);
        Ok(())
    }
}
