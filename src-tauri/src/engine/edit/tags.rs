// SPDX-License-Identifier: GPL-3.0-or-later
//! Keep logical reading order independent of physical page order. Delete
//! only content tied to removed leaves, including tagged annotations and
//! reverse indexes. New copies have no source ParentTree in the target.
use super::*;

struct Prune<'a> {
    editor: &'a Editor,
    deleted: &'a BTreeSet<ObjectId>,
    annotations: BTreeSet<ObjectId>,
    parents: BTreeSet<i64>,
    seen: BTreeSet<ObjectId>,
    removed: BTreeSet<ObjectId>,
}

impl Editor {
    pub(super) fn prune_tags(
        &self,
        c: &mut Change,
        indexes: &[usize],
        deleted: &BTreeSet<ObjectId>,
    ) -> Result<()> {
        let catalog = self.catalog_id()?;
        let mut cat = c.dict(self, catalog)?;
        let Ok(root) = cat.get(b"StructTreeRoot") else {
            return Ok(());
        };
        let mut tree = self
            .resolve(root)
            .and_then(|o| o.as_dict().ok())
            .ok_or_else(malformed)?
            .clone();
        let mut prune = Prune {
            editor: self,
            deleted,
            annotations: BTreeSet::new(),
            parents: BTreeSet::new(),
            seen: BTreeSet::new(),
            removed: BTreeSet::new(),
        };
        for &i in indexes {
            let page = self.dict(self.pages[i])?;
            if let Some(Object::Integer(id)) = self.get(page, b"StructParents") {
                prune.parents.insert(*id);
            }
            for obj in self.annots(i as u32)? {
                if let Ok(id) = obj.as_reference() {
                    prune.annotations.insert(id);
                }
                if let Some(Object::Dictionary(d)) = self.resolve(obj)
                    && let Some(Object::Integer(id)) = self.get(d, b"StructParent")
                {
                    prune.parents.insert(*id);
                }
            }
        }
        if let Ok(kids) = tree.get(b"K") {
            let kept = prune
                .trim(c, kids, false, 0)?
                .unwrap_or_else(|| Object::Array(vec![]));
            tree.set("K", kept);
        }
        for (index, pairs) in [("ParentTree", "Nums"), ("IDTree", "Names")] {
            if let Ok(obj) = tree.get(index.as_bytes()) {
                let mut entries = vec![];
                prune.index(obj, pairs, &mut entries)?;
                if entries.is_empty() {
                    tree.remove(index.as_bytes());
                } else {
                    let mut d = Dictionary::new();
                    d.set(pairs, entries);
                    tree.set(index, c.add(d));
                }
            }
        }
        if let Ok(id) = root.as_reference() {
            c.set(id, tree);
        } else {
            cat.set("StructTreeRoot", tree);
            c.set(catalog, cat);
        }
        Ok(())
    }
}

fn malformed() -> AppError {
    unsupported("Cannot safely update the document structure tree")
}

impl Prune<'_> {
    // A section spanning pages can have a deleted /Pg default and children
    // with their own surviving /Pg. Keep that section without the default.
    fn trim(
        &mut self,
        c: &mut Change,
        item: &Object,
        inherited: bool,
        depth: usize,
    ) -> Result<Option<Object>> {
        if depth >= 96 {
            return Err(malformed());
        }
        let key = item.as_reference().ok();
        if key.is_some_and(|k| !self.seen.insert(k)) {
            return Err(malformed());
        }
        let obj = self.editor.resolve(item).ok_or_else(malformed)?;
        let updated = match obj {
            Object::Array(items) => {
                let mut kept = Vec::new();
                for child in items {
                    if let Some(v) = self.trim(c, child, inherited, depth + 1)? {
                        kept.push(v);
                    }
                }
                (!kept.is_empty()).then_some(Object::Array(kept))
            }
            Object::Dictionary(d) => {
                let gone = d
                    .get(b"Pg")
                    .and_then(Object::as_reference)
                    .map_or(inherited, |key| self.deleted.contains(&key))
                    || d.get(b"Obj")
                        .and_then(Object::as_reference)
                        .is_ok_and(|k| self.annotations.contains(&k));
                let mut dict = d.clone();
                if gone {
                    dict.remove(b"Pg");
                }
                if let Ok(kids) = d.get(b"K") {
                    self.trim(c, kids, gone, depth + 1)?.map(|kids| {
                        dict.set("K", kids);
                        Object::Dictionary(dict)
                    })
                } else {
                    (!gone).then_some(Object::Dictionary(dict))
                }
            }
            _ => (!inherited).then(|| obj.clone()),
        };
        if let Some(id) = key {
            if let Some(value) = updated {
                if value != *obj {
                    c.set(id, value);
                }
                Ok(Some(item.clone()))
            } else {
                self.removed.insert(id);
                Ok(None)
            }
        } else {
            Ok(updated)
        }
    }

    fn index(&self, root: &Object, pairs: &str, out: &mut Vec<Object>) -> Result<()> {
        let mut todo = vec![root];
        let mut seen = BTreeSet::new();
        while let Some(node) = todo.pop() {
            let Some(Object::Dictionary(d)) = self.editor.resolve(node) else {
                return Err(malformed());
            };
            if !seen.insert(std::ptr::from_ref(d)) {
                return Err(malformed());
            }
            if let Some(Object::Array(kids)) = self.editor.get(d, b"Kids") {
                todo.extend(kids.iter().rev());
                continue;
            }
            let Some(Object::Array(entries)) = self.editor.get(d, pairs.as_bytes()) else {
                return Err(malformed());
            };
            let (entries, tail) = entries.as_chunks::<2>();
            if !tail.is_empty() {
                return Err(malformed());
            }
            let removed = |v: &Object| {
                v.as_reference()
                    .is_ok_and(|key| self.removed.contains(&key))
            };
            for [key, value] in entries {
                if key.as_i64().is_ok_and(|n| self.parents.contains(&n)) || removed(value) {
                    continue;
                }
                let mut new = value.clone();
                if let Some(Object::Array(items)) = self.editor.resolve(value)
                    && items.iter().any(removed)
                {
                    // Positions in ParentTree arrays are MCIDs and must never shift.
                    new = Object::Array(
                        items
                            .iter()
                            .map(|v| if removed(v) { Object::Null } else { v.clone() })
                            .collect(),
                    );
                }
                out.extend([key.clone(), new]);
            }
        }
        Ok(())
    }
}
