# SPDX-License-Identifier: GPL-3.0-or-later
"""Independent checks for Recto saves. Run with python -I."""
import argparse
import sys

try:
    import pikepdf
    import pymupdf
    import pypdf
    from cryptography.hazmat.primitives import hashes  # pypdf AES support
except ModuleNotFoundError as error:
    print(f"{error}. Install scripts/requirements.txt", file=sys.stderr)
    sys.exit(77)


def check(path, password):
    with pikepdf.open(path, password=password, attempt_recovery=False) as pdf:
        pages = len(pdf.pages)
        problems = pdf.check_pdf_syntax()
        if problems:
            raise ValueError(f"qpdf: {problems[:3]}")
    with pymupdf.open(path) as doc:
        if doc.needs_pass and not doc.authenticate(password):
            raise ValueError("MuPDF: password rejected")
        for page in doc:
            for annot in page.annots() or ():
                _ = annot.rect
        if doc.is_repaired or doc.page_count != pages:
            raise ValueError("MuPDF repaired the document or disagreed on page count")
    with open(path, "rb") as stream:
        reader = pypdf.PdfReader(stream, strict=True)
        if reader.is_encrypted and not reader.decrypt(password):
            raise ValueError("pypdf: password rejected")
        if len(reader.pages) != pages:
            raise ValueError("pypdf disagreed on page count")
        for page in reader.pages:
            for ref in page.get("/Annots") or ():
                ref.get_object()
    print(f"qpdf, MuPDF and strict pypdf passed ({pages} pages)")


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
    args = parser.parse_args()
    check(args.path, args.password)
    if args.signed:
        verify_signature(args.path)
