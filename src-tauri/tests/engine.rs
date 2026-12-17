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
