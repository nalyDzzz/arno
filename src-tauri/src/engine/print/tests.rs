// SPDX-License-Identifier: GPL-3.0-or-later
use super::*;
use crate::engine::{
    AnnotationPatch, NewAnnotation, Rect, RenderRequest, View, tests::with_engine,
};
use std::{path::Path, sync::mpsc, time::Duration};
use windows_sys::{Win32::Graphics::Gdi::*, core::w};

#[test]
fn effective_print_permissions() {
    assert_eq!(degraded(0, 2).unwrap_err().code, ErrorCode::Restricted);
    assert_eq!(degraded(0x800, 6).unwrap_err().code, ErrorCode::Restricted);
    assert!(!degraded(4, 2).unwrap());
    for revision in 3..=6 {
        assert!(degraded(4, revision).unwrap());
        assert!(!degraded(0x804, revision).unwrap());
    }
    assert!(!degraded(u32::MAX, -1).unwrap());
}

#[test]
fn owner_password_and_low_quality_only() {
    use lopdf::{EncryptionState, EncryptionVersion, Permissions};
    with_engine(async |engine, dir| {
        let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("../fixtures/text.pdf");
        let path = dir.join("restricted.pdf");
        for permissions in [Permissions::empty(), Permissions::PRINTABLE] {
            let mut pdf = lopdf::Document::load(&source).unwrap();
            let state = EncryptionState::try_from(EncryptionVersion::V2 {
                document: &pdf,
                owner_password: "owner",
                user_password: "reader",
                key_length: 128,
                permissions,
            })
            .unwrap();
            pdf.encrypt(&state).unwrap();
            pdf.save(&path).unwrap();
            for password in ["reader", "owner"] {
                let id = engine
                    .open(path.to_string_lossy().into_owned(), Some(password.into()))
                    .await
                    .unwrap()
                    .doc_id;
                let ticket = engine
                    .prepare_print(id.clone(), PrintOptions::default())
                    .await;
                if password == "owner" {
                    assert!(!ticket.unwrap().source.degraded);
                } else if permissions.is_empty() {
                    assert_eq!(ticket.err().unwrap().code, ErrorCode::Restricted);
                } else {
                    assert!(ticket.unwrap().source.degraded);
                }
                engine.close(id).await.unwrap();
            }
        }
    });
}

fn pdf_printer() -> Option<Printer> {
    let mode = DEVMODEW {
        dmSize: size_of::<DEVMODEW>() as u16,
        dmFields: DM_ORIENTATION | DM_PAPERSIZE | DM_COLOR,
        dmColor: DMCOLOR_COLOR,
        Anonymous1: DEVMODEW_0 {
            Anonymous1: DEVMODEW_0_0 {
                dmOrientation: DMORIENT_PORTRAIT as i16,
                dmPaperSize: DMPAPER_LETTER as i16,
                ..Default::default()
            },
        },
        ..Default::default()
    };
    // SAFETY: explicitly name only this virtual printer, never the default.
    let dc = unsafe {
        CreateDCW(
            w!("WINSPOOL"),
            w!("Microsoft Print to PDF"),
            std::ptr::null(),
            &mode,
        )
    };
    if dc.is_null() {
        let error = std::io::Error::last_os_error();
        assert!(
            matches!(error.raw_os_error(), Some(1801 | 3012 | 2)),
            "CreateDC: {error}"
        );
        eprintln!("Skipping: Microsoft Print to PDF is absent");
        return None;
    }
    Some(Printer { dc, active: false })
}

async fn prepare(engine: &Engine, name: &str, dir: &Path, printer: Printer) -> Selection {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../fixtures")
        .join(name);
    let id = engine
        .open(path.to_string_lossy().into_owned(), None)
        .await
        .unwrap()
        .doc_id;
    if name == "annotation.pdf" {
        // The fixture's original note lacks the Print flag. Add a printable
        // mark to the unsaved revision and check its color in the output.
        engine
            .create_annotation(
                id.clone(),
                0,
                NewAnnotation {
                    role: None,
                    subtype: "Square".into(),
                    props: AnnotationPatch {
                        rect: Some(Rect {
                            x: 160.,
                            y: 250.,
                            width: 180.,
                            height: 200.,
                        }),
                        color: Some([255, 0, 0]),
                        stroke_width: Some(6.),
                        ..Default::default()
                    },
                },
            )
            .await
            .unwrap();
    }
    if name == "form.pdf" {
        let fields = engine.list_form_fields(id.clone(), 0).await.unwrap();
        engine
            .set_form_value(id.clone(), 0, fields[0].id.clone(), "WWWWWWWWWWWWWW".into())
            .await
            .unwrap();
    }
    let ticket = engine
        .prepare_print(id, PrintOptions::default())
        .await
        .unwrap();
    Selection {
        ticket,
        printer,
        output: dir.join(name),
    }
}

#[test]
fn microsoft_print_to_pdf() {
    let Some(first) = pdf_printer() else { return };
    with_engine(async move |engine, dir| {
        let mut first = Some(first);
        for (name, count) in [
            ("text.pdf", 3),
            ("mixed.pdf", 4),
            ("annotation.pdf", 1),
            ("form.pdf", 1),
        ] {
            let selection = prepare(
                engine,
                name,
                dir,
                first.take().or_else(pdf_printer).unwrap(),
            )
            .await;
            let id = selection.ticket.doc_id.clone();
            let (tx, rx) = mpsc::channel();
            engine
                .print(selection, move |event| tx.send(event).is_ok())
                .await
                .unwrap();
            let event = || rx.recv_timeout(Duration::from_secs(60)).unwrap();
            for page in 1..=count {
                let progress = event();
                assert!(
                    matches!(progress,PrintEvent::Progress{pages_printed,page_count} if pages_printed==page && page_count==count),
                    "{progress:?}"
                );
            }
            let terminal = event();
            assert!(matches!(terminal, PrintEvent::Done), "{terminal:?}");
            engine.close_document(id, true).await.unwrap();
            let output = dir.join(name);
            let info = engine
                .open(output.to_string_lossy().into_owned(), None)
                .await
                .unwrap();
            assert_eq!(info.page_count, count as usize);
            for (index, page) in info.pages.iter().enumerate() {
                assert!(page.height > page.width);
                let pixels = engine
                    .render(RenderRequest {
                        doc_id: info.doc_id.clone(),
                        page_index: index as u32,
                        scale: 1.,
                        view: View::Main,
                        generation: 1,
                        hide_annotations: false,
                        tile: None,
                    })
                    .await
                    .unwrap();
                let mut red = Vec::new();
                let mut dark = 0;
                let mut field_ink = 0;
                for (i, rgba) in pixels.rgba.as_chunks::<4>().0.iter().enumerate() {
                    let x = i as i32 % pixels.width;
                    let y = i as i32 / pixels.width;
                    if rgba[0] > 150 && rgba[1] < 90 && rgba[2] < 100 {
                        red.push((x > pixels.width / 2, y > pixels.height / 2));
                    }
                    if rgba[..3].iter().all(|c| *c < 140) {
                        dark += 1;
                        if (105..180).contains(&x) && (75..90).contains(&y) {
                            field_ink += 1;
                        }
                    }
                }
                eprintln!("{name} page {index}: red {} dark {dark}", red.len());
                assert!(dark > 30, "missing visible text on {name} page {index}");
                if name == "form.pdf" {
                    // Well beyond the original value "River", inside the border.
                    assert!(field_ink > 50, "missing edited field value: {field_ink}");
                } else {
                    assert!(red.len() > 300);
                }
                if name == "mixed.pdf" {
                    let expected =
                        [(false, true), (false, false), (true, true), (true, true)][index];
                    assert!(
                        red.iter().all(|&point| point == expected),
                        "wrong rotation on page {index}: {:?}",
                        red[0]
                    );
                }
                if name == "text.pdf" {
                    let text = engine
                        .page_text(info.doc_id.clone(), index as u32, None)
                        .await
                        .unwrap();
                    let text: String = text.runs.into_iter().map(|r| r.text).collect();
                    if text.is_empty() {
                        // The pinned GDI renderer outlines glyphs. Detect this
                        // explicitly and require actual vector paths, not pixels.
                        eprintln!("No extractable text on page {index}, checking outlines");
                        let pdf = lopdf::Document::load(&output).unwrap();
                        let stream = pdf.get_page_content(pdf.get_pages()[&(index as u32 + 1)]);
                        let ops = lopdf::content::Content::decode(&stream).unwrap().operations;
                        assert!(ops.iter().filter(|op| op.operator == "m").count() > 1000);
                    } else {
                        assert!(text.contains(&format!("Station {}", index + 1)));
                    }
                }
            }
            engine.close(info.doc_id).await.unwrap();
        }
    });
}

#[test]
fn cancel_between_pages_aborts_the_spool_job() {
    let Some(printer) = pdf_printer() else { return };
    with_engine(async move |engine, dir| {
        let mut selection = prepare(engine, "mixed.pdf", dir, printer).await;
        selection.ticket.options.print_as_image = true;
        let id = selection.ticket.doc_id.clone();
        let (tx, rx) = mpsc::channel();
        let (release, wait) = mpsc::channel();
        let outcome = engine
            .print(selection, move |event| {
                let first = matches!(
                    event,
                    PrintEvent::Progress {
                        pages_printed: 1,
                        ..
                    }
                );
                tx.send(event).is_ok()
                    && (!first || wait.recv_timeout(Duration::from_secs(30)).is_ok())
            })
            .await
            .unwrap();
        let PrintOutcome::Started { job_id } = outcome else {
            panic!("expected print job")
        };
        assert!(matches!(
            rx.recv_timeout(Duration::from_secs(30)).unwrap(),
            PrintEvent::Progress {
                pages_printed: 1,
                page_count: 4
            }
        ));
        // Queue cancellation while the first slice is still running.
        let mut cancel = std::pin::pin!(engine.cancel_print(job_id.clone()));
        let mut context = std::task::Context::from_waker(std::task::Waker::noop());
        assert!(cancel.as_mut().poll(&mut context).is_pending());
        release.send(()).unwrap();
        cancel.await.unwrap();
        assert!(matches!(rx.recv().unwrap(), PrintEvent::Cancelled));
        engine.cancel_print(job_id).await.unwrap();
        engine.close(id).await.unwrap();
        assert!(rx.recv().is_err());
    });
}
