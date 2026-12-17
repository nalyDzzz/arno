// SPDX-License-Identifier: GPL-3.0-or-later
//! Standard Helvetica advances (WinAnsi order, thousandths of an em).
use super::*;
use std::fmt::Write;
const WIDTHS: [u16; 224] = [
    278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556,
    556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667,
    611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667,
    667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500,
    222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
    350, 556, 350, 222, 556, 333, 1000, 556, 556, 333, 1000, 667, 333, 1000, 350, 611, 350, 350,
    222, 222, 333, 333, 350, 556, 1000, 333, 1000, 500, 333, 944, 350, 500, 667, 278, 333, 556,
    556, 556, 556, 260, 556, 333, 737, 370, 556, 584, 333, 737, 333, 400, 584, 333, 333, 333, 556,
    537, 278, 333, 333, 365, 556, 834, 834, 834, 611, 667, 667, 667, 667, 667, 667, 1000, 722, 667,
    667, 667, 667, 278, 278, 278, 278, 722, 722, 778, 778, 778, 778, 778, 584, 778, 722, 722, 722,
    722, 667, 667, 611, 556, 556, 556, 556, 556, 556, 889, 500, 556, 556, 556, 556, 278, 278, 278,
    278, 556, 556, 556, 556, 556, 556, 556, 584, 611, 556, 556, 556, 556, 500, 556, 500,
];

pub(super) fn advance(line: &[u8], size: f32) -> f32 {
    line.iter()
        .map(|c| WIDTHS[usize::from(*c) - 32] as f32)
        .sum::<f32>()
        * size
        / 1000.
}

fn lines(value: &[u8], size: f32, width: f32, wrap: bool) -> Vec<&[u8]> {
    let mut output = Vec::new();
    for mut line in value.split(|c| *c == b'\n') {
        while wrap && line.len() > 1 {
            let mut used = 0.;
            let mut space = 0;
            let mut end = line.len();
            for (i, c) in line.iter().enumerate() {
                used += advance(std::slice::from_ref(c), size);
                if used > width {
                    end = if *c == b' ' {
                        i + 1
                    } else if space > 0 {
                        space
                    } else {
                        i.max(1)
                    };
                    break;
                }
                if *c == b' ' {
                    space = i + 1;
                }
            }
            if end == line.len() {
                break;
            }
            output.push(&line[..end]);
            line = &line[end..];
        }
        output.push(line);
    }
    output
}

pub(super) struct Layout {
    pub width: f32,
    pub height: f32,
    pub font_size: f32,
    pub alignment: i64,
    pub multiline: bool,
    pub cells: Option<usize>,
}

impl Layout {
    pub fn draw(&self, value: &str, flatten: bool) -> Result<String> {
        let bytes = appearance::encode(value)?;
        let w = self.width - 4.;
        let h = self.height - 2.;
        let fits = |size: f32| {
            if let Some(count) = self.cells {
                return bytes.len() <= count
                    && size * 1.2 <= h
                    && bytes
                        .chunks(1)
                        .all(|c| advance(c, size) <= self.width / count as f32);
            }
            let wrapped = lines(&bytes, size, w, self.multiline);
            wrapped.len() as f32 * size * 1.2 <= h
                && wrapped.iter().all(|line| advance(line, size) <= w)
        };
        let mut size = self.font_size;
        if size == 0. {
            // Auto-size, including rewrapping after each trial.
            let (mut low, mut high) = (1., self.height.clamp(1., 500.));
            for _ in 0..16 {
                let mid = (low + high) / 2.;
                if fits(mid) { low = mid } else { high = mid }
            }
            size = (low * 100.).floor() / 100.;
        }
        if !bytes.is_empty() && flatten && !fits(size) {
            return Err(invalid("The entire field value must fit before flattening"));
        }
        let mut ops = format!("BT /Helv {size} Tf ");
        let mut show = |x: f32, y: f32, line: &[u8]| {
            write!(ops, "1 0 0 -1 {x} {y} Tm <").unwrap();
            for byte in line {
                write!(ops, "{byte:02X}").unwrap();
            }
            ops.push_str("> Tj ");
        };
        let align = |remaining: f32| match self.alignment {
            1 => remaining / 2.,
            2 => remaining,
            _ => 0.,
        };
        let baseline = (self.height + size * 0.64) / 2.;
        if let Some(count) = self.cells {
            let cell = self.width / count as f32;
            let start = align(count.saturating_sub(bytes.len()) as f32).floor();
            for (i, c) in bytes.chunks(1).enumerate() {
                show(
                    (i as f32 + start + 0.5) * cell - advance(c, size) / 2.,
                    baseline,
                    c,
                );
            }
        } else {
            let mut y = if self.multiline {
                1. + size * 0.94
            } else {
                baseline
            };
            for line in lines(&bytes, size, w, self.multiline) {
                let x = 2. + align(w - advance(line, size));
                show(x, y, line);
                y += size * 1.2;
            }
        }
        ops.push_str("ET");
        Ok(ops)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn text_box_breaks_use_helvetica_widths_and_hard_lines() {
        assert_eq!(
            lines(b"iii WWW\n\nabc", 10., 30., true),
            [b"iii ".as_slice(), b"WWW", b"", b"abc"]
        );
        assert_eq!(lines(b"WWWW", 10., 20., true), [b"WW", b"WW"]);
        assert_eq!(
            lines(b"iii iii", 10., 14., true),
            [b"iii ".as_slice(), b"iii"]
        );
    }
    #[test]
    fn wrap_auto_size_alignment_and_comb() {
        let mut layout = Layout {
            width: 60.,
            height: 30.,
            font_size: 10.,
            alignment: 2,
            multiline: true,
            cells: None,
        };
        let ops = layout.draw("hello wide world", true).unwrap();
        assert_eq!(ops.matches(" Tj").count(), 2);
        assert!(layout.draw("hello world! this will not fit", true).is_err());
        layout.font_size = 0.;
        assert!(layout.draw("hello world! this will not fit", true).is_ok());
        layout.multiline = false;
        layout.cells = Some(4);
        layout.font_size = 10.;
        let ops = layout.draw("AB", true).unwrap();
        assert!(ops.contains("-1 34."));
        assert_eq!(ops.matches(" Tj").count(), 2);
        assert!(layout.draw("ABCDE", true).is_err());
    }
}
