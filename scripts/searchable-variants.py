# SPDX-License-Identifier: GPL-3.0-or-later
"""Generate variants of the shared scan for the real Windows OCR tests."""
import sys
from pathlib import Path
import pikepdf as pdf
from pikepdf import Dictionary, Name, Array

root = Path(sys.argv[2])
source = Path(__file__).resolve().parents[1] / "fixtures/searchable/shared.pdf"


def variants():
    with pdf.open(source) as doc:
        del doc.pages[1:]
        for revision in (4, 6):
            doc.save(root / f"aes{revision}.pdf", encryption=pdf.Encryption(
                owner="owner", user="recto", R=revision, aes=True))
        p = doc.pages[0]
        p.Resources.Font = Dictionary(F1=Dictionary(Type=Name.Font, Subtype=Name.Type1,
                                                   BaseFont=Name.Helvetica))
        image = p.Contents

        def overlay(text):
            return doc.make_stream(b"BT /F1 12 Tf 30 176 Td " + text + b" ET")

        p.Contents = Array([image, overlay(b"(   ) Tj")])
        doc.save(root / "spaces.pdf")
        p.Contents = Array([image, overlay(b"15 TL " + b"(Native searchable text over the entire page) Tj T* " * 10)])
        doc.save(root / "dense.pdf")
        p.Contents = image
        for _ in range(32):
            doc.pages.append(p)
        doc.save(root / "chunks.pdf")
        # First image is blank. The next page has an invalid Contents type.
        doc.pages[0].Resources = Dictionary(XObject=Dictionary(Im0=doc.make_stream(
            b"\xff", Type=Name.XObject, Subtype=Name.Image, Width=1, Height=1,
            ColorSpace=Name.DeviceGray, BitsPerComponent=8)))
        doc.pages[1].Contents = 42
        del doc.pages[3:]
        doc.save(root / "failures.pdf")


def rewrite():
    with pdf.open(root / "layer.pdf") as doc:
        with pdf.open(source) as original:
            body = original.pages[0].Contents.read_bytes()
            for page in doc.pages:
                assert len(page.Contents) == 2
                assert page.Contents[1].read_bytes() == body
        objects = [p.Resources.XObject.objgen for p in doc.pages]
        assert len(set(objects)) == 1 and objects[0] != (0, 0), objects
        doc.save(root / "normalized.pdf", normalize_content=True)
        stream = doc.pages[0].Contents[0]
        stream.write(stream.read_bytes() + b" q 0 0 5 5 re f Q")
        doc.save(root / "merged.pdf")
        doc.save(root / "restricted.pdf", encryption=pdf.Encryption(
            owner="owner", user="", R=6, allow=pdf.Permissions(modify_other=False)))
        (root / "repair.pdf").write_bytes(b"prefix" + (root / "layer.pdf").read_bytes())


if sys.argv[1] == "variants":
    variants()
else:
    rewrite()
