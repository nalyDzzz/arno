# SPDX-License-Identifier: GPL-3.0-or-later
"""Image-only test input and independent extraction checks for tests/searchable.rs."""
import json
import sys
import io
import subprocess
import shutil
from pathlib import Path

try:
    import pymupdf as mu
    import pypdf
    import pikepdf
    import pypdfium2 as pdfium
    from contextlib import closing
    from fontTools.ttLib import TTFont
    from pdfminer.layout import LTChar
except ModuleNotFoundError:
    sys.exit(77)


def generate(path):
    with mu.open() as source, mu.open() as doc:
        original = source.new_page(width=400, height=200)
        original.insert_text((40, 70), "Bright ocean waves", fontsize=22)
        original.insert_text((40, 128), "Café résumé naïve", fontsize=24)
        pix = original.get_pixmap(matrix=mu.Matrix(4, 4), colorspace=mu.csGRAY)
        for angle in (0, 90, 180, 270):
            w, h = (400, 200) if angle % 180 == 0 else (200, 400)
            page = doc.new_page(width=w, height=h)
            page.insert_image(page.rect, pixmap=pix, rotate=angle)
            page.set_rotation(angle)
        skew = doc.new_page(width=400, height=200)
        with mu.open() as image:
            page = image.new_page(width=400, height=200)
            page.insert_image(page.rect, pixmap=pix)
            skew.show_pdf_page(skew.rect, image, 0, rotate=8)
        doc.save(path, deflate=True)


def validate_font():
    data = (Path(__file__).resolve().parents[1] / "src-tauri/src/engine/edit/RectoOCR.ttf").read_bytes()
    font = TTFont(io.BytesIO(data), checkChecksums=2)
    font.ensureDecompiled()
    assert font["OS/2"].fsSelection & 64
    assert font["post"].isFixedPitch == 0
    assert font["hmtx"].metrics["blank"] == (500, 0)
    assert list(font["glyf"]["blank"].endPtsOfContours) == [3]
    font.save(io.BytesIO())


def extract(path):
    exe = shutil.which("pdftotext") or r"C:/Program Files/Git/mingw64/bin/pdftotext.exe"
    result = subprocess.run([exe, "-raw", "-enc", "UTF-8", path, "-"], check=True,
                            capture_output=True)
    # Git for Windows' pdftotext emits each UTF-16 surrogate separately
    # (CESU-8). Require a valid pair and compare the recombined scalar.
    decoded = result.stdout.decode("utf8", "surrogatepass")
    poppler = decoded.encode("utf-16", "surrogatepass").decode("utf-16").split("\f")
    # Layout engines insert whitespace and can split skewed words. Preserve
    # PDF content order in pdfminer while checking every decoded scalar.
    from pdfminer.converter import PDFPageAggregator
    from pdfminer.pdfinterp import PDFPageInterpreter, PDFResourceManager
    from pdfminer.pdfpage import PDFPage
    manager = PDFResourceManager()
    device = PDFPageAggregator(manager, laparams=None)
    interpreter = PDFPageInterpreter(manager, device)
    with open(path, "rb") as stream:
        for i, page in enumerate(PDFPage.get_pages(stream)):
            interpreter.process_page(page)
            yield "".join(c.get_text() for c in device.get_result() if isinstance(c, LTChar)), poppler[i]


def verify(path, expected):
    validate_font()
    extra = list(extract(path))
    errors = []
    fonts = set()
    with mu.open(path) as doc, open(path, "rb") as stream, closing(pdfium.PdfDocument(path)) as pdf:

        reader = pypdf.PdfReader(stream, strict=True)
        assert len(reader.pages) == len(doc) == len(expected)
        for page, py, ocr in zip(doc, reader.pages, expected, strict=True):
            with closing(pdf[page.number]) as native, closing(native.get_textpage()) as layer:
                texts = (page.get_text(), py.extract_text(), layer.get_text_bounded(), *extra[page.number])
            texts = tuple(" ".join(t.split()) for t in texts)
            if not ocr:
                assert not any(t.strip() for t in texts), texts
                continue
            fonts.update(f[0] for f in page.get_fonts() if f[3] == "RectoOCR-Identity-H")
            words = page.get_text("words")
            assert len(words) == sum(len(line["words"]) for line in ocr["lines"])
            for line in ocr["lines"]:
                if len(doc) > 1:
                    for text in texts:
                        assert line["text"] in text, (page.number, line["text"], texts)
                for word in line["words"]:
                    r = word["rect"]
                    target = (r["x"], r["y"], r["x"] + r["width"], r["y"] + r["height"])
                    matches = [mu.Rect(w[:4]) * page.rotation_matrix for w in words
                               if w[4] == word["text"]]
                    assert matches, (page.number, word, texts)
                    error = min(max(abs(a-b) for a, b in zip(rect, target)) for rect in matches)
                    assert error < 0.1, (page.number, word, matches, error)
                    errors.append(error)
            if len(doc) == 1:
                for text in texts:
                    assert text.lower().count("survey") >= 10
            else:
                for text in texts:
                    assert text.count("Bright ocean waves") == 1, texts
        if errors:
            assert len(fonts) == 1, fonts
            print(f"{len(errors)} word boxes, max edge error {max(errors):.5f} pt, "
                  f"mean {sum(errors) / len(errors):.5f} pt")


if sys.argv[1] == "generate":
    generate(sys.argv[2])
elif sys.argv[1] == "unicode":
    path = sys.argv[2]
    with mu.open(path) as doc, pikepdf.open(path) as pdf, closing(pdfium.PdfDocument(path)) as native:
        assert not pdf.check_pdf_syntax()
        with closing(native[0]) as page, closing(page.get_textpage()) as layer:
            pdfium_text = layer.get_text_bounded()
        texts = (pdfium_text, doc[0].get_text(), pypdf.PdfReader(path, strict=True).pages[0].extract_text(),
                 *next(extract(path)))
        assert all("A🦀B" in text for text in texts), repr(texts)
else:
    verify(sys.argv[2], json.load(sys.stdin.buffer))
