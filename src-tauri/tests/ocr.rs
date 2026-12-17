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
async fn image_only(engine: &Engine, dir: &std::path::Path, rotation: i32) -> DocId {
    let path = dir.join(format!("test-{rotation}.pdf"));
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
                // Counter-rotate the image so all four pages should produce
                // identical upright display boxes through the real renderer.
                match rotation {
                    90 => "q 0 400 -200 0 200 0 cm /Im Do Q",
                    180 => "q -400 0 0 -200 400 200 cm /Im Do Q",
                    270 => "q 0 -400 200 0 0 400 cm /Im Do Q",
                    _ => "q 400 0 0 200 0 0 cm /Im Do Q",
                },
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
        let rotate = if image { rotation } else { 0 };
        let (width, height) = if rotate % 180 == 0 {
            (400, 200)
        } else {
            (200, 400)
        };
        let page = file.add_object(dictionary! {
            "Type"=>"Page","Parent"=>pages,"Resources"=>resources,"Contents"=>contents,
            "Rotate"=>rotate,"MediaBox"=>vec![0.into(),0.into(),width.into(),height.into()]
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
        let generated = image_only(&engine, temp.path(), 0).await;
        let page = recognize(&engine, &generated, options()).await;
        let line = &page.lines[0];
        assert_eq!(line.text, "Bright ocean waves");
        assert!((37.0..45.).contains(&line.rect.x) && (50.0..60.).contains(&line.rect.y));
        assert!((100.0..113.).contains(&line.words[1].rect.x));
        assert!((52.0..65.).contains(&line.words[1].rect.y));
        let overlay = engine.page_text(generated.clone(), 0, None).await.unwrap();
        assert_eq!(overlay.source, TextSource::Ocr);
        assert_eq!(overlay.runs.len(), 3);
        assert_eq!(overlay.runs[0].text, "Bright ");
        assert!(!overlay.runs[0].eol && overlay.runs[2].eol);
        for (word, run) in line.words.iter().zip(overlay.runs) {
            let [a, b, ..] = word.quad;
            assert_eq!(run.width, (b.x - a.x).hypot(b.y - a.y));
            assert!(run.baseline > 0. && run.baseline <= run.height);
        }
        let selection = engine
            .selection(
                generated.clone(),
                0,
                line.words[2].quad[0],
                line.words[1].quad[0],
            )
            .await
            .unwrap();
        assert_eq!(selection.text, "ocean waves");
        assert_eq!(selection.quads, [line.words[1].quad, line.words[2].quad]);
        let (tx, rx) = mpsc::channel();
        engine
            .search(
                generated.clone(),
                "OCEAN waves".into(),
                SearchOptions {
                    match_case: false,
                    whole_word: true,
                },
                move |e| tx.send(e).is_ok(),
            )
            .await
            .unwrap();
        let SearchEvent::Hits {
            page_index: 0,
            hits,
        } = rx.recv_timeout(TIMEOUT).unwrap()
        else {
            panic!("missing OCR hits")
        };
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].snippet, line.text);
        assert_eq!(hits[0].rects, [line.words[1].rect, line.words[2].rect]);
        for rotation in [90, 180, 270] {
            let id = image_only(&engine, temp.path(), rotation).await;
            let rotated = recognize(&engine, &id, options()).await;
            assert_eq!(rotated.lines[0].text, line.text);
            for (actual, expected) in rotated.lines[0].words.iter().zip(&line.words) {
                assert!((actual.rect.x - expected.rect.x).abs() < 2.);
                assert!((actual.rect.y - expected.rect.y).abs() < 2.);
            }
            engine.close(id).await.unwrap();
        }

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
                    role: None,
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
        let cleared = engine.page_text(generated.clone(), 0, None).await.unwrap();
        assert_eq!(cleared.source, TextSource::Native);
        assert!(cleared.runs.is_empty());
        engine.undo(generated.clone()).await.unwrap();
        assert!(engine.page_needs_ocr(generated.clone(), 0).await.unwrap());
        engine.close(generated).await.unwrap();
    });
}
