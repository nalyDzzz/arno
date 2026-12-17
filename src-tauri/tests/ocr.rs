// SPDX-License-Identifier: GPL-3.0-or-later
#![cfg(windows)]
use lopdf::{Document, Stream, dictionary};
use recto::engine::{ocr::*, *};
use std::{
    path::PathBuf,
    sync::{Arc, mpsc},
    time::{Duration, Instant},
};

fn fixture(name: &str) -> String {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../fixtures")
        .join(name)
        .to_string_lossy()
        .into_owned()
}

// Rasterize standard Helvetica through the real engine, then put only that
// image in a fresh PDF. No fonts, native text or external test tools needed.
async fn image_only(engine: &Engine, dir: &std::path::Path) -> DocId {
    let path = dir.join("test.pdf");
    let mut pixels: Option<Pixels> = None;
    for image in [false, true] {
        let mut file = Document::with_version("1.7");
        let pages = file.new_object_id();
        let (resources, content) = if let Some(p) = pixels.take() {
            let gray = p.rgba.as_chunks::<4>().0.iter().map(|p| p[0]).collect();
            let image = file.add_object(Stream::new(
                dictionary! {
                    "Type"=>"XObject","Subtype"=>"Image","Width"=>p.width,"Height"=>p.height,
                    "ColorSpace"=>"DeviceGray","BitsPerComponent"=>8
                },
                gray,
            ));
            (
                dictionary! {"XObject"=>dictionary!{"Im"=>image}},
                "q 400 0 0 200 0 0 cm /Im Do Q",
            )
        } else {
            let font = file.add_object(
                dictionary! {"Type"=>"Font","Subtype"=>"Type1","BaseFont"=>"Helvetica"},
            );
            (
                dictionary! {"Font"=>dictionary!{"F"=>font}},
                "BT /F 22 Tf 40 130 Td (Bright ocean waves) Tj ET",
            )
        };
        let contents = file.add_object(Stream::new(dictionary! {}, content.as_bytes().to_vec()));
        let page = file.add_object(dictionary! {
            "Type"=>"Page","Parent"=>pages,"Resources"=>resources,"Contents"=>contents,
            "MediaBox"=>vec![0.into(),0.into(),400.into(),200.into()]
        });
        file.set_object(
            pages,
            dictionary! {"Type"=>"Pages","Kids"=>vec![page.into()],"Count"=>1},
        );
        let root = file.add_object(dictionary! {"Type"=>"Catalog","Pages"=>pages});
        file.trailer.set("Root", root);
        file.compress();
        file.save(&path).unwrap();
        let doc_id = engine
            .open(path.to_string_lossy().into_owned(), None)
            .await
            .unwrap()
            .doc_id;
        if image {
            return doc_id;
        }
        assert!(!engine.page_needs_ocr(doc_id.clone(), 0).await.unwrap());
        pixels = Some(
            engine
                .render(RenderRequest {
                    doc_id: doc_id.clone(),
                    page_index: 0,
                    scale: 4.,
                    view: View::Main,
                    generation: 1,
                    hide_annotations: true,
                    tile: None,
                })
                .await
                .unwrap(),
        );
        engine.close(doc_id).await.unwrap();
    }
    unreachable!()
}

const TIMEOUT: Duration = Duration::from_secs(30);

async fn recognize(engine: &Engine, id: &str, opts: OcrOptions) -> Arc<OcrPage> {
    assert!(engine.page_needs_ocr(id.into(), 0).await.unwrap());
    assert!(
        engine
            .page_text(id.into(), 0, None)
            .await
            .unwrap()
            .runs
            .is_empty()
    );
    let (tx, rx) = mpsc::channel();
    let start = Instant::now();
    engine
        .recognize_pages(id.into(), Pages::Range("all".into()), opts, move |e| {
            tx.send(e).is_ok()
        })
        .await
        .unwrap();
    let event = rx.recv_timeout(TIMEOUT).unwrap();
    let OcrEvent::Page { page } = event else {
        panic!("{event:?}")
    };
    eprintln!(
        "{:?}, {}, angle {:?}, {} lines: {:?}",
        start.elapsed(),
        page.language,
        page.text_angle,
        page.lines.len(),
        page.lines.iter().map(|l| &l.text).collect::<Vec<_>>()
    );
    assert!(matches!(
        rx.recv_timeout(TIMEOUT),
        Ok(OcrEvent::Progress {
            pages_processed: 1,
            page_count: 1
        })
    ));
    assert!(matches!(rx.recv_timeout(TIMEOUT), Ok(OcrEvent::Done)));
    assert!(!engine.page_needs_ocr(id.into(), 0).await.unwrap());
    page
}

#[test]
fn windows_scans_and_generated_page() {
    tauri::async_runtime::block_on(async {
        let available = ocr_languages().await.unwrap();
        eprintln!("{available:?}");
        let Some(english) = available.languages.iter().find(|l| l.tag.starts_with("en")) else {
            eprintln!("Skipping English OCR fixtures: English language pack absent");
            return;
        };
        let options = || OcrOptions {
            language: Some(english.tag.clone()),
            dpi: None,
        };
        let engine =
            Engine::start(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("vendor")).unwrap();
        let scan = engine.open(fixture("scan.pdf"), None).await.unwrap().doc_id;
        let page = recognize(&engine, &scan, options()).await;
        let surveys: Vec<_> = page
            .lines
            .iter()
            .flat_map(|l| &l.words)
            .filter(|w| w.text.eq_ignore_ascii_case("survey"))
            .collect();
        assert!(surveys.len() >= 10, "{surveys:?}");
        assert!(
            surveys
                .iter()
                .any(|w| (25.0..55.).contains(&w.rect.x) && (35.0..110.).contains(&w.rect.y))
        );
        engine.close(scan).await.unwrap();

        let temp = tempfile::tempdir().unwrap();
        let generated = image_only(&engine, temp.path()).await;
        let page = recognize(&engine, &generated, options()).await;
        let line = &page.lines[0];
        assert_eq!(line.text, "Bright ocean waves");
        assert!((37.0..45.).contains(&line.rect.x) && (50.0..60.).contains(&line.rect.y));
        assert!((100.0..113.).contains(&line.words[1].rect.x));
        assert!((52.0..65.).contains(&line.words[1].rect.y));

        let (tx, rx) = mpsc::channel();
        // Pause delivery after a bad index, then cancel before the next
        // render. This doesn't depend on how fast the local recognizer is.
        let (resume, wait) = mpsc::channel();
        let job = engine
            .recognize_pages(
                generated.clone(),
                Pages::Indices(vec![1, 0]),
                options(),
                move |e| {
                    let pause = matches!(e, OcrEvent::Progress { .. });
                    tx.send(e).is_ok() && (!pause || wait.recv_timeout(TIMEOUT).is_ok())
                },
            )
            .await
            .unwrap();
        assert!(matches!(
            rx.recv_timeout(TIMEOUT),
            Ok(OcrEvent::Error { page_index: 1, .. })
        ));
        assert!(matches!(
            rx.recv_timeout(TIMEOUT),
            Ok(OcrEvent::Progress {
                pages_processed: 1,
                page_count: 2
            })
        ));
        engine.cancel_ocr(job.clone()).await.unwrap();
        engine.cancel_ocr(job).await.unwrap();
        resume.send(()).unwrap();
        assert!(matches!(rx.recv_timeout(TIMEOUT), Ok(OcrEvent::Cancelled)));
        engine
            .create_annotation(
                generated.clone(),
                0,
                NewAnnotation {
                    subtype: "Square".into(),
                    props: AnnotationPatch {
                        rect: Some(Rect {
                            x: 10.,
                            y: 10.,
                            width: 20.,
                            height: 20.,
                        }),
                        ..Default::default()
                    },
                },
            )
            .await
            .unwrap();
        assert!(engine.page_needs_ocr(generated.clone(), 0).await.unwrap());
        engine.undo(generated.clone()).await.unwrap();
        assert!(engine.page_needs_ocr(generated.clone(), 0).await.unwrap());
        engine.close(generated).await.unwrap();
    });
}
