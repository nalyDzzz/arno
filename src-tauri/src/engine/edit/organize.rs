// SPDX-License-Identifier: GPL-3.0-or-later
use super::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrganizeEdit {
    #[serde(default)]
    allow_invalidating_signatures: bool,
    #[serde(flatten)]
    operation: Operation,
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Operation {
    Rotate {
        pages: Vec<usize>,
        degrees: u16,
    },
    Duplicate {
        pages: Vec<usize>,
    },
    Delete {
        pages: Vec<usize>,
    },
    Move {
        pages: Vec<usize>,
        target: usize,
    },
    InsertBlank {
        target: usize,
        size: PageSize,
    },
    Stamp {
        pages: Option<Vec<usize>>,
        #[serde(flatten)]
        stamp: stamps::Stamp,
    },
    RemoveStamps {
        pages: Option<Vec<usize>>,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum PageSize {
    Neighbor,
    A4,
    Letter,
}

pub(super) fn selection(count: usize, pages: Option<Vec<usize>>) -> Result<Vec<usize>> {
    let mut pages = pages.unwrap_or_else(|| (0..count).collect());
    pages.sort_unstable();
    pages.dedup();
    if pages.is_empty() || pages[pages.len() - 1] >= count {
        return Err(invalid("Select one or more existing pages"));
    }
    Ok(pages)
}

impl Engine {
    pub async fn organize(&self, id: DocId, edit: OrganizeEdit) -> Result<EditResult> {
        self.document(id, move |doc| doc.organize(edit)).await
    }
}
impl Document {
    pub(super) fn allow_organize(&mut self, allow: bool, content: bool) -> Result<()> {
        require(if content {
            self.permissions.modify
        } else {
            self.permissions.assemble
        })?;
        if !allow && self.signed {
            return Err(AppError::new(
                ErrorCode::SignedDocument,
                "Changing pages or content can invalidate digital signatures.",
            ));
        }
        self.editor()?.form()?;
        Ok(())
    }

    fn organize(&mut self, edit: OrganizeEdit) -> Result<EditResult> {
        self.allow_organize(
            edit.allow_invalidating_signatures,
            matches!(
                edit.operation,
                Operation::Stamp { .. } | Operation::RemoveStamps { .. }
            ),
        )?;
        let editor = self.editor.as_ref().unwrap();
        let mut order = editor.pages.clone();
        let count = order.len();
        let mut c = editor.change("Organize pages");
        match edit.operation {
            Operation::Rotate { pages, degrees } => {
                if !matches!(degrees, 90 | 180 | 270) {
                    return Err(invalid("Invalid rotation"));
                }
                c.label = "Rotate pages".into();
                for index in selection(count, Some(pages))? {
                    let key = order[index];
                    let mut page = c.dict(editor, key)?;
                    let old = self.geometry(index as u32)?.rotation;
                    page.set("Rotate", i64::from((old + degrees) % 360));
                    c.set(key, page);
                }
                c.order = Some(order);
                return self.commit(c);
            }
            Operation::InsertBlank { target, size } => {
                if target > count {
                    return Err(invalid("Invalid insertion index"));
                }
                let (w, h) = match size {
                    PageSize::A4 => (595.28, 841.89),
                    PageSize::Letter => (612., 792.),
                    PageSize::Neighbor => {
                        let p = self.page(target.min(count - 1) as u32)?;
                        (p.width().value, p.height().value)
                    }
                };
                c.label = "Insert blank page".into();
                let key = c.add(dictionary! {"Type"=>"Page", "Resources"=>Dictionary::new(),
                "MediaBox"=>vec![0.into(),0.into(),w.into(),h.into()]});
                order.insert(target, key);
            }
            Operation::Move { pages, target } => {
                c.label = "Move pages".into();
                let indexes = selection(count, Some(pages))?;
                let moved: Vec<_> = indexes.iter().map(|&i| order[i]).collect();
                let keys: BTreeSet<_> = moved.iter().copied().collect();
                order.retain(|key| !keys.contains(key));
                if target > order.len() {
                    return Err(invalid("Invalid move index"));
                }
                order.splice(target..target, moved);
                if order == editor.pages {
                    return Ok(editor.status([]));
                }
            }
            Operation::Duplicate { pages } => {
                require(self.permissions.copy)?;
                c.label = "Duplicate pages".into();
                let indexes = selection(count, Some(pages))?;
                let target = indexes[indexes.len() - 1] + 1;
                let copy = editor.copy_pages(&indexes, editor.target()?, true, |_| Ok(()))?;
                editor.insert(&mut c, copy, target)?;
                return self.commit(c);
            }
            Operation::Delete { pages } => {
                c.label = "Delete pages".into();
                c.removes_content = true;
                let indexes = selection(count, Some(pages))?;
                if indexes.len() == count {
                    return Err(invalid("Keep at least one page"));
                }
                let deleted: BTreeSet<_> = indexes.iter().map(|&i| order[i]).collect();
                order.retain(|key| !deleted.contains(key));
                editor.detach_pages(&mut c, &indexes, &deleted, order[0])?;
            }
            Operation::Stamp { pages, stamp } => {
                c.label = "Add stamps".into();
                stamp.apply(self, editor, &mut c, &selection(count, pages)?)?;
                return self.commit(c);
            }
            Operation::RemoveStamps { pages } => {
                c.label = "Remove stamps".into();
                c.removes_content = true;
                for index in selection(count, pages)? {
                    stamps::remove(editor, &mut c, index)?
                }
                return self.commit(c);
            }
        }
        editor.reorder(&mut c, order, Default::default())?;
        self.commit(c)
    }
}

impl Editor {
    // Materialize inheritance before changing parents. Keep indirect resource
    // dictionaries shared, including image streams omitted by the lazy editor.
    pub(super) fn leaf(&self, key: ObjectId) -> Result<Dictionary> {
        let mut page = self.dict(key)?.clone();
        page.set("Type", "Page");
        let mut node = self.dict(key)?;
        for _ in 0..64 {
            let Some(parent) = self.get(node, b"Parent") else {
                page.remove(b"Parent");
                return Ok(page);
            };
            node = parent
                .as_dict()
                .map_err(|_| invalid("Invalid page parent"))?;
            for attr in ["Resources", "MediaBox", "CropBox", "Rotate"] {
                if !page.has(attr.as_bytes())
                    && let Ok(value) = node.get(attr.as_bytes())
                {
                    page.set(attr, value.clone());
                }
            }
        }
        Err(invalid("Page hierarchy too deep"))
    }

    pub(super) fn reorder(
        &self,
        c: &mut Change,
        order: Vec<ObjectId>,
        mut extra: labels::Labels,
    ) -> Result<()> {
        extra.extend(self.labels(self.pages.iter().copied().enumerate())?);
        if !extra.is_empty() {
            let id = self.catalog_id()?;
            let mut catalog = c.dict(self, id)?;
            labels::apply(&mut catalog, &order, extra);
            c.set(id, catalog);
        }
        let root = self
            .dict(self.catalog_id()?)?
            .get(b"Pages")
            .and_then(Object::as_reference)
            .map_err(|_| invalid("Missing pages"))?;
        let mut tree = c.dict(self, root)?;
        for attr in ["Resources", "MediaBox", "CropBox", "Rotate"] {
            tree.remove(attr.as_bytes());
        }
        for &key in &order {
            let mut page = if self.object(key).is_some() {
                self.leaf(key)?
            } else {
                c.dict(self, key)?
            };
            if let Some(Some(Object::Dictionary(updated))) = c.objects.get(&key) {
                for (k, v) in updated.iter() {
                    page.set(k.clone(), v.clone());
                }
            }
            page.set("Parent", root);
            if self.dict(key).ok() != Some(&page) {
                c.set(key, page);
            }
        }
        tree.set("Count", order.len() as i64);
        tree.set(
            "Kids",
            order
                .iter()
                .copied()
                .map(Object::Reference)
                .collect::<Vec<_>>(),
        );
        c.set(root, tree);
        c.order = Some(order);
        Ok(())
    }

    fn signed_widget(&self, mut key: ObjectId) -> Result<bool> {
        for _ in 0..64 {
            let field = self.dict(key)?;
            if let Some(Object::Dictionary(value)) = self.get(field, b"V")
                && value.has(b"ByteRange")
            {
                return Ok(true);
            }
            let Ok(parent) = field.get(b"Parent").and_then(Object::as_reference) else {
                return Ok(false);
            };
            key = parent;
        }
        Err(invalid("Invalid signature field hierarchy"))
    }

    fn detach_pages(
        &self,
        c: &mut Change,
        indexes: &[usize],
        deleted: &BTreeSet<ObjectId>,
        fallback: ObjectId,
    ) -> Result<()> {
        if let Some(mut form) = self.form()?.cloned() {
            let mut removed = BTreeSet::new();
            for &index in indexes {
                for obj in self.annots(index as u32)? {
                    if let Ok(key) = obj.as_reference()
                        && self
                            .dict(key)?
                            .get(b"Subtype")
                            .and_then(Object::as_name)
                            .ok()
                            == Some(b"Widget")
                    {
                        if self.signed_widget(key)? {
                            let mut widget = c.dict(self, key)?;
                            widget.remove(b"P");
                            c.set(key, widget);
                        } else {
                            forms::detach(self, c, key, &mut removed)?;
                        }
                    }
                }
            }
            if !removed.is_empty() {
                for name in ["Fields", "CO"] {
                    if let Some(Object::Array(items)) = self.get(&form, name.as_bytes()) {
                        let mut items = items.clone();
                        items.retain(|o| !o.as_reference().is_ok_and(|k| removed.contains(&k)));
                        form.set(name, items);
                    }
                }
                self.set_form(c, form)?;
            }
        }
        self.prune_tags(c, indexes, deleted)?;
        // Explicit destinations may live in a link, action, outline, name tree,
        // OpenAction, or an indirect array. They all have the same syntax.
        let keys: BTreeSet<_> = self
            .file
            .get_prev_documents()
            .objects
            .keys()
            .chain(self.file.new_document.objects.keys())
            .copied()
            .collect();
        for key in keys {
            let Some(obj) = c
                .objects
                .get(&key)
                .and_then(Option::as_ref)
                .or_else(|| self.object(key))
            else {
                continue;
            };
            if deleted.contains(&key) {
                continue;
            }
            if let Some(updated) = redirect(obj, deleted, fallback) {
                c.set(key, updated);
            }
        }
        Ok(())
    }
}

fn redirect(obj: &Object, deleted: &BTreeSet<ObjectId>, fallback: ObjectId) -> Option<Object> {
    match obj {
        Object::Array(items) => {
            let mut out = None;
            if let [Object::Reference(key), Object::Name(mode), ..] = items.as_slice()
                && deleted.contains(key)
                && matches!(
                    mode.as_slice(),
                    b"XYZ" | b"Fit" | b"FitH" | b"FitV" | b"FitR" | b"FitB" | b"FitBH" | b"FitBV"
                )
            {
                return Some(Object::Array(vec![
                    fallback.into(),
                    Object::Name(b"Fit".to_vec()),
                ]));
            }
            for (i, item) in items.iter().enumerate() {
                if let Some(v) = redirect(item, deleted, fallback) {
                    out.get_or_insert_with(|| items.clone())[i] = v;
                }
            }
            out.map(Object::Array)
        }
        Object::Dictionary(d) => {
            let mut out = None;
            for (k, item) in d.iter() {
                if let Some(v) = redirect(item, deleted, fallback) {
                    out.get_or_insert_with(|| d.clone()).set(k.clone(), v);
                }
            }
            out.map(Object::Dictionary)
        }
        _ => None,
    }
}
