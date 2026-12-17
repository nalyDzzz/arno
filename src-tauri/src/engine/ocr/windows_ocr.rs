// SPDX-License-Identifier: GPL-3.0-or-later
use super::{Frame, OcrLanguage, OcrLanguages, OcrLine, OcrPage, layout, unsupported};
use crate::{
    engine::{Pixels, Rect, Tile},
    error::AppError,
};
use std::sync::atomic::{AtomicBool, Ordering};
use windows::{
    Globalization::Language,
    Graphics::Imaging::{BitmapPixelFormat, SoftwareBitmap},
    Media::Ocr::OcrEngine,
    Storage::Streams::DataWriter,
    Win32::System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize},
    core::{HSTRING, Result},
};

// No apartment-sensitive values escape the blocking task.
struct Apartment;
impl Apartment {
    fn enter() -> Result<Self> {
        // SAFETY: this blocking worker uses the MTA. Balance each successful
        // initialization (including S_FALSE) on this same thread.
        unsafe {
            RoInitialize(RO_INIT_MULTITHREADED)?;
        }
        Ok(Self)
    }
}
impl Drop for Apartment {
    fn drop(&mut self) {
        // SAFETY: all WinRT locals declared after this guard have dropped.
        unsafe {
            RoUninitialize();
        }
    }
}

// The windows crate caches agile activation factories for the process.
// Tearing down the last apartment between calls can leave stale factories.
// Keep a single lazy MTA alive for all OCR calls, including enumeration.
pub(super) async fn run<T: Send + 'static>(
    operation: impl FnOnce() -> Result<T> + Send + 'static,
) -> std::result::Result<T, AppError> {
    use std::sync::{OnceLock, mpsc};
    type Task = Box<dyn FnOnce() + Send>;
    static WORKER: OnceLock<std::result::Result<mpsc::Sender<Task>, String>> = OnceLock::new();
    let worker = WORKER
        .get_or_init(|| {
            let (tx, rx) = mpsc::channel::<Task>();
            let (ready, started) = mpsc::sync_channel(1);
            std::thread::Builder::new()
                .name("recto-ocr".into())
                .spawn(move || {
                    let _apartment = match Apartment::enter() {
                        Ok(guard) => guard,
                        Err(e) => {
                            let _ = ready.send(Err(e.to_string()));
                            return;
                        }
                    };
                    let _ = ready.send(Ok(()));
                    for task in rx {
                        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(task));
                    }
                })
                .map_err(|e| e.to_string())?;
            started.recv().map_err(|e| e.to_string())??;
            Ok(tx)
        })
        .as_ref()
        .map_err(AppError::internal)?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    worker
        .send(Box::new(move || {
            let _ = tx.send(operation().map_err(AppError::internal));
        }))
        .map_err(|_| AppError::engine_unavailable())?;
    rx.await.map_err(AppError::internal)?
}

fn languages() -> Result<OcrLanguages> {
    let mut languages = Vec::new();
    for language in OcrEngine::AvailableRecognizerLanguages()? {
        languages.push(OcrLanguage {
            tag: language.LanguageTag()?.to_string(),
            name: language.DisplayName()?.to_string(),
        });
    }
    let default_language = OcrEngine::TryCreateFromUserProfileLanguages()
        .and_then(|e| e.RecognizerLanguage()?.LanguageTag())
        .ok()
        .map(|s| s.to_string())
        .filter(|tag| languages.iter().any(|l| l.tag.eq_ignore_ascii_case(tag)))
        .or_else(|| languages.first().map(|l| l.tag.clone()));
    Ok(OcrLanguages {
        languages,
        default_language,
    })
}

pub async fn ocr_languages() -> std::result::Result<OcrLanguages, AppError> {
    run(languages)
        .await
        .map_err(|e| unsupported(format!("Windows OCR unavailable: {e}")))
}

fn bitmap(pixels: &Pixels, t: Tile, smooth: bool) -> Result<SoftwareBitmap> {
    let mut gray = Vec::with_capacity((t.width * t.height) as usize);
    for y in t.y..t.y + t.height {
        let start = ((y * pixels.width + t.x) * 4) as usize;
        let row = &pixels.rgba[start..start + t.width as usize * 4];
        gray.extend(row.as_chunks::<4>().0.iter().map(|p| {
            ((77 * u32::from(p[0]) + 150 * u32::from(p[1]) + 29 * u32::from(p[2])) >> 8) as u8
        }));
    }
    if smooth && t.width >= 3 && t.height >= 3 {
        // Separable 3x3 box filter softens stair steps on enlarged scans.
        let stride = t.width as usize;
        let mean = |a, b, c| ((u16::from(a) + u16::from(b) + u16::from(c)) / 3) as u8;
        let mut tmp = gray.clone();
        for (src, dst) in gray.chunks_exact(stride).zip(tmp.chunks_exact_mut(stride)) {
            for (out, [a, b, c]) in dst[1..].iter_mut().zip(src.array_windows::<3>()) {
                *out = mean(*a, *b, *c);
            }
        }
        for i in stride..gray.len() - stride {
            gray[i] = mean(tmp[i - stride], tmp[i], tmp[i + stride]);
        }
    }
    let writer = DataWriter::new()?;
    writer.WriteBytes(&gray)?;
    SoftwareBitmap::CreateCopyFromBuffer(
        &writer.DetachBuffer()?,
        BitmapPixelFormat::Gray8,
        t.width,
        t.height,
    )
}

pub(super) fn recognize(
    mut frame: Frame,
    language: String,
    cancelled: &AtomicBool,
    editing: bool,
) -> Result<OcrPage> {
    let engine =
        OcrEngine::TryCreateFromLanguage(&Language::CreateLanguage(&HSTRING::from(&language))?)?;
    let size = frame.size;
    let mut best = read(&engine, &frame, &language, cancelled)?;
    if editing && !best.quality().strong() {
        for turns in 1..=3 {
            if cancelled.load(Ordering::Acquire) {
                break;
            }
            frame.clockwise();
            let mut candidate = read(&engine, &frame, &language, cancelled)?;
            if candidate.quality() > best.quality() {
                candidate.unrotate(size, turns);
                best = candidate;
            }
        }
    }
    Ok(best)
}

fn read(
    engine: &OcrEngine,
    frame: &Frame,
    language: &str,
    cancelled: &AtomicBool,
) -> Result<OcrPage> {
    let max = OcrEngine::MaxImageDimension()? as i32;
    let mut lines = Vec::new();
    let mut text_angle = None;
    let mut largest = 0;
    let pixels = &frame.pixels;
    let regions = layout::regions([pixels.width, pixels.height], frame.size, max);
    let tiled = regions.len() > 1;
    for region in regions {
        if cancelled.load(Ordering::Acquire) {
            break;
        }
        let input = bitmap(pixels, region.tile, frame.smooth)?;
        let result = engine.RecognizeAsync(&input)?.join()?;
        let angle = result
            .TextAngle()
            .and_then(|a| a.Value())
            .ok()
            .map(|a| a as f32);
        let mut count = 0;
        for line in result.Lines()? {
            let mut words = Vec::new();
            for word in line.Words()? {
                let r = word.BoundingRect()?;
                let rect = Rect {
                    x: r.X,
                    y: r.Y,
                    width: r.Width,
                    height: r.Height,
                };
                if let Some(word) = region.word(
                    word.Text()?.to_string().trim().to_owned(),
                    rect,
                    angle.unwrap_or_default(),
                ) {
                    words.push(word);
                }
            }
            if !words.is_empty() {
                count += words.len();
                lines.push(OcrLine::new(words));
            }
        }
        if angle.is_some() && count > largest {
            text_angle = angle;
            largest = count;
        }
    }
    if tiled {
        lines.sort_by(|a, b| {
            a.rect
                .y
                .total_cmp(&b.rect.y)
                .then(a.rect.x.total_cmp(&b.rect.x))
        });
    }
    Ok(OcrPage {
        page_index: frame.page_index,
        revision: frame.revision,
        language: language.into(),
        text_angle,
        lines,
    })
}
