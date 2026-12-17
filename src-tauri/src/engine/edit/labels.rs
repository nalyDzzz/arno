// SPDX-License-Identifier: GPL-3.0-or-later
//! Expand the source number tree by page identity, then coalesce contiguous
//! runs in the new order. Only direct label values cross document boundaries.
use super::*;

#[derive(Clone, PartialEq)]
pub(super) struct Label {
    style: Dictionary,
    number: i64,
}

pub(super) type Labels = BTreeMap<ObjectId, Label>;

impl Editor {
    pub(super) fn labels(
        &self,
        selection: impl Iterator<Item = (usize, ObjectId)>,
    ) -> Result<Labels> {
        let Some(root) = self.get(self.dict(self.catalog_id()?)?, b"PageLabels") else {
            return Ok(Labels::new());
        };
        let bad = || invalid("Invalid page label tree");
        let mut ranges = BTreeMap::new();
        let mut stack = vec![root];
        let mut seen = BTreeSet::new();
        while let Some(node) = stack.pop() {
            let node = self
                .resolve(node)
                .and_then(|o| o.as_dict().ok())
                .ok_or_else(bad)?;
            if !seen.insert(std::ptr::from_ref(node)) {
                return Err(bad());
            }
            if let Some(Object::Array(kids)) = self.get(node, b"Kids") {
                stack.extend(kids);
            }
            if let Some(Object::Array(pairs)) = self.get(node, b"Nums") {
                for [index, value] in pairs.as_chunks::<2>().0 {
                    let index = index.as_i64().map_err(|_| bad())?;
                    let dict = self
                        .resolve(value)
                        .and_then(|o| o.as_dict().ok())
                        .ok_or_else(bad)?;
                    let mut style = Dictionary::new();
                    if let Some(prefix @ Object::String(..)) = self.get(dict, b"P") {
                        style.set("P", prefix.clone());
                    }
                    if let Some(name @ Object::Name(_)) = self.get(dict, b"S") {
                        style.set("S", name.clone());
                    }
                    let number = self
                        .get(dict, b"St")
                        .and_then(|o| o.as_i64().ok())
                        .unwrap_or(1);
                    ranges.insert(index, Label { style, number });
                }
            }
        }
        let mut labels = Labels::new();
        for (index, id) in selection {
            if let Some((&start, label)) = ranges.range(..=index as i64).next_back() {
                let mut label = label.clone();
                label.number = label
                    .number
                    .checked_add((index as i64).checked_sub(start).ok_or_else(bad)?)
                    .ok_or_else(bad)?;
                labels.insert(id, label);
            }
        }
        Ok(labels)
    }
}

pub(super) fn apply(catalog: &mut Dictionary, order: &[ObjectId], mut labels: Labels) {
    if labels.is_empty() {
        return;
    }
    let mut nums = vec![];
    let mut last: Option<Label> = None;
    for (i, id) in order.iter().enumerate() {
        let label = labels.remove(id).unwrap_or_else(|| Label {
            style: dictionary! {"S"=>"D"},
            number: i as i64 + 1,
        });
        if !last.as_ref().is_some_and(|p| {
            p.style == label.style
                && (!label.style.has(b"S") || p.number.checked_add(1) == Some(label.number))
        }) {
            let mut dict = label.style.clone();
            if dict.has(b"S") && label.number != 1 {
                dict.set("St", label.number);
            }
            nums.push(Object::Integer(i as i64));
            nums.push(Object::Dictionary(dict));
        }
        last = Some(label);
    }
    catalog.set("PageLabels", dictionary! {"Nums"=>nums});
}
