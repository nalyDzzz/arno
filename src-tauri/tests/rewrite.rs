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

async fn rewrite(id: &str, options: Value) -> Result<JobResult, AppError> {
    job(json!({"kind":"rewrite","docId":id,"options":options})).await
}
async fn raster(id: &str, count: usize) -> Vec<Vec<u8>> {
    let mut result = vec![];
    for i in 0..count {
        result.push(
            engine()
                .render(RenderRequest {
                    doc_id: id.into(),
                    page_index: i as u32,
                    scale: 0.5,
                    view: View::Main,
                    generation: 1,
                    hide_annotations: false,
                    tile: None,
                })
                .await
                .unwrap()
                .rgba,
        );
    }
    result
}

#[test]
fn clean_matrix_preserves_contents_and_security() {
    block_on(async {
        for name in [
            "classic",
            "objstm",
            "hybrid",
            "linearized",
            "prior_update",
            "password",
            "aes128",
            "rc4",
            "owner",
            "aes256_owner_only",
            "mixed",
            "ocg",
            "tree",
            "dests",
            "form",
            "annotation",
            "outline",
        ] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("rewritten.pdf");
            let password =
                matches!(name, "password" | "aes128" | "rc4").then(|| "recto".to_owned());
            let doc = engine()
                .open(fixture(&format!("{name}.pdf")), password.clone())
                .await
                .unwrap();
            let id = &doc.doc_id;
            let before = raster(id, doc.page_count).await;
            let result = rewrite(
                id,
                json!({"action":"clean","path":path,"linearize":name=="linearized"}),
            )
            .await
            .unwrap_or_else(|e| panic!("{name}: {e}"));
            let info = result.rewrite.unwrap().document.unwrap();
            assert_eq!(info.doc_id, *id);
            assert_eq!(info.is_encrypted, doc.is_encrypted);
            assert_eq!(info.has_outline, doc.has_outline);
            assert_eq!(info.has_form, doc.has_form);
            assert!(
                doc.pages
                    .iter()
                    .zip(&info.pages)
                    .all(|(a, b)| a.label == b.label && a.width == b.width && a.height == b.height)
            );
            let pdf =
                lopdf::Document::load_with_password(&path, password.as_deref().unwrap_or_default())
                    .unwrap();
            let catalog = pdf.catalog().unwrap();
            if name == "dests" {
                for key in ["StructTreeRoot", "PageLabels", "Outlines", "Names", "Dests"] {
                    assert!(
                        catalog.get_deref(key.as_bytes(), &pdf).is_ok(),
                        "missing {key}"
                    );
                }
            }
            if name == "ocg" {
                assert!(catalog.has(b"OCProperties"));
            }
            if name == "form" {
                assert!(catalog.has(b"AcroForm"));
            }
            if name == "annotation" {
                assert!(
                    !pdf.get_page_annotations(pdf.get_pages()[&1])
                        .unwrap()
                        .is_empty()
                );
            }
            assert!(
                raster(id, doc.page_count).await == before,
                "render changed: {name}"
            );
            let pw = password.as_deref().unwrap_or_default();
            common::check_against(&info.path, pw, false, Some((&doc.path, pw)));
            if name == "linearized" {
                assert!(
                    std::process::Command::new(
                        Path::new(env!("CARGO_MANIFEST_DIR")).join("vendor/qpdf/qpdf.exe")
                    )
                    .arg("--check-linearization")
                    .arg(&path)
                    .status()
                    .unwrap()
                    .success()
                );
                assert!(
                    fs::read(&path)
                        .unwrap()
                        .windows(11)
                        .any(|s| s == b"/Linearized")
                );
            }
            engine().close(id.clone()).await.unwrap();
        }
    });
}

#[test]
fn clean_replaces_pending_revision_and_discards_history() {
    block_on(async {
        let (_dir, doc) = open("classic.pdf").await;
        let id = &doc.doc_id;
        let before = raster(id, doc.page_count).await;
        let original = lopdf::Document::load(&doc.path).unwrap();
        let deleted = original.get_page_content(original.get_pages()[&2]);
        assert!(!deleted.is_empty());
        let state = edit(id, json!({"kind":"delete","pages":[1]}))
            .await
            .unwrap();
        assert!(state.removed_content_recoverable);
        let result = rewrite(id, json!({"action":"clean"})).await.unwrap();
        let info = result.rewrite.unwrap().document.unwrap();
        assert_eq!(info.pages[1].id, "p2");
        let state = result.edit.unwrap();
        assert!(
            !state.dirty
                && !state.can_undo
                && !state.can_redo
                && !state.removed_content_recoverable
        );
        let bytes = fs::read(&doc.path).unwrap();
        let clean = lopdf::Document::load_mem(&bytes).unwrap();
        assert!(!clean.trailer.has(b"Prev"));
        assert!(
            !clean
                .objects
                .values()
                .filter_map(|o| o.as_stream().ok())
                .any(|s| s.get_plain_content().is_ok_and(|mut data| {
                    data.push(b'\n');
                    data == deleted
                }))
        );
        assert_eq!(bytes.windows(5).filter(|s| *s == b"%%EOF").count(), 1);
        assert!(raster(id, 2).await == [before[0].clone(), before[2].clone()]);
        assert_eq!(
            lopdf::Document::load_mem(&bytes)
                .unwrap()
                .objects
                .values()
                .filter(|o| o.as_dict().is_ok_and(|d| d.has_type(b"Page")))
                .count(),
            2
        );
        check(&doc.path, "", false);
        let again = edit(id, json!({"kind":"rotate","pages":[0],"degrees":90}))
            .await
            .unwrap();
        assert_eq!(again.pages.unwrap()[1].id, "p2");
        engine().save_document(id.clone()).await.unwrap();
        check(&doc.path, "", false);
        engine().close(id.clone()).await.unwrap();
    });
}

#[test]
fn signature_override_and_cancel_before_publication() {
    block_on(async {
        let (dir, doc) = open("signed.pdf").await;
        let id = &doc.doc_id;
        let before = fs::read(&doc.path).unwrap();
        assert_eq!(
            rewrite(id, json!({"action":"clean"}))
                .await
                .unwrap_err()
                .code,
            ErrorCode::SignedDocument
        );
        let options = json!({"action":"clean","allowInvalidatingSignatures":true});
        let op = json!({"kind":"rewrite","docId":id,"options":options});
        let err = engine()
            .run_organize_job(
                "cancel-rewrite".into(),
                serde_json::from_value(op).unwrap(),
                |p| p.completed < 4,
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::Cancelled);
        assert_eq!(fs::read(&doc.path).unwrap(), before);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        rewrite(id, options).await.unwrap();
        assert_ne!(fs::read(&doc.path).unwrap(), before);
        engine().close(id.clone()).await.unwrap();
    });
}

#[test]
fn repair_remains_dirty_until_explicit_save() {
    block_on(async {
        for name in ["prefixed.pdf", "broken_xref.pdf", "shifted.pdf"] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join(name).to_string_lossy().into_owned();
            let mut bytes = fs::read(fixture(if name == "shifted.pdf" {
                "classic.pdf"
            } else {
                name
            }))
            .unwrap();
            if name == "shifted.pdf" {
                bytes.splice(9..9, b"%offset\n".iter().copied());
            }
            fs::write(&path, &bytes).unwrap();
            let doc = engine().open(path.clone(), None).await.unwrap();
            assert!(doc.needs_repair, "{name}");
            let id = &doc.doc_id;
            let result = rewrite(id, json!({"action":"repair"})).await.unwrap();
            let info = result.rewrite.unwrap().document.unwrap();
            assert!(result.repair_report.is_some());
            assert!(info.dirty && !info.needs_repair);
            assert_eq!(info.path, path);
            assert_eq!(fs::read(&path).unwrap(), bytes);
            edit(id, json!({"kind":"rotate","pages":[0],"degrees":90}))
                .await
                .unwrap();
            engine().undo(id.clone()).await.unwrap();
            assert!(engine().get_edit_state(id.clone()).await.unwrap().dirty);
            engine().redo(id.clone()).await.unwrap();
            assert_eq!(fs::read(&path).unwrap(), bytes);
            engine().save_document(id.clone()).await.unwrap();
            check(&path, "", false);
            engine().close(id.clone()).await.unwrap();
        }
    });
}

#[test]
fn security_requires_owner_and_honors_permissions() {
    block_on(async {
        let (_dir, doc) = open("mixed.pdf").await;
        let id = &doc.doc_id;
        let before = raster(id, doc.page_count).await;
        let mut options = json!({"action":"encrypt","userPassword":"read","ownerPassword":"manage","permissions":{"print":"low","copy":true,"assemble":false,"modify":false,"fillForms":true,"annotate":false}});
        let result = rewrite(id, options.clone()).await.unwrap();
        assert!(result.rewrite.unwrap().document.unwrap().is_encrypted);
        assert!(raster(id, doc.page_count).await == before);
        common::check_against(&doc.path, "read", false, Some((&fixture("mixed.pdf"), "")));
        let settings = std::process::Command::new(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("vendor/qpdf/qpdf.exe"),
        )
        .args(["--password=read", "--json", "--json-key=encrypt", &doc.path])
        .output()
        .unwrap();
        assert!(settings.status.success());
        let settings: Value = serde_json::from_slice(&settings.stdout).unwrap();
        assert_eq!(settings["encrypt"]["parameters"]["bits"], 256);
        assert_eq!(settings["encrypt"]["parameters"]["method"], "AESv3");
        assert_eq!(settings["encrypt"]["capabilities"]["printhigh"], false);
        assert_eq!(settings["encrypt"]["capabilities"]["printlow"], true);
        engine().close(id.clone()).await.unwrap();
        let doc = engine().open(doc.path, Some("read".into())).await.unwrap();
        let id = &doc.doc_id;
        assert!(
            !doc.permissions.modify
                && !doc.permissions.assemble
                && !doc.permissions.annotate
                && doc.permissions.copy
                && doc.permissions.fill_forms
        );
        assert_eq!(
            rewrite(id, json!({"action":"decrypt"}))
                .await
                .unwrap_err()
                .code,
            ErrorCode::Restricted
        );
        assert_eq!(
            rewrite(
                id,
                json!({"action":"decrypt","currentOwnerPassword":"wrong"})
            )
            .await
            .unwrap_err()
            .code,
            ErrorCode::InvalidPassword
        );
        let (_dir2, dest) = open("classic.pdf").await;
        let merge = json!({"kind":"insertFile","docId":dest.doc_id,"path":doc.path,"password":"read","target":0});
        assert_eq!(
            job(merge.clone()).await.unwrap_err().code,
            ErrorCode::Restricted
        );
        let mut authorized = merge;
        authorized["password"] = json!("manage");
        job(authorized).await.unwrap();
        engine().close_document(dest.doc_id, true).await.unwrap();
        options["userPassword"] = json!("next");
        options["ownerPassword"] = json!("next-owner");
        options["permissions"]["copy"] = json!(false);
        assert_eq!(
            rewrite(id, options.clone()).await.unwrap_err().code,
            ErrorCode::Restricted
        );
        options["currentOwnerPassword"] = json!("manage");
        rewrite(id, options).await.unwrap();
        common::check_against(&doc.path, "next", false, Some((&fixture("mixed.pdf"), "")));
        engine().close(id.clone()).await.unwrap();
        assert_eq!(
            engine()
                .open(doc.path.clone(), Some("read".into()))
                .await
                .unwrap_err()
                .code,
            ErrorCode::InvalidPassword
        );
        let next = engine()
            .open(doc.path.clone(), Some("next".into()))
            .await
            .unwrap();
        assert!(!next.permissions.copy);
        engine().close(next.doc_id).await.unwrap();
        let owner = engine()
            .open(doc.path.clone(), Some("next-owner".into()))
            .await
            .unwrap();
        let result = rewrite(&owner.doc_id, json!({"action":"decrypt"}))
            .await
            .unwrap();
        assert!(!result.rewrite.unwrap().document.unwrap().is_encrypted);
        assert!(raster(&owner.doc_id, doc.page_count).await == before);
        common::check_against(&doc.path, "", false, Some((&fixture("mixed.pdf"), "")));
        engine().close(owner.doc_id).await.unwrap();
    });
}

#[test]
fn normalized_merge_and_encrypted_subsets() {
    block_on(async {
        let (dir, doc) = open("classic.pdf").await;
        let result=job(json!({"kind":"insertFile","docId":doc.doc_id,"path":fixture("broken_xref.pdf"),"target":0})).await.unwrap();
        assert!(result.repair_report.is_some());
        assert_eq!(result.edit.unwrap().pages.unwrap().len(), 6);
        engine().save_document(doc.doc_id.clone()).await.unwrap();
        check(&doc.path, "", false);
        engine().close(doc.doc_id).await.unwrap();
        for name in ["password", "rc4", "aes128", "owner", "aes256_owner_only"] {
            let pw = if matches!(name, "owner" | "aes256_owner_only") {
                ""
            } else {
                "recto"
            };
            let source = engine()
                .open(fixture(&format!("{name}.pdf")), Some(pw.into()))
                .await
                .unwrap();
            for op in [
                json!({"kind":"extract","docId":source.doc_id,"pages":[0],"path":dir.path().join(format!("part-{name}.pdf")),"keepEncryption":true}),
                json!({"kind":"split","docId":source.doc_id,"split":{"mode":"every","count":2},"directory":dir.path(),"pattern":format!("{name}-{{n}}"),"keepEncryption":true}),
            ] {
                for path in job(op).await.unwrap().paths {
                    check(&path, pw, false);
                    let original = lopdf::Document::load_with_password(&source.path, pw).unwrap();
                    let output = lopdf::Document::load_with_password(&path, pw).unwrap();
                    assert_eq!(
                        original.trailer.get(b"ID").unwrap(),
                        output.trailer.get(b"ID").unwrap()
                    );
                    assert_eq!(
                        original.encryption_state.unwrap().encode().unwrap(),
                        output.encryption_state.unwrap().encode().unwrap()
                    );
                    lopdf::Document::load_with_password(&path, "owner").unwrap();
                    let opened = engine().open(path, Some(pw.into())).await.unwrap();
                    assert!(opened.is_encrypted);
                    assert_eq!(source.permissions.assemble, opened.permissions.assemble);
                    engine().close(opened.doc_id).await.unwrap();
                }
            }
            engine().close(source.doc_id).await.unwrap();
        }
    });
}

fn image_pdf(path: &Path) {
    use lopdf::{Object, Stream, dictionary};
    let mut pdf = lopdf::Document::with_version("1.7");
    let mut rgb = Vec::new();
    let mut alpha = Vec::new();
    let mut seed = 47u32;
    for y in 0..900 {
        for x in 0..1200 {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            let noise = (seed >> 28) as u8;
            rgb.extend([
                (x / 5) as u8 + noise,
                (y / 4) as u8 + noise,
                if (x / 100 + y / 100) % 2 == 0 {
                    220
                } else {
                    40
                },
            ]);
            alpha.push(if x < 300 {
                0
            } else if x > 900 {
                255
            } else {
                ((x - 300) * 255 / 600) as u8
            });
        }
    }
    let mut img = dictionary! {"Type"=>"XObject","Subtype"=>"Image","Width"=>1200,"Height"=>900,"BitsPerComponent"=>8,"ColorSpace"=>"DeviceGray"};
    let mask = pdf.add_object(Stream::new(img.clone(), alpha));
    img.set("ColorSpace", "DeviceRGB");
    let mut jpeg = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, 98)
        .encode(&rgb, 1200, 900, image::ExtendedColorType::Rgb8)
        .unwrap();
    img.set("Filter", "DCTDecode");
    let photo = pdf.add_object(Stream::new(img.clone(), jpeg));
    img.remove(b"Filter");
    img.set("SMask", mask);
    let mut stream = Stream::new(img, rgb);
    stream.compress().unwrap();
    assert!(stream.dict.has(b"Filter"));
    let transparent = pdf.add_object(stream);
    let form=pdf.add_object(Stream::new(dictionary!{"Type"=>"XObject","Subtype"=>"Form","BBox"=>vec![0.into(),0.into(),1.into(),1.into()],"Resources"=>dictionary!{"XObject"=>dictionary!{"T"=>transparent}}}, b"/T Do\n".to_vec()));
    let tree = pdf.new_object_id();
    let mut pages = vec![];
    for (w, h) in [(108, 81), (216, 162)] {
        let content = format!(
            "q 0 0 1 rg 0 0 500 210 re f Q\nq {w} 0 0 {h} 10 20 cm /F Do Q\nq 0 {w} -{h} 0 480 0 cm /J Do Q\n"
        );
        let content = pdf.add_object(Stream::new(dictionary! {}, content.into_bytes()));
        pages.push(Object::Reference(pdf.add_object(dictionary!{"Type"=>"Page","Parent"=>tree,"MediaBox"=>vec![0.into(),0.into(),500.into(),240.into()],"Contents"=>content})));
    }
    pdf.set_object(tree,dictionary!{"Type"=>"Pages","Count"=>2,"Kids"=>pages,"Resources"=>dictionary!{"XObject"=>dictionary!{"F"=>form,"J"=>photo}}});
    let root = pdf.add_object(dictionary! {"Type"=>"Catalog","Pages"=>tree});
    pdf.trailer.set("Root", root);
    pdf.save(path).unwrap();
}

fn images(path: &Path) -> (Vec<i64>, Vec<u8>) {
    let file = lopdf::Document::load(path).unwrap();
    let mut widths = vec![];
    let mut alpha = vec![];
    for stream in file
        .objects
        .values()
        .filter_map(|o| o.as_stream().ok())
        .filter(|s| s.dict.get(b"Subtype").and_then(lopdf::Object::as_name).ok() == Some(b"Image"))
    {
        if stream.dict.get(b"ColorSpace").unwrap().as_name().unwrap() == b"DeviceRGB" {
            widths.push(stream.dict.get(b"Width").unwrap().as_i64().unwrap());
        }
        if let Ok(mask) = stream.dict.get_deref(b"SMask", &file) {
            alpha = mask.as_stream().unwrap().get_plain_content().unwrap();
        }
    }
    (widths, alpha)
}

#[test]
fn compression_measures_largest_placement_and_retains_alpha() {
    block_on(async {
        let dir = tempfile::tempdir().unwrap();
        let input = dir.path().join("photos.pdf");
        image_pdf(&input);
        let size = input.metadata().unwrap().len();
        let source = images(&input);
        assert_eq!(source.1.len(), 1200 * 900);
        let mut previous = size;
        for (preset, width, tolerance) in [
            ("lossless", 1200, 0.),
            ("balanced", 540, 3.),
            ("strong", 300, 6.),
        ] {
            let doc = engine()
                .open(input.to_string_lossy().into_owned(), None)
                .await
                .unwrap();
            let id = &doc.doc_id;
            let before = raster(id, 2).await;
            let path = dir.path().join(format!("{preset}.pdf"));
            let result = rewrite(id, json!({"action":"compress","preset":preset,"path":path}))
                .await
                .unwrap();
            let stats = result.rewrite.unwrap();
            assert_eq!(stats.bytes_before, size);
            assert_eq!(stats.bytes_after, path.metadata().unwrap().len());
            let after = raster(id, 2).await;
            let diff = before
                .iter()
                .flatten()
                .zip(after.iter().flatten())
                .map(|(a, b)| a.abs_diff(*b) as f64)
                .sum::<f64>()
                / (before.iter().map(Vec::len).sum::<usize>() as f64 * 0.75);
            eprintln!(
                "{preset}: {size} -> {} bytes, mean RGB error {diff:.3}/255",
                stats.bytes_after
            );
            assert!(stats.bytes_after < previous && diff <= tolerance);
            previous = stats.bytes_after;
            let (widths, mask) = images(&path);
            assert_eq!(widths, [width, width]);
            assert!(mask == source.1);
            common::check_against(
                path.to_str().unwrap(),
                "",
                false,
                Some((input.to_str().unwrap(), "")),
            );
            if preset == "lossless" {
                let unused = dir.path().join("larger.pdf");
                let unchanged = rewrite(
                    id,
                    json!({"action":"compress","path":unused,"preset":"lossless","linearize":true}),
                )
                .await
                .unwrap();
                assert!(unchanged.rewrite.unwrap().kept_original);
                assert!(!unused.exists() && unchanged.paths.is_empty());
            }
            engine().close(id.clone()).await.unwrap();
        }
    });
}

#[test]
fn rewrite_loses_to_an_edit_and_a_late_name_collision() {
    block_on(async {
        let (dir, doc) = open("classic.pdf").await;
        let before = fs::read(&doc.path).unwrap();
        let target = dir.path().join("clean.pdf");
        let op =
            json!({"kind":"rewrite","docId":doc.doc_id,"options":{"action":"clean","path":target}});
        let id = doc.doc_id.clone();
        let err = engine()
            .run_organize_job(
                "edit-race".into(),
                serde_json::from_value(op.clone()).unwrap(),
                move |p| {
                    if p.completed == 1 {
                        let id = id.clone();
                        std::thread::spawn(move || {
                            block_on(edit(&id, json!({"kind":"rotate","pages":[0],"degrees":90})))
                                .unwrap()
                        })
                        .join()
                        .unwrap();
                    }
                    true
                },
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::DocumentChanged);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        let occupied = target.clone();
        let err = engine()
            .run_organize_job(
                "collision".into(),
                serde_json::from_value(op).unwrap(),
                move |p| {
                    if p.completed == 4 {
                        fs::write(&occupied, b"external file").unwrap();
                    }
                    true
                },
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::PathExists);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
        assert_eq!(fs::read(target).unwrap(), b"external file");
        assert_eq!(fs::read(&doc.path).unwrap(), before);
        let status = engine().get_edit_state(doc.doc_id.clone()).await.unwrap();
        assert!(status.can_undo && status.dirty);
        engine().close_document(doc.doc_id, true).await.unwrap();
    })
}

#[test]
fn certification_restrictions_survive_signature_override() {
    block_on(async {
        let (_dir, doc) = open("certified.pdf").await;
        let bytes = fs::read(&doc.path).unwrap();
        let err = rewrite(
            &doc.doc_id,
            json!({"action":"clean","allowInvalidatingSignatures":true}),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, ErrorCode::Restricted);
        assert_eq!(fs::read(&doc.path).unwrap(), bytes);
        engine().close(doc.doc_id).await.unwrap();
    })
}

fn unrestricted() -> Value {
    json!({"action":"encrypt","userPassword":"read","ownerPassword":"manage","permissions":{"print":"full","copy":true,"assemble":true,"modify":true,"fillForms":true,"annotate":true}})
}

#[test]
fn unrestricted_user_cannot_change_security() {
    block_on(async {
        let (_dir, doc) = open("classic.pdf").await;
        rewrite(&doc.doc_id, unrestricted()).await.unwrap();
        engine().close(doc.doc_id).await.unwrap();
        let doc = engine().open(doc.path, Some("read".into())).await.unwrap();
        for action in [unrestricted(), json!({"action":"decrypt"})] {
            assert_eq!(
                rewrite(&doc.doc_id, action).await.unwrap_err().code,
                ErrorCode::Restricted
            );
        }
        rewrite(
            &doc.doc_id,
            json!({"action":"decrypt","currentOwnerPassword":"manage"}),
        )
        .await
        .unwrap();
        engine().close(doc.doc_id).await.unwrap();
    })
}

#[test]
fn warning_enables_repair_without_xref_damage() {
    block_on(async {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("warning.pdf");
        let mut pdf = lopdf::Document::load(fixture("classic.pdf")).unwrap();
        let id = pdf.add_object(lopdf::Stream::new(
            lopdf::dictionary! {"Filter"=>"FlateDecode"},
            b"bad deflate".to_vec(),
        ));
        let page = pdf.get_pages()[&1];
        pdf.get_dictionary_mut(page).unwrap().set("Contents", id);
        pdf.save(&path).unwrap();
        let doc = engine()
            .open(path.to_string_lossy().into(), None)
            .await
            .unwrap();
        assert!(!doc.needs_repair);
        let err = rewrite(&doc.doc_id, json!({"action":"clean"}))
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::QpdfWarning);
        assert!(err.message.contains("Repair"));
        rewrite(&doc.doc_id, json!({"action":"repair"}))
            .await
            .unwrap();
        engine().close_document(doc.doc_id, true).await.unwrap();
    })
}

#[test]
fn clean_prunes_popup_backlinks_and_warns_about_other_retained_pages() {
    block_on(async {
        for retained in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("popup.pdf");
            let mut pdf = lopdf::Document::load(fixture("classic.pdf")).unwrap();
            let pages = pdf.get_pages();
            let popup=pdf.add_object(lopdf::dictionary!{"Type"=>"Annot","Subtype"=>"Popup","P"=>pages[&2],"Rect"=>vec![0.into(),0.into(),10.into(),10.into()]});
            pdf.get_dictionary_mut(pages[&1])
                .unwrap()
                .set("Annots", vec![popup.into()]);
            pdf.get_dictionary_mut(pages[&2])
                .unwrap()
                .set("Marker", lopdf::Object::string_literal("SECRETPAGE"));
            if retained {
                pdf.catalog_mut().unwrap().set("CustomPage", pages[&2]);
            }
            pdf.save(&path).unwrap();
            let doc = engine()
                .open(path.to_string_lossy().into(), None)
                .await
                .unwrap();
            edit(&doc.doc_id, json!({"kind":"delete","pages":[1]}))
                .await
                .unwrap();
            let result = rewrite(&doc.doc_id, json!({"action":"clean"}))
                .await
                .unwrap();
            assert_eq!(result.edit.unwrap().removed_content_recoverable, retained);
            assert_eq!(
                result
                    .rewrite
                    .unwrap()
                    .document
                    .unwrap()
                    .removed_content_recoverable,
                retained
            );
            let output = lopdf::Document::load(&path).unwrap();
            assert_eq!(
                output
                    .objects
                    .values()
                    .any(|o| o.as_dict().is_ok_and(|d| d.has(b"Marker"))),
                retained
            );
            engine().close(doc.doc_id).await.unwrap();
        }
    })
}

#[test]
fn rewrite_removes_only_ur3_and_reports_it() {
    block_on(async {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("rights.pdf");
        let mut pdf = lopdf::Document::load(fixture("classic.pdf")).unwrap();
        let rights = pdf.add_object(lopdf::dictionary! {"Type"=>"Sig"});
        let perms = pdf.add_object(lopdf::dictionary! {"UR3"=>rights,"Other"=>42});
        pdf.catalog_mut().unwrap().set("Perms", perms);
        pdf.save(&path).unwrap();
        let doc = engine()
            .open(path.to_string_lossy().into(), None)
            .await
            .unwrap();
        let result = rewrite(&doc.doc_id, unrestricted()).await.unwrap();
        assert!(result.rewrite.unwrap().usage_rights_removed);
        let pdf = lopdf::Document::load_with_password(&path, "read").unwrap();
        let perms = pdf
            .catalog()
            .unwrap()
            .get_deref(b"Perms", &pdf)
            .unwrap()
            .as_dict()
            .unwrap();
        assert!(!perms.has(b"UR3"));
        assert_eq!(perms.get(b"Other").unwrap().as_i64().unwrap(), 42);
        assert!(
            !rewrite(&doc.doc_id, json!({"action":"clean"}))
                .await
                .unwrap()
                .rewrite
                .unwrap()
                .usage_rights_removed
        );
        engine().close(doc.doc_id).await.unwrap();
    })
}

#[test]
fn shared_images_matte_and_unknown_placements_are_reported() {
    use lopdf::{Stream, dictionary};
    block_on(async {
        let dir = tempfile::tempdir().unwrap();
        let original = dir.path().join("images.pdf");
        image_pdf(&original);
        for context in [
            "stamp",
            "pattern",
            "type3",
            "maskGroup",
            "matte",
            "fallback",
        ] {
            let path = dir.path().join(format!("{context}.pdf"));
            let mut pdf = lopdf::Document::load(&original).unwrap();
            let page = pdf.get_pages()[&1];
            let tree = pdf
                .get_dictionary(page)
                .unwrap()
                .get(b"Parent")
                .unwrap()
                .as_reference()
                .unwrap();
            let mut resources = pdf
                .get_dictionary(tree)
                .unwrap()
                .get(b"Resources")
                .unwrap()
                .as_dict()
                .unwrap()
                .clone();
            let xobjects = resources.get(b"XObject").unwrap().as_dict().unwrap();
            let photo = xobjects.get(b"J").unwrap().clone();
            let mut dict = dictionary! {"BBox"=>vec![0.into(),0.into(),560.into(),420.into()],"Resources"=>dictionary!{"XObject"=>dictionary!{"J"=>photo}}};
            let content = b"560 0 0 420 0 0 cm /J Do".to_vec();
            match context {
                "stamp" => {
                    dict.set("Type", "XObject");
                    dict.set("Subtype", "Form");
                    let ap = pdf.add_object(Stream::new(dict, content));
                    let annot=pdf.add_object(dictionary!{"Type"=>"Annot","Subtype"=>"Stamp","Rect"=>vec![0.into(),0.into(),560.into(),420.into()],"AP"=>dictionary!{"N"=>ap}});
                    pdf.get_dictionary_mut(page)
                        .unwrap()
                        .set("Annots", vec![annot.into()]);
                }
                "pattern" => {
                    dict.set("Type", "Pattern");
                    dict.set("PatternType", 1);
                    dict.set("PaintType", 1);
                    dict.set("TilingType", 1);
                    dict.set("XStep", 560);
                    dict.set("YStep", 420);
                    let pat = pdf.add_object(Stream::new(dict, content));
                    resources.set("Pattern", dictionary! {"P"=>pat});
                    pdf.get_dictionary_mut(tree)
                        .unwrap()
                        .set("Resources", resources);
                }
                "type3" | "maskGroup" => {
                    if context == "type3" {
                        let glyph = pdf.add_object(Stream::new(dictionary! {}, content));
                        dict.set("Type", "Font");
                        dict.set("Subtype", "Type3");
                        dict.set("CharProcs", dictionary! {"A"=>glyph});
                        resources.set("Font", dictionary! {"F3"=>pdf.add_object(dict)});
                    } else {
                        dict.set("Type", "XObject");
                        dict.set("Subtype", "Form");
                        dict.set("Group", dictionary! {"S"=>"Transparency"});
                        let group = pdf.add_object(Stream::new(dict, content));
                        resources.set("ExtGState",dictionary!{"GS"=>dictionary!{"SMask"=>dictionary!{"S"=>"Alpha","G"=>group}}});
                    }
                    pdf.get_dictionary_mut(tree)
                        .unwrap()
                        .set("Resources", resources);
                }
                "matte" => {
                    let mask = pdf
                        .objects
                        .values_mut()
                        .filter_map(|o| o.as_stream_mut().ok())
                        .find(|s| {
                            s.dict
                                .get(b"ColorSpace")
                                .and_then(lopdf::Object::as_name)
                                .ok()
                                == Some(b"DeviceGray")
                        })
                        .unwrap();
                    mask.dict.set("Matte", vec![0.into(), 0.into(), 0.into()]);
                }
                _ => {
                    let bad = pdf.add_object(Stream::new(dictionary! {}, b"Q".to_vec()));
                    pdf.get_dictionary_mut(page).unwrap().set("Contents", bad);
                }
            }
            pdf.save(&path).unwrap();
            let doc = engine()
                .open(path.to_string_lossy().into(), None)
                .await
                .unwrap();
            let stats = rewrite(
                &doc.doc_id,
                json!({"action":"compress","preset":"balanced"}),
            )
            .await
            .unwrap()
            .rewrite
            .unwrap();
            let report = stats.compression.unwrap();
            let (mut widths, _) = images(&path);
            widths.sort();
            if context == "fallback" {
                assert_eq!(report.lossless_fallback_pages, [0]);
                assert_eq!(report.skipped_by_reason["analysisFailed"], 3);
                assert_eq!(widths, [1200, 1200]);
            } else {
                assert!(report.lossless_fallback_pages.is_empty());
                assert_eq!(report.skipped_images, 2, "{context}");
                if context == "matte" {
                    assert_eq!(report.skipped_by_reason["matteOrInvalidMask"], 1);
                } else {
                    assert_eq!(report.skipped_by_reason["unmeasuredContext"], 2);
                }
                assert_eq!(widths, [540, 1200], "{context}");
            }
            engine().close(doc.doc_id).await.unwrap();
        }
    })
}

#[test]
fn lossy_compression_preserves_encrypted_images_and_security() {
    block_on(async {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("photos.pdf");
        image_pdf(&path);
        let doc = engine()
            .open(path.to_string_lossy().into(), None)
            .await
            .unwrap();
        rewrite(&doc.doc_id, unrestricted()).await.unwrap();
        engine().close(doc.doc_id).await.unwrap();
        let doc = engine()
            .open(path.to_string_lossy().into(), Some("read".into()))
            .await
            .unwrap();
        let result = rewrite(&doc.doc_id, json!({"action":"compress","preset":"strong"}))
            .await
            .unwrap();
        assert!(result.rewrite.unwrap().document.unwrap().is_encrypted);
        let pdf = lopdf::Document::load_with_password(&path, "manage").unwrap();
        assert_eq!(
            pdf.objects
                .values()
                .filter_map(|o| o.as_stream().ok())
                .filter(|s| s.dict.get(b"Width").and_then(lopdf::Object::as_i64).ok() == Some(300))
                .count(),
            2
        );
        check(&doc.path, "read", false);
        engine().close(doc.doc_id).await.unwrap();
    })
}
