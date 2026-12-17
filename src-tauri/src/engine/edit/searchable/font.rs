// SPDX-License-Identifier: GPL-3.0-or-later
use super::*;

const PROGRAM: &[u8] = include_bytes!("../RectoOCR.ttf");
pub(super) const NAME: &str = "RectoOCR";
const TYPE0: &str = "RectoOCR-Identity-H";
const FIRST: usize = 32;

fn descendant(change: &mut Change) -> Result<ObjectId> {
    let file = compressed(
        change,
        dictionary! {"Length1"=>PROGRAM.len() as i64},
        PROGRAM.to_vec(),
    )?;
    let descriptor = change.add(dictionary! {
        "Type"=>"FontDescriptor", "FontName"=>NAME, "Flags"=>4,
        "FontBBox"=>vec![0.into(),(-200).into(),500.into(),800.into()],
        "ItalicAngle"=>0, "Ascent"=>800, "Descent"=>-200, "CapHeight"=>800,
        "StemV"=>80, "FontFile2"=>file
    });
    let map = compressed(change, Dictionary::new(), [0, 1].repeat(65536))?;
    Ok(change.add(dictionary! {
        "Type"=>"Font", "Subtype"=>"CIDFontType2", "BaseFont"=>NAME,
        "CIDSystemInfo"=>dictionary!{
            "Registry"=>Object::string_literal("Adobe"),
            "Ordering"=>Object::string_literal("Identity"), "Supplement"=>0
        },
        "FontDescriptor"=>descriptor, "DW"=>500, "CIDToGIDMap"=>map
    }))
}

// One two-byte CID per scalar, including supplementary characters. Emit
// UTF-16BE destinations in blocks no larger than the CMap limit.
fn cmap(chars: &str) -> Vec<u8> {
    let mut out = String::from(
        "/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n\
        /CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n\
        /CMapName /RectoOCR-UCS def\n/CMapType 2 def\n\
        1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n",
    );
    let entries: Vec<_> = chars.chars().enumerate().collect();
    for block in entries.chunks(100) {
        writeln!(out, "{} beginbfchar", block.len()).unwrap();
        for &(i, ch) in block {
            write!(out, "<{:04X}> <", FIRST + i).unwrap();
            for code in ch.encode_utf16(&mut [0; 2]) {
                write!(out, "{code:04X}").unwrap();
            }
            out.push_str(">\n");
        }
        out.push_str("endbfchar\n");
    }
    out.push_str("endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n");
    out.into_bytes()
}

pub(super) struct Font {
    pub id: ObjectId,
    pub codes: BTreeMap<char, u16>,
}

fn next(len: usize) -> Result<u16> {
    u16::try_from(FIRST + len).map_err(|_| unsupported("Too many distinct characters in OCR font"))
}

pub(super) fn shared(editor: &Editor, change: &mut Change, pages: &[Arc<OcrPage>]) -> Result<Font> {
    let existing = editor.pages.iter().find_map(|&key| {
        let page = editor.dict(key).ok()?;
        let items = stamps::contents(editor, page).ok()?;
        let (name, _) = items.iter().find_map(|item| marker(editor, item))?;
        let resources = flatten::resources(editor, page).ok()?;
        let fonts = editor.get(&resources, b"Font")?.as_dict().ok()?;
        let id = fonts.get(name).ok()?.as_reference().ok()?;
        let font = editor.dict(id).ok()?;
        (font.get(b"BaseFont").ok()?.as_name().ok()? == TYPE0.as_bytes()
            && font.get(b"Subtype").ok()?.as_name().ok()? == b"Type0"
            && font.has(b"RectoAlphabet"))
        .then_some((id, font))
    });
    let mut chars = match existing {
        Some((_, font)) => font
            .get(b"RectoAlphabet")
            .ok()
            .and_then(|v| v.as_str().ok())
            .filter(|b| b.len() <= 4 * 65536 && b.starts_with(b" "))
            .and_then(|b| std::str::from_utf8(b).ok())
            .ok_or_else(|| invalid("Invalid OCR font alphabet"))?
            .to_owned(),
        None => " ".to_owned(),
    };
    // Extend in place, never renumber CIDs on previously stamped pages.
    let before = chars.len();
    let mut codes = BTreeMap::new();

    for ch in chars.chars() {
        if codes.insert(ch, next(codes.len())?).is_some() {
            return Err(invalid("Invalid OCR font alphabet"));
        }
    }
    for ch in pages
        .iter()
        .flat_map(|p| &p.lines)
        .flat_map(|l| &l.words)
        .flat_map(|w| w.text.chars())
    {
        let len = codes.len();
        if let std::collections::btree_map::Entry::Vacant(slot) = codes.entry(ch) {
            slot.insert(next(len)?);
            chars.push(ch);
        }
    }
    let (id, mut dict) = if let Some((id, font)) = existing {
        if chars.len() == before {
            return Ok(Font { id, codes });
        }
        (id, font.clone())
    } else {
        let child = descendant(change)?;
        let dict = dictionary! {
            "Type"=>"Font", "Subtype"=>"Type0", "BaseFont"=>TYPE0,
            "Encoding"=>"Identity-H", "DescendantFonts"=>vec![child.into()]
        };
        (change.add(Object::Null), dict)
    };
    let unicode = compressed(change, Dictionary::new(), cmap(&chars))?;
    dict.set("ToUnicode", unicode);
    dict.set(
        "RectoAlphabet",
        Object::String(chars.into_bytes(), lopdf::StringFormat::Hexadecimal),
    );
    change.set(id, dict);
    Ok(Font { id, codes })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn alphabet_limit() {
        assert_eq!(next(65503).unwrap(), u16::MAX);
        assert_eq!(next(65504).unwrap_err().code, ErrorCode::Unsupported);
    }

    #[test]
    fn unicode_destinations() {
        let text = String::from_utf8(cmap(" é海🦀")).unwrap();
        assert!(text.contains("<0021> <00E9>\n<0022> <6D77>\n<0023> <D83EDD80>"));
    }
}
