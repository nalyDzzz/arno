// SPDX-License-Identifier: GPL-3.0-or-later
use super::{Frame, OcrPage, layout::bounds};
use crate::engine::Point;

// Windows returns no confidence. Count letters in coherent words, not raw
// tokens: sideways scans often produce many isolated digits and punctuation.
#[derive(Default, Debug, PartialOrd, Ord, Eq, PartialEq)]
pub(super) struct Quality {
    plausible: bool,
    score: usize,
    strong: bool,
}

fn quality<'a>(words: impl Iterator<Item = &'a str>) -> Quality {
    let (mut total, mut letters, mut useful, mut score) = (0, 0, 0, 0);
    for word in words {
        let count = word.chars().count();
        let alpha = word.chars().filter(|c| c.is_alphabetic()).count();
        total += count;
        letters += alpha;
        if alpha >= 3 && alpha * 4 >= count * 3 {
            useful += 1;
            score += alpha.min(12) * alpha.min(12);
        }
    }
    Quality {
        plausible: useful >= 2 && letters >= 8 && letters * 4 > total * 3,
        score,
        strong: useful >= 4
            && letters >= 18
            && (letters * 10 >= total * 9 || (useful >= 12 && letters * 5 >= total * 4)),
    }
}

impl OcrPage {
    pub(super) fn quality(&self) -> Quality {
        quality(
            self.lines
                .iter()
                .flat_map(|l| l.words.iter().map(|w| w.text.as_str())),
        )
    }

    pub(super) fn unrotate(&mut self, size: [f32; 2], turns: u8) {
        for line in &mut self.lines {
            for word in &mut line.words {
                for p in &mut word.quad {
                    let [w, h] = size;
                    *p = match turns {
                        1 => Point { x: p.y, y: h - p.x },
                        2 => Point {
                            x: w - p.x,
                            y: h - p.y,
                        },
                        3 => Point { x: w - p.y, y: p.x },
                        _ => *p,
                    }
                }
                word.rect = bounds(word.quad);
            }
            line.rect = bounds(line.words.iter().flat_map(|w| w.quad));
        }
        self.text_angle = Some(
            (self.text_angle.unwrap_or_default() - 90. * turns as f32 + 180.).rem_euclid(360.)
                - 180.,
        );
    }
}

impl Quality {
    pub(super) fn plausible(&self) -> bool {
        self.plausible
    }
    pub(super) fn strong(&self) -> bool {
        self.strong
    }
}

impl Frame {
    pub(super) fn clockwise(&mut self) {
        let p = &mut self.pixels;
        let h = p.height as usize;
        let mut rotated = vec![0; p.rgba.len()];
        for (y, row) in p.rgba.chunks_exact(p.width as usize * 4).enumerate() {
            for (x, pixel) in row.as_chunks::<4>().0.iter().enumerate() {
                let start = (x * h + h - 1 - y) * 4;
                rotated[start..start + 4].copy_from_slice(pixel);
            }
        }
        p.rgba = rotated;
        std::mem::swap(&mut p.width, &mut p.height);
        self.size.swap(0, 1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn retry_noisy_text_and_reject_fragments() {
        let q = |s: &str| quality(s.split_whitespace());
        for s in ["", "o", "0 0", "19!n0 serxem ueeoo"] {
            assert!(!q(s).plausible());
        }
        let upright = q("Bright ocean waves Quiet harbor lights Seven amber lanterns");
        assert!(upright.strong());
        assert!(upright > q("stuewel Jeqwe uaxes loqeq 19!n0 se/\\em ueeoo"));
        assert!(!q("stuewel Jeqwe uaxes loqeq 19!n0 se/\\em ueeoo").strong());
    }
}
