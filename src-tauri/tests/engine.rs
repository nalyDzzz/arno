// SPDX-License-Identifier: GPL-3.0-or-later
use recto::{engine::Engine, error::ErrorCode};
use std::{path::Path, sync::OnceLock};
use tauri::async_runtime::block_on;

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
            .map(|p| (p.width, p.height, p.rotation))
            .collect();
        assert_eq!(
            sizes,
            [
                (612., 792., 0),
                (400., 600., 90),
                (360., 240., 180),
                (320., 480., 270)
            ]
        );
        let links = engine().page_links(doc.doc_id.clone(), 1).await.unwrap();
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

use recto::engine::{Priority, RenderRequest, Tile, View};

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
            tile: None,
        };
        let full = engine
            .render(job.clone(), Priority::Interactive)
            .await
            .unwrap();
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
        let pixels = engine
            .render(job.clone(), Priority::Interactive)
            .await
            .unwrap();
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
            engine
                .render(job, Priority::Background)
                .await
                .unwrap_err()
                .code,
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
            tile: Some(Tile {
                x: 1000,
                y: 1500,
                width: 32,
                height: 48,
            }),
        };
        let tile = engine
            .render(job.clone(), Priority::Interactive)
            .await
            .unwrap();
        assert_eq!(tile.rgba.len(), 32 * 48 * 4);
        job.tile = None;
        for scale in [50., f64::NAN, 0., -1.] {
            job.scale = scale;
            assert_eq!(
                engine
                    .render(job.clone(), Priority::Interactive)
                    .await
                    .unwrap_err()
                    .code,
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
            engine
                .render(job.clone(), Priority::Interactive)
                .await
                .unwrap_err()
                .code,
            ErrorCode::Unsupported
        );
        job.tile = None;
        job.page_index = 4;
        assert_eq!(
            engine
                .render(job, Priority::Interactive)
                .await
                .unwrap_err()
                .code,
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
        let links = engine().page_links(doc.doc_id.clone(), 0).await.unwrap();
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
                .page_links(doc.doc_id.clone(), 1)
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
            .page_text(doc.doc_id.clone(), 0)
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
                .page_text(doc.doc_id.clone(), 3)
                .await
                .unwrap_err()
                .code,
            ErrorCode::PageOutOfRange
        );
        engine().close(doc.doc_id).await.unwrap();
        let scan = engine().open(fixture("scan.pdf"), None).await.unwrap();
        assert!(
            engine()
                .page_text(scan.doc_id.clone(), 0)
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
                .page_text(doc.doc_id.clone(), index)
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
            .page_text(doc.doc_id.clone(), 0)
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
    use recto::engine::{SearchEvent, SearchOptions};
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
                Some(SearchEvent::Done { total_hits: 3 })
            ));
            for (query, case, word, total) in [
                ("station", true, false, 0),
                ("Station", true, true, 3),
                ("bird", false, true, 0),
                ("bird", false, false, 144),
            ] {
                let results = events(id, query, case, word).await;
                assert!(
                    matches!(results.last(),Some(SearchEvent::Done{total_hits}) if *total_hits==total),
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
                Err(mpsc::RecvTimeoutError::Disconnected)
            ));

            let (_, resume, rx) = paused(&id).await;
            let mut replacement = std::pin::pin!(events(&id, "Field", true, true));
            submit(replacement.as_mut());
            resume.send(()).unwrap();
            assert!(matches!(
                replacement.await.last(),
                Some(SearchEvent::Done { total_hits: 3 })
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
                Err(mpsc::RecvTimeoutError::Disconnected)
            ));
        });
    }

    // All pages reference a shared content stream. No external PDF tools needed.
    fn many_pages(count: usize) -> std::path::PathBuf {
        use std::fmt::Write;
        let kids = (5..5 + count)
            .map(|i| format!("{i} 0 R "))
            .collect::<String>();
        let stream = "BT /F1 14 Tf 40 700 Td (Station report) Tj ET";
        let mut pdf = String::from("%PDF-1.5\n");
        let mut offsets = Vec::new();
        let mut object = |s: &str| {
            offsets.push(pdf.len());
            writeln!(pdf, "{} 0 obj\n{s}\nendobj", offsets.len()).unwrap();
        };
        object("<< /Type /Catalog /Pages 2 0 R >>");
        object(&format!(
            "<< /Type /Pages /Kids [{kids}] /Count {count} /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> >>"
        ));
        object("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
        object(&format!(
            "<< /Length {} >>\nstream\n{stream}\nendstream",
            stream.len()
        ));
        for _ in 0..count {
            object("<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>");
        }
        let start = pdf.len();
        let size = offsets.len() + 1;
        writeln!(pdf, "xref\n0 {size}\n0000000000 65535 f ").unwrap();
        for offset in offsets {
            writeln!(pdf, "{offset:010} 00000 n ").unwrap();
        }
        writeln!(
            pdf,
            "trailer\n<< /Size {size} /Root 1 0 R >>\nstartxref\n{start}\n%%EOF"
        )
        .unwrap();
        let path = std::env::temp_dir().join(format!("recto-search-{}.pdf", std::process::id()));
        std::io::Write::write_all(
            &mut std::fs::File::create_new(&path).unwrap(),
            pdf.as_bytes(),
        )
        .unwrap();
        path
    }

    #[test]
    fn render_completes_during_long_search() {
        block_on(async {
            let path = many_pages(1000);
            let doc = engine()
                .open(path.to_string_lossy().into_owned(), None)
                .await
                .unwrap();
            let (_, resume, rx) = paused(&doc.doc_id).await;
            let job = RenderRequest {
                doc_id: doc.doc_id.clone(),
                page_index: 9,
                scale: 1.,
                view: View::Main,
                generation: 1,
                tile: None,
            };
            let mut render = std::pin::pin!(engine().render(job, Priority::Interactive));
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
                if let SearchEvent::Done { total_hits } = rx.recv_timeout(TIMEOUT).unwrap() {
                    assert_eq!(total_hits, 1000);
                    eprintln!("999 remaining pages + render: {:?}", start.elapsed());
                    break;
                }
            }
            engine().close(doc.doc_id).await.unwrap();
            std::fs::remove_file(path).unwrap();
        });
    }
}
