// SPDX-License-Identifier: GPL-3.0-or-later
use super::{AppError, ErrorCode, PrintOptions, Scaling};

pub(super) const MAX_RANGES: usize = 256;
pub(super) type Range = (u32, u32);

pub(super) fn invalid() -> AppError {
    AppError::new(
        ErrorCode::PageOutOfRange,
        "Choose valid page numbers in ascending order (for example, 1-3, 7)",
    )
}

// Validate both IPC input and the ranges returned by the native dialog.
// Disjoint ordered intervals bound the amount of work by the page count.
pub(super) fn validate(ranges: &[Range], count: u32) -> Result<(), AppError> {
    if ranges.is_empty() || ranges.len() > MAX_RANGES {
        return Err(invalid());
    }
    let mut previous = 0;
    for &(from, to) in ranges {
        if from <= previous || from > to || to > count {
            return Err(invalid());
        }
        previous = to;
    }
    Ok(())
}

pub(super) fn parse(options: &PrintOptions, count: u32) -> Result<Vec<Range>, AppError> {
    if options.current_page_index.is_some_and(|i| i >= count) || count == 0 {
        return Err(invalid());
    }
    let number = |s: &str| {
        let s = s.trim();
        if !s.bytes().all(|b| b.is_ascii_digit()) {
            return Err(invalid());
        }
        s.parse::<u32>().map_err(|_| invalid())
    };
    let mut ranges = vec![];
    match options.range.trim() {
        "all" => ranges.push((1, count)),
        "current" => {
            let page = options.current_page_index.ok_or_else(invalid)? + 1;
            ranges.push((page, page));
        }
        other => {
            for part in other.split(',').take(MAX_RANGES + 1) {
                let (a, b) = part.split_once('-').unwrap_or((part, part));
                ranges.push((number(a)?, number(b)?));
            }
        }
    }
    validate(&ranges, count)?;
    Ok(ranges)
}

#[derive(Clone, Copy)]
pub(super) struct Paper {
    pub printable: [i32; 2],
    pub physical: [i32; 2],
    pub offset: [i32; 2],
    pub dpi: [i32; 2],
}

#[derive(Debug, PartialEq)]
pub(super) struct Placement {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub rotate: i32,
}

impl Paper {
    pub fn place(
        self,
        [mut w, mut h]: [f64; 2],
        options: &PrintOptions,
    ) -> Result<Placement, AppError> {
        let invalid = || {
            AppError::new(
                ErrorCode::Unsupported,
                "Invalid or oversized print geometry",
            )
        };
        if ![w, h].iter().all(|x| x.is_finite() && *x > 0.)
            || self
                .printable
                .into_iter()
                .chain(self.physical)
                .chain(self.dpi)
                .any(|n| !(1..=1_000_000).contains(&n))
            || (0..2).any(|i| self.offset[i] < 0 || self.offset[i] > self.physical[i])
        {
            return Err(invalid());
        }
        let [dx, dy] = self.dpi.map(|d| f64::from(d) / 72.);
        let landscape = f64::from(self.physical[0]) / dx > f64::from(self.physical[1]) / dy;
        let rotate = options.auto_rotate && (w > h) != landscape && w != h;
        if rotate {
            std::mem::swap(&mut w, &mut h);
        }
        let fit =
            (f64::from(self.printable[0]) / (w * dx)).min(f64::from(self.printable[1]) / (h * dy));
        let scale = match options.scaling {
            Scaling::Fit => fit,
            Scaling::ActualSize => 1.,
            Scaling::Shrink => fit.min(1.),
        };
        let axis = |i: usize, extent: f64| {
            let pixels = (extent * scale).round();
            if !(1.0..=1_000_000.).contains(&pixels) {
                return Err(invalid());
            }
            let size = pixels as i32;
            // GDI origins are relative to the printable corner. Prefer physical
            // centering, clamping to the printable rectangle whenever it fits.
            let mut pos = 0;
            if options.center {
                pos = (self.physical[i] - size) / 2 - self.offset[i];
                if size <= self.printable[i] {
                    pos = pos.clamp(0, self.printable[i] - size);
                }
            }
            Ok((pos, size))
        };
        let (x, width) = axis(0, w * dx)?;
        let (y, height) = axis(1, h * dy)?;
        Ok(Placement {
            x,
            y,
            width,
            height,
            rotate: i32::from(rotate),
        })
    }

    pub fn bitmap(self, target: &Placement, limit: f64) -> [i32; 2] {
        let w = f64::from(target.width) / f64::from(self.dpi[0]);
        let h = f64::from(target.height) / f64::from(self.dpi[1]);
        let dpi = limit
            .min((16_777_216. / (w * h)).sqrt())
            .min(32767. / w.max(h));
        [w, h].map(|inches| (inches * dpi).floor().max(1.) as i32)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ranges() {
        let mut options = PrintOptions::default();
        assert_eq!(parse(&options, 7).unwrap(), [(1, 7)]);
        options.range = "current".into();
        assert!(parse(&options, 7).is_err());
        options.current_page_index = Some(6);
        assert_eq!(parse(&options, 7).unwrap(), [(7, 7)]);
        options.range = " 1 - 3, 7 ".into();
        assert_eq!(parse(&options, 7).unwrap(), [(1, 3), (7, 7)]);
        for bad in [
            "",
            "0",
            "8",
            "-1",
            "+1",
            "1,",
            "3-2",
            "1-3,3",
            "7,1",
            "1-2-3",
            "4294967296",
        ] {
            options.range = bad.into();
            assert!(parse(&options, 7).is_err(), "{bad}");
        }
        assert!(validate(&vec![(1, 1); MAX_RANGES + 1], 7).is_err());
    }

    const PAPER: Paper = Paper {
        printable: [600, 1600],
        physical: [660, 1800],
        offset: [20, 60],
        dpi: [72, 144],
    };
    #[test]
    fn physical_center_scaling_and_rotation_use_both_resolutions() {
        let mut options = PrintOptions::default();
        let fit = Placement {
            x: 0,
            y: 0,
            width: 600,
            height: 1600,
            rotate: 0,
        };
        assert_eq!(PAPER.place([300., 400.], &options).unwrap(), fit);
        let landscape = Paper {
            printable: [800, 1200],
            physical: [900, 1320],
            offset: [30, 40],
            dpi: [72, 144],
        };
        for scaling in [Scaling::Fit, Scaling::Shrink, Scaling::ActualSize] {
            options.scaling = scaling;
            assert_eq!(
                PAPER.place([800., 600.], &options).unwrap(),
                Placement { rotate: 1, ..fit }
            );
            assert_eq!(
                landscape.place([600., 800.], &options).unwrap(),
                Placement {
                    x: 0,
                    y: 0,
                    width: 800,
                    height: 1200,
                    rotate: 1
                }
            );
            assert_eq!(landscape.place([800., 600.], &options).unwrap().rotate, 0);
        }
        let small = Placement {
            x: 160,
            y: 440,
            width: 300,
            height: 800,
            rotate: 0,
        };
        assert_eq!(PAPER.place([300., 400.], &options).unwrap(), small);
        assert_eq!(PAPER.place([1200., 1600.], &options).unwrap().x, -290);
        options.scaling = Scaling::Shrink;
        assert_eq!(PAPER.place([1200., 1600.], &options).unwrap(), fit);
        assert_eq!(PAPER.place([300., 400.], &options).unwrap(), small);
        options.center = false;
        options.auto_rotate = false;
        assert_eq!(
            PAPER.place([400., 300.], &options).unwrap(),
            Placement {
                x: 0,
                y: 0,
                width: 400,
                height: 600,
                rotate: 0
            }
        );
        assert!(PAPER.place([0., 1.], &options).is_err());
        assert!(PAPER.place([f64::NAN, 1.], &options).is_err());
        assert_eq!(PAPER.bitmap(&fit, 150.), [1250, 1666]);
        let [w, h] = PAPER.bitmap(
            &Placement {
                width: 100000,
                height: 50000,
                ..fit
            },
            300.,
        );
        assert!(w * h <= 16_777_216);
    }
}
