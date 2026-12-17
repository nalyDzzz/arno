# SPDX-License-Identifier: GPL-3.0-or-later
"""Regenerate Recto's original blank TrueType font with fonttools 4.69.1."""
from pathlib import Path

from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen

font = FontBuilder(1000, isTTF=True)
font.font.recalcTimestamp = False
font.font["head"].created = font.font["head"].modified = 3800000000
glyphs = [".notdef", "blank"]
font.setupGlyphOrder(glyphs)
font.setupCharacterMap({32: "blank"})
# A zero-area contour gives tight-bounds consumers the same extents as
# consumers of ascent, descent and advance. No printable glyphs.
pen = TTGlyphPen(None)
pen.moveTo((0, -200))
pen.lineTo((500, 800))
pen.closePath()
font.setupGlyf({".notdef": TTGlyphPen(None).glyph(), "blank": pen.glyph()})
font.setupHorizontalMetrics({g: (500, 0) for g in glyphs})
font.setupHorizontalHeader(ascent=800, descent=-200)
font.setupNameTable(dict(familyName="RectoOCR", styleName="Regular",
                         fullName="RectoOCR", psName="RectoOCR"))
font.setupOS2(sTypoAscender=800, sTypoDescender=-200, usWinAscent=800,
              usWinDescent=200, fsType=0)
font.setupPost()
font.setupMaxp()
font.save(Path(__file__).resolve().parents[1] / "src-tauri/src/engine/edit/RectoOCR.ttf")
