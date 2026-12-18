// SPDX-License-Identifier: GPL-3.0-or-later
use arno::{engine::*, error::ErrorCode};
use std::{fs, path::Path, sync::OnceLock};
use tauri::async_runtime::block_on;

mod common;
use common::check;

async fn save(engine: &Engine, id: &str, password: &str) -> SaveResult {
    let saved = engine.save_document(id.into()).await.unwrap();
    check(&saved.path, password, false);
    saved
}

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
        author: Some("Arno".into()),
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
        role: None,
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
fn saved_notes_only_have_a_title_when_named() {
    block_on(async {
        let (_dir, path) = copy("text.pdf");
        let id = open(&path).await;
        for author in [None, Some("  "), Some("Sam")] {
            let mut note = annotation("Text");
            note.props.author = author.map(str::to_owned);
            let created = engine()
                .create_annotation(id.clone(), 0, note)
                .await
                .unwrap();
            engine()
                .update_annotation(
                    id.clone(),
                    0,
                    created.annotation_id.unwrap(),
                    AnnotationPatch {
                        contents: Some("Edited".into()),
                        ..Default::default()
                    },
                )
                .await
                .unwrap();
        }
        save(engine(), &id, "").await;
        engine().close(id).await.unwrap();
        let pdf = lopdf::Document::load(path).unwrap();
        let notes = pdf.get_page_annotations(pdf.get_pages()[&1]).unwrap();
        assert_eq!(notes.len(), 3);
        assert!(!notes[0].has(b"T"));
        assert!(!notes[1].has(b"T"));
        assert_eq!(
            lopdf::decode_text_string(notes[2].get(b"T").unwrap()).unwrap(),
            "Sam"
        );
    });
}

#[test]
fn saved_text_box_wraps_words_keeps_blank_lines_and_clips() {
    block_on(async {
        let (_dir, path) = copy("text.pdf");
        let id = open(&path).await;
        let mut box_text = annotation("FreeText");
        box_text.props.contents = Some("iii WWW\r\n\nabc".into());
        box_text.props.font_size = Some(10.);
        box_text.props.rect.as_mut().unwrap().width = 34.;
        engine()
            .create_annotation(id.clone(), 0, box_text)
            .await
            .unwrap();
        save(engine(), &id, "").await;
        let pdf = lopdf::Document::load(&path).unwrap();
        let stream = widget_ap(&pdf, 0).as_stream().unwrap();
        let ops = String::from_utf8(stream.get_plain_content().unwrap()).unwrap();
        assert!(ops.contains("0 0 34 30 re W n"), "{ops}");
        let lines: Vec<_> = ops
            .split(" Tm <")
            .skip(1)
            .map(|s| s.split('>').next().unwrap())
            .collect();
        assert_eq!(lines, ["69696920", "575757", "", "616263"]);
        engine().close(id).await.unwrap();
    })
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
                Some([50, 80, 240])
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
            let saved = save(e, &id, "").await;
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
            assert_eq!(a.color, Some([80, 150, 30]));
            assert_eq!(a.opacity, 0.65);
            assert_eq!(a.author, "Arno");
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
fn stamp_subject_controls_history_even_after_reopen() {
    block_on(async {
        let e = engine();
        for role in ["signature", "initials"] {
            let (_dir, path) = copy("mixed.pdf");
            let id = open(&path).await;
            let mut stamp = annotation("Stamp");
            stamp.role = Some(serde_json::from_str(&format!("\"{role}\"")).unwrap());
            let created = e.create_annotation(id.clone(), 1, stamp).await.unwrap();
            assert_eq!(created.undo_label.unwrap(), format!("Add {role}"));
            e.save_document(id.clone()).await.unwrap();
            e.close(id).await.unwrap();
            let id = open(&path).await;
            let key = annotations(&id, 1).await.pop().unwrap().id;
            let moved = e
                .update_annotation(
                    id.clone(),
                    1,
                    key.clone(),
                    AnnotationPatch {
                        rect: Some(rect()),
                        ..Default::default()
                    },
                )
                .await
                .unwrap();
            assert_eq!(moved.undo_label.unwrap(), format!("Move {role}"));
            assert_eq!(
                e.flatten_annotation(id.clone(), 1, key)
                    .await
                    .unwrap()
                    .undo_label
                    .unwrap(),
                format!("Flatten {role}")
            );
            e.close_document(id, true).await.unwrap();
        }
    })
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
        assert!(saved.edit.can_undo && !saved.edit.dirty);
        assert_eq!(saved.path, target);
        check(&target, "", false);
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
fn omitted_note_color_is_distinct_from_black() {
    block_on(async {
        let (_dir, path) = copy("annotation.pdf");
        let mut pdf = lopdf::Document::load(&path).unwrap();
        let key = pdf
            .get_dictionary(pdf.get_pages()[&1])
            .unwrap()
            .get(b"Annots")
            .unwrap()
            .as_array()
            .unwrap()[0]
            .as_reference()
            .unwrap();
        pdf.get_dictionary_mut(key).unwrap().remove(b"C");
        pdf.save(&path).unwrap();
        let id = open(&path).await;
        assert_eq!(annotations(&id, 0).await[0].color, None);
        engine().close(id).await.unwrap();
    })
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
        assert!(note.editable.movable && note.editable.contents && !note.editable.restyle);
        assert!(note.locked_reason.is_some());
        let mut reply = annotation("Text");
        reply.props.in_reply_to = Some(note.id.clone());
        let key = e
            .create_annotation(id.clone(), 0, reply)
            .await
            .unwrap()
            .annotation_id
            .unwrap();
        save(e, &id, "").await;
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
        save(e, &id, "").await;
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
        assert!(!link.editable.movable && !link.editable.contents && !link.editable.restyle);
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

async fn fields(id: &str, page: u32) -> Vec<FormField> {
    engine().list_form_fields(id.into(), page).await.unwrap()
}

#[test]
fn filled_values_and_visuals_survive_save_reset_and_flatten() {
    block_on(async {
        let e = engine();
        let (dir, path) = copy("form.pdf");
        let id = open(&path).await;
        let f = fields(&id, 0).await;
        assert_eq!(f[0].kind, FieldKind::Text);
        assert_eq!(f[0].max_length, Some(100));
        assert_eq!(f[0].name, "name");
        assert_eq!(f[0].value, "River");
        assert_eq!(f[1].kind, FieldKind::Checkbox);
        assert_eq!(f[1].export_value.as_deref(), Some("Yes"));
        assert_eq!(f[1].checked, Some(true));
        assert!(f[1].required);
        let before = pixels(&id, 0, false).await;
        assert_eq!(
            e.set_form_value(id.clone(), 0, f[0].id.clone(), "x".repeat(101))
                .await
                .unwrap_err()
                .code,
            ErrorCode::InvalidEdit
        );
        e.set_form_value(id.clone(), 0, f[0].id.clone(), "Creek".into())
            .await
            .unwrap();
        let text = pixels(&id, 0, false).await;
        assert!(text != before);
        e.set_form_value(id.clone(), 0, f[1].id.clone(), "Off".into())
            .await
            .unwrap();
        let filled = pixels(&id, 0, false).await;
        assert!(filled != text);
        assert_visual(&filled, &pixels(&id, 0, true).await, "hide annotations");
        save(e, &id, "").await;
        e.close(id).await.unwrap();
        let id = open(&path).await;
        assert_visual(&filled, &pixels(&id, 0, false).await, "reopened fields");
        let f = fields(&id, 0).await;
        assert_eq!(f[0].value, "Creek");
        assert_eq!(f[1].checked, Some(false));
        e.reset_form(id.clone()).await.unwrap();
        assert_eq!(fields(&id, 0).await[0].value, "River");
        assert!(!e.undo(id.clone()).await.unwrap().dirty);
        e.flatten_form(id.clone(), None).await.unwrap();
        assert!(fields(&id, 0).await.is_empty());
        assert!(annotations(&id, 0).await.is_empty());
        assert_visual(&filled, &pixels(&id, 0, false).await, "flattened widgets");
        let target = dir.path().join("flat.pdf").to_string_lossy().into_owned();
        e.save_document_as(id.clone(), target.clone(), SaveOptions::default())
            .await
            .unwrap();
        e.close(id).await.unwrap();
        check(&target, "", false);
        let doc = e.open(target, None).await.unwrap();
        assert!(!doc.has_form);
        assert_visual(
            &filled,
            &pixels(&doc.doc_id, 0, false).await,
            "reopened flat form",
        );
        e.close(doc.doc_id).await.unwrap();
    })
}

fn group_form(xfa: bool) -> (tempfile::TempDir, String) {
    use lopdf::{Document as Pdf, Object as O, Stream, dictionary, text_string};
    let mut pdf = Pdf::with_version("1.7");
    let pages = pdf.new_object_id();
    let group = pdf.new_object_id();
    let mut kids = vec![];
    let mut page_ids = vec![];
    let mut fields = vec![O::Reference(group)];
    for (i, name) in ["First", "Second"].iter().enumerate() {
        let mut on = dictionary! {};
        for state in ["Off", *name] {
            let paint = if state == "Off" { "0.9 g" } else { "0 g" };
            let stream = Stream::new(
                dictionary! {"Type"=>"XObject","Subtype"=>"Form","BBox"=>vec![0.into(),0.into(),20.into(),20.into()]},
                format!("{paint} 0 0 20 20 re f").into_bytes(),
            );
            on.set(state, pdf.add_object(stream));
        }
        let radio=pdf.add_object(dictionary!{"Subtype"=>"Widget","Parent"=>group,"AP"=>dictionary!{"N"=>on},"AS"=>if i==0{"First"}else{"Off"},"Rect"=>vec![20.into(),20.into(),40.into(),40.into()]});
        kids.push(O::Reference(radio));
        let choice=pdf.add_object(dictionary!{"Subtype"=>"Widget","FT"=>"Ch","T"=>text_string(&format!("city{i}")),"Ff"=>if i==0{1<<17}else{0},
            "Opt"=>vec![O::Array(vec![text_string("DEN"),text_string("Denver")]),text_string("Dallas"),text_string("Aspen")], "DA"=>text_string("/Helv 0 Tf 0 g"),
            "Rect"=>vec![50.into(),30.into(),130.into(),60.into()]});
        fields.push(O::Reference(choice));
        let key=pdf.add_object(dictionary!{"Type"=>"Page","Resources"=>dictionary!{},"Parent"=>pages,"MediaBox"=>vec![0.into(),0.into(),200.into(),200.into()],"Annots"=>vec![radio.into(),choice.into()]});
        page_ids.push(O::Reference(key));
    }
    pdf.set_object(group,dictionary!{"FT"=>"Btn","Ff"=>32768,"T"=>text_string("schedule"),"Kids"=>kids,"V"=>"First","DV"=>"First"});
    pdf.set_object(
        pages,
        dictionary! {"Type"=>"Pages","Count"=>2,"Kids"=>page_ids},
    );
    let mut form = dictionary! {"Fields"=>fields};
    if xfa {
        form.set("XFA", O::Array(vec![]));
    }
    let catalog = pdf.add_object(dictionary! {"Type"=>"Catalog","Pages"=>pages,"AcroForm"=>form});
    pdf.trailer.set("Root", catalog);
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("group.pdf");
    pdf.save(&path).unwrap();
    (dir, path.to_string_lossy().into_owned())
}
#[test]
fn tab_order_uses_page_tabs_and_structure_references() {
    block_on(async {
        use lopdf::dictionary;
        for (mode, reverse) in [("A", false), ("R", true), ("C", false), ("S", true)] {
            let (_dir, path) = group_form(false);
            let mut pdf = lopdf::Document::load(&path).unwrap();
            let page = pdf.get_pages()[&1];
            let d = pdf.get_dictionary_mut(page).unwrap();
            d.set("Tabs", mode);
            let refs = d.get(b"Annots").unwrap().as_array().unwrap().clone();
            let kids = refs
                .into_iter()
                .rev()
                .map(|r| lopdf::Object::Dictionary(dictionary! {"Type"=>"OBJR","Obj"=>r}))
                .collect::<Vec<_>>();
            pdf.catalog_mut()
                .unwrap()
                .set("StructTreeRoot", dictionary! {"K"=>kids});
            pdf.save(&path).unwrap();
            let id = open(&path).await;
            let a = fields(&id, 0).await;
            assert_eq!(a[0].tab_order > a[1].tab_order, reverse, "{mode}");
            assert!(fields(&id, 1).await[0].tab_order > a[0].tab_order);
            engine().close(id).await.unwrap();
        }
    })
}
#[test]
fn list_box_scrolls_and_paints_visible_rows() {
    block_on(async {
        let (_dir, path) = group_form(false);
        let mut pdf = lopdf::Document::load(&path).unwrap();
        let page = pdf.get_dictionary(pdf.get_pages()[&2]).unwrap();
        let choice = page.get(b"Annots").unwrap().as_array().unwrap()[1]
            .as_reference()
            .unwrap();
        pdf.get_dictionary_mut(choice)
            .unwrap()
            .set("Rect", vec![50.into(), 30.into(), 130.into(), 70.into()]);
        pdf.save(&path).unwrap();
        let id = open(&path).await;
        engine()
            .set_form_value(
                id.clone(),
                1,
                fields(&id, 1).await[1].id.clone(),
                "Aspen".into(),
            )
            .await
            .unwrap();
        save(engine(), &id, "").await;
        let pdf = lopdf::Document::load(&path).unwrap();
        let page = pdf.get_dictionary(pdf.get_pages()[&2]).unwrap();
        let widget = pdf
            .get_dictionary(
                page.get(b"Annots").unwrap().as_array().unwrap()[1]
                    .as_reference()
                    .unwrap(),
            )
            .unwrap();
        assert_eq!(widget.get(b"TI").unwrap().as_i64().unwrap(), 1);
        let ap = widget
            .get_deref(b"AP", &pdf)
            .unwrap()
            .as_dict()
            .unwrap()
            .get_deref(b"N", &pdf)
            .unwrap()
            .as_stream()
            .unwrap();
        let ops = String::from_utf8(ap.get_plain_content().unwrap()).unwrap();
        let dallas = ops.find("<44616C6C6173>").unwrap();
        let highlight = ops.find("0.6 0.75 0.86 rg").unwrap();
        let aspen = ops.find("<417370656E>").unwrap();
        assert!(dallas < highlight && highlight < aspen);
        assert!(!ops.contains("<44656E766572>"));
        assert_eq!(ops.matches("/Helv 12 Tf").count(), 2);
        engine().close(id).await.unwrap();
    })
}
#[test]
fn cross_page_radio_choice_values_page_flatten_and_xfa() {
    block_on(async {
        let e = engine();
        let (_dir, path) = group_form(false);
        let id = open(&path).await;
        let a = fields(&id, 0).await;
        let b = fields(&id, 1).await;
        assert_eq!(a[0].group_id, b[0].group_id);
        assert_eq!(b[0].kind, FieldKind::Radio);
        assert_eq!(b[0].checked, Some(false));
        assert_eq!(b[0].value, "Off");
        assert_eq!(a[1].kind, FieldKind::Combo);
        assert_eq!(b[1].kind, FieldKind::List);
        assert_eq!(a[1].options[0].label, "Denver");
        let changed = e
            .set_form_value(id.clone(), 1, b[0].id.clone(), "Second".into())
            .await
            .unwrap();
        assert_eq!(changed.changed_pages.len(), 2);
        assert_eq!(fields(&id, 0).await[0].checked, Some(false));
        assert_eq!(fields(&id, 1).await[0].checked, Some(true));
        assert!(!e.undo(id.clone()).await.unwrap().dirty);
        assert_eq!(fields(&id, 0).await[0].checked, Some(true));
        e.redo(id.clone()).await.unwrap();
        for (index, f) in [a, b].iter().enumerate() {
            let edit = e
                .set_form_value(id.clone(), index as u32, f[1].id.clone(), "DEN".into())
                .await
                .unwrap();
            assert_eq!(edit.changed_pages.len(), 1);
        }
        save(e, &id, "").await;
        e.close(id).await.unwrap();
        let id = open(&path).await;
        assert_eq!(fields(&id, 1).await[0].value, "Second");
        assert_eq!(fields(&id, 0).await[1].value, "DEN");
        let edit = e.flatten_form(id.clone(), Some(0)).await.unwrap();
        assert_eq!(edit.changed_pages.len(), 1);
        assert!(fields(&id, 0).await.is_empty());
        assert_eq!(fields(&id, 1).await.len(), 2);
        e.undo(id.clone()).await.unwrap();
        assert_eq!(fields(&id, 0).await.len(), 2);
        e.reset_form(id.clone()).await.unwrap();
        assert_eq!(fields(&id, 0).await[0].value, "First");
        assert_eq!(fields(&id, 1).await[1].value, "");
        e.close_document(id, true).await.unwrap();
        let (_dir, path) = group_form(true);
        let id = open(&path).await;
        assert_eq!(
            e.list_form_fields(id.clone(), 0).await.unwrap_err().code,
            ErrorCode::UnsupportedXfa
        );
        assert_eq!(
            e.reset_form(id.clone()).await.unwrap_err().code,
            ErrorCode::UnsupportedXfa
        );
        assert_eq!(
            e.flatten_form(id.clone(), None).await.unwrap_err().code,
            ErrorCode::UnsupportedXfa
        );
        e.close(id).await.unwrap();
    });
}

#[test]
fn encrypted_incremental_keeps_password_and_prior_bytes() {
    block_on(async {
        let e = engine();
        for name in ["aes128.pdf", "password.pdf", "rc4.pdf", "owner.pdf"] {
            let (_dir, path) = copy(name);
            let original = fs::read(&path).unwrap();
            let password = (name != "owner.pdf").then(|| "recto".to_string());
            let doc = e.open(path.clone(), password.clone()).await.unwrap();
            let id = doc.doc_id;
            e.create_annotation(id.clone(), 0, annotation("Square"))
                .await
                .unwrap();
            save(e, &id, password.as_deref().unwrap_or_default()).await;
            e.close(id).await.unwrap();
            let saved = fs::read(&path).unwrap();
            assert!(saved.starts_with(&original));
            assert!(
                !saved[original.len()..]
                    .windows(b"Arno".len())
                    .any(|w| w == b"Arno")
            );
            if password.is_some() {
                assert_eq!(
                    e.open(path.clone(), None).await.unwrap_err().code,
                    ErrorCode::PasswordRequired
                );
            }
            let doc = e.open(path, password).await.unwrap();
            assert!(doc.is_encrypted);
            assert_eq!(annotations(&doc.doc_id, 0).await[0].author, "Arno");
            e.close(doc.doc_id).await.unwrap();
        }
    });
}

#[test]
fn failed_edits_and_save_keep_the_live_document_and_history() {
    block_on(async {
        let e = engine();
        let (dir, path) = copy("mixed.pdf");
        let id = open(&path).await;
        let mut bad = annotation("Stamp");
        bad.props.image_png = Some(vec![1, 2, 3]);
        assert_eq!(
            e.create_annotation(id.clone(), 0, bad)
                .await
                .unwrap_err()
                .code,
            ErrorCode::InvalidEdit
        );
        assert!(!e.get_edit_state(id.clone()).await.unwrap().can_undo);
        let base = fs::read(&path).unwrap();
        e.create_annotation(id.clone(), 2, annotation("Circle"))
            .await
            .unwrap();
        assert_eq!(
            e.save_document_as(
                id.clone(),
                dir.path()
                    .join("missing/bad.pdf")
                    .to_string_lossy()
                    .into_owned(),
                SaveOptions::default()
            )
            .await
            .unwrap_err()
            .code,
            ErrorCode::SaveFailed
        );
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let blocker = fs::File::options()
                .read(true)
                .share_mode(1)
                .open(&path)
                .unwrap();
            assert_eq!(
                e.save_document(id.clone()).await.unwrap_err().code,
                ErrorCode::SaveFailed
            );
            drop(blocker);
        }
        assert_eq!(fs::read(&path).unwrap(), base);
        assert!(e.get_edit_state(id.clone()).await.unwrap().dirty);
        assert_eq!(annotations(&id, 2).await.len(), 1);
        save(e, &id, "").await;
        save(e, &id, "").await;
        e.undo(id.clone()).await.unwrap();
        assert!(annotations(&id, 2).await.is_empty());
        let state = e
            .create_annotation(id.clone(), 3, annotation("Square"))
            .await
            .unwrap();
        assert!(!state.can_redo && state.dirty);
        save(e, &id, "").await;
        e.close(id).await.unwrap();
        let id = open(&path).await;
        assert!(annotations(&id, 2).await.is_empty());
        assert_eq!(annotations(&id, 3).await.len(), 1);
        e.close(id).await.unwrap();
    })
}

#[test]
fn notes_anchor_at_the_display_top_left_on_all_rotations() {
    block_on(async {
        let (_dir, path) = copy("mixed.pdf");
        let id = open(&path).await;
        for (page, width) in [612, 400, 360, 320].into_iter().enumerate() {
            let page = page as u32;
            let key = engine()
                .create_annotation(id.clone(), page, annotation("Text"))
                .await
                .unwrap()
                .annotation_id
                .unwrap();
            let shown = pixels(&id, page, false).await;
            let hidden = pixels(&id, page, true).await;
            let mut count = 0;
            for (i, (p, q)) in shown
                .as_chunks::<4>()
                .0
                .iter()
                .zip(hidden.as_chunks::<4>().0)
                .enumerate()
            {
                if p != q {
                    assert!((100..170).contains(&(i % width)) && (100..130).contains(&(i / width)));
                    count += 1;
                }
            }
            assert!(count > 1000);
            engine()
                .flatten_annotation(id.clone(), page, key)
                .await
                .unwrap();
            let flat = pixels(&id, page, false).await;
            assert!(flat != hidden);
            assert!(flat[4 * (110 * width + 110) + 2] > flat[4 * (110 * width + 110)]);
        }
        engine().close_document(id, true).await.unwrap();
    });
}

#[test]
fn selection_quads_round_trip_through_camel_case_ipc_on_rotated_text() {
    block_on(async {
        let (_dir, path) = copy("mixed.pdf");
        let e = engine();
        let id = open(&path).await;
        let selection = e
            .selection(
                id.clone(),
                1,
                Point { x: 360., y: 31. },
                Point { x: 360., y: 149. },
            )
            .await
            .unwrap();
        let draft = serde_json::from_value(serde_json::json!({
            "subtype":"Highlight","quads":selection.quads,"color":[255,250,0],
            "rect":{"x":340,"y":20,"width":45,"height":160},
            "opacity":0.5,"strokeWidth":1.5,"author":"Station 1"
        }))
        .unwrap();
        let edit = e.create_annotation(id.clone(), 1, draft).await.unwrap();
        let wire = serde_json::to_value(&edit).unwrap();
        assert_eq!(
            wire["changedPages"],
            serde_json::json!([{"pageIndex":1,"revision":1}])
        );
        assert_eq!(wire["undoLabel"], "Add highlight");
        assert_eq!(wire["canUndo"], true);
        let saved = serde_json::to_value(save(e, &id, "").await).unwrap();
        assert_eq!(saved["dirty"], false);
        assert_eq!(saved["fileName"], "mixed.pdf");
        e.close(id).await.unwrap();
        let id = open(&path).await;
        let a = annotations(&id, 1).await.pop().unwrap();
        assert_eq!(a.stroke_width, 1.5);
        for (p, q) in a.quads[0].into_iter().zip(selection.quads[0]) {
            assert!((p.x - q.x).abs() < 0.001 && (p.y - q.y).abs() < 0.001);
        }
        assert!(pixels(&id, 1, false).await != pixels(&id, 1, true).await);
        e.close(id).await.unwrap();
    });
}

#[test]
fn updating_an_imported_stamp_keeps_its_image() {
    block_on(async {
        let (_dir, path) = copy("mixed.pdf");
        let e = engine();
        let id = open(&path).await;
        let key = e
            .create_annotation(id.clone(), 2, annotation("Stamp"))
            .await
            .unwrap()
            .annotation_id
            .unwrap();
        save(e, &id, "").await;
        e.close(id).await.unwrap();
        let mut file = lopdf::Document::load(&path).unwrap();
        let obj = file
            .get_object_mut((key.split('.').next().unwrap().parse().unwrap(), 0))
            .unwrap()
            .as_dict_mut()
            .unwrap();
        obj.remove(b"ArnoImage");
        file.trailer.remove(b"Prev");
        file.save(&path).unwrap();
        let id = open(&path).await;
        let before = pixels(&id, 2, false).await;
        e.update_annotation(
            id.clone(),
            2,
            key,
            AnnotationPatch {
                rect: Some(rect()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let after = pixels(&id, 2, false).await;
        assert!(before != after);
        let p = (90 * 360 + 140) * 4;
        assert!(after[p] < after[p + 2]);
        e.close_document(id, true).await.unwrap();
    });
}

#[test]
fn clean_revisions_cross_reader_matrix_and_signed_save_as() {
    block_on(async {
        let e = engine();
        for name in [
            "classic.pdf",
            "objstm.pdf",
            "linearized.pdf",
            "hybrid.pdf",
            "prior_update.pdf",
            "signed.pdf",
        ] {
            let (dir, path) = copy(name);
            let original = fs::read(&path).unwrap();
            let id = open(&path).await;
            let time = fs::metadata(&path).unwrap().modified().unwrap();
            let result = e.save_document(id.clone()).await.unwrap();
            assert_eq!(result.file_size, original.len() as u64);
            assert_eq!(time, fs::metadata(&path).unwrap().modified().unwrap());
            e.create_annotation(id.clone(), 0, annotation("Square"))
                .await
                .unwrap();
            let target = dir.path().join("copy.pdf").to_string_lossy().into_owned();
            assert_eq!(
                e.save_document_as(
                    id.clone(),
                    target.clone(),
                    SaveOptions { incremental: false }
                )
                .await
                .unwrap_err()
                .code,
                ErrorCode::Unsupported
            );
            assert!(!Path::new(&target).exists());
            e.save_document_as(id.clone(), target.clone(), SaveOptions::default())
                .await
                .unwrap();
            check(&target, "", name == "signed.pdf");
            assert!(fs::read(&target).unwrap().starts_with(&original));
            assert_eq!(fs::read(&path).unwrap(), original);
            e.create_annotation(id.clone(), 0, annotation("Circle"))
                .await
                .unwrap();
            save(e, &id, "").await;
            e.close(id).await.unwrap();
        }
    })
}

#[test]
fn unsafe_sources_and_owner_restrictions_fail_before_mutation() {
    block_on(async {
        let e = engine();
        for name in ["prefixed.pdf", "broken_xref.pdf", "aes256_owner_only.pdf"] {
            let (_dir, path) = copy(name);
            let original = fs::read(&path).unwrap();
            let doc = e.open(path.clone(), None).await.unwrap();
            let expected = if name.starts_with("aes") {
                assert!(
                    !doc.permissions.annotate
                        && !doc.permissions.fill_forms
                        && !doc.permissions.modify
                );
                ErrorCode::Restricted
            } else {
                assert!(doc.needs_repair);
                ErrorCode::NeedsRepair
            };
            let id = doc.doc_id;
            assert!(annotations(&id, 0).await.is_empty());
            assert!(fields(&id, 0).await.is_empty());
            assert_eq!(
                e.create_annotation(id.clone(), 0, annotation("Square"))
                    .await
                    .unwrap_err()
                    .code,
                expected
            );
            assert_eq!(e.reset_form(id.clone()).await.unwrap_err().code, expected);
            assert!(!e.get_edit_state(id.clone()).await.unwrap().dirty);
            e.close(id).await.unwrap();
            assert_eq!(original, fs::read(&path).unwrap());
            if expected == ErrorCode::Restricted {
                let owner = e.open(path, Some("owner".into())).await.unwrap();
                assert!(owner.permissions.annotate);
                e.create_annotation(owner.doc_id.clone(), 0, annotation("Square"))
                    .await
                    .unwrap();
                e.close_document(owner.doc_id, true).await.unwrap();
            }
        }
    })
}

#[test]
fn untyped_same_size_pages_are_checked_individually() {
    block_on(async {
        let e = engine();
        let (_dir, path) = copy("classic.pdf");
        let mut pdf = lopdf::Document::load(&path).unwrap();
        let pages = pdf.get_pages();
        pdf.get_object_mut(pages[&2])
            .unwrap()
            .as_dict_mut()
            .unwrap()
            .remove(b"Type");
        pdf.save(&path).unwrap();
        let id = open(&path).await;
        e.create_annotation(id.clone(), 1, annotation("Square"))
            .await
            .unwrap();
        assert!(annotations(&id, 0).await.is_empty());
        assert_eq!(annotations(&id, 1).await.len(), 1);
        e.close_document(id, true).await.unwrap();
    })
}

#[cfg(windows)]
#[test]
fn replacement_preserves_streams_attributes_and_long_unicode_paths() {
    use std::{
        os::windows::fs::{MetadataExt, OpenOptionsExt},
        time::Duration,
    };
    block_on(async {
        let e = engine();
        let (dir, src) = copy("classic.pdf");
        let folder = dir.path().join("long-directory-name/".repeat(15));
        fs::create_dir_all(&folder).unwrap();
        let path = folder
            .join("Résumé 日本語.pdf")
            .to_string_lossy()
            .into_owned();
        fs::copy(src, &path).unwrap();
        let zone = format!("{path}:Zone.Identifier");
        fs::write(&zone, "[ZoneTransfer]\r\nZoneId=3").unwrap();
        let hidden = fs::File::options()
            .write(true)
            .create_new(true)
            .attributes(2)
            .open(folder.join("hidden.pdf"))
            .unwrap();
        drop(hidden);
        let before = fs::metadata(&path).unwrap().creation_time();
        let id = open(&path).await;
        e.create_annotation(id.clone(), 0, annotation("Square"))
            .await
            .unwrap();
        let blocker = fs::File::options()
            .read(true)
            .share_mode(1)
            .open(&path)
            .unwrap();
        let release = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(90));
            drop(blocker)
        });
        save(e, &id, "").await;
        release.join().unwrap();
        assert_eq!(fs::metadata(&path).unwrap().creation_time(), before);
        assert_eq!(
            fs::read_to_string(zone).unwrap(),
            "[ZoneTransfer]\r\nZoneId=3"
        );
        let target = folder.join("hidden.pdf").to_string_lossy().into_owned();
        e.save_document_as(id.clone(), target.clone(), SaveOptions::default())
            .await
            .unwrap();
        check(&target, "", false);
        assert_ne!(fs::metadata(&target).unwrap().file_attributes() & 2, 0);
        e.close(id).await.unwrap();
    })
}

#[test]
fn imported_styles_appearances_and_thread_removal() {
    block_on(async {
        let e = engine();
        let (_dir, path) = copy("foreign.pdf");
        let before = lopdf::Document::load(&path).unwrap();
        let id = open(&path).await;
        let list = annotations(&id, 0).await;
        assert_eq!(list[0].color, Some([255, 0, 0]));
        assert_eq!(list[0].font_size, 24.);
        assert_eq!(list[1].color, Some([0, 0, 255]));
        assert_eq!(list[1].stroke_width, 3.);
        for a in list
            .iter()
            .filter(|a| a.subtype == "Square" || a.subtype == "FreeText")
        {
            assert_eq!(
                e.update_annotation(
                    id.clone(),
                    0,
                    a.id.clone(),
                    AnnotationPatch {
                        color: Some([255; 3]),
                        ..Default::default()
                    }
                )
                .await
                .unwrap_err()
                .code,
                ErrorCode::UnsupportedAnnotation
            );
            e.update_annotation(
                id.clone(),
                0,
                a.id.clone(),
                AnnotationPatch {
                    rect: Some(Rect {
                        x: a.rect.x + 5.,
                        ..a.rect
                    }),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        }
        save(e, &id, "").await;
        let after = lopdf::Document::load(&path).unwrap();
        for (key, obj) in &before.objects {
            if let Ok(d) = obj.as_dict()
                && d.has(b"AP")
            {
                let new = after.get_dictionary(*key).unwrap();
                assert_ne!(d.get(b"Rect").unwrap(), new.get(b"Rect").unwrap());
                for k in ["AP", "IC", "BS", "C", "DA", "RC"] {
                    assert_eq!(d.get(k.as_bytes()).ok(), new.get(k.as_bytes()).ok());
                }
            }
        }
        e.close(id).await.unwrap();
        let (_dir, path) = copy("prior_update.pdf");
        let id = open(&path).await;
        let parent = annotations(&id, 0)
            .await
            .into_iter()
            .find(|a| a.subtype == "Text")
            .unwrap();
        let mut reply = annotation("Text");
        reply.props.in_reply_to = Some(parent.id.clone());
        e.create_annotation(id.clone(), 0, reply).await.unwrap();
        e.delete_annotation(id.clone(), 0, parent.id).await.unwrap();
        assert!(annotations(&id, 0).await.is_empty());
        e.undo(id.clone()).await.unwrap();
        assert!(annotations(&id, 0).await.len() >= 2);
        e.redo(id.clone()).await.unwrap();
        save(e, &id, "").await;
        e.close(id).await.unwrap();
        assert!(
            !fs::read(path)
                .unwrap()
                .windows(9)
                .any(|w| w == b"/RctStyle")
        );
    })
}

#[test]
fn moves_bound_history_and_appearance_growth() {
    block_on(async {
        let e = engine();
        let (_dir, path) = copy("classic.pdf");
        let id = open(&path).await;
        let mut ink = annotation("Ink");
        ink.props.ink_paths = Some(vec![
            (0..500)
                .map(|i| Point {
                    x: 100. + (i % 50) as f32,
                    y: 100. + (i / 50) as f32,
                })
                .collect(),
        ]);
        let key = e
            .create_annotation(id.clone(), 0, ink)
            .await
            .unwrap()
            .annotation_id
            .unwrap();
        for i in 0..105 {
            e.update_annotation(
                id.clone(),
                0,
                key.clone(),
                AnnotationPatch {
                    rect: Some(Rect {
                        x: 100. + (i % 2) as f32,
                        ..rect()
                    }),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        }
        let result = save(e, &id, "").await;
        assert!(result.file_size < 20000);
        let pdf = lopdf::Document::load(&path).unwrap();
        assert_eq!(
            pdf.objects
                .values()
                .filter(|o| o.as_stream().is_ok_and(|s| s
                    .dict
                    .get(b"Subtype")
                    .and_then(lopdf::Object::as_name)
                    .ok()
                    == Some(b"Form")
                    && s.dict.has(b"Filter")))
                .count(),
            1
        );
        let mut n = 0;
        while e.get_edit_state(id.clone()).await.unwrap().can_undo {
            e.undo(id.clone()).await.unwrap();
            n += 1;
        }
        assert_eq!(n, 100);
        e.close_document(id, true).await.unwrap();
    })
}

fn widget_dict(pdf: &lopdf::Document, index: usize) -> &lopdf::Dictionary {
    pdf.get_dictionary(pdf.get_pages()[&1])
        .unwrap()
        .get_deref(b"Annots", pdf)
        .unwrap()
        .as_array()
        .unwrap()[index]
        .as_reference()
        .ok()
        .and_then(|key| pdf.get_dictionary(key).ok())
        .unwrap()
}
fn widget_ap(pdf: &lopdf::Document, index: usize) -> &lopdf::Object {
    widget_dict(pdf, index)
        .get_deref(b"AP", pdf)
        .unwrap()
        .as_dict()
        .unwrap()
        .get_deref(b"N", pdf)
        .unwrap()
}
#[test]
fn widget_rotation_stale_appearances_overflow_and_unsupported_text() {
    block_on(async {
        let e = engine();
        for name in ["stale.pdf", "rotated_form.pdf"] {
            let (_dir, path) = copy(name);
            let id = open(&path).await;
            let key = fields(&id, 0).await[0].id.clone();
            let err = e
                .set_form_value(id.clone(), 0, key.clone(), "Łukasz 漢".into())
                .await
                .unwrap_err();
            assert_eq!(err.code, ErrorCode::UnsupportedCharacters);
            assert!(err.message.contains('Ł') && err.message.contains('漢'));
            e.set_form_value(id.clone(), 0, key.clone(), "Zed".into())
                .await
                .unwrap();
            save(e, &id, "").await;
            let pdf = lopdf::Document::load(&path).unwrap();
            let ops = String::from_utf8(
                widget_ap(&pdf, 1)
                    .as_stream()
                    .unwrap()
                    .get_plain_content()
                    .unwrap(),
            )
            .unwrap();
            assert!(ops.contains("<426F62>"), "{ops}");
            if name == "rotated_form.pdf" {
                assert!(ops.contains("0 1 1 0 0 0 cm"));
            }
            let before = pixels(&id, 0, false).await;
            e.flatten_form(id.clone(), None).await.unwrap();
            assert_visual(&before, &pixels(&id, 0, false).await, "flattened text");
            e.undo(id.clone()).await.unwrap();
            e.set_form_value(id.clone(), 0, key, "W".repeat(100))
                .await
                .unwrap();
            assert_eq!(
                e.flatten_form(id.clone(), None).await.unwrap_err().code,
                ErrorCode::InvalidEdit
            );
            assert_eq!(fields(&id, 0).await[0].value, "W".repeat(100));
            e.close_document(id, true).await.unwrap();
        }
    })
}
#[test]
fn signature_widget_survives_flatten_and_checkbox_keeps_original_on_state() {
    block_on(async {
        let e = engine();
        let (_dir, path) = copy("signed.pdf");
        let original = fs::read(&path).unwrap();
        let id = open(&path).await;
        e.flatten_form(id.clone(), None).await.unwrap();
        let remaining = fields(&id, 0).await;
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].kind, FieldKind::Signature);
        e.save_document(id.clone()).await.unwrap();
        check(&path, "", true);
        assert!(fs::read(&path).unwrap().starts_with(&original));
        e.close(id).await.unwrap();
        let (_dir, path) = copy("checkbox_on.pdf");
        let original = lopdf::Document::load(&path).unwrap();
        let id = open(&path).await;
        let key = fields(&id, 0).await[0].id.clone();
        for value in ["Off", "On"] {
            e.set_form_value(id.clone(), 0, key.clone(), value.into())
                .await
                .unwrap();
            save(e, &id, "").await;
            let pdf = lopdf::Document::load(&path).unwrap();
            let button = &fields(&id, 0).await[0];
            assert_eq!(button.checked, Some(value != "Off"));
            assert_eq!(button.value, value);
            let states = widget_ap(&pdf, 0).as_dict().unwrap();
            assert!(states.has(b"Off"));
            assert_eq!(
                states.get_deref(b"On", &pdf).unwrap(),
                widget_ap(&original, 0)
                    .as_dict()
                    .unwrap()
                    .get_deref(b"On", &original)
                    .unwrap()
            );
        }
        e.close(id).await.unwrap();
    })
}

#[test]
fn undo_restores_discarded_objects_after_save_and_rebase() {
    block_on(async {
        let e = engine();
        for name in ["objstm.pdf", "classic.pdf"] {
            let (_dir, path) = copy(name);
            let id = open(&path).await;
            let key = e
                .create_annotation(id.clone(), 0, annotation("Stamp"))
                .await
                .unwrap()
                .annotation_id
                .unwrap();
            let shown = pixels(&id, 0, false).await;
            e.delete_annotation(id.clone(), 0, key.clone())
                .await
                .unwrap();
            save(e, &id, "").await;
            assert!(annotations(&id, 0).await.is_empty());
            e.undo(id.clone()).await.unwrap();
            assert_eq!(annotations(&id, 0).await[0].id, key);
            assert_visual(
                &shown,
                &pixels(&id, 0, false).await,
                "restored orphaned image and mask",
            );
            save(e, &id, "").await;
            e.close(id).await.unwrap();
            let id = open(&path).await;
            assert_visual(
                &shown,
                &pixels(&id, 0, false).await,
                "reopened restored stamp",
            );
            e.close(id).await.unwrap();
        }
    })
}

#[test]
fn flattened_copy_preserves_live_edits_history_and_signature_fields() {
    block_on(async {
        let e = engine();
        for name in ["form.pdf", "signed.pdf", "annotation.pdf"] {
            let (dir, path) = copy(name);
            let original = fs::read(&path).unwrap();
            let id = open(&path).await;
            e.create_annotation(id.clone(), 0, annotation("Square"))
                .await
                .unwrap();
            let before = e.get_edit_state(id.clone()).await.unwrap();
            let target = dir.path().join("flat.pdf").to_string_lossy().into_owned();
            e.save_flattened_copy(id.clone(), target.clone())
                .await
                .unwrap();
            assert_eq!(
                e.save_flattened_copy(id.clone(), target.clone())
                    .await
                    .unwrap_err()
                    .code,
                ErrorCode::PathExists
            );
            check(&target, "", name == "signed.pdf");
            let out = open(&target).await;
            assert!(
                annotations(&out, 0)
                    .await
                    .iter()
                    .all(|a| a.subtype == "Widget")
            );
            let remaining = fields(&out, 0).await;
            assert_eq!(remaining.len(), usize::from(name == "signed.pdf"));
            assert!(remaining.iter().all(|f| f.kind == FieldKind::Signature));
            assert_eq!(
                e.get_edit_state(id.clone()).await.unwrap().undo_label,
                before.undo_label
            );
            assert!(
                annotations(&id, 0)
                    .await
                    .iter()
                    .any(|a| a.subtype == "Square")
            );
            assert!(!e.undo(id.clone()).await.unwrap().dirty);
            assert_eq!(fs::read(&path).unwrap(), original);
            e.close(id).await.unwrap();
            e.close(out).await.unwrap();
        }
    })
}
#[test]
fn certification_limits_changes_even_when_signed_bytes_are_preserved() {
    block_on(async {
        let e = engine();
        let (_dir, path) = copy("certified.pdf");
        let info = e.open(path.clone(), None).await.unwrap();
        assert!(
            !info.permissions.modify && !info.permissions.annotate && info.permissions.fill_forms
        );
        let id = info.doc_id;
        assert_eq!(
            e.save_flattened_copy(id.clone(), format!("{path}.flat.pdf"))
                .await
                .unwrap_err()
                .code,
            ErrorCode::Restricted
        );
        assert_eq!(
            e.create_annotation(id.clone(), 0, annotation("Square"))
                .await
                .unwrap_err()
                .code,
            ErrorCode::Restricted
        );
        assert_eq!(
            e.flatten_form(id.clone(), None).await.unwrap_err().code,
            ErrorCode::Restricted
        );
        let key = fields(&id, 0).await[0].id.clone();
        e.set_form_value(id.clone(), 0, key, "Revised".into())
            .await
            .unwrap();
        e.save_document(id.clone()).await.unwrap();
        check(&path, "", true);
        e.close(id).await.unwrap();
    })
}

#[test]
fn large_ink_hits_byte_budget_before_step_cap_and_reuses_appearance() {
    block_on(async {
        let e = engine();
        let (_dir, path) = copy("classic.pdf");
        let id = open(&path).await;
        let mut ink = annotation("Ink");
        ink.props.ink_paths = Some(vec![
            (0..20_000)
                .map(|i| Point {
                    x: 100. + (i % 400) as f32,
                    y: 100. + (i / 400) as f32,
                })
                .collect(),
        ]);
        let key = e
            .create_annotation(id.clone(), 0, ink)
            .await
            .unwrap()
            .annotation_id
            .unwrap();
        let stream_id = || {
            let pdf = lopdf::Document::load(&path).unwrap();
            widget_dict(&pdf, 0)
                .get(b"AP")
                .unwrap()
                .as_dict()
                .unwrap()
                .get(b"N")
                .unwrap()
                .as_reference()
                .unwrap()
        };
        save(e, &id, "").await;
        let ap = stream_id();
        for i in 0..16 {
            e.update_annotation(
                id.clone(),
                0,
                key.clone(),
                AnnotationPatch {
                    rect: Some(Rect {
                        x: 100. + (i % 2) as f32,
                        ..rect()
                    }),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        }
        save(e, &id, "").await;
        assert_eq!(stream_id(), ap);
        let mut n = 0;
        while e.get_edit_state(id.clone()).await.unwrap().can_undo {
            e.undo(id.clone()).await.unwrap();
            n += 1;
        }
        assert!((1..16).contains(&n), "undo count {n}");
        e.close_document(id, true).await.unwrap();
    })
}
