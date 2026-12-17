// SPDX-License-Identifier: GPL-3.0-or-later
use super::{
    AppError, Document, ErrorCode, PrintOptions, Selection, Ticket,
    layout::{self, Paper, Placement},
};
use super::{Arc, Control, Ordering, PrintSink};
use pdfium_render::prelude::*;
use std::cell::RefCell;
use windows_sys::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{EnableWindow, IsWindowEnabled};
use windows_sys::Win32::{
    Foundation::HWND, System::Threading::GetCurrentThreadId, UI::WindowsAndMessaging::*,
};

thread_local! {
    static OWNER: RefCell<Option<(isize,bool,Arc<Control>)>> = const {RefCell::new(None)};
}

// StartDoc has no owner argument. Reparent the driver's top-level prompt
// when it activates, after modal setup, keeping Recto enabled for scrolling.
unsafe extern "system" fn activation(code: i32, w: usize, l: isize) -> isize {
    // SAFETY: WH_CBT is installed only on this spool thread. HCBT_ACTIVATE
    // supplies the activating HWND. Leave nested confirmations with their owner.
    unsafe {
        if code == HCBT_ACTIVATE as i32 {
            let hwnd = w as HWND;
            let owner = GetWindow(hwnd, GW_OWNER);
            if let Some((main, was_enabled, control)) = OWNER.with_borrow(Clone::clone)
                && (owner as isize == main
                    || owner.is_null()
                    || GetWindowThreadProcessId(owner, std::ptr::null_mut())
                        != GetCurrentThreadId()
                    || IsWindowVisible(owner) == 0)
            {
                if owner as isize != main {
                    SetWindowLongPtrW(hwnd, GWLP_HWNDPARENT, main);
                }
                // The virtual PDF printer may pick Recto itself as its modal
                // owner. Only restore input when it was enabled before StartDoc.
                if was_enabled && IsWindowEnabled(main as HWND) == 0 {
                    EnableWindow(main as HWND, 1);
                }
                if control.cancelled.load(Ordering::Acquire) {
                    PostMessageW(hwnd, WM_CLOSE, 0, 0);
                }
            }
        }
        CallNextHookEx(std::ptr::null_mut(), code, w, l)
    }
}

pub(super) fn dismiss(thread: u32) {
    unsafe extern "system" fn close(hwnd: HWND, _: isize) -> i32 {
        // SAFETY: enumerate only this job's dedicated thread windows.
        unsafe {
            if IsWindowVisible(hwnd) != 0 {
                PostMessageW(hwnd, WM_CLOSE, 0, 0);
            }
        }
        1
    }
    if thread != 0 {
        // SAFETY: the job owns this thread until driver cleanup completes.
        unsafe {
            EnumThreadWindows(thread, Some(close), 0);
        }
    }
}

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
// the dialog to a dedicated print thread, never shared concurrently.
pub(super) struct Printer {
    pub(super) dc: HDC,
    pub(super) active: bool,
    pub(super) owner: isize,
    pub(super) pdf_output: bool,
    pub(super) hook: HHOOK,
    #[cfg(test)]
    pub(super) output: std::path::PathBuf,
}
// SAFETY: only printer DCs from PrintDlgEx or CreateDC are accepted. All
// access including finalization is exclusive and ordered by channel handoff.
unsafe impl Send for Printer {}

impl Drop for Printer {
    fn drop(&mut self) {
        let _ = self.abort();
        if !self.hook.is_null() {
            // SAFETY: hook lifetime is bounded by this thread's DC owner.
            unsafe {
                UnhookWindowsHookEx(self.hook);
            }
            OWNER.with_borrow_mut(|slot| *slot = None);
        }
        if !self.dc.is_null() {
            // SAFETY: this owner alone releases the DC, including on unwind.
            unsafe {
                DeleteDC(self.dc);
            }
        }
    }
}

// StartDoc's default PORTPROMPT dialog can disable whichever application
// happens to be foreground. Ask for the PDF name on our own thread instead.
fn microsoft_pdf(names: windows_sys::Win32::Foundation::HGLOBAL) -> bool {
    if names.is_null() {
        return false;
    }
    // SAFETY: PrintDlgExW owns the DEVNAMES allocation until GlobalFree.
    // Its offsets are in UTF-16 code units. Bound each read by GlobalSize.
    unsafe {
        let len = GlobalSize(names) / 2;
        let ptr = GlobalLock(names).cast::<u16>();
        if ptr.is_null() {
            return false;
        }
        let data = std::slice::from_raw_parts(ptr, len);
        let pdf = data
            .get(std::mem::offset_of!(DEVNAMES, wDeviceOffset) / 2)
            .and_then(|offset| data.get(*offset as usize..))
            .is_some_and(|s| {
                s.starts_with(
                    &"Microsoft Print to PDF\0"
                        .encode_utf16()
                        .collect::<Vec<_>>(),
                )
            });
        GlobalUnlock(names);
        pdf
    }
}

fn output_path(owner: isize) -> Result<Vec<u16>, AppError> {
    let mut path = vec![0u16; 32768];
    let mut dlg = OPENFILENAMEW {
        lStructSize: size_of::<OPENFILENAMEW>() as u32,
        hwndOwner: owner as HWND,
        lpstrTitle: w!("Save Print Output As"),
        lpstrFilter: w!("PDF files (*.pdf)\0*.pdf\0"),
        lpstrDefExt: w!("pdf"),
        lpstrFile: path.as_mut_ptr(),
        nMaxFile: path.len() as u32,
        Flags: OFN_EXPLORER | OFN_NOCHANGEDIR | OFN_OVERWRITEPROMPT | OFN_PATHMUSTEXIST,
        ..Default::default()
    };
    // SAFETY: the buffer remains live for this synchronous common dialog.
    unsafe {
        if GetSaveFileNameW(&mut dlg) == 0 {
            let code = CommDlgExtendedError();
            if code == 0 {
                return Err(AppError::new(ErrorCode::Cancelled, "Printing cancelled"));
            }
            return Err(AppError::new(
                ErrorCode::Io,
                format!("Cannot select print output ({code})"),
            ));
        }
    }
    Ok(path)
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
        let (status, pdf_output) = unsafe {
            let status = PrintDlgExW(&mut dlg);
            if !dlg.hDevMode.is_null() {
                GlobalFree(dlg.hDevMode);
            }
            let pdf_output = microsoft_pdf(dlg.hDevNames);
            if !dlg.hDevNames.is_null() {
                GlobalFree(dlg.hDevNames);
            }
            (status, pdf_output)
        };
        let printer = Printer {
            dc: dlg.hDC,
            pdf_output,
            active: false,
            owner: owner.0 as isize,
            hook: std::ptr::null_mut(),
            #[cfg(test)]
            output: Default::default(),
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
        }))
    }
}

impl PrintSink for Printer {
    fn start(&mut self, control: &Arc<Control>) -> Result<Paper, AppError> {
        if self.owner != 0 {
            // SAFETY: a nonzero thread id limits this hook to this thread.
            unsafe {
                let thread = GetCurrentThreadId();
                self.hook =
                    SetWindowsHookExW(WH_CBT, Some(activation), std::ptr::null_mut(), thread);
                if self.hook.is_null() {
                    return Err(failure("Cannot own print prompts"));
                }
                OWNER.with_borrow_mut(|slot| {
                    *slot = Some((
                        self.owner,
                        IsWindowEnabled(self.owner as HWND) != 0,
                        control.clone(),
                    ))
                });
                control.thread.store(thread, Ordering::Release);
            }
        }
        control.check()?;
        let path = self
            .pdf_output
            .then(|| output_path(self.owner))
            .transpose()?;
        control.check()?;
        let info = DOCINFOW {
            lpszOutput: path.as_ref().map_or(std::ptr::null(), |p| p.as_ptr()),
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
        // SAFETY: live printer DC, any output path is terminated and
        // remains in scope until the driver has consumed it.
        if unsafe { StartDocW(self.dc, &info) } <= 0 {
            return Err(failure("Cannot start print job"));
        }
        self.active = true;
        Ok(self.paper())
    }

    fn abort(&mut self) -> Result<(), AppError> {
        // SAFETY: at most one abort for an outstanding job.
        if std::mem::take(&mut self.active) && unsafe { AbortDoc(self.dc) } <= 0 {
            return Err(failure("Cannot abort print job"));
        }
        Ok(())
    }

    fn finish(&mut self) -> Result<(), AppError> {
        // SAFETY: called after the final EndPage on this DC.
        if unsafe { EndDoc(self.dc) } <= 0 {
            return Err(failure("Cannot finish print job"));
        }
        self.active = false;
        Ok(())
    }

    fn page(&mut self, bitmap: Bitmap) -> Result<(), AppError> {
        let Bitmap {
            dest,
            size: [w, h],
            pixels,
        } = bitmap;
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
        // SAFETY: owned top-down BGRA pixels stay live through the blit.
        unsafe {
            if StartPage(self.dc) <= 0 {
                return Err(failure("Cannot start print page"));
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
                pixels.as_ptr().cast(),
                &info,
                DIB_RGB_COLORS,
                SRCCOPY,
            ) <= 0
            {
                return Err(failure("Cannot print page image"));
            }
        }
        // SAFETY: complete the page opened above.
        if unsafe { EndPage(self.dc) } <= 0 {
            return Err(failure("Cannot finish print page"));
        }
        Ok(())
    }
}

impl Printer {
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
}

pub(super) struct Bitmap {
    dest: Placement,
    size: [i32; 2],
    pixels: Vec<u8>,
}

pub(super) fn render(
    paper: Paper,
    doc: &Document,
    index: u32,
    options: &PrintOptions,
    degraded: bool,
) -> Result<Bitmap, AppError> {
    let page = doc.page(index)?;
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
    let [w, h] = paper.bitmap(&dest, if degraded { 150. } else { 300. });
    let bitmap = PdfBitmap::empty(w, h, PdfBitmapFormat::BGRA).map_err(AppError::internal)?;
    let api = doc.pdf.bindings();
    let raw = api.get_handle_from_bitmap(&bitmap);
    let page = api.get_handle_from_page(&page);
    // SAFETY: the engine owns the page, bitmap and live form environment.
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
    }
    Ok(Bitmap {
        dest,
        size: [w, h],
        pixels: bitmap.as_raw_bytes(),
    })
}
