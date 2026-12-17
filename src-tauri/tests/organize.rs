// SPDX-License-Identifier: GPL-3.0-or-later
mod common;
use common::check;
use recto::{
    engine::*,
    error::{AppError, ErrorCode},
};
use serde_json::{Value, json};
use std::{fs, path::Path, sync::OnceLock};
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
        .into()
}
async fn open(name: &str) -> (tempfile::TempDir, DocumentInfo) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join(name);
    fs::copy(fixture(name), &path).unwrap();
    let info = engine()
        .open(path.to_string_lossy().into(), None)
        .await
        .unwrap();
    (dir, info)
}
async fn edit(id: &str, v: Value) -> Result<EditResult, AppError> {
    engine()
        .organize(id.into(), serde_json::from_value(v).unwrap())
        .await
}
async fn save(id: &str) -> String {
    let path = engine().save_document(id.into()).await.unwrap().path;
    check(&path, "", false);
    path
}
async fn render(id: &str, index: u32) -> Pixels {
    engine()
        .render(RenderRequest {
            doc_id: id.into(),
            page_index: index,
            scale: 1.,
            view: View::Main,
            generation: 1,
            hide_annotations: true,
            tile: None,
        })
        .await
        .unwrap()
}
fn ids(pages: &[PageInfo]) -> Vec<String> {
    pages.iter().map(|p| p.id.clone()).collect()
}
#[test]
fn structural_history_and_save_points() {
    block_on(async {
        let (_dir, doc) = open("mixed.pdf").await;
        let id = &doc.doc_id;
        let mut before = ids(&doc.pages);
        for op in [
            json!({"kind":"rotate","pages":[0,2],"degrees":90}),
            json!({"kind":"move","pages":[3,0],"target":1}),
            json!({"kind":"insertBlank","target":1,"size":"neighbor"}),
            json!({"kind":"delete","pages":[0,3]}),
            json!({"kind":"duplicate","pages":[0,2]}),
        ] {
            let result = edit(id, op.clone()).await.unwrap();
            let pages = result.pages.unwrap();
            let after = ids(&pages);
            match op["kind"].as_str().unwrap() {
                "rotate" => {
                    assert_eq!(before, after);
                    assert_eq!(pages[0].width, 792.);
                }
                "move" => assert_eq!(after, ["p1", "p0", "p3", "p2"]),
                "insertBlank" => {
                    assert_eq!(pages[1].width, pages[2].width);
                    assert!(!before.contains(&after[1]));
                }
                "duplicate" => {
                    assert_eq!(&after[..3], before);
                    assert_ne!(after[0], after[3]);
                    assert_ne!(after[2], after[4]);
                }
                _ => assert_eq!(after.len(), 3),
            }
            let path = save(id).await;
            let undo = engine().undo(id.clone()).await.unwrap();
            assert_eq!(ids(&undo.pages.unwrap()), before);
            let redo = engine().redo(id.clone()).await.unwrap();
            assert_eq!(ids(&redo.pages.unwrap()), after);
            assert!(!redo.dirty);
            let reopened = engine().open(path, None).await.unwrap();
            assert_eq!(reopened.page_count, after.len());
            for (p, q) in pages.iter().zip(reopened.pages) {
                assert_eq!((p.width, p.height), (q.width, q.height));
            }
            engine().close(reopened.doc_id).await.unwrap();
            before = after;
        }
        assert_eq!(
            edit(id, json!({"kind":"delete","pages":[0,1,2,3,4]}))
                .await
                .unwrap_err()
                .code,
            ErrorCode::InvalidEdit
        );
        engine().close(id.clone()).await.unwrap();
    })
}
#[test]
fn destinations_follow_pages() {
    block_on(async {
        let (_dir, doc) = open("outline.pdf").await;
        let id = doc.doc_id;
        edit(&id, json!({"kind":"move","pages":[2],"target":0}))
            .await
            .unwrap();
        let outline = engine().outline(id.clone()).await.unwrap();
        assert_eq!(outline[0].dest.as_ref().unwrap().page_index, 1);
        edit(&id, json!({"kind":"delete","pages":[1]}))
            .await
            .unwrap();
        assert_eq!(
            engine().outline(id.clone()).await.unwrap()[0]
                .dest
                .as_ref()
                .unwrap()
                .page_index,
            0
        );
        save(&id).await;
        engine().close(id).await.unwrap();
        let (_dir, doc) = open("links.pdf").await;
        let id = doc.doc_id;
        edit(&id, json!({"kind":"move","pages":[1],"target":0}))
            .await
            .unwrap();
        assert_eq!(
            engine().page_links(id.clone(), 1, None).await.unwrap()[0]
                .dest
                .as_ref()
                .unwrap()
                .page_index,
            0
        );
        edit(&id, json!({"kind":"delete","pages":[0]}))
            .await
            .unwrap();
        assert_eq!(
            engine().page_links(id.clone(), 0, None).await.unwrap()[0]
                .dest
                .as_ref()
                .unwrap()
                .page_index,
            0
        );
        save(&id).await;
        engine().close(id).await.unwrap();
    })
}
#[test]
fn signature_confirmation_does_not_override_certification() {
    block_on(async {
        let (_dir, doc) = open("signed.pdf").await;
        let id = doc.doc_id;
        let mut op = json!({"kind":"rotate","pages":[0],"degrees":90});
        assert_eq!(
            edit(&id, op.clone()).await.unwrap_err().code,
            ErrorCode::SignedDocument
        );
        op["allowInvalidatingSignatures"] = json!(true);
        edit(&id, op.clone()).await.unwrap();
        let path = engine().save_document(id.clone()).await.unwrap().path;
        check(&path, "", true);
        engine().close(id).await.unwrap();
        let (_dir, doc) = open("certified.pdf").await;
        assert_eq!(
            edit(&doc.doc_id, op).await.unwrap_err().code,
            ErrorCode::Restricted
        );
        engine().close(doc.doc_id).await.unwrap();
    })
}
#[test]
fn content_stamps_render_and_remove_after_reopen() {
    block_on(async {
        let (_dir, doc) = open("mixed.pdf").await;
        let id = doc.doc_id;
        let before = render(&id, 1).await;
        let mut op = json!({"kind":"stamp","pages":[0,1],"text":"中","position":"center","fontSize":22,"opacity":0.7,"color":[255,0,0],"rotation":35});
        assert_eq!(
            edit(&id, op.clone()).await.unwrap_err().code,
            ErrorCode::UnsupportedCharacters
        );
        op["text"] = json!("Page {n} of {total}");
        edit(&id, op).await.unwrap();
        let after = render(&id, 1).await;
        assert!(before.rgba != after.rgba);
        let path = save(&id).await;
        engine().close(id).await.unwrap();
        let id = engine().open(path, None).await.unwrap().doc_id;
        edit(&id, json!({"kind":"removeStamps"})).await.unwrap();
        assert!(render(&id, 1).await.rgba == before.rgba);
        engine().undo(id.clone()).await.unwrap();
        assert!(render(&id, 1).await.rgba == after.rgba);
        engine().redo(id.clone()).await.unwrap();
        save(&id).await;
        engine().close(id).await.unwrap();
    })
}

#[test]
fn duplicate_fields_are_independent() {
    block_on(async {
        let (_dir, doc) = open("form.pdf").await;
        let id = doc.doc_id;
        let before = engine().list_form_fields(id.clone(), 0).await.unwrap();
        edit(&id, json!({"kind":"duplicate","pages":[0]}))
            .await
            .unwrap();
        let copy = engine().list_form_fields(id.clone(), 1).await.unwrap();
        assert_eq!(before.len(), copy.len());
        for (a, b) in before.iter().zip(&copy) {
            assert_ne!(a.name, b.name);
            assert_ne!(a.id, b.id);
        }
        let field = copy.iter().find(|f| f.kind == FieldKind::Text).unwrap();
        engine()
            .set_form_value(id.clone(), 1, field.id.clone(), "copy".into())
            .await
            .unwrap();
        assert!(
            engine()
                .list_form_fields(id.clone(), 0)
                .await
                .unwrap()
                .iter()
                .all(|f| f.value != "copy")
        );
        save(&id).await;
        engine().close(id).await.unwrap();
    })
}
