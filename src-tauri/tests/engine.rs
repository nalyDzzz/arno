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
