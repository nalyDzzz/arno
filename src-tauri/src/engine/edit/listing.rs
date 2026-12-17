// SPDX-License-Identifier: GPL-3.0-or-later
//! Read the visible revision directly through PDFium, including before the
//! first edit. A handle never escapes the live page that owns it.
use super::*;
use pdfium_render::prelude::PdfiumLibraryBindingsAccessor;
use pdfium_render::prelude::{
    FPDF_ANNOTATION, FPDF_FORMHANDLE, FPDF_PAGE, FS_POINTF, PdfiumLibraryBindings,
};
use std::os::raw::c_ulong;

struct Handle<'a> {
    api: &'a dyn PdfiumLibraryBindings,
    raw: FPDF_ANNOTATION,
}
impl Drop for Handle<'_> {
    fn drop(&mut self) {
        // SAFETY: exactly one guard per owned annotation handle.
        unsafe { self.api.FPDFPage_CloseAnnot(self.raw) }
    }
}
fn wide(get: impl Fn(*mut u16, c_ulong) -> c_ulong) -> String {
    let n = get(std::ptr::null_mut(), 0);
    if !(2..=4 * 1024 * 1024).contains(&n) || !n.is_multiple_of(2) {
        return String::new();
    }
    let mut buf = vec![0; n as usize / 2];
    if get(buf.as_mut_ptr(), n) != n {
        return String::new();
    }
    String::from_utf16_lossy(&buf[..buf.len() - 1])
}

impl Handle<'_> {
    fn string(&self, key: &str) -> String {
        // SAFETY: all keys are literal strings. wide queries byte counts and
        // supplies u16-aligned space for the string and its terminator.
        wide(|p, n| unsafe { self.api.FPDFAnnot_GetStringValue(self.raw, key, p, n) })
    }
    fn number(&self, key: &str) -> Option<f32> {
        let mut v = 0.;
        // SAFETY: valid output pointer for the lifetime of this call.
        (unsafe { self.api.FPDFAnnot_GetNumberValue(self.raw, key, &mut v) } != 0 && v.is_finite())
            .then_some(v)
    }
    fn rect(&self, display: Display, flags: i32) -> Rect {
        // SAFETY: FS_RECTF is four floats. The page and annotation are live.
        unsafe {
            let mut r = std::mem::zeroed();
            self.api.FPDFAnnot_GetRect(self.raw, &mut r);
            let a = display.point(r.left, r.top);
            let b = display.point(r.right, r.bottom);
            if flags & 16 != 0 {
                Rect {
                    x: a.x,
                    y: a.y,
                    width: (r.right - r.left).abs(),
                    height: (r.top - r.bottom).abs(),
                }
            } else {
                Rect {
                    x: a.x.min(b.x),
                    y: a.y.min(b.y),
                    width: (a.x - b.x).abs(),
                    height: (a.y - b.y).abs(),
                }
            }
        }
    }
    fn field(&self, form: FPDF_FORMHANDLE, d: Display, id: String) -> FormField {
        use FieldKind::*;
        let api = self.api;
        let a = self.raw;
        // SAFETY: this form belongs to the open document. All buffer calls
        // use PDFium's byte-count convention, including NUL.
        unsafe {
            let kind = match api.FPDFAnnot_GetFormFieldType(form, a) {
                1 => Button,
                2 => Checkbox,
                3 => Radio,
                4 => Combo,
                5 => List,
                6 => Text,
                7 => Signature,
                _ => Unknown,
            };
            let flags = api.FPDFAnnot_GetFormFieldFlags(form, a);
            let button = matches!(kind, Checkbox | Radio);
            let name = wide(|p, n| api.FPDFAnnot_GetFormFieldName(form, a, p, n));
            let value = wide(|p, n| api.FPDFAnnot_GetFormFieldValue(form, a, p, n));
            let state = self.string("AS");
            let options = (0..api.FPDFAnnot_GetOptionCount(form, a))
                .map(|i| {
                    let label = wide(|p, n| api.FPDFAnnot_GetOptionLabel(form, a, i, p, n));
                    FormOption {
                        value: label.clone(),
                        label,
                    }
                })
                .collect();
            let checked = button.then(|| {
                if state.is_empty() {
                    api.FPDFAnnot_IsChecked(form, a) != 0
                } else {
                    state != "Off"
                }
            });
            let value = if checked == Some(false) {
                "Off".into()
            } else {
                value
            };
            FormField {
                tab_order: 0,
                id,
                rect: self.rect(d, 0),
                kind,
                options,
                group_id: (kind == Radio || api.FPDFAnnot_GetFormControlCount(form, a) > 1)
                    .then(|| name.clone()),
                export_value: button.then(|| {
                    let export = wide(|p, n| api.FPDFAnnot_GetFormFieldExportValue(form, a, p, n));
                    if !state.is_empty() && state != "Off" {
                        state.clone()
                    } else if !export.is_empty() {
                        export
                    } else {
                        "On".into()
                    }
                }),
                checked,
                read_only: flags & 1 != 0
                    || matches!(kind, Button | Signature | Unknown)
                    || (kind == List && flags & (1 << 21) != 0),
                required: flags & 2 != 0,
                multiline: kind == Text && flags & (1 << 12) != 0,
                max_length: self
                    .number("MaxLen")
                    .filter(|v| *v > 0.)
                    .map(|v| v as usize),
                name,
                value,
            }
        }
    }

    fn annotation(
        &self,
        page: FPDF_PAGE,
        display: Display,
        id: String,
        lookup: impl Fn(i32, &Handle) -> String,
    ) -> Result<Annotation> {
        let api = self.api;
        let a = self.raw;
        let subtype = self.string("Subtype");
        // SAFETY: the page outlives the handle. Each output struct contains
        // only floats. Path calls pass point counts, not byte lengths.
        unsafe {
            let flags = api.FPDFAnnot_GetFlags(a);
            let rect = self.rect(display, flags);
            let (size, rgb) = annotations::default_style(&self.string("DA"));
            let (mut r, mut g, mut b, mut alpha) = (0, 0, 0, 255);
            api.FPDFAnnot_GetColor(a, 0, &mut r, &mut g, &mut b, &mut alpha);
            let (mut h, mut v, mut width) = (0., 0., 1.);
            api.FPDFAnnot_GetBorder(a, &mut h, &mut v, &mut width);
            let style = self.string("RctStyle");
            if style.is_empty() && matches!(subtype.as_str(), "Square" | "Circle" | "Line") {
                // PDFium declines GetColor for annotations with an AP.
                // Report a simple stroke when its operators are available.
                let ap = wide(|p, n| api.FPDFAnnot_GetAP(a, 0, p, n));
                let (pen, stroke) = annotations::graphics_style(&ap, true);
                if let Some(rgb) = stroke {
                    [r, g, b] = rgb.map(u32::from);
                }
                if let Some(pen) = pen {
                    width = pen;
                }
            }
            let (color, stroke_width, line_endings): ([u8; 3], f32, [String; 2]) =
                serde_json::from_str(&style).unwrap_or((
                    [r as u8, g as u8, b as u8],
                    width,
                    ["None".into(), "None".into()],
                ));
            let mut quads = vec![];
            for i in 0..api.FPDFAnnot_CountAttachmentPoints(a).min(25000) {
                let mut q = std::mem::zeroed();
                if api.FPDFAnnot_GetAttachmentPoints(a, i, &mut q) != 0 {
                    quads.push([
                        display.point(q.x1, q.y1),
                        display.point(q.x2, q.y2),
                        display.point(q.x3, q.y3),
                        display.point(q.x4, q.y4),
                    ]);
                }
            }
            let mut ink_paths = vec![];
            let mut budget = 100_000;
            for i in 0..api.FPDFAnnot_GetInkListCount(a).min(100_000) {
                let n = api.FPDFAnnot_GetInkListPath(a, i, std::ptr::null_mut(), 0);
                if n > budget {
                    return Err(unsupported("Oversized ink path"));
                }
                budget -= n;
                let mut pts = vec![FS_POINTF { x: 0., y: 0. }; n as usize];
                if n > 0 && api.FPDFAnnot_GetInkListPath(a, i, pts.as_mut_ptr(), n) == n {
                    ink_paths.push(pts.iter().map(|p| display.point(p.x, p.y)).collect());
                }
            }
            let (mut start, mut end) = (std::mem::zeroed(), std::mem::zeroed());
            let line = (api.FPDFAnnot_GetLine(a, &mut start, &mut end) != 0)
                .then(|| [display.point(start.x, start.y), display.point(end.x, end.y)]);
            let raw = api.FPDFAnnot_GetLinkedAnnot(a, "IRT");
            let in_reply_to = if raw.is_null() {
                None
            } else {
                let parent = Handle { api, raw };
                let i = api.FPDFPage_GetAnnotIndex(page, raw);
                (i >= 0).then(|| lookup(i, &parent))
            };
            Ok(Annotation {
                id,
                rect,
                color: (subtype != "Text" || api.FPDFAnnot_HasKey(a, "C") != 0)
                    .then_some(rgb.unwrap_or(color)),
                stroke_width,
                line_endings,
                line,
                quads,
                ink_paths,
                in_reply_to,
                editable: Default::default(),
                locked_reason: Some("This annotation is locked or unsupported."),
                read_only: !annotations::SUPPORTED.contains(&subtype.as_str())
                    || flags & (64 | 128 | 512) != 0,
                subtype,
                opacity: self.number("CA").unwrap_or(1.),
                contents: self.string("Contents"),
                author: self.string("T"),
                modified: self.string("M"),
                font_size: size.unwrap_or(12.),
                icon: self.string("Name"),
            })
        }
    }
}

pub(super) fn slot(page: u32, i: usize, nm: &str) -> String {
    if let Some(id) = nm.strip_prefix("Recto-")
        && id
            .split_once('.')
            .is_some_and(|(n, g)| n.parse::<u32>().is_ok() && g.parse::<u16>().is_ok())
    {
        id.into()
    } else {
        format!("slot:{page}:{i}")
    }
}
impl Document {
    pub(in crate::engine) fn list(
        &self,
        index: u32,
        forms: bool,
    ) -> Result<(Vec<Annotation>, Vec<FormField>)> {
        let page = self.page(index)?;
        let d = *self.display(index, &page)?;
        let api = self.pdf.bindings();
        let raw = api.get_handle_from_page(&page);
        let mut annotations = vec![];
        let mut fields = vec![];
        let form = self.pdf.form().map(|f| api.get_handle_from_form(f));
        let lookup = |i: i32, a: &Handle| {
            self.editor
                .as_ref()
                .and_then(|e| {
                    let key = e.annots(index).ok()?.get(i as usize)?.as_reference().ok()?;
                    Some(e.public_id(index, key))
                })
                .unwrap_or_else(|| slot(index, i as usize, &a.string("NM")))
        };
        // SAFETY: keep the page, document and form alive through iteration.
        unsafe {
            if forms && api.FPDF_GetFormType(api.get_handle_from_document(&self.pdf)) >= 2 {
                return Err(AppError::new(
                    ErrorCode::UnsupportedXfa,
                    "XFA forms are not supported",
                ));
            }
            for i in 0..api.FPDFPage_GetAnnotCount(raw) {
                let ptr = api.FPDFPage_GetAnnot(raw, i);
                if ptr.is_null() {
                    continue;
                }
                let a = Handle { api, raw: ptr };
                let id = lookup(i, &a);
                if forms {
                    if let Some(form) = form
                        && api.FPDFAnnot_GetSubtype(ptr) == 20
                    {
                        fields.push(a.field(form, d, id));
                    }
                } else {
                    annotations.push(a.annotation(raw, d, id, lookup)?);
                }
            }
        }
        Ok((annotations, fields))
    }
}
