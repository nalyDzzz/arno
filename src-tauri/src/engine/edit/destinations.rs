// SPDX-License-Identifier: GPL-3.0-or-later
//! Resolve local targets against the old order, before copying or moving
//! pages. Never interpret a remote GoToR page number as a local index.
use super::*;

pub(super) struct Names {
    pub legacy: BTreeMap<Vec<u8>, Object>,
    pub tree: BTreeMap<Vec<u8>, Object>,
}

pub(super) struct Destinations<'a> {
    editor: &'a Editor,
    pages: BTreeSet<ObjectId>,
    named: Names,
    pub removed: usize,
    copying: bool,
}

impl<'a> Destinations<'a> {
    pub fn new(
        editor: &'a Editor,
        pages: impl Iterator<Item = ObjectId>,
        copying: bool,
    ) -> Result<Self> {
        Ok(Self {
            editor,
            pages: pages.collect(),
            named: editor.destinations()?,
            removed: 0,
            copying,
        })
    }

    fn destination(&self, value: &Object) -> Option<Object> {
        let mut dest = self.editor.resolve(value)?;
        if let Object::Name(name) = dest {
            dest = self.editor.resolve(
                self.named
                    .legacy
                    .get(name)
                    .or_else(|| self.named.tree.get(name))?,
            )?;
        } else if let Object::String(name, _) = dest {
            dest = self.editor.resolve(
                self.named
                    .tree
                    .get(name)
                    .or_else(|| self.named.legacy.get(name))?,
            )?;
        }
        if let Object::Dictionary(d) = dest {
            dest = self.editor.get(d, b"D")?;
        }
        let mut array = dest.as_array().ok()?.clone();
        let key = match array.first()? {
            Object::Reference(id) => *id,
            Object::Integer(i) => *self.editor.pages.get(usize::try_from(*i).ok()?)?,
            _ => return None,
        };
        if !self.pages.contains(&key) {
            return None;
        }
        array[0] = key.into();
        Some(Object::Array(array))
    }

    fn goto(&self, d: &Dictionary) -> bool {
        self.editor.get(d, b"S").and_then(|v| v.as_name().ok()) == Some(b"GoTo")
    }
    fn dead_action(&self, o: &Object) -> bool {
        matches!(self.editor.resolve(o), Some(Object::Dictionary(d)) if self.goto(d) && d.get(b"D").ok().and_then(|v|self.destination(v)).is_none())
    }

    fn dead_link(&self, obj: &Object) -> bool {
        let Some(Object::Dictionary(link)) = self.editor.resolve(obj) else {
            return false;
        };
        self.editor
            .get(link, b"Subtype")
            .and_then(|v| v.as_name().ok())
            == Some(b"Link")
            && (link
                .get(b"Dest")
                .is_ok_and(|v| self.destination(v).is_none())
                || link.get(b"A").is_ok_and(|v| self.dead_action(v)))
    }

    pub fn rewrite(&mut self, d: &mut Dictionary) {
        // A surviving annotation (including a popup or reply) can keep
        // a deleted leaf and its entire contents reachable through /P.
        if !self.copying
            && (d.has_type(b"Annot") || d.has(b"Subtype"))
            && let Ok(id) = d.get(b"P").and_then(Object::as_reference)
            && !self.pages.contains(&id)
            && self.editor.pages.contains(&id)
        {
            d.remove(b"P");
        }
        if let Some(Object::Array(items)) = self.editor.get(d, b"Annots") {
            let keep: Vec<_> = items
                .iter()
                .filter(|o| !self.dead_link(o))
                .cloned()
                .collect();
            if keep.len() != items.len() {
                self.removed += items.len() - keep.len();
                d.set("Annots", keep);
            }
        }
        let mut drop_keys = Vec::new();
        let goto = self.goto(d);
        for (k, value) in d.iter_mut() {
            if k == b"Dest"
                || (k == b"D" && goto)
                || (k == b"OpenAction"
                    && matches!(self.editor.resolve(value), Some(Object::Array(_))))
            {
                if let Some(explicit) = self.destination(value) {
                    // Keep names in their own document. Imported names could
                    // collide with unrelated destination names in the target.
                    if self.copying || matches!(self.editor.resolve(value), Some(Object::Array(_)))
                    {
                        *value = explicit;
                    }
                } else {
                    drop_keys.push(k.clone());
                }
            } else if self.dead_action(value) {
                drop_keys.push(k.clone());
            } else if k == b"Next"
                && let Some(Object::Array(items)) = self.editor.resolve(value)
            {
                let kept: Vec<_> = items
                    .iter()
                    .filter(|v| !self.dead_action(v))
                    .cloned()
                    .collect();
                self.removed += items.len() - kept.len();
                *value = Object::Array(kept);
            }
        }
        self.removed += drop_keys.len();
        for k in drop_keys {
            d.remove(&k);
        }
    }
}
// Walk only reachable objects from the updated catalog, so old incremental
// revisions and discarded links cannot inflate the removal count.
impl Destinations<'_> {
    fn direct(&mut self, obj: &mut Object, todo: &mut Vec<ObjectId>) {
        match obj {
            Object::Reference(id) => todo.push(*id),
            Object::Dictionary(d) => {
                self.rewrite(d);
                for (_, v) in d.iter_mut() {
                    self.direct(v, todo);
                }
            }
            Object::Array(items) => {
                for v in items {
                    self.direct(v, todo);
                }
            }
            _ => {}
        }
    }

    fn prune_names(&mut self, catalog: &mut Dictionary) {
        if let Some(Object::Dictionary(d)) = self.editor.get(catalog, b"Dests") {
            let mut entries = Dictionary::new();
            for (name, obj) in d.iter() {
                if let Some(dest) = self.destination(obj) {
                    entries.set(name.clone(), dest);
                } else {
                    self.removed += 1;
                }
            }
            catalog.set("Dests", entries);
        }
        if let Some(Object::Dictionary(names)) = self.editor.get(catalog, b"Names")
            && names.has(b"Dests")
        {
            let mut names = names.clone();
            let mut entries = Vec::new();
            for (name, value) in &self.named.tree {
                if let Some(dest) = self.destination(value) {
                    entries.push(Object::string_literal(name.clone()));
                    entries.push(dest);
                } else {
                    self.removed += 1;
                }
            }
            if entries.is_empty() {
                names.remove(b"Dests");
            } else {
                names.set("Dests", dictionary! {"Names"=>entries});
            }
            catalog.set("Names", names);
        }
    }

    pub fn update(mut self, c: &mut Change) -> Result<()> {
        let root = self.editor.catalog_id()?;
        let mut todo = vec![root];
        let mut seen = BTreeSet::new();
        while let Some(id) = todo.pop() {
            if !seen.insert(id) || self.editor.object(id).is_none() {
                continue;
            }
            let Some(old @ (Object::Dictionary(_) | Object::Array(_))) = c
                .objects
                .get(&id)
                .and_then(Option::as_ref)
                .or_else(|| self.editor.object(id))
            else {
                continue;
            };
            let mut obj = old.clone();
            if id == root
                && let Object::Dictionary(d) = &mut obj
            {
                self.prune_names(d);
            }
            self.direct(&mut obj, &mut todo);
            if &obj != old {
                c.set(id, obj);
            }
        }
        c.removed_destinations += self.removed;
        Ok(())
    }
}
impl Editor {
    pub(super) fn prune_threads(&self, c: &mut Change, deleted: &BTreeSet<ObjectId>) -> Result<()> {
        let id = self.catalog_id()?;
        let mut catalog = c.dict(self, id)?;
        let Some(Object::Array(threads)) = self.get(&catalog, b"Threads") else {
            return Ok(());
        };
        let mut kept = Vec::new();
        let bad = || invalid("Invalid article thread");
        for thread in threads {
            let key = thread.as_reference().map_err(|_| bad())?;
            let mut article = c.dict(self, key)?;
            let first = article
                .get(b"F")
                .and_then(Object::as_reference)
                .map_err(|_| bad())?;
            let mut next = first;
            let mut ring = Vec::new();
            let mut seen = BTreeSet::new();
            while seen.insert(next) {
                let bead = self.dict(next)?;
                let page = bead
                    .get(b"P")
                    .and_then(Object::as_reference)
                    .map_err(|_| bad())?;
                if !deleted.contains(&page) {
                    ring.push(next);
                }
                next = bead
                    .get(b"N")
                    .and_then(Object::as_reference)
                    .map_err(|_| bad())?;
            }
            if next != first {
                return Err(bad());
            }
            if ring.is_empty() {
                continue;
            }
            if ring.len() != seen.len() {
                article.set("F", ring[0]);
                c.set(key, article);
                for (i, &key) in ring.iter().enumerate() {
                    let mut bead = c.dict(self, key)?;
                    bead.set("N", ring[(i + 1) % ring.len()]);
                    bead.set("V", ring[(i + ring.len() - 1) % ring.len()]);
                    c.set(key, bead);
                }
            }
            kept.push(thread.clone());
        }
        if kept.len() != threads.len() {
            catalog.set("Threads", kept);
            c.set(id, catalog);
        }
        Ok(())
    }
}
// Document-level scripts are never part of a page bundle. Count their
// entry points separately from page/widget actions removed during traversal.
impl Editor {
    pub(super) fn document_scripts(&self) -> Result<usize> {
        let root = self.dict(self.catalog_id()?)?;
        let mut todo = Vec::new();
        for attr in [b"OpenAction".as_slice(), b"AA"] {
            if let Ok(obj) = root.get(attr) {
                todo.push(obj);
            }
        }
        if let Some(Object::Dictionary(names)) = self.get(root, b"Names")
            && let Ok(obj) = names.get(b"JavaScript")
        {
            todo.push(obj);
        }
        let mut count = 0;
        let mut seen = BTreeSet::new();
        while let Some(obj) = todo.pop() {
            let Some(value) = self.resolve(obj) else {
                continue;
            };
            if !seen.insert(std::ptr::from_ref(value)) {
                continue;
            }
            match value {
                Object::Dictionary(d) => {
                    if self.is_script(value) {
                        count += 1;
                    }
                    if d.has(b"S") {
                        if let Ok(next) = d.get(b"Next") {
                            todo.push(next);
                        }
                    } else if !d.has_type(b"Page") && !d.has_type(b"Pages") {
                        todo.extend(d.iter().map(|(_, v)| v));
                    }
                }
                Object::Array(v) => todo.extend(v),
                _ => {}
            }
        }
        Ok(count)
    }
    pub(super) fn is_script(&self, obj: &Object) -> bool {
        matches!(self.resolve(obj), Some(Object::Dictionary(d)) if self.get(d,b"S").and_then(|o|o.as_name().ok())==Some(b"JavaScript"))
    }
}
