// SPDX-License-Identifier: GPL-3.0-or-later
use arno::{engine::Engine, error::ErrorCode};
use std::{path::Path, sync::OnceLock};
use tauri::async_runtime::block_on;

mod support;
use support::TestPdf;

fn engine() -> &'static Engine {
    static ENGINE: OnceLock<Engine> = OnceLock::new();
    ENGINE.get_or_init(|| {
        Engine::start(Path::new(env!("CARGO_MANIFEST_DIR")).join("vendor")).unwrap()
    })
}

fn fixture(name: &str) -> String {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../fixtures")
        .join(name)
        .to_string_lossy()
        .into_owned()
}

#[test]
fn document_lifecycle_and_metadata() {
    block_on(async {
        let engine = engine();
        let doc = engine.open(fixture("text.pdf"), None).await.unwrap();
        assert_eq!(doc.file_name, "text.pdf");
        assert_eq!(doc.page_count, 3);
        assert_eq!(doc.metadata.title.as_deref(), Some("Recto field notes"));
        assert_eq!(doc.metadata.author.as_deref(), Some("Recto"));
        assert!(doc.file_size > 0 && doc.pdf_version.is_some());
        assert!(!doc.is_encrypted && !doc.has_form && !doc.has_outline);
        engine.close(doc.doc_id.clone()).await.unwrap();
        assert_eq!(
            engine.close(doc.doc_id).await.unwrap_err().code,
            ErrorCode::DocNotFound
        );
        for name in [
            "outline.pdf",
            "form.pdf",
            "annotation.pdf",
            "links.pdf",
            "scan.pdf",
        ] {
            let doc = engine.open(fixture(name), None).await.unwrap();
            assert_eq!(doc.has_form, name == "form.pdf");
            assert_eq!(doc.has_outline, name == "outline.pdf");
            engine.close(doc.doc_id).await.unwrap();
        }
    });
}

#[test]
fn displayed_page_geometry() {
    block_on(async {
        let doc = engine().open(fixture("mixed.pdf"), None).await.unwrap();
        let sizes: Vec<_> = doc
            .pages
            .iter()
            .map(|p| (p.width, p.height, p.broken))
            .collect();
        assert_eq!(
            sizes,
            [
                (612., 792., false),
                (400., 600., false),
                (360., 240., false),
                (320., 480., false)
            ]
        );
        let links = engine()
            .page_links(doc.doc_id.clone(), 1, None)
            .await
            .unwrap();
        let r = links[0].rect;
        assert_eq!((r.x, r.y, r.width, r.height), (356., 30., 16., 120.));
        let dest = links[0].dest.as_ref().unwrap();
        assert_eq!(
            (dest.page_index, dest.x, dest.y),
            (1, Some(360.), Some(30.))
        );
        engine().close(doc.doc_id).await.unwrap();
    });
}

#[test]
fn open_errors_and_encryption() {
    block_on(async {
        for (name, password, code) in [
            ("absent.pdf", None, ErrorCode::FileNotFound),
            ("corrupt.pdf", None, ErrorCode::InvalidPdf),
            ("password.pdf", None, ErrorCode::PasswordRequired),
            ("password.pdf", Some("wrong"), ErrorCode::InvalidPassword),
        ] {
            let error = engine()
                .open(fixture(name), password.map(str::to_owned))
                .await
                .unwrap_err();
            assert_eq!(error.code, code, "{name}");
        }
        let doc = engine()
            .open(fixture("password.pdf"), Some("recto".into()))
            .await
            .unwrap();
        assert!(doc.is_encrypted);
        engine().close(doc.doc_id).await.unwrap();
    });
}

use arno::engine::{RenderRequest, Tile, View, ViewGeneration};

#[test]
fn renders_page_and_exact_tile_within_generation() {
    block_on(async {
        let engine = engine();
        let doc = engine.open(fixture("text.pdf"), None).await.unwrap();
        let mut job = RenderRequest {
            doc_id: doc.doc_id.clone(),
            page_index: 0,
            view: View::Main,
            generation: 4,
            scale: 2.,
            hide_annotations: false,
            tile: None,
        };
        let full = engine.render(job.clone()).await.unwrap();
        assert_eq!(
            (full.width, full.height, full.rgba.len()),
            (1224, 1584, 1224 * 1584 * 4)
        );
        let tile = Tile {
            x: 80,
            y: 140,
            width: 160,
            height: 50,
        };
        job.tile = Some(tile);
        let pixels = engine.render(job.clone()).await.unwrap();
        assert_eq!(
            (pixels.width, pixels.height, pixels.rgba.len()),
            (160, 50, 160 * 50 * 4)
        );
        assert!(
            pixels
                .rgba
                .as_chunks::<4>()
                .0
                .iter()
                .any(|p| p[0] > 180 && p[2] < 75 && p[3] == 255)
        );
        for (row, bytes) in pixels.rgba.as_chunks::<{ 160 * 4 }>().0.iter().enumerate() {
            let start = ((row + 140) * 1224 + 80) * 4;
            assert_eq!(bytes, &full.rgba[start..start + bytes.len()]);
        }
        job.generation = 3;
        assert_eq!(
            engine.render(job).await.unwrap_err().code,
            ErrorCode::Cancelled
        );
        engine.close(doc.doc_id).await.unwrap();
    });
}

#[test]
fn high_zoom_allocates_only_the_tile_and_rejects_invalid_requests() {
    block_on(async {
        let engine = engine();
        let doc = engine.open(fixture("mixed.pdf"), None).await.unwrap();
        let mut job = RenderRequest {
            doc_id: doc.doc_id.clone(),
            page_index: 1,
            view: View::Main,
            generation: 1,
            scale: 50.,
            hide_annotations: false,
            tile: Some(Tile {
                x: 1000,
                y: 1500,
                width: 32,
                height: 48,
            }),
        };
        let tile = engine.render(job.clone()).await.unwrap();
        assert_eq!(tile.rgba.len(), 32 * 48 * 4);
        job.tile = None;
        for scale in [50., f64::NAN, 0., -1.] {
            job.scale = scale;
            assert_eq!(
                engine.render(job.clone()).await.unwrap_err().code,
                ErrorCode::Unsupported
            );
        }
        job.scale = 1.;
        job.tile = Some(Tile {
            x: 399,
            y: 0,
            width: 2,
            height: 2,
        });
        assert_eq!(
            engine.render(job.clone()).await.unwrap_err().code,
            ErrorCode::Unsupported
        );
        job.tile = None;
        job.page_index = 4;
        assert_eq!(
            engine.render(job).await.unwrap_err().code,
            ErrorCode::PageOutOfRange
        );
        engine.close(doc.doc_id).await.unwrap();
    });
}

#[test]
fn outline_tree_labels_and_xyz() {
    block_on(async {
        let doc = engine().open(fixture("outline.pdf"), None).await.unwrap();
        let labels: Vec<_> = doc.pages.iter().map(|page| page.label.as_deref()).collect();
        assert_eq!(labels, [Some("i"), Some("Station 1"), Some("Station 2")]);
        let items = engine().outline(doc.doc_id.clone()).await.unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].title, "North");
        assert_eq!(items[0].dest.as_ref().unwrap().page_index, 0);
        assert_eq!(items[0].children.len(), 1);
        let river = &items[0].children[0];
        assert_eq!(river.title, "River");
        let dest = river.dest.as_ref().unwrap();
        assert_eq!(
            (dest.page_index, dest.x, dest.y, dest.zoom),
            (1, Some(40.), Some(92.), Some(1.5))
        );
        assert_eq!(items[1].title, "South");
        assert_eq!(items[1].dest.as_ref().unwrap().page_index, 2);
        engine().close(doc.doc_id).await.unwrap();
    });
}

#[test]
fn internal_and_uri_links() {
    block_on(async {
        let doc = engine().open(fixture("links.pdf"), None).await.unwrap();
        assert!(doc.pages[0].label.is_none());
        let links = engine()
            .page_links(doc.doc_id.clone(), 0, None)
            .await
            .unwrap();
        assert_eq!(links.len(), 2);
        assert_eq!(links[0].dest.as_ref().unwrap().page_index, 1);
        assert!(links[0].uri.is_none());
        let r = links[0].rect;
        assert_eq!((r.x, r.y, r.width, r.height), (40., 78., 120., 16.));
        assert_eq!(links[1].uri.as_deref(), Some("https://example.org/"));
        assert_eq!(links[1].rect.y, 118.);
        assert!(links[1].dest.is_none());
        assert!(
            engine()
                .page_links(doc.doc_id.clone(), 1, None)
                .await
                .unwrap()
                .is_empty()
        );
        engine().close(doc.doc_id).await.unwrap();
    });
}

#[test]
fn text_lines_and_image_only_page() {
    block_on(async {
        let doc = engine().open(fixture("text.pdf"), None).await.unwrap();
        let runs = engine()
            .page_text(doc.doc_id.clone(), 0, None)
            .await
            .unwrap()
            .runs;
        assert_eq!(runs.len(), 49);
        assert_eq!(runs[0].text, "Field notes / Station 1");
        assert_eq!(runs[0].font_size, 20.);
        assert_eq!(runs[1].font_size, 11.);
        assert_eq!(
            runs[1].text,
            "01. The morning survey recorded 0 birds by the water. Wind from the west at 1 knots. Visibility clear."
        );
        assert!(runs[48].text.starts_with("48. The morning"));
        for run in runs {
            assert!(run.eol && run.angle == 0.);
            assert!(run.x >= 48. && run.x + run.width <= 612. && run.width > 100.);
            assert!(
                run.y >= 0.
                    && run.y + run.height <= 792.
                    && run.height > 6.
                    && run.height <= run.font_size * 1.2
            );
        }
        assert_eq!(
            engine()
                .page_text(doc.doc_id.clone(), 3, None)
                .await
                .unwrap_err()
                .code,
            ErrorCode::PageOutOfRange
        );
        engine().close(doc.doc_id).await.unwrap();
        let scan = engine().open(fixture("scan.pdf"), None).await.unwrap();
        assert!(
            engine()
                .page_text(scan.doc_id.clone(), 0, None)
                .await
                .unwrap()
                .runs
                .is_empty()
        );
        engine().close(scan.doc_id).await.unwrap();
    });
}

#[test]
fn text_rotates_around_the_span_origin() {
    block_on(async {
        let doc = engine().open(fixture("mixed.pdf"), None).await.unwrap();
        for (index, angle, x, y) in [
            (1, 90., 369., 30.),
            (2, 180., 330., 209.),
            (3, 270., 31., 450.),
        ] {
            let runs = engine()
                .page_text(doc.doc_id.clone(), index, None)
                .await
                .unwrap()
                .runs;
            assert_eq!(runs.len(), 1);
            let run = &runs[0];
            assert_eq!(run.angle, angle);
            assert!(run.text.contains(&format!("rotated {angle} degrees")));
            assert!((run.x - x).abs() < 2. && (run.y - y).abs() < 2., "{run:?}");
            assert!(run.width > 130. && run.height < 14.);
        }
        engine().close(doc.doc_id).await.unwrap();
    });
}

#[test]
fn font_changes_preserve_spaces_without_inserting_line_breaks() {
    block_on(async {
        let doc = engine().open(fixture("mixed.pdf"), None).await.unwrap();
        let runs = engine()
            .page_text(doc.doc_id.clone(), 0, None)
            .await
            .unwrap()
            .runs;
        assert_eq!(runs.len(), 4, "{runs:?}");
        assert_eq!(runs[1].text, "Small ");
        assert!(!runs[1].eol && runs[1].font_size == 12.);
        assert_eq!(runs[2].text, "large");
        assert!(runs[2].eol && runs[2].font_size == 18.);
        assert_eq!(runs[3].text, "Sideways");
        assert_eq!(runs[3].angle, 270.);
        engine().close(doc.doc_id).await.unwrap();
    });
}

mod search {
    use super::*;
    use arno::engine::{SearchEvent, SearchOptions};
    use std::{
        sync::mpsc,
        task::{Context, Waker},
        time::{Duration, Instant},
    };
    const TIMEOUT: Duration = Duration::from_secs(10);

    async fn events(id: &str, query: &str, match_case: bool, whole_word: bool) -> Vec<SearchEvent> {
        let (tx, rx) = mpsc::channel();
        engine()
            .search(
                id.into(),
                query.into(),
                SearchOptions {
                    match_case,
                    whole_word,
                },
                move |e| tx.send(e).is_ok(),
            )
            .await
            .unwrap();
        let mut results = Vec::new();
        loop {
            let event = rx.recv_timeout(TIMEOUT).unwrap();
            let done = matches!(event, SearchEvent::Done { .. });
            results.push(event);
            if done {
                return results;
            }
        }
    }

    #[test]
    fn search_options_snippets_and_display_rects() {
        block_on(async {
            let doc = engine().open(fixture("text.pdf"), None).await.unwrap();
            let id = &doc.doc_id;
            let results = events(id, "STATION", false, true).await;
            assert_eq!(results.len(), 7, "{results:?}");
            for index in 0..3 {
                let SearchEvent::Hits { page_index, hits } = &results[index * 2] else {
                    panic!()
                };
                assert_eq!(*page_index, index as u32);
                assert_eq!(hits.len(), 1);
                assert!(
                    hits[0]
                        .snippet
                        .contains(&format!("Field notes / Station {}", index + 1)),
                    "{hits:?}"
                );
                let rect = hits[0].rects[0];
                assert!(
                    (160. ..185.).contains(&rect.x)
                        && (45. ..52.).contains(&rect.y)
                        && rect.width > 55.
                        && rect.height > 10.,
                    "{rect:?}"
                );
                let progress = serde_json::to_value(&results[index * 2 + 1]).unwrap();
                assert_eq!(
                    progress,
                    serde_json::json!({"kind":"progress","pagesSearched":index+1,"pageCount":3})
                );
            }
            assert!(matches!(
                results.last(),
                Some(SearchEvent::Done {
                    total_hits: 3,
                    truncated: false
                })
            ));
            for (query, case, word, total) in [
                ("station", true, false, 0),
                ("Station", true, true, 3),
                ("bird", false, true, 0),
                ("bird", false, false, 144),
            ] {
                let results = events(id, query, case, word).await;
                assert!(
                    matches!(results.last(),Some(SearchEvent::Done{total_hits,truncated:false}) if *total_hits==total),
                    "{query} {:?}",
                    results.last()
                );
            }
            engine().close(doc.doc_id).await.unwrap();
            let mixed = engine().open(fixture("mixed.pdf"), None).await.unwrap();
            let results = events(&mixed.doc_id, "400", false, false).await;
            let SearchEvent::Hits {
                page_index: 1,
                hits,
            } = &results[1]
            else {
                panic!("{results:?}")
            };
            let r = hits[0].rects[0];
            assert!(
                (358. ..362.).contains(&r.x)
                    && (29. ..32.).contains(&r.y)
                    && r.height > 17.
                    && r.width < 11.,
                "{r:?}"
            );
            engine().close(mixed.doc_id).await.unwrap();
        });
    }

    fn dense_page() -> String {
        // 55 lines, 21 occurrences per line = 1,155 matches per page.
        let line = format!("({}) Tj T* ", "one ".repeat(21));
        format!("BT /F1 10 Tf 40 750 Td 13 TL {} ET", line.repeat(55))
    }

    #[test]
    fn caps_and_snippets() {
        block_on(async {
            for (pages, total) in [(2, 2000), (12, 10000)] {
                let pdf = TestPdf::pages(pages, &dense_page(), false);
                let doc = engine().open(pdf.path(), None).await.unwrap();
                let results = events(&doc.doc_id, "e", false, false).await;
                let mut delivered = 0;
                for event in &results {
                    if let SearchEvent::Hits { hits, .. } = event {
                        assert_eq!(hits.len(), 1000);
                        assert!(
                            hits.iter()
                                .all(|h| h.snippet.contains("one") && h.snippet.len() <= 90)
                        );
                        delivered += hits.len();
                    }
                }
                assert_eq!(delivered, total);
                assert!(
                    matches!(results.last(),Some(SearchEvent::Done {total_hits,truncated:true}) if *total_hits==total)
                );
                engine().close(doc.doc_id).await.unwrap();
            }
            let pdf = TestPdf::pages(1, HYPHENATED, false);
            let doc = engine().open(pdf.path(), None).await.unwrap();
            let results = events(&doc.doc_id, "exam", false, false).await;
            let SearchEvent::Hits { hits, .. } = &results[0] else {
                panic!()
            };
            assert!(!hits[0].snippet.contains('\u{2}'));
            assert!(hits[0].snippet.contains("exam-"), "{hits:?}");
            engine().close(doc.doc_id).await.unwrap();
        });
    }

    #[test]
    #[ignore = "run with --release --ignored --nocapture for timings"]
    fn dense_search_budget() {
        block_on(async {
            let pdf = TestPdf::pages(500, &dense_page(), false);
            let doc = engine().open(pdf.path(), None).await.unwrap();
            let (tx, rx) = mpsc::channel();
            let start = Instant::now();
            engine()
                .search(
                    doc.doc_id.clone(),
                    "e".into(),
                    SearchOptions::default(),
                    move |event| {
                        let bytes = serde_json::to_vec(&event).unwrap().len();
                        tx.send((event, bytes)).is_ok()
                    },
                )
                .await
                .unwrap();
            let mut bytes = 0;
            let mut pages = 0;
            loop {
                let (event, n) = rx.recv_timeout(TIMEOUT).unwrap();
                bytes += n;
                match event {
                    SearchEvent::Progress { pages_searched, .. } => pages = pages_searched,
                    SearchEvent::Done {
                        total_hits,
                        truncated,
                    } => {
                        eprintln!(
                            "Dense search {:?}, {bytes} JSON bytes, {pages} pages, {total_hits} hits",
                            start.elapsed()
                        );
                        assert_eq!((pages, total_hits, truncated), (10, 10000, true));
                        break;
                    }
                    _ => {}
                }
            }
            engine().close(doc.doc_id).await.unwrap();
        });
    }

    // Gate the first two yield points so these tests never race the worker.
    async fn paused(id: &str) -> (String, mpsc::Sender<()>, mpsc::Receiver<SearchEvent>) {
        let (tx, rx) = mpsc::channel();
        let (resume, gate) = mpsc::channel();
        let search_id = engine()
            .search(
                id.into(),
                "Station".into(),
                SearchOptions::default(),
                move |event| {
                    let gated = matches!(
                        event,
                        SearchEvent::Progress {
                            pages_searched: 1 | 2,
                            ..
                        }
                    );
                    tx.send(event).is_ok() && (!gated || gate.recv_timeout(TIMEOUT).is_ok())
                },
            )
            .await
            .unwrap();
        while !matches!(
            rx.recv_timeout(TIMEOUT).unwrap(),
            SearchEvent::Progress {
                pages_searched: 1,
                ..
            }
        ) {}
        (search_id, resume, rx)
    }

    fn submit<F: Future>(future: std::pin::Pin<&mut F>) {
        assert!(
            future
                .poll(&mut Context::from_waker(Waker::noop()))
                .is_pending()
        );
    }

    #[test]
    fn queued_view_reads_are_skipped_and_close_preempts_render() {
        block_on(async {
            let id = engine()
                .open(fixture("text.pdf"), None)
                .await
                .unwrap()
                .doc_id;
            let (_, resume, events) = paused(&id).await;
            let stamp = Some(ViewGeneration {
                view: View::Main,
                generation: 1,
            });
            let mut text = std::pin::pin!(engine().page_text(id.clone(), 99, stamp));
            let mut links = std::pin::pin!(engine().page_links(id.clone(), 99, stamp));
            submit(text.as_mut());
            submit(links.as_mut());
            let mut request = job(&id, 0);
            request.generation = 2;
            let mut render = std::pin::pin!(engine().render(request.clone()));
            submit(render.as_mut());
            let mut close = std::pin::pin!(engine().close(id.clone()));
            submit(close.as_mut());
            resume.send(()).unwrap();
            assert_eq!(text.await.unwrap_err().code, ErrorCode::Cancelled);
            assert_eq!(links.await.unwrap_err().code, ErrorCode::Cancelled);
            close.await.unwrap();
            assert!(matches!(
                events.recv_timeout(TIMEOUT),
                Ok(SearchEvent::Cancelled)
            ));
            assert_eq!(render.await.unwrap_err().code, ErrorCode::DocNotFound);
            assert_eq!(
                engine().render(request).await.unwrap_err().code,
                ErrorCode::DocNotFound
            );
            assert_eq!(
                engine().render(job("unknown", 0)).await.unwrap_err().code,
                ErrorCode::DocNotFound
            );
        });
    }

    #[test]
    fn cancellation_replacement_and_close_drop_the_pending_slice() {
        block_on(async {
            let id = engine()
                .open(fixture("text.pdf"), None)
                .await
                .unwrap()
                .doc_id;
            let (search_id, resume, rx) = paused(&id).await;
            let mut cancel = std::pin::pin!(engine().cancel_search(search_id));
            submit(cancel.as_mut());
            resume.send(()).unwrap();
            cancel.await.unwrap();
            assert!(matches!(
                rx.recv_timeout(TIMEOUT),
                Ok(SearchEvent::Cancelled)
            ));
            assert!(matches!(
                rx.recv_timeout(TIMEOUT),
                Err(mpsc::RecvTimeoutError::Disconnected)
            ));

            let (_, resume, rx) = paused(&id).await;
            let mut replacement = std::pin::pin!(events(&id, "Field", true, true));
            submit(replacement.as_mut());
            resume.send(()).unwrap();
            assert!(matches!(
                replacement.await.last(),
                Some(SearchEvent::Done {
                    total_hits: 3,
                    truncated: false
                })
            ));
            assert!(matches!(
                rx.recv_timeout(TIMEOUT),
                Ok(SearchEvent::Cancelled)
            ));
            assert!(matches!(
                rx.recv_timeout(TIMEOUT),
                Err(mpsc::RecvTimeoutError::Disconnected)
            ));

            let (_, resume, rx) = paused(&id).await;
            let mut close = std::pin::pin!(engine().close(id.clone()));
            submit(close.as_mut());
            resume.send(()).unwrap();
            close.await.unwrap();
            assert!(matches!(
                rx.recv_timeout(TIMEOUT),
                Ok(SearchEvent::Cancelled)
            ));
            assert!(matches!(
                rx.recv_timeout(TIMEOUT),
                Err(mpsc::RecvTimeoutError::Disconnected)
            ));
        });
    }

    #[test]
    fn render_completes_during_long_search() {
        block_on(async {
            let path = TestPdf::pages(1000, "BT /F1 14 Tf 40 700 Td (Station report) Tj ET", false);
            let doc = engine().open(path.path(), None).await.unwrap();
            let (_, resume, rx) = paused(&doc.doc_id).await;
            let job = RenderRequest {
                doc_id: doc.doc_id.clone(),
                page_index: 9,
                scale: 1.,
                view: View::Main,
                generation: 1,
                hide_annotations: false,
                tile: None,
            };
            let mut render = std::pin::pin!(engine().render(job));
            submit(render.as_mut());
            let start = Instant::now();
            resume.send(()).unwrap();
            while !matches!(
                rx.recv_timeout(TIMEOUT).unwrap(),
                SearchEvent::Progress {
                    pages_searched: 2,
                    ..
                }
            ) {}
            // While the engine is paused on page two the render must already be ready.
            let std::task::Poll::Ready(Ok(pixels)) = render
                .as_mut()
                .poll(&mut Context::from_waker(Waker::noop()))
            else {
                panic!("render did not preempt search")
            };
            assert_eq!(pixels.width, 612);
            resume.send(()).unwrap();
            loop {
                if let SearchEvent::Done {
                    total_hits,
                    truncated: false,
                } = rx.recv_timeout(TIMEOUT).unwrap()
                {
                    assert_eq!(total_hits, 1000);
                    eprintln!("999 remaining pages + render: {:?}", start.elapsed());
                    break;
                }
            }
            engine().close(doc.doc_id).await.unwrap();
        });
    }
}

fn job(id: &str, page_index: u32) -> RenderRequest {
    RenderRequest {
        doc_id: id.to_owned(),
        page_index,
        view: View::Main,
        generation: 1,
        scale: 1.,
        hide_annotations: false,
        tile: None,
    }
}

#[test]
fn broken_page_preserves_neighbors_and_file_is_locked_until_close() {
    block_on(async {
        let pdf = TestPdf::new(&[
            "<< /Type /Catalog /Pages 2 0 R >>".into(),
            "<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 /MediaBox [0 0 200 300] >>".into(),
            "<< /Type /Page /Parent 2 0 R >>".into(),
            "(broken)".into(),
            "<< /Type /Page /Parent 2 0 R >>".into(),
        ]);
        let doc = engine().open(pdf.path(), None).await.unwrap();
        assert_eq!(
            doc.pages.iter().map(|p| p.broken).collect::<Vec<_>>(),
            [false, true, false]
        );
        assert_eq!((doc.pages[1].width, doc.pages[1].height), (612., 792.));
        for i in [0, 2] {
            let pixels = engine().render(job(&doc.doc_id, i)).await.unwrap();
            assert_eq!((pixels.width, pixels.height), (200, 300));
        }
        assert_eq!(
            engine().render(job(&doc.doc_id, 1)).await.unwrap_err().code,
            ErrorCode::BrokenPage
        );
        let writer = || std::fs::File::options().write(true).open(pdf.path());
        #[cfg(windows)]
        assert_eq!(writer().unwrap_err().raw_os_error(), Some(32));
        engine().close(doc.doc_id).await.unwrap();
        writer().unwrap();
    });
}

#[test]
fn legacy_and_owner_only_passwords() {
    block_on(async {
        for file in ["rc4.pdf", "aes128.pdf", "owner.pdf"] {
            if file != "owner.pdf" {
                assert_eq!(
                    engine().open(fixture(file), None).await.unwrap_err().code,
                    ErrorCode::PasswordRequired
                );
            }
            let password = (file != "owner.pdf").then(|| "recto".into());
            let doc = engine().open(fixture(file), password).await.unwrap();
            assert!(doc.is_encrypted);
            engine().close(doc.doc_id).await.unwrap();
        }
    });
}

#[test]
fn crop_rotation_named_destinations_actions_and_unsafe_uris() {
    block_on(async {
        let pdf = TestPdf::new(&[
            "<< /Type /Catalog /Pages 2 0 R /Outlines 4 0 R /Dests << /place [3 0 R /FitH 180] >> >>".into(),
            "<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 400 500] >>".into(),
            "<< /Type /Page /Parent 2 0 R /Rotate 90 /CropBox [10 20 310 420] /Annots [8 0 R 9 0 R 10 0 R] >>".into(),
            "<< /Type /Outlines /First 5 0 R /Last 7 0 R >>".into(),
            "<< /Title (Named) /Dest /place /Next 6 0 R >>".into(),
            "<< /Title (GoTo) /A << /S /GoTo /D [3 0 R /FitV 110] >> /Next 7 0 R >>".into(),
            "<< /Title (Unsafe) /A << /S /URI /URI (javascript:alert) >> >>".into(),
            "<< /Subtype /Link /Rect [30 40 50 70] /Dest [3 0 R /FitR 60 80 170 230] >>".into(),
            "<< /Subtype /Link /Rect [30 80 50 100] /A << /S /URI /URI (file:///secret) >> >>".into(),
            "<< /Subtype /Link /Rect [30 110 50 130] /A << /S /URI /URI (mailto:a@example.org) >> >>".into(),
        ]);
        let doc = engine().open(pdf.path(), None).await.unwrap();
        assert_eq!((doc.pages[0].width, doc.pages[0].height), (400., 300.));
        let outline = engine().outline(doc.doc_id.clone()).await.unwrap();
        let named = outline[0].dest.as_ref().unwrap();
        assert_eq!((named.x, named.y), (Some(160.), None));
        let action = outline[1].dest.as_ref().unwrap();
        assert_eq!((action.x, action.y), (None, Some(100.)));
        assert!(outline[2].uri.is_none());
        let links = engine()
            .page_links(doc.doc_id.clone(), 0, None)
            .await
            .unwrap();
        assert_eq!(links.len(), 2, "{links:?}");
        let fit = links[0].dest.as_ref().unwrap();
        assert_eq!((fit.x, fit.y), (Some(60.), Some(50.)));
        let r = links[0].rect;
        assert_eq!((r.x, r.y, r.width, r.height), (20., 20., 30., 20.));
        assert_eq!(links[1].uri.as_deref(), Some("mailto:a@example.org"));
        engine().close(doc.doc_id).await.unwrap();
    });
}

#[test]
fn outline_cycles_and_depth_are_bounded() {
    block_on(async {
        let mut objects = vec![
            "<< /Type /Catalog /Pages 2 0 R /Outlines 4 0 R >>".into(),
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".into(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>".into(),
            "<< /Type /Outlines /First 5 0 R >>".into(),
            "<< /Title (cycle) /Next 6 0 R /First 5 0 R >>".into(),
            "<< /Title (deep) /Next 5 0 R /First 7 0 R >>".into(),
        ];
        objects.extend((7..80).map(|i| format!("<< /Title ({i}) /First {} 0 R >>", i + 1)));
        let pdf = TestPdf::new(&objects);
        let doc = engine().open(pdf.path(), None).await.unwrap();
        let outline = engine().outline(doc.doc_id.clone()).await.unwrap();
        assert_eq!(outline.len(), 2);
        assert!(outline[0].children.is_empty());
        let mut depth = 1;
        let mut item = &outline[1];
        while let Some(child) = item.children.first() {
            depth += 1;
            item = child;
        }
        assert_eq!(depth, 64);
        engine().close(doc.doc_id).await.unwrap();
    });
}

#[test]
#[ignore = "run in isolation with --release --ignored --nocapture for timings"]
fn large_document_budget() {
    use std::time::{Duration, Instant};
    block_on(async {
        let engine = engine();
        let stream = format!(
            "BT /F1 10 Tf 40 750 Td 13 TL {} ET",
            "(A fairly long line with several words and characters in it.) Tj T* ".repeat(50)
        );
        let pdf = TestPdf::pages(2000, &stream, true);
        let start = Instant::now();
        let doc = engine.open(pdf.path(), None).await.unwrap();
        let elapsed = start.elapsed();
        assert_eq!(doc.page_count, 2000);
        assert!(doc.pages.iter().all(|p| !p.broken));
        eprintln!("Open 2000 pages {elapsed:?}");
        assert!(
            elapsed < Duration::from_millis(150),
            "opening appears to parse content"
        );
        for pass in ["cold", "cached"] {
            let start = Instant::now();
            let outline = engine.outline(doc.doc_id.clone()).await.unwrap();
            eprintln!("Outline {pass} {:?}", start.elapsed());
            assert_eq!(outline.len(), 2000);
            assert_eq!(outline[1999].dest.as_ref().unwrap().y, Some(92.));
        }
        engine.close(doc.doc_id).await.unwrap();
    });
}

#[test]
fn intrinsic_rotation_moves_the_red_marker() {
    block_on(async {
        let doc = engine().open(fixture("mixed.pdf"), None).await.unwrap();
        for (index, (x, y)) in [(50, 747), (45, 50), (310, 45), (275, 430)]
            .into_iter()
            .enumerate()
        {
            let pixels = engine()
                .render(job(&doc.doc_id, index as u32))
                .await
                .unwrap();
            let start = (y * pixels.width as usize + x) * 4;
            assert_eq!(
                &pixels.rgba[start..start + 4],
                &[255, 0, 0, 255],
                "page {index}"
            );
        }
        engine().close(doc.doc_id).await.unwrap();
    });
}

#[test]
fn translated_widgets_and_last_pixel_match_the_full_page() {
    block_on(async {
        let doc = engine().open(fixture("form.pdf"), None).await.unwrap();
        let mut request = job(&doc.doc_id, 0);
        let full = engine().render(request.clone()).await.unwrap();
        for tile in [
            Tile {
                x: 31,
                y: 65,
                width: 200,
                height: 100,
            },
            Tile {
                x: 611,
                y: 791,
                width: 1,
                height: 1,
            },
        ] {
            request.tile = Some(tile);
            let pixels = engine().render(request.clone()).await.unwrap();
            for (i, row) in pixels
                .rgba
                .chunks_exact(tile.width as usize * 4)
                .enumerate()
            {
                let start = ((tile.y as usize + i) * 612 + tile.x as usize) * 4;
                assert_eq!(row, &full.rgba[start..start + row.len()]);
            }
            if tile.width > 1 {
                // Both the text field and the checkbox must actually be painted.
                assert!(pixels.rgba[..200 * 4 * 35].iter().any(|v| *v < 100));
                assert!(pixels.rgba[200 * 4 * 65..].iter().any(|v| *v < 100));
            }
        }
        engine().close(doc.doc_id).await.unwrap();
    });
}

const HYPHENATED: &str =
    "BT /F1 12 Tf 40 700 Td 16 TL (This is an exam-) Tj T* (ple of hyphen) Tj ET
    BT /F1 12 Tf 40 664 Td (separate line) Tj ET";

#[test]
fn hyphens_and_baseline_shifts_end_lines() {
    block_on(async {
        let pdf = TestPdf::pages(1, HYPHENATED, false);
        let doc = engine().open(pdf.path(), None).await.unwrap();
        let runs = engine()
            .page_text(doc.doc_id.clone(), 0, None)
            .await
            .unwrap()
            .runs;
        assert_eq!(
            runs.iter().map(|r| r.text.as_str()).collect::<Vec<_>>(),
            ["This is an exam-", "ple of hyphen", "separate line"],
            "{runs:?}"
        );
        assert!(runs.iter().all(|r| r.eol && r.height < 15.));
        engine().close(doc.doc_id).await.unwrap();
    });
}

#[test]
fn line_metrics_are_independent_of_letters_and_spaces() {
    block_on(async {
        let pdf = TestPdf::pages(
            1,
            "BT /F1 12 Tf 40 700 Td (    aceo   ) Tj 170 0 Td (Typography Q  ) Tj ET
        BT /F1 12 Tf 40 680 Td (aceo) Tj ET",
            false,
        );
        let doc = engine().open(pdf.path(), None).await.unwrap();
        let runs = engine()
            .page_text(doc.doc_id.clone(), 0, None)
            .await
            .unwrap()
            .runs;
        assert_eq!(runs.len(), 3, "{runs:?}");
        assert_eq!(runs[0].text, "aceo ");
        assert_eq!(runs[1].text, "Typography Q");
        assert_eq!(runs[2].text, "aceo");
        assert!(!runs[0].eol && runs[1].eol && runs[2].eol);
        assert!((runs[0].y - runs[1].y).abs() < 0.01);
        assert!((runs[0].width - runs[2].width).abs() < 0.01);
        assert!(runs[0].x > runs[2].x + 10.);
        for (index, run) in runs.iter().enumerate() {
            let expected = if index == 2 { 112. } else { 92. };
            assert!((run.y + run.baseline - expected).abs() < 0.01);
            assert!(run.baseline > 0. && run.baseline < run.height);
            assert!((run.height - runs[0].height).abs() < 0.01);
        }
        engine().close(doc.doc_id).await.unwrap();
    });
}

#[test]
fn selection_edges_match_dom_carets_and_trim_separators() {
    use arno::engine::{Point, SelectionEndpoint};
    block_on(async {
        let id = engine()
            .open(fixture("text.pdf"), None)
            .await
            .unwrap()
            .doc_id;
        let page = engine().page_text(id.clone(), 0, None).await.unwrap();
        let heading = &page.runs[0];
        let at = |u| Point {
            x: heading.x + u,
            y: heading.y + heading.height * 0.5,
        };
        let centers = &heading.glyph_centers;
        // Finish on the far side of the space, closer to the n than the d.
        let gap = at(centers[4] + (centers[5] - centers[4]) * 0.62);
        let left = at(centers[1] - 0.5);
        let right = at(centers[1] + 0.5);
        let e = engine();
        let forward = e.selection(id.clone(), 0, left, gap).await.unwrap();
        assert_eq!(forward.text, "ield");
        assert_eq!(
            e.selection(id.clone(), 0, gap, left).await.unwrap().quads,
            forward.quads
        );
        assert_eq!(
            e.selection(id.clone(), 0, right, gap).await.unwrap().text,
            "eld"
        );
        assert!(
            e.selection(id.clone(), 0, gap, at(centers[5] - 1.))
                .await
                .unwrap()
                .quads
                .is_empty()
        );
        let caret = |offset| SelectionEndpoint::Caret { run: 0, offset };
        let dom = e
            .selection(id.clone(), 0, caret(1), caret(6))
            .await
            .unwrap();
        assert_eq!(dom.quads, forward.quads);
        assert_eq!(
            e.selection(id.clone(), 0, gap, at(500.))
                .await
                .unwrap()
                .text,
            "notes / Station 1"
        );
        e.close(id).await.unwrap();
    });
}

#[test]
fn selection_across_lines_and_rotations() {
    use arno::engine::Point;
    block_on(async {
        let id = engine()
            .open(fixture("text.pdf"), None)
            .await
            .unwrap()
            .doc_id;
        let a = Point { x: 49., y: 56. };
        let b = Point { x: 57., y: 101. };
        let selected = engine().selection(id.clone(), 0, b, a).await.unwrap();
        assert_eq!(selected.text, "Field notes / Station 1\n01");
        assert_eq!(selected.quads.len(), 2);
        let forward = engine().selection(id.clone(), 0, a, b).await.unwrap();
        assert_eq!(forward.quads, selected.quads);
        engine().close(id).await.unwrap();
        let id = engine()
            .open(fixture("mixed.pdf"), None)
            .await
            .unwrap()
            .doc_id;
        let s = engine()
            .selection(
                id.clone(),
                1,
                Point { x: 360., y: 31. },
                Point { x: 360., y: 48. },
            )
            .await
            .unwrap();
        assert_eq!(s.text, "400");
        let [a, b, c, _] = s.quads[0];
        assert!((a.x - b.x).abs() < 0.1 && b.y > a.y && c.x < a.x);
        engine().close(id).await.unwrap();
    });
}
