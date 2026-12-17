// SPDX-License-Identifier: GPL-3.0-or-later
use recto::{engine::*, error::ErrorCode};
use std::{fs, path::Path, sync::OnceLock};
use tauri::async_runtime::block_on;

fn engine() -> &'static Engine {
    static ENGINE: OnceLock<Engine> = OnceLock::new();
    ENGINE.get_or_init(|| {
        Engine::start(Path::new(env!("CARGO_MANIFEST_DIR")).join("vendor")).unwrap()
    })
}
fn copy(name: &str) -> (tempfile::TempDir, String) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join(name);
    fs::copy(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../fixtures")
            .join(name),
        &path,
    )
    .unwrap();
    (dir, path.to_string_lossy().into_owned())
}
async fn open(path: &str) -> DocId {
    engine().open(path.into(), None).await.unwrap().doc_id
}
async fn pixels(id: &str, page: u32, hide: bool) -> Vec<u8> {
    engine()
        .render(RenderRequest {
            doc_id: id.into(),
            page_index: page,
            scale: 1.,
            view: View::Main,
            generation: 1,
            tile: None,
            hide_annotations: hide,
        })
        .await
        .unwrap()
        .rgba
}
fn png() -> Vec<u8> {
    let mut bytes = vec![];
    let mut enc = png::Encoder::new(&mut bytes, 2, 1);
    enc.set_color(png::ColorType::Rgba);
    let mut writer = enc.write_header().unwrap();
    writer
        .write_image_data(&[0, 0, 255, 255, 255, 0, 0, 0])
        .unwrap();
    writer.finish().unwrap();
    bytes
}
fn annotation(subtype: &str) -> NewAnnotation {
    let line = [Point { x: 105., y: 105. }, Point { x: 165., y: 125. }];
    let mut props = AnnotationPatch {
        rect: Some(Rect {
            x: 100.,
            y: 100.,
            width: 70.,
            height: 30.,
        }),
        author: Some("Recto".into()),
        contents: Some("A (test)".into()),
        color: Some([50, 80, 240]),
        opacity: Some(0.8),
        stroke_width: Some(2.),
        ..Default::default()
    };
    match subtype {
        "Line" => {
            props.line = Some(line);
            props.line_endings = Some(["OpenArrow".into(), "ClosedArrow".into()]);
        }
        "Ink" => props.ink_paths = Some(vec![line.to_vec()]),
        "Stamp" => props.image_png = Some(png()),
        "Text" => props.icon = Some("Note".into()),
        _ => {}
    }
    NewAnnotation {
        subtype: subtype.into(),
        props,
    }
}
fn rect() -> Rect {
    Rect {
        x: 115.,
        y: 66.,
        width: 140.,
        height: 60.,
    }
}
async fn annotations(id: &str, page: u32) -> Vec<Annotation> {
    engine().list_annotations(id.into(), page).await.unwrap()
}
fn assert_visual(a: &[u8], b: &[u8], label: &str) {
    assert_eq!(a.len(), b.len());
    assert!(
        a == b,
        "{label}: {} differing channels",
        a.iter().zip(b).filter(|(x, y)| x != y).count()
    );
}

#[test]
fn every_subtype_crud_history_appearance_and_persistence() {
    block_on(async {
        let e = engine();
        for (i, kind) in [
            "Highlight",
            "Underline",
            "StrikeOut",
            "Squiggly",
            "Text",
            "Ink",
            "Square",
            "Circle",
            "Line",
            "FreeText",
            "Stamp",
        ]
        .iter()
        .enumerate()
        {
            let page = (i % 3 + 1) as u32;
            let (_dir, path) = copy("mixed.pdf");
            let original = fs::read(&path).unwrap();
            let id = open(&path).await;
            let before = annotations(&id, page).await.len();
            let edit = e
                .create_annotation(id.clone(), page, annotation(kind))
                .await
                .unwrap();
            assert!(edit.dirty && edit.can_undo && !edit.can_redo);
            assert_eq!(edit.changed_pages.len(), 1);
            assert_eq!(edit.changed_pages[0].page_index, page);
            assert_eq!(edit.changed_pages[0].revision, 1);
            let key = edit.annotation_id.unwrap();
            assert!(!e.undo(id.clone()).await.unwrap().dirty);
            assert_eq!(annotations(&id, page).await.len(), before);
            e.redo(id.clone()).await.unwrap();
            let edit = e
                .update_annotation(
                    id.clone(),
                    page,
                    key.clone(),
                    AnnotationPatch {
                        color: Some([80, 150, 30]),
                        opacity: Some(0.65),
                        rect: Some(rect()),
                        contents: Some("Updated".into()),
                        ..Default::default()
                    },
                )
                .await
                .unwrap();
            assert_eq!(edit.changed_pages[0].revision, 4);
            e.undo(id.clone()).await.unwrap();
            assert_eq!(
                annotations(&id, page).await.last().unwrap().color,
                [50, 80, 240]
            );
            e.redo(id.clone()).await.unwrap();
            e.delete_annotation(id.clone(), page, key.clone())
                .await
                .unwrap();
            assert_eq!(annotations(&id, page).await.len(), before);
            e.undo(id.clone()).await.unwrap();
            e.redo(id.clone()).await.unwrap();
            assert_eq!(annotations(&id, page).await.len(), before);
            e.undo(id.clone()).await.unwrap();
            assert_eq!(
                e.close(id.clone()).await.unwrap_err().code,
                ErrorCode::UnsavedChanges
            );
            let shown = pixels(&id, page, false).await;
            let hidden = pixels(&id, page, true).await;
            assert!(shown != hidden, "{kind} missing in render");
            let saved = e.save_document(id.clone()).await.unwrap();
            assert!(!saved.edit.dirty && saved.edit.can_undo);
            let bytes = fs::read(&path).unwrap();
            assert!(bytes.len() > original.len() && bytes.starts_with(&original));
            let file = lopdf::Document::load_mem(&bytes).unwrap();
            let obj = file
                .get_dictionary((key.split('.').next().unwrap().parse().unwrap(), 0))
                .unwrap();
            let normal = obj
                .get(b"AP")
                .unwrap()
                .as_dict()
                .unwrap()
                .get(b"N")
                .unwrap()
                .as_reference()
                .unwrap();
            assert!(
                !file
                    .get_object(normal)
                    .unwrap()
                    .as_stream()
                    .unwrap()
                    .content
                    .is_empty()
            );
            assert!(e.undo(id.clone()).await.unwrap().dirty);
            assert!(!e.redo(id.clone()).await.unwrap().dirty);
            assert_visual(&shown, &pixels(&id, page, false).await, kind);
            e.close(id).await.unwrap();
            let id = open(&path).await;
            let a = annotations(&id, page).await.pop().unwrap();
            assert_eq!(a.id, key);
            assert_eq!(a.subtype, *kind);
            assert_eq!(a.rect, rect());
            assert_eq!(a.color, [80, 150, 30]);
            assert_eq!(a.opacity, 0.65);
            assert_eq!(a.author, "Recto");
            assert_eq!(a.contents, "Updated");
            assert!(a.modified.starts_with("D:"));
            match *kind {
                "Ink" => assert_eq!(a.ink_paths[0][0], Point { x: 125., y: 76. }),
                "Line" => {
                    assert_eq!(a.line.unwrap()[1], Point { x: 245., y: 116. });
                    assert_eq!(a.line_endings, ["OpenArrow", "ClosedArrow"]);
                }
                "Highlight" => assert_eq!(a.quads[0][3], Point { x: 255., y: 126. }),
                "Text" => assert_eq!(a.icon, "Note"),
                _ => {}
            }
            assert_visual(&shown, &pixels(&id, page, false).await, kind);
            e.close(id).await.unwrap();
        }
    });
}

#[test]
fn read_only_error_save_as_and_signature_flatten() {
    block_on(async {
        let e = engine();
        let (dir, path) = copy("mixed.pdf");
        let writable = fs::metadata(&path).unwrap().permissions();
        let mut ro = writable.clone();
        ro.set_readonly(true);
        fs::set_permissions(&path, ro).unwrap();
        let id = open(&path).await;
        let key = e
            .create_annotation(id.clone(), 1, annotation("Stamp"))
            .await
            .unwrap()
            .annotation_id
            .unwrap();
        assert_eq!(
            e.save_document(id.clone()).await.unwrap_err().code,
            ErrorCode::ReadOnlyFile
        );
        assert!(e.get_edit_state(id.clone()).await.unwrap().dirty);
        let shown = pixels(&id, 1, false).await;
        let pixel = |x: usize| &shown[(110 * 400 + x) * 4..][..3];
        assert!(pixel(110)[2] > pixel(110)[0]);
        assert_eq!(pixel(160), &[255, 255, 255]);
        e.flatten_annotation(id.clone(), 1, key).await.unwrap();
        assert_visual(&shown, &pixels(&id, 1, true).await, "flatten");
        let target = dir.path().join("flat.pdf").to_string_lossy().into_owned();
        let saved = e
            .save_document_as(id.clone(), target.clone(), SaveOptions::default())
            .await
            .unwrap();
        assert!(!saved.edit.can_undo && !saved.edit.dirty);
        assert_eq!(saved.path, target);
        e.close(id).await.unwrap();
        fs::set_permissions(&path, writable).unwrap();
        let id = open(&target).await;
        assert!(
            annotations(&id, 1)
                .await
                .iter()
                .all(|a| a.subtype != "Stamp")
        );
        assert_visual(&shown, &pixels(&id, 1, false).await, "saved stamp");
        e.close(id).await.unwrap();
    });
}

#[test]
fn foreign_annotations_replies_and_repeated_incremental_save() {
    block_on(async {
        let e = engine();
        let (_dir, path) = copy("annotation.pdf");
        let id = open(&path).await;
        let note = annotations(&id, 0).await.pop().unwrap();
        assert_eq!(note.contents, "Check the water level.");
        assert_eq!(note.subtype, "Text");
        let mut reply = annotation("Text");
        reply.props.in_reply_to = Some(note.id.clone());
        let key = e
            .create_annotation(id.clone(), 0, reply)
            .await
            .unwrap()
            .annotation_id
            .unwrap();
        e.save_document(id.clone()).await.unwrap();
        let first = fs::read(&path).unwrap();
        e.update_annotation(
            id.clone(),
            0,
            key,
            AnnotationPatch {
                author: Some("Reply".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        e.save_document(id.clone()).await.unwrap();
        assert!(fs::read(&path).unwrap().starts_with(&first));
        e.close(id).await.unwrap();
        let id = open(&path).await;
        let reply = annotations(&id, 0).await.pop().unwrap();
        assert_eq!(reply.in_reply_to, Some(note.id));
        assert_eq!(reply.author, "Reply");
        e.close(id).await.unwrap();
        let (_dir, path) = copy("links.pdf");
        let id = open(&path).await;
        let link = annotations(&id, 0).await.pop().unwrap();
        assert!(link.read_only);
        assert_eq!(
            e.delete_annotation(id.clone(), 0, link.id)
                .await
                .unwrap_err()
                .code,
            ErrorCode::UnsupportedAnnotation
        );
        assert!(!e.get_edit_state(id.clone()).await.unwrap().dirty);
        e.close(id).await.unwrap();
    });
}
