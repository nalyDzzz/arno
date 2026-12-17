# SPDX-License-Identifier: GPL-3.0-or-later
"""Image-only test input and independent extraction checks for tests/searchable.rs."""
import json
import sys

try:
    import pymupdf as mu
    import pypdf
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


def verify(path, expected):
    errors = []
    fonts = set()
    with mu.open(path) as doc, open(path, "rb") as stream:
        reader = pypdf.PdfReader(stream, strict=True)
        assert len(reader.pages) == len(doc) == len(expected)
        for page, py, ocr in zip(doc, reader.pages, expected, strict=True):
            texts = (page.get_text(), py.extract_text())
            if ocr and abs(ocr["textAngle"] or 0) > 5:
                # pypdf infers line breaks from the unrotated vertical delta.
                texts = (texts[0], " ".join(texts[1].split()))
            if not ocr:
                assert not any(t.strip() for t in texts), texts
                continue
            fonts.update(f[0] for f in page.get_fonts() if f[3] == "RectoOCR")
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
else:
    verify(sys.argv[2], json.load(sys.stdin.buffer))
