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
        let outline = engine().outline(id.clone()).await.unwrap();
        assert_eq!(outline[0].title, "North");
        assert!(outline[0].dest.is_none());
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
        assert!(
            engine()
                .page_links(id.clone(), 0, None)
                .await
                .unwrap()
                .iter()
                .all(|link| link.dest.is_none())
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

async fn job(v: Value) -> Result<JobResult, AppError> {
    static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(1);
    engine()
        .run_organize_job(
            NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
                .to_string(),
            serde_json::from_value(v).unwrap(),
            |_| true,
        )
        .await
}

#[test]
fn merge_form_signature_and_encrypted_pages() {
    block_on(async {
        let (_dir, doc) = open("form.pdf").await;
        let id = doc.doc_id;
        let before = engine().list_form_fields(id.clone(), 0).await.unwrap();
        let op = json!({"kind":"insertFile","docId":id,"path":fixture("form.pdf"),"target":1,"pages":[0]});
        let pages = job(op).await.unwrap().edit.unwrap().pages.unwrap();
        let names = engine().list_form_fields(id.clone(), 1).await.unwrap();
        assert_eq!(before.len(), names.len());
        assert!(
            names
                .iter()
                .all(|f| before.iter().all(|old| old.name != f.name))
        );
        assert_eq!(
            ids(&engine().undo(id.clone()).await.unwrap().pages.unwrap()),
            ids(&doc.pages)
        );
        assert_eq!(
            ids(&engine().redo(id.clone()).await.unwrap().pages.unwrap()),
            ids(&pages)
        );
        save(&id).await;
        let op = json!({"kind":"insertFile","docId":id,"path":fixture("signed.pdf"),"target":0});
        job(op).await.unwrap();
        let mut op =
            json!({"kind":"insertFile","docId":id,"path":fixture("password.pdf"),"target":1});
        assert_eq!(
            job(op.clone()).await.unwrap_err().code,
            ErrorCode::PasswordRequired
        );
        op["password"] = json!("recto");
        assert_eq!(
            job(op.clone()).await.unwrap_err().code,
            ErrorCode::Restricted
        );
        op["password"] = json!("owner");
        job(op).await.unwrap();
        let path = save(&id).await;
        engine().close(id).await.unwrap();
        let pdf = lopdf::Document::load(&path).unwrap();
        assert!(
            !pdf.objects
                .values()
                .any(|v| v.as_dict().is_ok_and(|d| d.has(b"ByteRange")))
        );
        let doc = engine().open(path, None).await.unwrap();
        assert_eq!(doc.page_count, 6);
        assert_eq!(
            engine()
                .list_form_fields(doc.doc_id.clone(), 5)
                .await
                .unwrap()[0]
                .name,
            names[0].name
        );
        engine().close(doc.doc_id).await.unwrap();
    })
}

#[test]
fn extract_and_split_unsaved_pages() {
    block_on(async {
        let (dir, doc) = open("outline.pdf").await;
        let id = doc.doc_id;
        edit(&id, json!({"kind":"rotate","pages":[1],"degrees":90}))
            .await
            .unwrap();
        let path = dir.path().join("subset.pdf");
        let result = job(json!({"kind":"extract","docId":id,"pages":[1],"path":path}))
            .await
            .unwrap();
        check(&result.paths[0], "", false);
        let subset = engine().open(result.paths[0].clone(), None).await.unwrap();
        assert_eq!(subset.pages[0].width, doc.pages[1].height);
        engine().close(subset.doc_id).await.unwrap();
        for split in [
            json!({"mode":"ranges","ranges":[[0],[1,2]]}),
            json!({"mode":"every","count":2}),
            json!({"mode":"bookmarks"}),
        ] {
            let result=job(json!({"kind":"split","docId":id,"directory":dir.path(),"pattern":format!("{}-{{n}}-{{start}}-{{end}}",split["mode"].as_str().unwrap()),"split":split})).await.unwrap();
            assert_eq!(result.paths.len(), 2);
            for file in result.paths {
                check(&file, "", false);
            }
        }
        assert!(engine().get_edit_state(id.clone()).await.unwrap().dirty);
        engine().close_document(id, true).await.unwrap();
    })
}

async fn cancel_during(v: Value) {
    let id = v["kind"].as_str().unwrap().to_owned();
    let result = engine()
        .run_organize_job(id.clone(), serde_json::from_value(v).unwrap(), move |p| {
            if p.completed > 0 {
                engine().cancel_organize_job(&id);
            }
            true
        })
        .await;
    assert_eq!(result.unwrap_err().code, ErrorCode::Cancelled);
}
#[test]
fn cancel_or_collide_without_partial_files() {
    block_on(async {
        let (dir, doc) = open("mixed.pdf").await;
        let id = doc.doc_id;
        cancel_during(
            json!({"kind":"insertFile","docId":id,"target":0,"path":fixture("form.pdf")}),
        )
        .await;
        let split = json!({"kind":"split","docId":id,"directory":dir.path(),"pattern":"part-{n}","split":{"mode":"every","count":1}});
        cancel_during(split.clone()).await;
        cancel_during(
            json!({"kind":"extract","docId":id,"pages":[0,1],"path":dir.path().join("new.pdf")}),
        )
        .await;
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        let collision = dir.path().join("part-2.pdf");
        fs::write(&collision, b"original").unwrap();
        assert_eq!(job(split).await.unwrap_err().code, ErrorCode::PathExists);
        assert_eq!(fs::read(collision).unwrap(), b"original");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
        assert!(!engine().get_edit_state(id.clone()).await.unwrap().dirty);
        engine().close(id).await.unwrap();
    })
}

#[test]
fn copy_permission_is_required() {
    block_on(async {
        let dir = tempfile::tempdir().unwrap();
        let mut pdf = lopdf::Document::load(fixture("text.pdf")).unwrap();
        let state = lopdf::EncryptionState::try_from(lopdf::EncryptionVersion::V2 {
            document: &pdf,
            owner_password: "owner",
            user_password: "user",
            key_length: 128,
            permissions: lopdf::Permissions::PRINTABLE,
        })
        .unwrap();
        pdf.encrypt(&state).unwrap();
        let path = dir.path().join("restricted.pdf");
        pdf.save(&path).unwrap();
        check(path.to_str().unwrap(), "user", false);
        let doc = engine()
            .open(path.to_string_lossy().into(), Some("user".into()))
            .await
            .unwrap();
        let op = json!({"kind":"extract","docId":doc.doc_id,"pages":[0],"path":dir.path().join("plain.pdf")});
        assert_eq!(job(op).await.unwrap_err().code, ErrorCode::Restricted);
        engine().close(doc.doc_id).await.unwrap();
    })
}

#[test]
fn large_merge_serves_renders_and_split() {
    use lopdf::{Object, dictionary};
    use std::time::Instant;
    block_on(async {
        let (dir, doc) = open("text.pdf").await;
        let id = doc.doc_id;
        let mut pdf = lopdf::Document::with_version("1.7");
        let tree = pdf.new_object_id();
        let font =
            pdf.add_object(dictionary! {"Type"=>"Font","Subtype"=>"Type1","BaseFont"=>"Helvetica"});
        let resources = pdf.add_object(dictionary! {"Font"=>dictionary!{"F"=>font}});
        let mut kids = Vec::new();
        for n in 1..=1000 {
            let ops = format!("BT /F 12 Tf 40 700 Td (Station {n}) Tj ET");
            let contents = pdf.add_object(lopdf::Stream::new(
                lopdf::Dictionary::new(),
                ops.into_bytes(),
            ));
            let page =
                pdf.add_object(dictionary! {"Type"=>"Page","Parent"=>tree,"Contents"=>contents});
            kids.push(Object::Reference(page));
        }
        pdf.set_object(
            tree,
            dictionary! {
                "Type"=>"Pages","Kids"=>kids,"Count"=>1000,
                "MediaBox"=>vec![0.into(),0.into(),612.into(),792.into()],
                "Resources"=>resources
            },
        );
        let root = pdf.add_object(dictionary! {"Type"=>"Catalog","Pages"=>tree});
        pdf.trailer.set("Root", root);
        let path = dir.path().join("large.pdf");
        pdf.save(&path).unwrap();
        check(path.to_str().unwrap(), "", false);
        let op = json!({"kind":"insertFile","docId":id,"target":1,"path":path});
        let (tx, rx) = std::sync::mpsc::channel();
        // A concurrent test can delay the next engine command past commit.
        // Hold the copy worker at its last progress event until we have
        // observed the render against the old revision. A blocked engine
        // would time out here.
        let (done, wait) = std::sync::mpsc::channel();
        let wait = std::sync::Mutex::new(wait);
        let now = Instant::now();
        let handle = tauri::async_runtime::spawn(async move {
            engine()
                .run_organize_job(
                    "large".into(),
                    serde_json::from_value(op).unwrap(),
                    move |p| {
                        if p.completed == 0 && p.total == 1000 {
                            let _ = tx.send(());
                        }
                        if p.completed == 1000 {
                            wait.lock()
                                .unwrap()
                                .recv_timeout(std::time::Duration::from_secs(10))
                                .unwrap();
                        }
                        true
                    },
                )
                .await
                .unwrap()
        });
        rx.recv_timeout(std::time::Duration::from_secs(15)).unwrap();
        let t = Instant::now();
        assert_eq!(render(&id, 0).await.width, 612);
        let render_time = t.elapsed();
        assert!(!engine().get_edit_state(id.clone()).await.unwrap().dirty);
        done.send(()).unwrap();
        let result = handle.await.unwrap();
        eprintln!(
            "1000-page insert {:?}, concurrent render {:?}",
            now.elapsed(),
            render_time
        );
        assert_eq!(result.edit.unwrap().pages.unwrap().len(), 1003);
        let text = engine().page_text(id.clone(), 1000, None).await.unwrap();
        assert!(text.runs.iter().any(|r| r.text.contains("1000")));
        save(&id).await;
        let now = Instant::now();
        let result=job(json!({"kind":"split","docId":id,"directory":dir.path(),"pattern":"large-{n}","split":{"mode":"every","count":250}})).await.unwrap();
        eprintln!("1003-page split {:?}", now.elapsed());
        assert_eq!(result.paths.len(), 5);
        for path in result.paths {
            check(&path, "", false);
        }
        engine().close(id).await.unwrap();
    })
}

#[test]
fn image_import_preserves_alpha_and_dct() {
    block_on(async {
        let dir = tempfile::tempdir().unwrap();
        let png = dir.path().join("alpha.png");
        let jpeg = dir.path().join("rgb.jpg");
        image::RgbaImage::from_pixel(30, 40, image::Rgba([0, 0, 255, 128]))
            .save(&png)
            .unwrap();
        image::RgbImage::from_pixel(30, 40, image::Rgb([255, 0, 0]))
            .save(&jpeg)
            .unwrap();
        let cmyk = fixture("cmyk.jpg");
        let op = json!({"kind":"imagesToPdf","paths":[png,jpeg,cmyk],"path":dir.path().join("images.pdf"),"size":"fit","margin":5,"orientation":"auto"});
        cancel_during(op.clone()).await;
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
        let file = job(op).await.unwrap().paths.remove(0);
        check(&file, "", false);
        let pdf = lopdf::Document::load(&file).unwrap();
        let streams: Vec<_> = pdf
            .objects
            .values()
            .filter_map(|o| o.as_stream().ok())
            .collect();
        assert!(streams.iter().any(|s| s.dict.has(b"SMask")));
        for path in [jpeg.as_path(), Path::new(&cmyk)] {
            let original = fs::read(path).unwrap();
            assert!(streams.iter().any(|s| {
                s.content == original
                    && s.dict
                        .get(b"Filter")
                        .and_then(lopdf::Object::as_name)
                        .unwrap()
                        == b"DCTDecode"
            }));
        }
        let info = engine().open(file, None).await.unwrap();
        assert_eq!((info.pages[0].width, info.pages[0].height), (40., 50.));
        for index in 0..3 {
            let image = render(&info.doc_id, index).await;
            let offset = ((image.height / 2 * image.width + image.width / 2) * 4) as usize;
            let color = &image.rgba[offset..offset + 3];
            if index == 0 {
                assert!(
                    color[2] > 240 && (115..140).contains(&color[0]),
                    "{color:?}"
                );
            } else {
                assert!(
                    color[0] > 190 && color[1] < 100 && color[2] < 100,
                    "{color:?}"
                );
            }
        }
        engine().close(info.doc_id).await.unwrap();
    })
}
#[test]
fn image_export_uses_display_size_and_dpi() {
    block_on(async {
        let (dir, doc) = open("mixed.pdf").await;
        let op = json!({"kind":"exportImages","docId":doc.doc_id,"pages":[1,2],"directory":dir.path(),"format":"png","dpi":144,"pattern":"image-{n}"});
        cancel_during(op.clone()).await;
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        for format in ["png", "jpeg"] {
            let mut op = op.clone();
            op["format"] = json!(format);
            let result = job(op).await.unwrap();
            assert_eq!(result.paths.len(), 2);
            assert!(result.paths[0].contains("image-2."));
            for (i, path) in result.paths.iter().enumerate() {
                let page = &doc.pages[i + 1];
                assert_eq!(
                    image::image_dimensions(path).unwrap(),
                    (page.width as u32 * 2, page.height as u32 * 2)
                );
            }
        }
        engine().close(doc.doc_id).await.unwrap();
    })
}

#[test]
fn named_destinations_and_structure_indexes_survive_page_edits() {
    use lopdf::{Object, dictionary};
    block_on(async {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("named.pdf");
        let mut pdf = lopdf::Document::load(fixture("links.pdf")).unwrap();
        let pages = pdf.get_pages();
        let (a, b) = (pages[&1], pages[&2]);
        let link = pdf
            .get_dictionary(a)
            .unwrap()
            .get(b"Annots")
            .unwrap()
            .as_array()
            .unwrap()[0]
            .as_reference()
            .unwrap();
        let name = Object::string_literal("target");
        pdf.get_dictionary_mut(link)
            .unwrap()
            .set("Dest", name.clone());
        let dest = pdf.add_object(vec![Object::Reference(b), Object::Name(b"Fit".to_vec())]);
        let names = pdf.add_object(dictionary! {"Names"=>vec![name,dest.into()]});
        let tree = pdf.new_object_id();
        let mut kids = vec![];
        let mut nums = vec![];
        for (i, key) in [a, b].into_iter().enumerate() {
            pdf.get_dictionary_mut(key)
                .unwrap()
                .set("StructParents", i as i64);
            let tag = pdf
                .add_object(dictionary! {"Type"=>"StructElem","S"=>"P","P"=>tree,"Pg"=>key,"K"=>0});
            kids.push(Object::Reference(tag));
            nums.push(Object::Integer(i as i64));
            nums.push(Object::Array(vec![tag.into()]));
        }
        let parents = pdf.add_object(dictionary! {"Nums"=>nums});
        pdf.set_object(
            tree,
            dictionary! {"Type"=>"StructTreeRoot","K"=>kids,"ParentTree"=>parents},
        );
        pdf.catalog_mut()
            .unwrap()
            .set("Names", dictionary! {"Dests"=>names});
        pdf.catalog_mut().unwrap().set("StructTreeRoot", tree);
        pdf.save(&path).unwrap();
        check(path.to_str().unwrap(), "", false);
        let id = engine()
            .open(path.to_string_lossy().into(), None)
            .await
            .unwrap()
            .doc_id;
        let target = |index| {
            let id = id.clone();
            async move {
                engine().page_links(id, index, None).await.unwrap()[0]
                    .dest
                    .as_ref()
                    .unwrap()
                    .page_index
            }
        };
        assert_eq!(target(0).await, 1);
        edit(&id, json!({"kind":"move","pages":[1],"target":0}))
            .await
            .unwrap();
        assert_eq!(target(1).await, 0);
        edit(&id, json!({"kind":"delete","pages":[0]}))
            .await
            .unwrap();
        assert!(
            engine()
                .page_links(id.clone(), 0, None)
                .await
                .unwrap()
                .iter()
                .all(|link| link.dest.is_none())
        );
        save(&id).await;
        let pdf = lopdf::Document::load(&path).unwrap();
        let root = pdf.get_dictionary(tree).unwrap();
        assert_eq!(root.get(b"K").unwrap().as_array().unwrap().len(), 1);
        let parents = root
            .get_deref(b"ParentTree", &pdf)
            .unwrap()
            .as_dict()
            .unwrap();
        assert_eq!(parents.get(b"Nums").unwrap().as_array().unwrap().len(), 2);
        assert!(
            !pdf.catalog()
                .unwrap()
                .get_deref(b"Names", &pdf)
                .unwrap()
                .as_dict()
                .unwrap()
                .has(b"Dests")
        );
        engine().undo(id.clone()).await.unwrap();
        assert_eq!(target(1).await, 0);
        save(&id).await;
        engine().close(id).await.unwrap();
    })
}

#[test]
fn assembly_and_content_permissions_are_distinct() {
    block_on(async {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("assembly.pdf");
        fs::copy(fixture("password.pdf"), &path).unwrap();
        let path = path.to_string_lossy().to_string();
        let doc = engine()
            .open(path.clone(), Some("recto".into()))
            .await
            .unwrap();
        assert!(doc.permissions.modify);
        let op = json!({"kind":"rotate","pages":[1],"degrees":180});
        assert_eq!(
            edit(&doc.doc_id, op.clone()).await.unwrap_err().code,
            ErrorCode::Restricted
        );
        let out = dir.path().join("extract.pdf");
        job(json!({"kind":"extract","docId":doc.doc_id,"pages":[2],"path":out}))
            .await
            .unwrap();
        check(out.to_str().unwrap(), "", false);
        engine().close(doc.doc_id).await.unwrap();
        let doc = engine().open(path, Some("owner".into())).await.unwrap();
        edit(&doc.doc_id, op).await.unwrap();
        let result = engine().save_document(doc.doc_id.clone()).await.unwrap();
        check(&result.path, "recto", false);
        engine().close(doc.doc_id).await.unwrap();
    })
}

#[test]
fn imported_image_and_annotation_survive_saving_undone_history() {
    block_on(async {
        let (dir, doc) = open("annotation.pdf").await;
        let id = doc.doc_id;
        let images = dir.path().join("source.pdf");
        job(json!({"kind":"imagesToPdf","paths":[fixture("cmyk.jpg")],"path":images,"size":"letter","margin":25,"orientation":"landscape"})).await.unwrap();
        check(images.to_str().unwrap(), "", false);
        let annotated = engine().list_annotations(id.clone(), 0).await.unwrap();
        let op = json!({"kind":"insertFile","docId":id,"path":images,"target":0});
        let result = job(op).await.unwrap();
        let pages = result.edit.unwrap().pages.unwrap();
        assert_eq!((pages[0].width, pages[0].height), (792., 612.));
        assert_eq!(
            engine().list_annotations(id.clone(), 1).await.unwrap()[0].id,
            annotated[0].id
        );
        let before = render(&id, 0).await;
        engine().undo(id.clone()).await.unwrap();
        edit(&id, json!({"kind":"rotate","degrees":90,"pages":[0]}))
            .await
            .unwrap();
        let op = json!({"kind":"insertFile","docId":id,"path":images,"target":0});
        let inserted = job(op).await.unwrap().edit.unwrap().pages.unwrap();
        assert_ne!(inserted[0].id, pages[0].id);
        engine().undo(id.clone()).await.unwrap();
        save(&id).await;
        assert_eq!(
            ids(&engine().redo(id.clone()).await.unwrap().pages.unwrap()),
            ids(&inserted)
        );
        let path = save(&id).await;
        engine().close(id).await.unwrap();
        let doc = engine().open(path, None).await.unwrap();
        assert!(render(&doc.doc_id, 0).await.rgba == before.rgba);
        engine().close(doc.doc_id).await.unwrap();
    })
}

#[test]
fn hidden_layers_stay_hidden_on_all_copy_paths() {
    block_on(async {
        let (dir, doc) = open("ocg.pdf").await;
        let id = doc.doc_id;
        edit(&id, json!({"kind":"duplicate","pages":[0]}))
            .await
            .unwrap();
        let mut paths = vec![save(&id).await];
        for op in [
            json!({"kind":"extract","docId":id,"pages":[1],"path":dir.path().join("extract.pdf")}),
            json!({"kind":"split","docId":id,"directory":dir.path(),"pattern":"split-{n}","split":{"mode":"every","count":1}}),
        ] {
            for path in job(op).await.unwrap().paths {
                check(&path, "", false);
                paths.push(path);
            }
        }
        engine().close(id).await.unwrap();
        let (_dir, dst) = open("classic.pdf").await;
        job(json!({"kind":"insertFile","docId":dst.doc_id,"path":fixture("ocg.pdf"),"target":0}))
            .await
            .unwrap();
        paths.push(save(&dst.doc_id).await);
        engine().close(dst.doc_id).await.unwrap();
        for path in paths {
            let pdf = lopdf::Document::load(&path).unwrap();
            let props = pdf
                .catalog()
                .unwrap()
                .get_deref(b"OCProperties", &pdf)
                .unwrap()
                .as_dict()
                .unwrap();
            let groups = props.get(b"OCGs").unwrap().as_array().unwrap();
            assert_eq!(groups.len(), 1);
            let config = props.get(b"D").unwrap().as_dict().unwrap();
            for key in [b"OFF".as_slice(), b"Order"] {
                assert_eq!(config.get(key).unwrap().as_array().unwrap(), groups);
            }
            let doc = engine().open(path, None).await.unwrap();
            for i in 0..doc.page_count {
                let image = render(&doc.doc_id, i as u32).await;
                assert!(
                    !image
                        .rgba
                        .as_chunks::<4>()
                        .0
                        .iter()
                        .any(|px| px[0] > 200 && px[1] < 60 && px[2] < 60)
                );
            }
            engine().close(doc.doc_id).await.unwrap();
        }
    })
}

#[test]
fn labels_follow_selected_leaves_and_resume_after_insertion() {
    block_on(async {
        let (_dir, doc) = open("dests.pdf").await;
        let id = doc.doc_id;
        for (op, expected) in [
            (json!({"kind":"delete","pages":[1]}), "i 1 2 3"),
            (
                json!({"kind":"insertBlank","target":1,"size":"letter"}),
                "i 2 1 2 3",
            ),
            (json!({"kind":"duplicate","pages":[0,3]}), "i 2 1 2 i 2 3"),
            (
                json!({"kind":"move","pages":[6],"target":0}),
                "3 i 2 1 2 i 2",
            ),
        ] {
            let pages = edit(&id, op).await.unwrap().pages.unwrap();
            assert_eq!(
                pages
                    .iter()
                    .map(|p| p.label.as_deref().unwrap())
                    .collect::<Vec<_>>()
                    .join(" "),
                expected
            );
        }
        let op = json!({"kind":"insertFile","docId":id,"path":fixture("merge_source.pdf"),"pages":[0,2],"target":1});
        job(op).await.unwrap();
        let path = save(&id).await;
        engine().close(id).await.unwrap();
        let doc = engine().open(path, None).await.unwrap();
        assert_eq!(
            doc.pages
                .iter()
                .map(|p| p.label.as_deref().unwrap())
                .collect::<Vec<_>>(),
            ["3", "S-1", "S-3", "i", "2", "1", "2", "i", "2"]
        );
        engine().close(doc.doc_id).await.unwrap();
    })
}

#[test]
fn inherited_resources_materialize_and_duplicate_shares_fonts_and_forms() {
    block_on(async {
        let (_dir, doc) = open("tree.pdf").await;
        let id = doc.doc_id;
        edit(&id, json!({"kind":"move","pages":[0],"target":5}))
            .await
            .unwrap();
        edit(&id, json!({"kind":"duplicate","pages":[5]}))
            .await
            .unwrap();
        let path = save(&id).await;
        let pdf = lopdf::Document::load(&path).unwrap();
        let pages = pdf.get_pages();
        let resource = |i, key: &[u8], name: &[u8]| {
            pdf.get_dictionary(pages[&i])
                .unwrap()
                .get_deref(b"Resources", &pdf)
                .unwrap()
                .as_dict()
                .unwrap()
                .get_deref(key, &pdf)
                .unwrap()
                .as_dict()
                .unwrap()
                .get(name)
                .unwrap()
                .as_reference()
                .unwrap()
        };
        for (key, name) in [(b"Font".as_slice(), b"F1".as_slice()), (b"XObject", b"X")] {
            assert_eq!(resource(6, key, name), resource(7, key, name));
        }
        engine().close(id).await.unwrap();
        let (_dir, doc) = open("twice.pdf").await;
        assert!(
            edit(
                &doc.doc_id,
                json!({"kind":"rotate","pages":[0],"degrees":90})
            )
            .await
            .is_err()
        );
        engine().close(doc.doc_id).await.unwrap();
    })
}

#[test]
fn only_signed_values_require_confirmation_and_survive_page_removal() {
    block_on(async {
        let (_dir, doc) = open("emptysig.pdf").await;
        assert!(!doc.signed);
        edit(
            &doc.doc_id,
            json!({"kind":"rotate","pages":[1],"degrees":90}),
        )
        .await
        .unwrap();
        edit(&doc.doc_id, json!({"kind":"delete","pages":[0]}))
            .await
            .unwrap();
        save(&doc.doc_id).await;
        engine().close(doc.doc_id).await.unwrap();

        let (_dir, doc) = open("signed3.pdf").await;
        assert!(doc.signed && doc.permissions.assemble && doc.permissions.copy);
        assert!(!doc.removed_content_recoverable);
        let id = doc.doc_id;
        assert_eq!(
            edit(&id, json!({"kind":"delete","pages":[0]}))
                .await
                .unwrap_err()
                .code,
            ErrorCode::SignedDocument
        );
        let r = edit(
            &id,
            json!({"kind":"delete","pages":[0],"allowInvalidatingSignatures":true}),
        )
        .await
        .unwrap();
        assert!(r.removed_content_recoverable);
        let saved = engine().save_document(id.clone()).await.unwrap();
        assert!(saved.edit.removed_content_recoverable);
        check(&saved.path, "", true);
        let pdf = lopdf::Document::load(&saved.path).unwrap();
        let field = pdf
            .catalog()
            .unwrap()
            .get_deref(b"AcroForm", &pdf)
            .unwrap()
            .as_dict()
            .unwrap()
            .get(b"Fields")
            .unwrap()
            .as_array()
            .unwrap()[0]
            .as_reference()
            .unwrap();
        let widget = pdf.get_dictionary(field).unwrap();
        assert!(!widget.has(b"P") && widget.has(b"V"));
        engine().close(id).await.unwrap();
        let doc = engine().open(saved.path, None).await.unwrap();
        assert!(doc.signed && !doc.removed_content_recoverable);
        engine().close(doc.doc_id).await.unwrap();
    })
}

#[test]
fn stamp_escapes_open_graphics_states() {
    block_on(async {
        let (_dir, doc) = open("unbalanced.pdf").await;
        let id = doc.doc_id;
        edit(&id,json!({"kind":"stamp","text":"TLMARK","position":"topLeft","fontSize":40,"color":[255,0,0],"opacity":1.0})).await.unwrap();
        let px = render(&id, 0).await;
        assert!(
            px.rgba
                .as_chunks::<4>()
                .0
                .iter()
                .take(px.width as usize * 80)
                .filter(|p| p[0] > 200 && p[1] < 60 && p[2] < 60)
                .count()
                > 500
        );
        save(&id).await;
        assert!(
            edit(&id, json!({"kind":"removeStamps"}))
                .await
                .unwrap()
                .removed_content_recoverable
        );
        engine().close_document(id, true).await.unwrap();
    })
}

#[test]
fn destination_pruning_and_bead_repair() {
    block_on(async {
        let (dir, doc) = open("dests.pdf").await;
        let id = doc.doc_id;
        let r = edit(&id, json!({"kind":"delete","pages":[1]}))
            .await
            .unwrap();
        assert_eq!(r.removed_destinations, 4);
        let items = engine().outline(id.clone()).await.unwrap();
        assert!(items[1].dest.is_none());
        assert_eq!(items[1].title, "Chapter 1");
        edit(&id, json!({"kind":"move","pages":[2],"target":0}))
            .await
            .unwrap();
        let path = save(&id).await;
        let pdf = lopdf::Document::load(&path).unwrap();
        let root = pdf.catalog().unwrap();
        assert!(!root.has(b"OpenAction"));
        let deref = |obj: &lopdf::Object| pdf.get_dictionary(obj.as_reference().unwrap()).unwrap();
        let thread = deref(&root.get(b"Threads").unwrap().as_array().unwrap()[0]);
        let first = deref(thread.get(b"F").unwrap());
        let second = deref(first.get(b"N").unwrap());
        assert_eq!(
            first.get(b"P").unwrap().as_reference().unwrap(),
            pdf.get_pages()[&3]
        );
        assert_eq!(second.get(b"N").unwrap(), thread.get(b"F").unwrap());
        assert_eq!(second.get(b"V").unwrap(), thread.get(b"F").unwrap());
        let page = pdf.get_dictionary(pdf.get_pages()[&2]).unwrap();
        let links = page.get(b"Annots").unwrap().as_array().unwrap();
        assert_eq!(links.len(), 3);
        assert_eq!(
            deref(&links[1]).get(b"Dest").unwrap().as_array().unwrap()[0]
                .as_reference()
                .unwrap(),
            pdf.get_pages()[&1]
        );
        let file=job(json!({"kind":"extract","docId":id,"pages":[1,2],"path":dir.path().join("selection.pdf")})).await.unwrap().paths.remove(0);
        check(&file, "", false);
        let out = lopdf::Document::load(&file).unwrap();
        assert!(
            out.get_dictionary(out.get_pages()[&1])
                .unwrap()
                .get(b"Annots")
                .unwrap()
                .as_array()
                .unwrap()
                .is_empty()
        );
        engine().close(id).await.unwrap();
    })
}

#[test]
fn orphan_links_and_missing_references_do_not_block_copy() {
    block_on(async {
        for name in ["orphan.pdf", "dangling.pdf"] {
            let (dir, doc) = open(name).await;
            let id = doc.doc_id;
            edit(&id, json!({"kind":"duplicate","pages":[0]}))
                .await
                .unwrap();
            let path = save(&id).await;
            let file=job(json!({"kind":"extract","docId":id,"pages":[0],"path":dir.path().join("single.pdf")})).await.unwrap().paths.remove(0);
            check(&file, "", false);
            let pdf = lopdf::Document::load(&file).unwrap();
            let leaf = pdf.get_dictionary(pdf.get_pages()[&1]).unwrap();
            if name == "orphan.pdf" {
                assert!(leaf.get(b"Annots").unwrap().as_array().unwrap().is_empty());
            } else {
                assert!(matches!(
                    leaf.get(b"Resources")
                        .unwrap()
                        .as_dict()
                        .unwrap()
                        .get(b"ExtGState")
                        .unwrap()
                        .as_dict()
                        .unwrap()
                        .get(b"G0")
                        .unwrap(),
                    lopdf::Object::Null
                ));
            }
            engine().close(id).await.unwrap();
            let (_dir, dest) = open("classic.pdf").await;
            job(json!({"kind":"insertFile","docId":dest.doc_id,"path":path,"target":0}))
                .await
                .unwrap();
            save(&dest.doc_id).await;
            engine().close(dest.doc_id).await.unwrap();
        }
    })
}

#[test]
fn merge_discards_scripts_and_preserves_non_script_actions() {
    block_on(async {
        let (_dir, doc) = open("merge_dest.pdf").await;
        let id = doc.doc_id;
        let result = job(
            json!({"kind":"insertFile","docId":id,"path":fixture("merge_source.pdf"),"target":0}),
        )
        .await
        .unwrap()
        .edit
        .unwrap();
        assert_eq!(result.stripped_java_script, 5);
        let path = save(&id).await;
        let bytes = fs::read(path).unwrap();
        assert!(!bytes.windows(10).any(|w| w == b"JavaScript"));
        assert!(bytes.windows(4).any(|w| w == b"/URI"));
        engine().close(id).await.unwrap();
    })
}

#[test]
fn preflight_catches_batch_patterns_and_existing_names_before_work() {
    block_on(async {
        let (dir, doc) = open("text.pdf").await;
        let id = doc.doc_id;
        for op in [
            json!({"kind":"split","docId":id,"directory":dir.path(),"pattern":"same","split":{"mode":"every","count":1}}),
            json!({"kind":"exportImages","docId":id,"directory":dir.path(),"pattern":"image","format":"png","dpi":30}),
            json!({"kind":"imagesToPdf","paths":["does-not-exist"],"size":"fit","orientation":"auto","margin":0,"path":doc.path}),
        ] {
            let result = engine()
                .run_organize_job(
                    "preflight".into(),
                    serde_json::from_value(op).unwrap(),
                    |p| p.total == 0,
                )
                .await;
            assert_eq!(result.unwrap_err().code, ErrorCode::PathExists);
        }
        let output = dir.path().join("race-2.pdf");
        let race = output.clone();
        let op = json!({"kind":"split","docId":id,"directory":dir.path(),"pattern":"race-{n}","split":{"mode":"every","count":1}});
        let result = engine()
            .run_organize_job(
                "publish-race".into(),
                serde_json::from_value(op).unwrap(),
                move |p| {
                    if p.completed == 3 {
                        fs::write(&race, b"external").unwrap();
                    }
                    true
                },
            )
            .await;
        assert_eq!(result.unwrap_err().code, ErrorCode::PathExists);
        assert_eq!(fs::read(output).unwrap(), b"external");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
        let bad = json!({"kind":"insertFile","docId":id,"target":0,"path":fixture("twice.pdf")});
        assert_eq!(job(bad).await.unwrap_err().code, ErrorCode::SourceInvalid);
        let folder = dir.path().join("long".repeat(35)).join("folder".repeat(20));
        fs::create_dir_all(&folder).unwrap();
        let result =
            job(json!({"kind":"extract","docId":id,"pages":[1],"path":folder.join("résumé.pdf")}))
                .await
                .unwrap();
        check(&result.paths[0], "", false);
        engine().close(id).await.unwrap();
    })
}

#[test]
fn budget_is_checked_before_pdf_parsing_and_oversize_undo_stays_redoable() {
    use lopdf::{Stream, dictionary};
    block_on(async {
        let (dir, doc) = open("classic.pdf").await;
        let id = doc.doc_id;
        let path = dir.path().join("big.pdf");
        let op = json!({"kind":"insertFile","docId":id,"path":path,"target":0});
        fs::File::create(&path)
            .unwrap()
            .set_len(384 * 1024 * 1024 + 1)
            .unwrap();
        assert_eq!(job(op.clone()).await.unwrap_err().code, ErrorCode::TooLarge);
        assert!(!engine().get_edit_state(id.clone()).await.unwrap().dirty);

        let mut pdf = lopdf::Document::load(fixture("classic.pdf")).unwrap();
        let image=pdf.add_object(Stream::new(dictionary!{"Type"=>"XObject","Subtype"=>"Image","Width"=>4096,"Height"=>2816,"ColorSpace"=>"DeviceRGB","BitsPerComponent"=>8},vec![87;4096*2816*3]));
        let key = pdf.get_pages()[&1];
        pdf.get_dictionary_mut(key).unwrap().set("Thumb", image);
        pdf.save(&path).unwrap();
        drop(pdf);
        check(path.to_str().unwrap(), "", false);
        edit(&id, json!({"kind":"rotate","pages":[0],"degrees":90}))
            .await
            .unwrap();
        job(op).await.unwrap();
        assert!(engine().undo(id.clone()).await.unwrap().can_redo);
        assert!(engine().redo(id.clone()).await.unwrap().can_undo);
        let file = save(&id).await;
        let pdf = lopdf::Document::load(file).unwrap();
        let image = pdf
            .get_dictionary(pdf.get_pages()[&1])
            .unwrap()
            .get_deref(b"Thumb", &pdf)
            .unwrap()
            .as_stream()
            .unwrap();
        assert_eq!(image.content.len(), 4096 * 2816 * 3);
        assert!(image.content.iter().all(|&b| b == 87));
        engine().close(id).await.unwrap();
    })
}

#[test]
fn assembly_allowed_on_encrypted_destination_with_user_password() {
    block_on(async {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("encrypted.pdf");
        let mut pdf = lopdf::Document::load(fixture("text.pdf")).unwrap();
        let state = lopdf::EncryptionState::try_from(lopdf::EncryptionVersion::V2 {
            document: &pdf,
            owner_password: "owner",
            user_password: "user",
            key_length: 128,
            permissions: lopdf::Permissions::from_bits_retain(1024 | 16),
        })
        .unwrap();
        pdf.encrypt(&state).unwrap();
        pdf.save(&path).unwrap();
        check(path.to_str().unwrap(), "user", false);
        let doc = engine()
            .open(path.to_string_lossy().into_owned(), Some("user".into()))
            .await
            .unwrap();
        assert!(
            doc.is_encrypted
                && doc.permissions.assemble
                && doc.permissions.copy
                && !doc.permissions.modify
        );
        job(json!({"kind":"insertFile","path":fixture("ocg.pdf"),"docId":doc.doc_id,"target":1}))
            .await
            .unwrap();
        let result = engine().save_document(doc.doc_id.clone()).await.unwrap();
        check(&result.path, "user", false);
        engine().close(doc.doc_id).await.unwrap();
    })
}

#[test]
fn mixed_history_across_multiple_save_points() {
    block_on(async {
        let (_dir, doc) = open("form.pdf").await;
        let id = doc.doc_id;
        let field = engine()
            .list_form_fields(id.clone(), 0)
            .await
            .unwrap()
            .into_iter()
            .find(|f| f.kind == FieldKind::Text)
            .unwrap();
        engine()
            .set_form_value(id.clone(), 0, field.id.clone(), "before-dup".into())
            .await
            .unwrap();
        let pages = edit(&id, json!({"kind":"duplicate","pages":[0]}))
            .await
            .unwrap()
            .pages
            .unwrap();
        let ann=serde_json::from_value(json!({"subtype":"Square","rect":{"x":50,"y":50,"width":100,"height":80},"color":[0,0,255]})).unwrap();
        let a = engine()
            .create_annotation(id.clone(), 1, ann)
            .await
            .unwrap()
            .annotation_id
            .unwrap();
        edit(&id, json!({"kind":"delete","pages":[0]}))
            .await
            .unwrap();
        save(&id).await;
        assert!(!engine().get_edit_state(id.clone()).await.unwrap().dirty);
        let undone = engine().undo(id.clone()).await.unwrap();
        assert!(undone.dirty);
        assert_eq!(ids(&undone.pages.unwrap()), ids(&pages));
        engine().undo(id.clone()).await.unwrap();
        save(&id).await;
        engine().redo(id.clone()).await.unwrap();
        engine().redo(id.clone()).await.unwrap();
        assert!(
            engine()
                .list_annotations(id.clone(), 0)
                .await
                .unwrap()
                .iter()
                .any(|ann| ann.id == a)
        );
        assert!(
            engine()
                .list_form_fields(id.clone(), 0)
                .await
                .unwrap()
                .iter()
                .any(|f| f.value == "before-dup")
        );
        save(&id).await;
        for _ in 0..4 {
            engine().undo(id.clone()).await.unwrap();
        }
        assert!(
            engine()
                .list_form_fields(id.clone(), 0)
                .await
                .unwrap()
                .iter()
                .any(|f| f.id == field.id && f.value == field.value)
        );
        save(&id).await;
        engine().close(id).await.unwrap();
    })
}
