# SPDX-License-Identifier: GPL-3.0-or-later
"""Independent checks for Recto saves. Run with python -I."""
import argparse
from contextlib import closing
import sys
import re

try:
    import pikepdf
    import pymupdf
    import pypdf
    import pypdfium2 as pdfium
    from PIL import Image, ImageChops, ImageStat
    from cryptography.hazmat.primitives import hashes  # pypdf AES support
except ModuleNotFoundError as error:
    print(f"{error}. Install scripts/requirements.txt", file=sys.stderr)
    sys.exit(77)


# Compare page identities even when the boxes are identical. PDFium has no
# public page object number. Use the fixtures' visible markers and raster.
MARKERS = re.compile(r"\b(?:Station \d+|[MDST]\d+|VIS|DANGLE|ORPHAN|UNBAL|EXTRAQ|ODD|R180|SH)\b")


def markers(text):
    return set(MARKERS.findall(text or ""))


def inherited(node, name, fallback):
    while name not in node and "/Parent" in node:
        node = node.Parent
    return node.get(name, fallback)


def dimensions(media, crop, rotation):
    a, b, c, d = map(float, media)
    x, y, u, v = map(float, crop)
    width, height = min(c, u) - max(a, x), min(d, v) - max(b, y)
    return (height, width) if rotation % 180 else (width, height)


def compare(index, q, mu, py, page):
    if not (q.objgen[0] == mu.xref == py.indirect_reference.idnum):
        raise ValueError(f"Page {index}: different leaf objects")
    rotation = int(inherited(q.obj, "/Rotate", 0)) % 360
    if not rotation == py.rotation % 360 == mu.rotation == page.get_rotation():
        raise ValueError(f"Page {index}: different rotations")
    media = inherited(q.obj, "/MediaBox", None)
    sizes = (dimensions(media, inherited(q.obj, "/CropBox", media), rotation),
             dimensions(py.mediabox, py.cropbox, rotation),
             (mu.rect.width, mu.rect.height), page.get_size())
    if any(abs(a - b) > 0.05 for size in sizes[1:] for a, b in zip(size, sizes[0])):
        raise ValueError(f"Page {index}: different sizes {sizes}")
    # pypdf extracts even text beyond the CropBox. Compare the raw markers
    # separately from the clipped viewport (the odd-origin fixture has both).
    raw = set()
    for operands, op in pikepdf.parse_content_stream(q):
        if str(op) in ("Tj", "'", '"'):
            raw.update(markers(bytes(operands[-1]).decode("latin-1")))
        elif str(op) == "TJ":
            raw.update(markers("".join(bytes(s).decode("latin-1") for s in operands[0]
                                       if isinstance(s, pikepdf.String))))
    with closing(page.get_textpage()) as text:
        tags = (raw, markers(py.extract_text()), markers(text.get_text_range()))
        visible = (markers(mu.get_text()), markers(text.get_text_bounded()))
    if not tags[0] == tags[1] == tags[2] or visible[0] != visible[1]:
        raise ValueError(f"Page {index}: different order markers {tags}, visible {visible}")
    scale = min(0.5, 640 / max(sizes[0]))
    pix = mu.get_pixmap(matrix=pymupdf.Matrix(scale, scale), annots=True, alpha=False)
    a = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
    with closing(page.render(scale=scale, draw_annots=True, may_draw_forms=True)) as bitmap:
        b = bitmap.to_pil().convert("RGB")
    if a.size != b.size:
        raise ValueError(f"Page {index}: different render sizes {a.size}, {b.size}")
    # Allow antialiasing, font substitution and widget appearance differences.
    diff = sum(ImageStat.Stat(ImageChops.difference(a, b)).mean) / 3
    if diff > 12:
        raise ValueError(f"Page {index}: mean absolute RGB difference {diff:.2f}/255")
    return diff


def compare_revision(source, candidate):
    """Compare logical pages, ignoring the object renumbering of a full rewrite."""
    if len(source.pages) != len(candidate.pages):
        raise ValueError("Rewrite changed page count")
    for i, (a, b) in enumerate(zip(source.pages, candidate.pages, strict=True)):
        for key in ("/MediaBox", "/CropBox", "/Rotate"):
            default = 0 if key == "/Rotate" else None
            if inherited(a.obj, key, default) != inherited(b.obj, key, default):
                raise ValueError(f"Rewrite changed page {i} {key}")
        # qpdf may re-encode a stream, but its decoded operators and the
        # sequence of the pages containing them must stay identical.
        def contents(page):
            streams = page.obj.get("/Contents", [])
            if isinstance(streams, pikepdf.Stream):
                streams = [streams]
            return [s.read_bytes() for s in streams]

        if contents(a) != contents(b):
            raise ValueError(f"Rewrite changed page {i} contents or order")


def check(path, password, reference=None, reference_password=""):
    with (pikepdf.open(path, password=password, attempt_recovery=False) as pdf,
          pymupdf.open(path) as doc, open(path, "rb") as stream,
          open(path, "rb") as source, pdfium.PdfDocument(source, password=password) as native):
        if reference:
            with pikepdf.open(reference, password=reference_password) as original:
                compare_revision(original, pdf)
        pages = len(pdf.pages)
        problems = pdf.check_pdf_syntax()
        if problems:
            raise ValueError(f"qpdf: {problems[:3]}")
        if doc.needs_pass and not doc.authenticate(password):
            raise ValueError("MuPDF: password rejected")
        reader = pypdf.PdfReader(stream, strict=True)
        if reader.is_encrypted and not reader.decrypt(password):
            raise ValueError("pypdf: password rejected")
        if not doc.page_count == len(reader.pages) == len(native) == pages:
            raise ValueError("Readers disagree on page count")
        native.init_forms()
        worst = 0
        for i, (q, mu, py) in enumerate(zip(pdf.pages, doc, reader.pages, strict=True)):
            for annot in mu.annots() or ():
                _ = annot.rect
            for ref in py.get("/Annots") or ():
                ref.get_object()
            with closing(native[i]) as page:
                worst = max(worst, compare(i, q, mu, py, page))
        if doc.is_repaired:
            raise ValueError("MuPDF repaired the document")
    print(f"qpdf, MuPDF, strict pypdf and PDFium passed ({pages} pages), max mean RGB diff {worst:.2f}/255")


def verify_signature(path):
    try:
        from pyhanko.pdf_utils.reader import PdfFileReader
        from pyhanko.sign.validation import validate_pdf_signature
        from pyhanko_certvalidator import ValidationContext
    except ModuleNotFoundError as error:
        print(f"Skipping signature check: {error}", file=sys.stderr)
        return
    with open(path, "rb") as stream:
        signatures = PdfFileReader(stream).embedded_signatures
        if len(signatures) != 1:
            raise ValueError("Expected one embedded test signature")
        sig = signatures[0]
        # Only test mathematical integrity, never infer trust from this self-signed fixture.
        context = ValidationContext(trust_roots=[sig.signer_cert], allow_fetching=False)
        result = validate_pdf_signature(sig, context, skip_diff=True)
        if not (result.intact and result.valid):
            raise ValueError("Damaged signature")
        print("pyHanko signature intact and valid")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("path")
    parser.add_argument("--password", default="")
    parser.add_argument("--signed", action="store_true", help="verify the signed test fixture")
    parser.add_argument("--reference", help="check rewrite against this original revision")
    parser.add_argument("--reference-password", default="")
    args = parser.parse_args()
    check(args.path, args.password, args.reference, args.reference_password)
    if args.signed:
        verify_signature(args.path)
