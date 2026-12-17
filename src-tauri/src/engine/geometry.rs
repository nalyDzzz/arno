// SPDX-License-Identifier: GPL-3.0-or-later
use crate::error::AppError;
use pdfium_render::prelude::*;
use serde::{Deserialize, Serialize};

#[derive(Debug, Copy, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Point {
    pub x: f32,
    pub y: f32,
}
pub type Quad = [Point; 4];

#[derive(Debug, Copy, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Rect {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

// PDFium reports text and annotations in unrotated user space. The visible
// box is the intersection of MediaBox and CropBox, possibly offset from (0,0).
pub(super) struct Display {
    bounds: PdfRect,
    pub rotation: u16,
}

impl Display {
    pub fn new(page: &PdfPage<'_>) -> Result<Self, AppError> {
        Ok(Self {
            bounds: page
                .boundaries()
                .bounding()
                .map_err(AppError::internal)?
                .bounds,
            rotation: page.rotation().map_err(AppError::internal)?.as_degrees() as u16,
        })
    }

    pub fn position(
        &self,
        x: Option<PdfPoints>,
        y: Option<PdfPoints>,
    ) -> (Option<f32>, Option<f32>) {
        let b = &self.bounds;
        let from_left = x.map(|v| v.value - b.left().value);
        let from_top = y.map(|v| b.top().value - v.value);
        let from_right = x.map(|v| b.right().value - v.value);
        let from_bottom = y.map(|v| v.value - b.bottom().value);
        match self.rotation {
            90 => (from_bottom, from_left),
            180 => (from_right, from_bottom),
            270 => (from_top, from_right),
            _ => (from_left, from_top),
        }
    }

    pub fn rect(&self, bounds: PdfRect) -> Rect {
        let (x1, y1) = self.position(Some(bounds.left()), Some(bounds.top()));
        let (x2, y2) = self.position(Some(bounds.right()), Some(bounds.bottom()));
        let (x1, y1, x2, y2) = (x1.unwrap(), y1.unwrap(), x2.unwrap(), y2.unwrap());
        Rect {
            x: x1.min(x2),
            y: y1.min(y2),
            width: (x2 - x1).abs(),
            height: (y2 - y1).abs(),
        }
    }
}
