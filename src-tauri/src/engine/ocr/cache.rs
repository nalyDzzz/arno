// SPDX-License-Identifier: GPL-3.0-or-later
use super::OcrPage;
use crate::engine::document::Document;
use std::{collections::VecDeque, sync::Arc};

const BUDGET: usize = 16 * 1024 * 1024;
const MAX_PAGES: usize = 512;

#[derive(Default)]
pub(in crate::engine) struct Cache {
    pages: VecDeque<(usize, Arc<OcrPage>)>,
    used: usize,
    reusable: VecDeque<([u8; 32], Arc<OcrPage>)>,
    private_bytes: usize,
}

impl OcrPage {
    pub(super) fn storage(&self) -> usize {
        size_of::<OcrPage>()
            + self.language.capacity()
            + self.lines.capacity() * size_of::<super::OcrLine>()
            + self
                .lines
                .iter()
                .map(|line| {
                    line.text.capacity()
                        + line.words.capacity() * size_of::<super::OcrWord>()
                        + line
                            .words
                            .iter()
                            .map(|word| word.text.capacity())
                            .sum::<usize>()
                })
                .sum::<usize>()
    }
}

impl Cache {
    pub(in crate::engine) fn clear_viewer(&mut self) {
        self.pages.clear();
        self.used = 0;
    }
    pub(super) fn reuse(&self, index: u32, key: [u8; 32], language: &str) -> Option<Arc<OcrPage>> {
        self.reusable
            .iter()
            .find(|(k, p)| *k == key && p.page_index == index && p.language == language)
            .map(|(_, p)| p.clone())
    }
    pub(super) fn remember(&mut self, key: [u8; 32], page: Arc<OcrPage>) {
        let bytes = page.storage();
        if bytes > BUDGET {
            return;
        }
        while self.private_bytes + bytes > BUDGET || self.reusable.len() >= MAX_PAGES {
            self.private_bytes -= self.reusable.pop_front().unwrap().1.storage();
        }
        self.private_bytes += bytes;
        self.reusable.push_back((key, page));
    }
    pub(super) fn get(&self, index: u32, revision: u64) -> Option<&Arc<OcrPage>> {
        self.pages
            .iter()
            .find(|(_, p)| p.page_index == index && p.revision == revision)
            .map(|(_, p)| p)
    }

    pub(in crate::engine) fn invalidate(&mut self, index: u32) {
        if let Some(i) = self.pages.iter().position(|(_, p)| p.page_index == index) {
            self.used -= self.pages.remove(i).unwrap().0;
        }
    }

    pub(super) fn insert(&mut self, page: Arc<OcrPage>) -> bool {
        let bytes = page.storage();
        if bytes > BUDGET {
            return false;
        }
        self.invalidate(page.page_index);
        while self.used + bytes > BUDGET || self.pages.len() >= MAX_PAGES {
            self.used -= self.pages.pop_front().unwrap().0;
        }
        self.used += bytes;
        self.pages.push_back((bytes, page));
        true
    }
}

impl Document {
    pub(in crate::engine) fn recognized(&self, index: u32) -> Option<&OcrPage> {
        self.ocr
            .get(index, self.page_revision(index))
            .map(Arc::as_ref)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounds_and_revisions() {
        let mut cache = Cache::default();
        let page = |index, bytes| {
            Arc::new(OcrPage {
                page_index: index,
                revision: 3,
                language: String::with_capacity(bytes),
                text_angle: None,
                lines: vec![],
            })
        };
        for i in 0..=MAX_PAGES {
            assert!(cache.insert(page(i as u32, 0)));
        }
        assert!(cache.get(0, 3).is_none());
        assert!(cache.get(1, 3).is_some());
        assert!(cache.get(1, 4).is_none());
        assert!(cache.insert(page(1, BUDGET / 2)));
        assert!(cache.insert(page(2, BUDGET / 2)));
        assert!(cache.get(1, 3).is_none());
        assert!(!cache.insert(page(3, BUDGET)));
        assert!(cache.used <= BUDGET);
        cache.invalidate(2);
        assert_eq!(cache.used, 0);
    }
}
