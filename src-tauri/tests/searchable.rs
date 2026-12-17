// SPDX-License-Identifier: GPL-3.0-or-later
#![cfg(windows)]
mod common;
#[path = "searchable/review.rs"]
mod review;
use recto::engine::{ocr::*, *};
use recto::error::ErrorCode;
use std::{
    path::Path,
    process::{Command, Stdio},
    sync::{Arc, mpsc},
    time::Duration,
};

const TIMEOUT: Duration = Duration::from_secs(30);
fn all() -> Pages {
    Pages::Range("all".into())
}

fn checker(mode: &str, path: &str) -> Command {
    let mut command = Command::new("python");
    command
        .arg("-I")
        .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/check-searchable.py"))
        .args([mode, path]);
    command
}

fn verify(path: &str, pages: &[Option<Arc<OcrPage>>]) {
    common::check(path, "", false);
    let mut child = checker("verify", path)
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    serde_json::to_writer(child.stdin.take().unwrap(), pages).unwrap();
    assert!(child.wait().unwrap().success());
}

async fn recognize(engine: &Engine, id: &str, lang: &str) -> Vec<Option<Arc<OcrPage>>> {
    let (tx, rx) = mpsc::channel();
    engine
        .recognize_pages(
            id.into(),
            all(),
            OcrOptions {
                language: Some(lang.into()),
                dpi: None,
            },
            move |e| tx.send(e).is_ok(),
        )
        .await
        .unwrap();
    let mut pages = vec![];
    loop {
        match rx.recv_timeout(TIMEOUT).unwrap() {
            OcrEvent::Page { page } => {
                pages.push(Some(page));
            }
            OcrEvent::Progress { .. } => (),
            OcrEvent::Done => return pages,
            e => panic!("{e:?}"),
        }
    }
}

async fn make(engine: &Engine, id: &str, lang: &str, cached: bool) -> EditResult {
    let (tx, rx) = mpsc::channel();
    engine
        .make_searchable(
            id.into(),
            all(),
            SearchableOptions {
                language: Some(lang.into()),
                ..Default::default()
            },
            move |e| tx.send(e).is_ok(),
        )
        .await
        .unwrap();
    loop {
        match rx.recv_timeout(TIMEOUT).unwrap() {
            SearchableEvent::Progress {
                cached: hit,
                skipped,
                ..
            } => {
                assert!(!skipped);
                assert_eq!(hit, cached);
            }
            SearchableEvent::Chunk { .. } => continue,
            SearchableEvent::Done { edit, .. } => return edit,
            e => panic!("{e:?}"),
        }
    }
}

async fn interrupted(engine: &Engine, id: &str, cancel: bool) {
    let (tx, rx) = mpsc::channel();
    let (resume, wait) = mpsc::channel();
    let job = engine
        .make_searchable(
            id.into(),
            Pages::Indices(vec![0, 0]),
            SearchableOptions::default(),
            move |e| {
                let pause = matches!(e, SearchableEvent::Progress { .. });
                tx.send(e).is_ok() && (!pause || wait.recv_timeout(TIMEOUT).is_ok())
            },
        )
        .await
        .unwrap();
    assert!(matches!(
        rx.recv_timeout(TIMEOUT),
        Ok(SearchableEvent::Progress {
            pages_processed: 1,
            page_count: 1,
            skipped: false,
            cached,
            ..
        }) if cached != cancel
    ));
    if cancel {
        engine.cancel_ocr(job).await.unwrap();
    } else {
        let op = serde_json::json!({
            "kind":"stamp","pages":[0],"position":"center","text":"Changed",
            "fontSize":12,"opacity":1,"color":[0,0,0]
        });
        engine
            .organize(id.into(), serde_json::from_value(op).unwrap())
            .await
            .unwrap();
    }
    resume.send(()).unwrap();
    let event = rx.recv_timeout(TIMEOUT).unwrap();
    if cancel {
        assert!(matches!(event, SearchableEvent::Cancelled { .. }));
        let state = engine.get_edit_state(id.into()).await.unwrap();
        assert!(!state.dirty && !state.can_undo);
    } else {
        assert!(
            matches!(event,SearchableEvent::Done {results,..} if results[0].skip_reason==Some(SkipReason::Stale))
        );
        assert!(!engine.undo(id.into()).await.unwrap().dirty);
    }
    assert!(engine.ocr_layer_pages(id.into()).await.unwrap().is_empty());
    assert!(
        engine
            .page_text(id.into(), 0, None)
            .await
            .unwrap()
            .runs
            .is_empty()
    );
}

async fn native_checks(engine: &Engine, id: &str, pages: &[Option<Arc<OcrPage>>]) {
    let (tx, rx) = mpsc::channel();
    engine
        .search(
            id.into(),
            "ocean waves".into(),
            SearchOptions::default(),
            move |e| tx.send(e).is_ok(),
        )
        .await
        .unwrap();
    loop {
        if let SearchEvent::Done { total_hits, .. } = rx.recv_timeout(TIMEOUT).unwrap() {
            assert_eq!(total_hits, pages.len());
            break;
        }
    }
    for page in pages.iter().flatten() {
        let line = &page.lines[0];
        let mut max_error = 0f32;
        for word in page.lines.iter().flat_map(|l| &l.words) {
            let [tl, tr, bl, br] = word.quad;
            let midpoint = |a: Point, b: Point| Point {
                x: (a.x + b.x) / 2.,
                y: (a.y + b.y) / 2.,
            };
            let selected = engine
                .selection(
                    id.into(),
                    page.page_index,
                    midpoint(tl, bl),
                    midpoint(tr, br),
                )
                .await
                .unwrap();
            assert_eq!(selected.text, word.text);
            assert_eq!(selected.quads.len(), 1);
            for (p, q) in word.quad.into_iter().zip(selected.quads[0]) {
                max_error = max_error.max((p.x - q.x).hypot(p.y - q.y));
            }
        }
        eprintln!(
            "Recto selection page {} max corner error {max_error:.4} pt",
            page.page_index
        );
        assert!(max_error < 0.5);
        let selection = engine
            .selection(
                id.into(),
                page.page_index,
                line.words[0].quad[0],
                line.words[2].quad[3],
            )
            .await
            .unwrap();
        assert_eq!(
            selection.text, "Bright ocean waves",
            "page {}",
            page.page_index
        );
    }
}

async fn raster(engine: &Engine, id: &str) -> Vec<u8> {
    engine
        .render(RenderRequest {
            doc_id: id.into(),
            page_index: 0,
            scale: 1.,
            view: View::Main,
            generation: 1,
            hide_annotations: true,
            tile: None,
        })
        .await
        .unwrap()
        .rgba
}

#[test]
fn searchable_scans() {
    tauri::async_runtime::block_on(async {
        let languages = ocr_languages().await.unwrap();
        let Some(en) = languages.languages.iter().find(|l| l.tag.starts_with("en")) else {
            eprintln!("Skipping English scans: no English OCR pack");
            return;
        };
        let root = Path::new(env!("CARGO_MANIFEST_DIR"));
        let temp = tempfile::tempdir().unwrap();
        let multi = temp
            .path()
            .join("images.pdf")
            .to_string_lossy()
            .into_owned();
        match checker("generate", &multi).status() {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return,
            Ok(s) if s.code() == Some(77) => {
                eprintln!("Install scripts/requirements.txt");
                return;
            }
            status => assert!(status.unwrap().success()),
        }
        let engine = Engine::start(root.join("vendor")).unwrap();
        review::review(&engine, temp.path()).await;
        for (name, n) in [("geometry", 5), ("form", 2)] {
            let input = root.join(format!("../fixtures/searchable/{name}.pdf"));
            let id = engine
                .open(input.to_string_lossy().into(), None)
                .await
                .unwrap()
                .doc_id;
            let before = raster(&engine, &id).await;
            assert_eq!(
                make(&engine, &id, &en.tag, false).await.changed_pages.len(),
                n
            );
            assert!(before == raster(&engine, &id).await);
            for i in 0..n {
                let text = engine
                    .page_text(id.clone(), i as u32, None)
                    .await
                    .unwrap()
                    .runs
                    .into_iter()
                    .map(|r| r.text)
                    .collect::<String>();
                assert!(text.contains("ocean"), "{name} page {i}: {text}");
            }
            engine.close_document(id, true).await.unwrap();
        }
        for (name, error) in [
            ("signed.pdf", ErrorCode::SignedDocument),
            ("certified.pdf", ErrorCode::Restricted),
        ] {
            let id = engine
                .open(
                    root.join("../fixtures").join(name).to_string_lossy().into(),
                    None,
                )
                .await
                .unwrap()
                .doc_id;
            assert_eq!(
                engine
                    .make_searchable(id.clone(), all(), SearchableOptions::default(), |_| true)
                    .await
                    .unwrap_err()
                    .code,
                error
            );
            assert_eq!(
                engine
                    .remove_ocr_layer(id.clone(), all())
                    .await
                    .unwrap_err()
                    .code,
                error
            );
            engine.close(id).await.unwrap();
        }
        let text = engine
            .open(
                root.join("../fixtures/text.pdf").to_string_lossy().into(),
                None,
            )
            .await
            .unwrap()
            .doc_id;
        let (tx, rx) = mpsc::channel();
        engine
            .make_searchable(
                text.clone(),
                Pages::Indices(vec![0]),
                SearchableOptions::default(),
                move |e| tx.send(e).is_ok(),
            )
            .await
            .unwrap();
        assert!(matches!(
            rx.recv_timeout(TIMEOUT),
            Ok(SearchableEvent::Progress {
                skipped: true,
                skip_reason: Some(SkipReason::NoImage),
                ..
            })
        ));
        assert!(
            matches!(rx.recv_timeout(TIMEOUT),Ok(SearchableEvent::Done{edit,..}) if !edit.dirty && edit.changed_pages.is_empty())
        );
        engine.close(text).await.unwrap();
        for (input, name) in [
            (multi, "multi"),
            (
                root.join("../fixtures/scan.pdf")
                    .to_string_lossy()
                    .into_owned(),
                "scan",
            ),
        ] {
            let id = engine.open(input.clone(), None).await.unwrap().doc_id;
            if name == "multi" {
                interrupted(&engine, &id, true).await;
                interrupted(&engine, &id, false).await;
            }
            let before = raster(&engine, &id).await;
            let expected = recognize(&engine, &id, &en.tag).await;
            let n = expected.len();
            let edit = make(&engine, &id, &en.tag, true).await;
            assert_eq!(edit.changed_pages.len(), n);
            let native = engine.page_text(id.clone(), 0, None).await.unwrap();
            assert_eq!(native.source, TextSource::Native);
            assert!(!native.runs.is_empty());
            assert!(before == raster(&engine, &id).await);
            if n > 1 {
                assert!(
                    expected
                        .last()
                        .unwrap()
                        .as_ref()
                        .unwrap()
                        .text_angle
                        .unwrap()
                        .abs()
                        > 5.
                );
                assert!(
                    native
                        .runs
                        .iter()
                        .map(|r| r.text.as_str())
                        .collect::<String>()
                        .contains("Café résumé")
                );
                native_checks(&engine, &id, &expected).await;
            }
            let out = temp
                .path()
                .join(format!("{name}-saved.pdf"))
                .to_string_lossy()
                .into_owned();
            engine
                .save_document_as(id.clone(), out.clone(), SaveOptions::default())
                .await
                .unwrap();
            assert!(
                std::fs::read(&out)
                    .unwrap()
                    .starts_with(&std::fs::read(&input).unwrap())
            );
            verify(&out, &expected);
            assert_eq!(
                engine.undo(id.clone()).await.unwrap().changed_pages.len(),
                n
            );
            assert!(
                engine
                    .page_text(id.clone(), 0, None)
                    .await
                    .unwrap()
                    .runs
                    .is_empty()
            );
            engine.redo(id.clone()).await.unwrap();
            engine.close(id).await.unwrap();
            let id = engine.open(out.clone(), None).await.unwrap().doc_id;
            assert_eq!(
                engine.ocr_layer_pages(id.clone()).await.unwrap(),
                (0..n as u32).collect::<Vec<_>>()
            );
            assert_eq!(
                make(&engine, &id, &en.tag, false).await.changed_pages.len(),
                n
            );
            engine.save_document(id.clone()).await.unwrap();
            verify(&out, &expected);
            let removed = engine.remove_ocr_layer(id.clone(), all()).await.unwrap();
            assert!(removed.edit.removed_content_recoverable);
            assert!(engine.ocr_layer_pages(id.clone()).await.unwrap().is_empty());
            engine.save_document(id.clone()).await.unwrap();
            verify(&out, &vec![None; n]);
            engine.close(id).await.unwrap();
        }
    });
}
