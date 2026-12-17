// SPDX-License-Identifier: GPL-3.0-or-later
use super::{OcrLine, OcrWord};
use crate::engine::{Point, Rect, Tile, render::MAX_PIXELS};

// PDFium has already applied /Rotate and cropped the image. Use actual rounded
// pixel dimensions for each axis, including on unusually narrow pages.
pub(super) fn scale([w, h]: [f32; 2], dpi: u32) -> f64 {
    let (w, h) = (f64::from(w), f64::from(h));
    let mut s = (f64::from(dpi) / 72.)
        .min(32767. / w.max(h))
        .min((MAX_PIXELS as f64 / (w * h)).sqrt());
    if (w * s).round() * (h * s).round() > MAX_PIXELS as f64 {
        s = ((w * s).floor() / w).min((h * s).floor() / h);
    }
    s
}

pub(super) struct Region {
    pub tile: Tile,
    // Only keep words whose center belongs to this non-overlapping core.
    core: Tile,
    step: [f32; 2],
}

pub(super) fn regions([w, h]: [i32; 2], size: [f32; 2], max: i32) -> Vec<Region> {
    let mut regions = Vec::new();
    let margin = 192.min(max / 8);
    let span = |n: i32| if n <= max { n } else { max - 2 * margin };
    for y in (0..h).step_by(span(h) as usize) {
        for x in (0..w).step_by(span(w) as usize) {
            let core = Tile {
                x,
                y,
                width: (w - x).min(span(w)),
                height: (h - y).min(span(h)),
            };
            let left = (x - margin).max(0);
            let top = (y - margin).max(0);
            regions.push(Region {
                tile: Tile {
                    x: left,
                    y: top,
                    width: (x + core.width + margin).min(w) - left,
                    height: (y + core.height + margin).min(h) - top,
                },
                core,
                step: [size[0] / w as f32, size[1] / h as f32],
            });
        }
    }
    regions
}

impl Region {
    pub fn word(&self, text: String, r: Rect, angle: f32) -> Option<OcrWord> {
        // Windows gives deskewed boxes. Rotate around the *tile* center,
        // then translate to page pixels before converting to display points.
        let (sin, cos) = angle.to_radians().sin_cos();
        let t = self.tile;
        let (cx, cy) = (t.width as f32 / 2., t.height as f32 / 2.);
        let pixel = |x: f32, y: f32| {
            (
                t.x as f32 + cx + (x - cx) * cos - (y - cy) * sin,
                t.y as f32 + cy + (x - cx) * sin + (y - cy) * cos,
            )
        };
        let c = self.core;
        let (x, y) = pixel(r.x + r.width / 2., r.y + r.height / 2.);
        if text.is_empty()
            || r.width <= 0.
            || r.height <= 0.
            || !(c.x as f32..(c.x + c.width) as f32).contains(&x)
            || !(c.y as f32..(c.y + c.height) as f32).contains(&y)
        {
            return None;
        }
        let p = |u, v| {
            let (x, y) = pixel(r.x + u, r.y + v);
            Point {
                x: x * self.step[0],
                y: y * self.step[1],
            }
        };
        let quad = [
            p(0., 0.),
            p(r.width, 0.),
            p(0., r.height),
            p(r.width, r.height),
        ];
        Some(OcrWord {
            text,
            rect: bounds(quad),
            quad,
        })
    }
}

pub(super) fn bounds(points: impl IntoIterator<Item = Point>) -> Rect {
    let (mut x, mut y, mut right, mut bottom) = (
        f32::INFINITY,
        f32::INFINITY,
        f32::NEG_INFINITY,
        f32::NEG_INFINITY,
    );
    for p in points {
        x = x.min(p.x);
        y = y.min(p.y);
        right = right.max(p.x);
        bottom = bottom.max(p.y);
    }
    Rect {
        x,
        y,
        width: right - x,
        height: bottom - y,
    }
}

impl OcrLine {
    pub(super) fn new(words: Vec<OcrWord>) -> Self {
        let rect = bounds(words.iter().flat_map(|w| w.quad));
        let text = words
            .iter()
            .map(|w| w.text.as_str())
            .collect::<Vec<_>>()
            .join(" ");
        Self { text, rect, words }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rotations_about_tile_center_in_display_points() {
        let region = regions([400, 200], [200., 100.], 500).pop().unwrap();
        let r = Rect {
            x: 220.,
            y: 60.,
            width: 40.,
            height: 20.,
        };
        for (angle, x, y) in [
            (0., 110., 30.),
            (90., 120., 60.),
            (180., 90., 70.),
            (270., 80., 40.),
        ] {
            let [p, q, ..] = region.word("test".into(), r, angle).unwrap().quad;
            assert!((p.x - x).abs() < 0.001 && (p.y - y).abs() < 0.001);
            assert!(((p.x - q.x).hypot(p.y - q.y) - 20.).abs() < 0.001);
        }
    }

    #[test]
    fn overlap_has_one_owner_and_offsets_both_axes() {
        let tiles = regions([1200, 1200], [600., 600.], 800);
        assert_eq!(tiles.len(), 4);
        let words: Vec<_> = tiles
            .iter()
            .filter_map(|region| {
                region.word(
                    "test".into(),
                    Rect {
                        x: 590. - region.tile.x as f32,
                        y: 595. - region.tile.y as f32,
                        width: 20.,
                        height: 10.,
                    },
                    0.,
                )
            })
            .collect();
        assert_eq!(words.len(), 1);
        assert_eq!(
            words[0].rect,
            Rect {
                x: 295.,
                y: 297.5,
                width: 10.,
                height: 5.
            }
        );
        for region in tiles {
            assert!(region.tile.width <= 800 && region.tile.height <= 800);
        }
    }

    #[test]
    fn respects_rounded_pixel_budget() {
        assert_eq!(scale([612., 792.], 300), 300. / 72.);
        for w in 100..10000 {
            let s = scale([w as f32, 9000.], 300);
            assert!((s * w as f64).round() * (s * 9000.).round() <= MAX_PIXELS as f64);
        }
    }
}
