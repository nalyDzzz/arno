// SPDX-License-Identifier: GPL-3.0-or-later
use super::*;

async fn report(engine: &Engine, id: &str, skip: bool) -> Vec<PageResult> {
    let (tx, rx) = mpsc::channel();
    engine
        .make_searchable(
            id.into(),
            all(),
            SearchableOptions {
                language: None,
                skip_pages_with_text: Some(skip),
            },
            move |e| tx.send(e).is_ok(),
        )
        .await
        .unwrap();
    loop {
        match rx.recv_timeout(TIMEOUT).unwrap() {
            SearchableEvent::Progress { .. } | SearchableEvent::Chunk { .. } => (),
            SearchableEvent::Done { results, .. } => return results,
            e => panic!("{e:?}"),
        }
    }
}

async fn organize(engine: &Engine, id: &str, json: serde_json::Value) {
    engine
        .organize(id.into(), serde_json::from_value(json).unwrap())
        .await
        .unwrap();
}

async fn text(engine: &Engine, id: &str) -> String {
    engine
        .page_text(id.into(), 0, None)
        .await
        .unwrap()
        .runs
        .into_iter()
        .map(|r| r.text)
        .collect()
}

pub(super) async fn review(engine: &Engine, temp: &Path) {
    let fixture = |name: &str| {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../fixtures")
            .join(format!("{name}.pdf"))
            .to_string_lossy()
            .into_owned()
    };
    let path = |name: &str| {
        temp.join(format!("{name}.pdf"))
            .to_string_lossy()
            .into_owned()
    };
    let variants = |mode: &str| {
        assert!(
            Command::new("python")
                .args(["-I", "../scripts/searchable-variants.py", mode])
                .arg(temp)
                .status()
                .unwrap()
                .success()
        )
    };
    variants("variants");
    let shared = fixture("searchable/shared");
    let id = engine.open(shared.clone(), None).await.unwrap().doc_id;
    for (pages, code) in [
        (vec![], ErrorCode::InvalidEdit),
        (vec![9], ErrorCode::PageOutOfRange),
    ] {
        assert_eq!(
            engine
                .make_searchable(
                    id.clone(),
                    Pages::Indices(pages.clone()),
                    Default::default(),
                    |_| true
                )
                .await
                .unwrap_err()
                .code,
            code
        );
        assert_eq!(
            engine
                .remove_ocr_layer(id.clone(), Pages::Indices(pages))
                .await
                .unwrap_err()
                .code,
            code
        );
    }
    let before = raster(engine, &id).await;
    let absent = engine.remove_ocr_layer(id.clone(), all()).await.unwrap();
    assert!(
        absent
            .results
            .iter()
            .all(|p| p.skip_reason == Some(SkipReason::NoLayer))
    );
    assert!(!absent.edit.dirty);
    assert!(
        report(engine, &id, true)
            .await
            .iter()
            .all(|r| r.skip_reason.is_none())
    );
    assert!(before == raster(engine, &id).await);
    engine
        .save_document_as(id.clone(), path("layer"), Default::default())
        .await
        .unwrap();
    variants("rewrite");
    organize(
        engine,
        &id,
        serde_json::json!({"kind":"duplicate","pages":[0]}),
    )
    .await;
    assert_eq!(
        engine.ocr_layer_pages(id.clone()).await.unwrap(),
        [0, 1, 2, 3]
    );
    engine
        .remove_ocr_layer(id.clone(), Pages::Indices(vec![0]))
        .await
        .unwrap();
    assert_eq!(engine.ocr_layer_pages(id.clone()).await.unwrap(), [1, 2, 3]);
    engine.close_document(id, true).await.unwrap();
    for name in ["restricted", "repair"] {
        let info = engine.open(path(name), None).await.unwrap();
        assert!(info.needs_repair || !info.permissions.modify);
        assert_eq!(
            engine
                .make_searchable(info.doc_id.clone(), all(), Default::default(), |_| true)
                .await
                .unwrap_err()
                .code,
            if name == "repair" {
                ErrorCode::NeedsRepair
            } else {
                ErrorCode::Restricted
            }
        );
        assert_eq!(
            engine.ocr_layer_pages(info.doc_id.clone()).await.unwrap(),
            [0, 1, 2]
        );
        assert!(
            engine
                .remove_ocr_layer(info.doc_id.clone(), all())
                .await
                .is_err()
        );
        engine.close(info.doc_id).await.unwrap();
    }
    for name in ["normalized", "merged"] {
        let id = engine.open(path(name), None).await.unwrap().doc_id;
        let before = raster(engine, &id).await;
        let results = report(engine, &id, true).await;
        assert_eq!(
            results[0].skip_reason,
            Some(SkipReason::ModifiedLayer),
            "{results:?}"
        );
        let removal = engine.remove_ocr_layer(id.clone(), all()).await.unwrap();
        assert_eq!(
            removal.results[0].skip_reason,
            Some(SkipReason::ModifiedLayer)
        );
        if name == "normalized" {
            assert!(!removal.edit.dirty && !removal.edit.can_undo);
        } else {
            assert_eq!(removal.edit.changed_pages.len(), 2);
        }
        assert!(before == raster(engine, &id).await);
        engine.close_document(id, true).await.unwrap();
    }
    for name in ["aes4", "aes6"] {
        let id = engine
            .open(path(name), Some("recto".into()))
            .await
            .unwrap()
            .doc_id;
        assert_eq!(report(engine, &id, true).await[0].skip_reason, None);
        engine.save_document(id.clone()).await.unwrap();
        engine.close(id).await.unwrap();
        let id = engine
            .open(path(name), Some("recto".into()))
            .await
            .unwrap()
            .doc_id;
        assert_eq!(engine.ocr_layer_pages(id.clone()).await.unwrap(), [0]);
        assert_eq!(report(engine, &id, true).await[0].skip_reason, None);
        assert_eq!(
            engine
                .remove_ocr_layer(id.clone(), all())
                .await
                .unwrap()
                .edit
                .changed_pages
                .len(),
            1
        );
        engine.close_document(id, true).await.unwrap();
    }
    for skip in [true, false] {
        let id = engine
            .open(fixture("searchable/mixed"), None)
            .await
            .unwrap()
            .doc_id;
        assert_eq!(report(engine, &id, skip).await[0].skip_reason, None);
        let content = text(engine, &id).await;
        assert_eq!(content.matches("Typed Header").count(), 1, "{content}");
        assert!(content.contains("ocean"), "{content}");
        let (tx, rx) = mpsc::channel();
        engine
            .search(
                id.clone(),
                "Typed Header".into(),
                SearchOptions::default(),
                move |e| tx.send(e).is_ok(),
            )
            .await
            .unwrap();
        loop {
            if let SearchEvent::Done { total_hits, .. } = rx.recv_timeout(TIMEOUT).unwrap() {
                assert_eq!(total_hits, 1);
                break;
            }
        }
        engine.close_document(id, true).await.unwrap();
    }
    for (name, reason) in [("spaces", None), ("dense", Some(SkipReason::NativeText))] {
        let id = engine.open(path(name), None).await.unwrap().doc_id;
        assert_eq!(report(engine, &id, true).await[0].skip_reason, reason);
        engine.close_document(id, true).await.unwrap();
    }
    let id = engine.open(path("failures"), None).await.unwrap().doc_id;
    let r = report(engine, &id, true).await;
    assert_eq!(r[0].skip_reason, Some(SkipReason::Implausible), "{r:?}");
    assert_eq!(r[1].skip_reason, Some(SkipReason::Failed));
    assert!(r[1].error.is_some());
    assert_eq!(r[2].skip_reason, None);
    engine.close_document(id, true).await.unwrap();
    let id = engine.open(fixture("emptysig"), None).await.unwrap().doc_id;
    report(engine, &id, true).await;
    engine.remove_ocr_layer(id.clone(), all()).await.unwrap();
    engine.close_document(id, true).await.unwrap();
    let id = engine
        .open(fixture("searchable/unbalanced"), None)
        .await
        .unwrap()
        .doc_id;
    let pixels = raster(engine, &id).await;
    assert_eq!(report(engine, &id, true).await[0].skip_reason, None);
    assert!(pixels == raster(engine, &id).await);
    engine.close_document(id, true).await.unwrap();
    for first in [true, false] {
        let id = engine.open(shared.clone(), None).await.unwrap().doc_id;
        if !first {
            report(engine, &id, true).await;
        }
        organize(
            engine,
            &id,
            serde_json::json!({
                "kind":"stamp","pages":[0,1,2],"text":"Page {n}",
                "position":"topRight","fontSize":16,"opacity":1,"color":[0,0,0]
            }),
        )
        .await;
        let results = report(engine, &id, true).await;
        assert!(
            results
                .iter()
                .all(|r| r.skip_reason.is_none() && r.cached != first),
            "{results:?}"
        );
        assert_eq!(text(engine, &id).await.matches("Page 1").count(), 1);
        engine.remove_ocr_layer(id.clone(), all()).await.unwrap();
        assert_eq!(text(engine, &id).await, "Page 1");
        engine.close_document(id, true).await.unwrap();
    }
    races(engine, &shared, &path("chunks")).await;
}

async fn races(engine: &Engine, shared: &str, chunks: &str) {
    for mode in ["edit", "close", "cancel", "finish"] {
        let multi = matches!(mode, "cancel" | "finish");
        let id = engine
            .open(if multi { chunks } else { shared }.into(), None)
            .await
            .unwrap()
            .doc_id;
        let (tx, rx) = mpsc::channel();
        let (resume, wait) = mpsc::channel();
        let job = engine
            .make_searchable(id.clone(), all(), Default::default(), move |e| {
                let pause = if multi {
                    matches!(&e,SearchableEvent::Chunk{edit} if edit.changed_pages.len()==32)
                } else {
                    matches!(
                        e,
                        SearchableEvent::Progress {
                            pages_processed: 1,
                            ..
                        }
                    )
                };
                tx.send(e).is_ok() && (!pause || wait.recv_timeout(TIMEOUT).is_ok())
            })
            .await
            .unwrap();
        if multi {
            for _ in 0..32 {
                assert!(matches!(
                    rx.recv_timeout(TIMEOUT).unwrap(),
                    SearchableEvent::Progress { skipped: false, .. }
                ));
            }
            assert!(
                matches!(rx.recv_timeout(TIMEOUT).unwrap(),SearchableEvent::Chunk{edit} if edit.undo_label.as_deref().unwrap().contains("1–32"))
            );
        } else {
            assert!(matches!(
                rx.recv_timeout(TIMEOUT).unwrap(),
                SearchableEvent::Progress { skipped: false, .. }
            ));
        }
        match mode {
            "edit" => {
                let ann = serde_json::from_value(serde_json::json!({
                    "subtype":"Square","rect":{"x":10,"y":10,"width":20,"height":20}
                }))
                .unwrap();
                engine.create_annotation(id.clone(), 2, ann).await.unwrap();
                organize(
                    engine,
                    &id,
                    serde_json::json!({"kind":"rotate","pages":[0],"degrees":90}),
                )
                .await;
                engine
                    .recognize_pages(
                        id.clone(),
                        Pages::Indices(vec![1]),
                        Default::default(),
                        |_| true,
                    )
                    .await
                    .unwrap();
            }
            "close" => engine.close(id.clone()).await.unwrap(),
            "cancel" => engine.cancel_ocr(job).await.unwrap(),
            _ => (),
        }
        resume.send(()).unwrap();
        loop {
            match rx.recv_timeout(TIMEOUT).unwrap() {
                SearchableEvent::Progress { .. } | SearchableEvent::Chunk { .. } => continue,
                SearchableEvent::Cancelled { chunks, .. } => {
                    if mode == "close" {
                        assert!(chunks.is_empty());
                    } else {
                        assert_eq!(mode, "cancel");
                        assert_eq!(chunks, vec![(0..32).collect::<Vec<_>>()]);
                        assert_eq!(
                            engine.undo(id.clone()).await.unwrap().changed_pages.len(),
                            32
                        );
                    }
                }
                SearchableEvent::Done {
                    results,
                    chunks,
                    edit,
                } if mode == "edit" => {
                    assert_eq!(results[0].skip_reason, Some(SkipReason::Stale));
                    assert_eq!(chunks, vec![vec![1, 2]]);
                    assert_eq!(edit.changed_pages.len(), 2);
                    engine.undo(id.clone()).await.unwrap();
                    engine.undo(id.clone()).await.unwrap();
                    assert!(report(engine, &id, true).await[0].cached);
                }
                SearchableEvent::Done { chunks, edit, .. } if mode == "finish" => {
                    assert_eq!(chunks.len(), 2);
                    assert_eq!(edit.changed_pages.len(), 33);
                    assert_eq!(
                        engine.undo(id.clone()).await.unwrap().changed_pages.len(),
                        1
                    );
                    assert_eq!(
                        engine.undo(id.clone()).await.unwrap().changed_pages.len(),
                        32
                    );
                }
                e => panic!("{mode}: {e:?}"),
            }
            break;
        }
        if mode != "close" {
            engine.close_document(id, true).await.unwrap();
        }
    }
}
