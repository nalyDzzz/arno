// SPDX-License-Identifier: GPL-3.0-or-later
use super::{
    AppError, Document, ErrorCode, PrintOptions, Selection, Ticket,
    layout::{self, Paper, Placement},
};
use pdfium_render::prelude::*;
use windows_sys::{
    Win32::{
        Foundation::{ERROR_CANCELLED, ERROR_PRINT_CANCELLED, GlobalFree},
        Graphics::Gdi::*,
        Storage::Xps::{AbortDoc, DOCINFOW, EndDoc, EndPage, StartDocW, StartPage},
        UI::Controls::Dialogs::*,
    },
    core::w,
};

fn failure(what: &str) -> AppError {
    let error = std::io::Error::last_os_error();
    let code = match error.raw_os_error().map(|n| n as u32) {
        Some(ERROR_CANCELLED | ERROR_PRINT_CANCELLED) => ErrorCode::Cancelled,
        _ => ErrorCode::Io,
    };
    AppError::new(code, format!("{what}: {error}"))
}

// A printer DC (never a window DC) has one owner. Ownership moves from
// the dialog to StartDoc and then to the engine, never shared concurrently.
pub(super) struct Printer {
    pub(super) dc: HDC,
    pub(super) active: bool,
}
// SAFETY: only printer DCs from PrintDlgEx or CreateDC are accepted. All
// access including finalization is exclusive and ordered by channel handoff.
unsafe impl Send for Printer {}

impl Drop for Printer {
    fn drop(&mut self) {
        let _ = self.abort();
        if !self.dc.is_null() {
            // SAFETY: this owner alone releases the DC, including on unwind.
            unsafe {
                DeleteDC(self.dc);
            }
        }
    }
}

impl Ticket {
    /// Run on the STA thread that owns Recto's main window.
    pub fn show(
        mut self,
        owner: windows::Win32::Foundation::HWND,
    ) -> Result<Option<Selection>, AppError> {
        let mut ranges = [PRINTPAGERANGE::default(); layout::MAX_RANGES];
        let mode = match self.options.range.trim() {
            "all" => PD_ALLPAGES,
            "current" => PD_CURRENTPAGE,
            _ => PD_PAGENUMS,
        };
        for (out, &(a, b)) in ranges.iter_mut().zip(&self.ranges) {
            out.nFromPage = a;
            out.nToPage = b;
        }
        let mut dlg = PRINTDLGEXW {
            lStructSize: size_of::<PRINTDLGEXW>() as u32,
            hwndOwner: owner.0,
            Flags: PD_RETURNDC
                | PD_NOSELECTION
                | PD_HIDEPRINTTOFILE
                | PD_USEDEVMODECOPIESANDCOLLATE
                | mode,
            nMinPage: 1,
            nMaxPage: self.source.count,
            nCopies: 1,
            nPageRanges: if mode == PD_PAGENUMS {
                self.ranges.len() as u32
            } else {
                0
            },
            nMaxPageRanges: ranges.len() as u32,
            lpPageRanges: ranges.as_mut_ptr(),
            nStartPage: START_PAGE_GENERAL,
            ..Default::default()
        };
        if self.options.current_page_index.is_none() {
            dlg.Flags |= PD_NOCURRENTPAGE;
        }
        // SAFETY: the owned window and fixed range buffer live through this
        // synchronous modal call. Windows returns both global allocations.
        let status = unsafe {
            let status = PrintDlgExW(&mut dlg);
            if !dlg.hDevMode.is_null() {
                GlobalFree(dlg.hDevMode);
            }
            if !dlg.hDevNames.is_null() {
                GlobalFree(dlg.hDevNames);
            }
            status
        };
        let printer = Printer {
            dc: dlg.hDC,
            active: false,
        };
        if status < 0 {
            return Err(AppError::new(
                ErrorCode::Io,
                format!("Print dialog failed (0x{status:08X})"),
            ));
        }
        if dlg.dwResultAction != PD_RESULT_PRINT {
            return Ok(None);
        }
        if printer.dc.is_null() {
            return Err(AppError::new(ErrorCode::Io, "No printer device context"));
        }
        self.ranges = if dlg.Flags & PD_PAGENUMS != 0 {
            ranges
                .get(..dlg.nPageRanges as usize)
                .ok_or_else(layout::invalid)?
                .iter()
                .map(|r| (r.nFromPage, r.nToPage))
                .collect()
        } else if dlg.Flags & PD_CURRENTPAGE != 0 {
            let page = self
                .options
                .current_page_index
                .ok_or_else(layout::invalid)?
                + 1;
            vec![(page, page)]
        } else {
            vec![(1, self.source.count)]
        };
        layout::validate(&self.ranges, self.source.count)?;
        Ok(Some(Selection {
            ticket: self,
            printer,
            #[cfg(test)]
            output: Default::default(),
        }))
    }
}

impl Selection {
    // A PDF or XPS driver may prompt for its destination here.
    pub(super) async fn start(mut self) -> Result<Option<Self>, AppError> {
        tauri::async_runtime::spawn_blocking(move || {
            let info = DOCINFOW {
                cbSize: size_of::<DOCINFOW>() as i32,
                lpszDocName: w!("Recto"),
                ..Default::default()
            };
            #[cfg(test)]
            let output: Vec<_> = {
                use std::os::windows::ffi::OsStrExt;
                self.output.as_os_str().encode_wide().chain([0]).collect()
            };
            #[cfg(test)]
            let info = DOCINFOW {
                lpszOutput: output.as_ptr(),
                ..info
            };
            // SAFETY: live printer DC, any test path is terminated and
            // remains in scope until the driver has consumed it.
            if unsafe { StartDocW(self.printer.dc, &info) } <= 0 {
                let error = failure("Cannot start print job");
                if error.code == ErrorCode::Cancelled {
                    return Ok(None);
                }
                return Err(error);
            }
            self.printer.active = true;
            Ok(Some(self))
        })
        .await
        .map_err(AppError::internal)?
    }
}

impl Printer {
    pub(super) fn abort(&mut self) -> Result<(), AppError> {
        // SAFETY: at most one abort for an outstanding job.
        if std::mem::take(&mut self.active) && unsafe { AbortDoc(self.dc) } <= 0 {
            return Err(failure("Cannot abort print job"));
        }
        Ok(())
    }

    pub(super) fn finish(&mut self) -> Result<(), AppError> {
        // SAFETY: called after the final EndPage on this DC.
        if unsafe { EndDoc(self.dc) } <= 0 {
            return Err(failure("Cannot finish print job"));
        }
        self.active = false;
        Ok(())
    }

    fn paper(&self) -> Paper {
        // SAFETY: query scalar capabilities on a live printer DC.
        let cap = |i: u32| unsafe { GetDeviceCaps(self.dc, i as i32) };
        Paper {
            printable: [cap(HORZRES), cap(VERTRES)],
            physical: [cap(PHYSICALWIDTH), cap(PHYSICALHEIGHT)],
            offset: [cap(PHYSICALOFFSETX), cap(PHYSICALOFFSETY)],
            dpi: [cap(LOGPIXELSX), cap(LOGPIXELSY)],
        }
    }

    pub(super) fn page(
        &mut self,
        doc: &Document,
        index: u32,
        options: &PrintOptions,
        degraded: bool,
    ) -> Result<(), AppError> {
        let page = doc.page(index)?;
        let paper = self.paper();
        let dest = paper.place(
            [page.width().value.into(), page.height().value.into()],
            options,
        )?;
        const FPDF_PRINTING: i32 = 0x800;
        const FPDF_ANNOT: i32 = 1;
        let flags = FPDF_PRINTING
            | if options.include_annotations {
                FPDF_ANNOT
            } else {
                0
            };
        let widgets = options.include_annotations
            && page.annotations().iter().any(|a| {
                matches!(
                    a.annotation_type(),
                    PdfPageAnnotationType::Widget | PdfPageAnnotationType::XfaWidget
                )
            });
        // SAFETY: one page at a time between StartDoc and EndDoc. On any
        // failure the job guard aborts the entire document.
        if unsafe { StartPage(self.dc) } <= 0 {
            return Err(failure("Cannot start print page"));
        }
        // PDFium may allocate an intermediate bitmap at the full destination
        // size for transparency. Bound that risk even in vector mode.
        if degraded
            || options.print_as_image
            || widgets
            || i64::from(dest.width) * i64::from(dest.height) > 128 * 1024 * 1024
        {
            let size = paper.bitmap(&dest, if degraded { 150. } else { 300. });
            self.image(doc, &page, &dest, size, flags, widgets)?;
        } else {
            let api = doc.pdf.bindings();
            // SAFETY: live page on the engine thread, exclusive printer DC.
            unsafe {
                api.FPDF_RenderPage(
                    windows::Win32::Graphics::Gdi::HDC(self.dc),
                    api.get_handle_from_page(&page),
                    dest.x,
                    dest.y,
                    dest.width,
                    dest.height,
                    dest.rotate,
                    flags,
                );
            }
        }
        // SAFETY: completes the page opened above.
        if unsafe { EndPage(self.dc) } <= 0 {
            return Err(failure("Cannot finish print page"));
        }
        Ok(())
    }

    fn image(
        &self,
        doc: &Document,
        page: &PdfPage<'_>,
        dest: &Placement,
        [w, h]: [i32; 2],
        flags: i32,
        widgets: bool,
    ) -> Result<(), AppError> {
        let bitmap = PdfBitmap::empty(w, h, PdfBitmapFormat::BGRA).map_err(AppError::internal)?;
        let api = doc.pdf.bindings();
        let raw = api.get_handle_from_bitmap(&bitmap);
        let page = api.get_handle_from_page(page);
        let info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w,
                biHeight: -h,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB,
                ..Default::default()
            },
            ..Default::default()
        };
        // SAFETY: the bitmap owns a top-down, tightly packed 32-bit buffer
        // through StretchDIBits. The same page transform paints its widgets.
        unsafe {
            if api.FPDFBitmap_FillRect(raw, 0, 0, w, h, 0xffffffff) == 0 {
                return Err(AppError::internal("Cannot initialize print bitmap"));
            }
            api.FPDF_RenderPageBitmap(raw, page, 0, 0, w, h, dest.rotate, flags);
            if widgets && let Some(form) = doc.pdf.form() {
                api.FPDF_FFLDraw(
                    api.get_handle_from_form(form),
                    raw,
                    page,
                    0,
                    0,
                    w,
                    h,
                    dest.rotate,
                    flags,
                );
            }
            if StretchDIBits(
                self.dc,
                dest.x,
                dest.y,
                dest.width,
                dest.height,
                0,
                0,
                w,
                h,
                api.FPDFBitmap_GetBuffer(raw),
                &info,
                DIB_RGB_COLORS,
                SRCCOPY,
            ) <= 0
            {
                return Err(failure("Cannot print page image"));
            }
        }
        Ok(())
    }
}
