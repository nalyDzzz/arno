// SPDX-License-Identifier: GPL-3.0-or-later
use super::*;
use std::fmt::Write;

pub(super) fn rgb(color: [u8; 3]) -> String {
    let [r, g, b] = color.map(|v| v as f32 / 255.);
    format!("{r:.5} {g:.5} {b:.5}")
}

fn image(change: &mut Change, bytes: Vec<u8>) -> Result<ObjectId> {
    let bad = || invalid("Invalid or oversized signature PNG");
    if bytes.len() > 8 * 1024 * 1024 {
        return Err(bad());
    }
    let mut decoder = png::Decoder::new(std::io::Cursor::new(bytes));
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    let mut reader = decoder.read_info().map_err(|_| bad())?;
    let (width, height) = reader.info().size();
    if u64::from(width) * u64::from(height) > 4_194_304 {
        return Err(bad());
    }
    let mut data = vec![0; reader.output_buffer_size().ok_or_else(bad)?];
    let frame = reader.next_frame(&mut data).map_err(|_| bad())?;
    if (width, height) != (frame.width, frame.height) {
        return Err(bad());
    }
    let mut colors = Vec::new();
    let mut alpha = Vec::new();
    for pixel in data[..frame.buffer_size()].chunks_exact(frame.color_type.samples()) {
        let (rgb, a) = match *pixel {
            [r, g, b, a] => ([r, g, b], a),
            [r, g, b] => ([r, g, b], 255),
            [v, a] => ([v; 3], a),
            [v] => ([v; 3], 255),
            _ => return Err(bad()),
        };
        colors.extend(rgb);
        alpha.push(a);
    }
    let mut dict = dictionary! {"Type"=>"XObject","Subtype"=>"Image","Width"=>width,"Height"=>height,"BitsPerComponent"=>8,"ColorSpace"=>"DeviceGray"};
    if alpha.iter().any(|&a| a != 255) {
        let mut mask = Stream::new(dict.clone(), alpha);
        mask.compress()
            .map_err(|e| invalid(format!("Image compression failed: {e}")))?;
        dict.set("SMask", change.add(mask));
    }
    dict.set("ColorSpace", "DeviceRGB");
    let mut stream = Stream::new(dict, colors);
    stream
        .compress()
        .map_err(|e| invalid(format!("Image compression failed: {e}")))?;
    Ok(change.add(stream))
}

// Paint in local display points. /BBox is in unrotated PDF axes, so no
// viewer-specific page rotation needs to be encoded in the appearance.
pub(super) fn form(w: f32, h: f32, rotation: u16, resources: Dictionary, ops: String) -> Stream {
    let (width, height, matrix) = match rotation {
        90 => (h, w, "0 1 1 0 0 0".into()),
        180 => (w, h, format!("-1 0 0 1 {w} 0")),
        270 => (h, w, format!("0 -1 -1 0 {h} {w}")),
        _ => (w, h, format!("1 0 0 -1 0 {h}")),
    };
    Stream::new(
        dictionary! {"Type"=>"XObject","Subtype"=>"Form","FormType"=>1,
        "BBox"=>vec![0.into(),0.into(),width.into(),height.into()],"Resources"=>resources},
        format!("q {matrix} cm\n{ops}\nQ\n").into_bytes(),
    )
}

pub(super) fn font(resources: &mut Dictionary) {
    resources.set("Font",dictionary!{"Helv"=>dictionary!{"Type"=>"Font","Subtype"=>"Type1","BaseFont"=>"Helvetica","Encoding"=>"WinAnsiEncoding"}});
}

pub(super) fn encode(value: &str) -> Result<Vec<u8>> {
    let mut missing = BTreeSet::new();
    let mut bytes = Vec::new();
    for c in value.chars() {
        let code = match c {
            ' '..='~' | '\u{a0}'..='ÿ' => Some(c as u8),
            '\t' => Some(32),
            '\n' => Some(10),
            _ => "€\0‚ƒ„…†‡ˆ‰Š‹Œ\0Ž\0\0‘’“”•–—˜™š›œ\0žŸ"
                .chars()
                .position(|x| x == c && x != '\0')
                .map(|i| 128 + i as u8),
        };
        if let Some(code) = code {
            bytes.push(code);
        } else {
            missing.insert(c);
        }
    }
    if !missing.is_empty() {
        let chars = missing
            .iter()
            .take(24)
            .map(|c| format!("{c:?} (U+{:04X})", *c as u32))
            .collect::<Vec<_>>()
            .join(", ");
        return Err(AppError::new(
            ErrorCode::UnsupportedCharacters,
            format!("Helvetica WinAnsi cannot display {chars}"),
        ));
    }
    Ok(bytes)
}

pub(super) fn text(resources: &mut Dictionary, value: &str, size: f32, y: f32) -> Result<String> {
    font(resources);
    text_ops(value, size, y)
}

pub(super) fn text_ops(value: &str, size: f32, y: f32) -> Result<String> {
    let mut out = format!("BT /Helv {size} Tf 1 0 0 -1 2 {y} Tm {} TL ", size * 1.2);
    for line in value.lines() {
        out.push('<');
        for code in encode(line)? {
            write!(out, "{code:02X}").unwrap();
        }
        out.push_str("> Tj T* ");
    }
    out.push_str("ET");
    Ok(out)
}

fn stroke(ops: &mut String, path: &[Point], close: &str) {
    for (i, p) in path.iter().enumerate() {
        write!(ops, "{} {} {} ", p.x, p.y, if i == 0 { "m" } else { "l" }).unwrap();
    }
    writeln!(ops, "{close}").unwrap();
}
fn arrow(ops: &mut String, tip: Point, tail: Point, style: &str, width: f32) {
    if style == "None" {
        return;
    }
    let angle = (tail.y - tip.y).atan2(tail.x - tip.x);
    let side = |offset: f32| {
        let (sin, cos) = (angle + offset).sin_cos();
        let size = (width * 4.).max(6.);
        Point {
            x: tip.x + cos * size,
            y: tip.y + sin * size,
        }
    };
    stroke(
        ops,
        &[side(-0.48), tip, side(0.48)],
        if style == "ClosedArrow" { "b" } else { "S" },
    );
}

fn markup(ops: &mut String, subtype: &str, [a, b, c, d]: Quad, width: f32) -> Result<()> {
    let mid = |p: Point, q: Point| Point {
        x: (p.x + q.x) / 2.,
        y: (p.y + q.y) / 2.,
    };
    match subtype {
        "Highlight" => stroke(ops, &[a, b, d, c], "f"),
        "StrikeOut" => stroke(ops, &[mid(a, c), mid(b, d)], "S"),
        "Underline" => stroke(ops, &[c, d], "S"),
        _ => {
            let n = (((d.x - c.x).hypot(d.y - c.y) / 2.).ceil() as usize).clamp(2, 4096);
            if ops.len() > 4_000_000 {
                return Err(invalid("Squiggly appearance is too large"));
            }
            let path = (0..=n)
                .map(|i| {
                    let t = i as f32 / n as f32;
                    let wave = if i % 2 == 0 {
                        0.
                    } else {
                        (width * 2.).max(2.) / (a.x - c.x).hypot(a.y - c.y).max(1.)
                    };
                    Point {
                        x: c.x + (d.x - c.x) * t + (a.x - c.x) * wave,
                        y: c.y + (d.y - c.y) * t + (a.y - c.y) * wave,
                    }
                })
                .collect::<Vec<_>>();
            stroke(ops, &path, "S");
        }
    }
    Ok(())
}

pub(super) fn store(
    editor: &Editor,
    change: &mut Change,
    d: &Dictionary,
    mut stream: Stream,
) -> Result<ObjectId> {
    stream
        .compress()
        .map_err(|e| invalid(format!("Appearance compression failed: {e}")))?;
    // Reuse private streams only. Imported objects can have other owners.
    if let Some(key) = flatten::selected(editor, d)
        && key.0 > editor.original_max
        && d.get(b"RectoSource").and_then(Object::as_reference).ok() != Some(key)
        && editor.object(key).is_some_and(|o| o.as_stream().is_ok())
    {
        change.set(key, stream);
        Ok(key)
    } else {
        Ok(change.add(stream))
    }
}

pub(super) fn make(
    editor: &Editor,
    change: &mut Change,
    a: &Annotation,
    display: Display,
    dict: &mut Dictionary,
    png: Option<Vec<u8>>,
) -> Result<ObjectId> {
    let r = a.rect;
    let (w, h) = (r.width, r.height);
    let local = |p: Point| Point {
        x: p.x - r.x,
        y: p.y - r.y,
    };
    let color = rgb(a.color.unwrap_or_default());
    let blend = if a.subtype == "Highlight" {
        "Multiply"
    } else {
        "Normal"
    };
    let mut resources = dictionary! {"ExtGState"=>dictionary!{"GS"=>dictionary!{
    "Type"=>"ExtGState","CA"=>a.opacity,"ca"=>a.opacity,"BM"=>blend}}};
    let width = a.stroke_width;
    let mut ops = format!("/GS gs {color} RG {color} rg {width} w 1 J 1 j\n");
    match a.subtype.as_str() {
        "Square" => {
            let i = width.min(w).min(h) * 0.5;
            writeln!(ops, "{i} {i} {} {} re S", w - 2. * i, h - 2. * i).unwrap();
        }
        "Circle" => {
            let (x, y) = (w / 2., h / 2.);
            let i = (width / 2.).min(x).min(y);
            let (u, v) = (w - i, h - i);
            let (dx, dy) = ((x - i) * 0.5522848, (y - i) * 0.5522848);
            writeln!(ops,"{x} {i} m {} {i} {u} {} {u} {y} c {u} {} {} {v} {x} {v} c {} {v} {i} {} {i} {y} c {i} {} {} {i} {x} {i} c S",x+dx,y-dy,y+dy,x+dx,x-dx,y+dy,y-dy,x-dx).unwrap();
        }
        "Line" => {
            let [p, q] = a.line.unwrap().map(local);
            stroke(&mut ops, &[p, q], "S");
            arrow(&mut ops, p, q, &a.line_endings[0], width);
            arrow(&mut ops, q, p, &a.line_endings[1], width);
        }
        "Ink" => {
            for path in &a.ink_paths {
                stroke(
                    &mut ops,
                    &path.iter().copied().map(local).collect::<Vec<_>>(),
                    "S",
                );
            }
        }
        "Text" => {
            writeln!(ops,"{w} 0 0 {h} 0 0 cm .03 .03 .94 .94 re f 0.04 w 1 1 1 RG .18 .3 m .82 .3 l .18 .5 m .82 .5 l .18 .7 m .58 .7 l S").unwrap();
        }
        "FreeText" => {
            font(&mut resources);
            ops += &format!("0 0 {w} {h} re W n ");
            ops += &layout::Layout {
                width: w,
                height: h,
                font_size: a.font_size,
                alignment: 0,
                multiline: true,
                cells: None,
            }
            .draw(&a.contents.replace("\r\n", "\n").replace('\r', "\n"), false)?;
        }
        "Stamp" => {
            // Imported stamps can contain arbitrary vector or image resources.
            // Wrap their original normal appearance without decoding its contents.
            if png.is_none() && !dict.has(b"RectoImage") && dict.has(b"AP") {
                let key = dict
                    .get(b"RectoSource")
                    .and_then(Object::as_reference)
                    .ok()
                    .or_else(|| flatten::selected(editor, dict))
                    .ok_or_else(|| invalid("Missing stamp appearance"))?;
                let stream = editor
                    .object(key)
                    .and_then(|o| o.as_stream().ok())
                    .ok_or_else(|| invalid("Invalid stamp appearance"))?;
                let [sx, sy, x, y] = flatten::placement(editor, dict, stream)?;
                let [l, b, r, t]: [f32; 4] = numbers(dict.get(b"Rect").ok())
                    .try_into()
                    .map_err(|_| invalid("Missing stamp bounds"))?;
                dict.set("RectoSource", key);
                resources.set("XObject", dictionary! {"Original"=>key});
                let bbox = vec![0.into(), 0.into(), (r - l).into(), (t - b).into()];
                let draw = format!(
                    "q /GS gs {sx} 0 0 {sy} {} {} cm /Original Do Q",
                    x - l,
                    y - b
                );
                return Ok(change.add(Stream::new(dictionary!{"Type"=>"XObject","Subtype"=>"Form","BBox"=>bbox,"Resources"=>resources},draw.into_bytes())));
            }
            let key = if let Some(bytes) = png {
                dict.remove(b"RectoSource");
                let key = image(change, bytes)?;
                dict.set("RectoImage", key);
                key
            } else {
                dict.get(b"RectoImage")
                    .and_then(Object::as_reference)
                    .ok()
                    .filter(|id| {
                        editor.object(*id).is_some()
                            || editor
                                .file
                                .get_prev_documents()
                                .reference_table
                                .get(id.0)
                                .is_some()
                    })
                    .ok_or_else(|| invalid("A signature stamp needs a PNG image"))?
            };
            resources.set("XObject", dictionary! {"Sig"=>key});
            writeln!(ops, "{w} 0 0 -{h} 0 {h} cm /Sig Do").unwrap();
        }
        _ => {
            for q in &a.quads {
                markup(&mut ops, &a.subtype, q.map(local), width)?;
            }
        }
    }
    let rotation = if dict.get(b"F").and_then(Object::as_i64).unwrap_or(0) & 16 != 0 {
        0
    } else {
        display.rotation
    };
    store(editor, change, dict, form(w, h, rotation, resources, ops))
}
