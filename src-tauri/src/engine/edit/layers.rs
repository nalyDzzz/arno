// SPDX-License-Identifier: GPL-3.0-or-later
//! A layer is identified by its indirect object, not its display name.
use super::*;

#[derive(Default)]
pub(super) struct Layers {
    groups: Vec<Object>,
    on: Vec<Object>,
    off: Vec<Object>,
    order: Vec<Object>,
}

fn array(editor: &Editor, dict: &Dictionary, key: &[u8]) -> Vec<Object> {
    editor
        .get(dict, key)
        .and_then(|o| o.as_array().ok())
        .cloned()
        .unwrap_or_default()
}

impl Editor {
    pub(super) fn layers(&self, map: &BTreeMap<ObjectId, ObjectId>) -> Result<Layers> {
        let groups: BTreeMap<_, _> = map
            .iter()
            .filter(|(key, _)| self.dict(**key).is_ok_and(|d| d.has_type(b"OCG")))
            .map(|(&old, &new)| (old, new))
            .collect();
        let mut layers = Layers::default();
        if groups.is_empty() {
            return Ok(layers);
        }
        let root = self.dict(self.catalog_id()?)?;
        let config = self
            .get(root, b"OCProperties")
            .and_then(|o| o.as_dict().ok())
            .and_then(|d| self.get(d, b"D"))
            .and_then(|o| o.as_dict().ok())
            .cloned()
            .unwrap_or_default();
        let base_off = self
            .get(&config, b"BaseState")
            .and_then(|v| v.as_name().ok())
            == Some(b"OFF");
        let ids = |key| {
            array(self, &config, key)
                .iter()
                .filter_map(|v| v.as_reference().ok())
                .collect::<BTreeSet<_>>()
        };
        let on = ids(b"ON");
        let off = ids(b"OFF");
        for (&old, &new) in &groups {
            layers.groups.push(new.into());
            if off.contains(&old) || (base_off && !on.contains(&old)) {
                layers.off.push(new.into());
            } else {
                layers.on.push(new.into());
            }
        }
        let mut remaining = groups.clone();
        layers.order = self.layer_order(&array(self, &config, b"Order"), &mut remaining, 0)?;
        layers
            .order
            .extend(remaining.into_values().map(Object::Reference));
        Ok(layers)
    }

    fn layer_order(
        &self,
        items: &[Object],
        groups: &mut BTreeMap<ObjectId, ObjectId>,
        depth: usize,
    ) -> Result<Vec<Object>> {
        if depth > 64 {
            return Err(invalid("Invalid layer order"));
        }
        let mut order = vec![];
        for item in items {
            if let Ok(id) = item.as_reference()
                && let Some(new) = groups.remove(&id)
            {
                order.push(new.into());
            } else if let Some(Object::Array(nested)) = self.resolve(item) {
                let mut children = self.layer_order(nested, groups, depth + 1)?;
                if !children.is_empty() {
                    if let Some(title @ Object::String(..)) =
                        nested.first().and_then(|o| self.resolve(o))
                    {
                        children.insert(0, title.clone());
                    }
                    order.push(Object::Array(children));
                }
            }
        }
        Ok(order)
    }
}
impl Layers {
    pub(super) fn append(self, editor: &Editor, catalog: &mut Dictionary) {
        if self.groups.is_empty() {
            return;
        }
        let mut props = editor
            .get(catalog, b"OCProperties")
            .and_then(|v| v.as_dict().ok())
            .cloned()
            .unwrap_or_default();
        let mut config = editor
            .get(&props, b"D")
            .and_then(|v| v.as_dict().ok())
            .cloned()
            .unwrap_or_default();
        let mut groups = array(editor, &props, b"OCGs");
        if !config.has(b"Order") {
            config.set("Order", groups.clone());
        }
        for (key, extra) in [("ON", self.on), ("OFF", self.off), ("Order", self.order)] {
            let mut values = array(editor, &config, key.as_bytes());
            values.extend(extra);
            config.set(key, values);
        }
        groups.extend(self.groups);
        props.set("OCGs", groups);
        props.set("D", config);
        catalog.set("OCProperties", props);
    }
}
