# SPDX-License-Identifier: GPL-3.0-or-later
"""Regenerate the small test PDFs with Python 3.12 and requirements.txt."""
from pathlib import Path

import pikepdf
from PIL import Image, ImageDraw
from reportlab.lib.pagesizes import letter
from reportlab.pdfgen.canvas import Canvas

ROOT = Path(__file__).resolve().parent


def document(name):
    pdf = Canvas(str(ROOT / name), pagesize=letter, invariant=True, pageCompression=1)
    pdf.setTitle("Recto field notes")
    pdf.setAuthor("Recto")
    return pdf


pdf = document("text.pdf")
for page in range(3):
    pdf.setFont("Helvetica-Bold", 20)
    pdf.drawString(48, 730, f"Field notes / Station {page + 1}")
    pdf.setFillColorRGB(0.8, 0.1, 0.2)
    pdf.rect(48, 710, 516, 5, fill=1, stroke=0)
    pdf.setFillColorRGB(0, 0, 0)
    pdf.setFont("Times-Roman", 11)
    for row in range(48):
        pdf.drawString(48, 687 - row * 13,
                       f"{row + 1:02d}. The morning survey recorded {row * 7 + page} birds by the water. "
                       f"Wind from the west at {row % 12 + 1} knots. Visibility clear.")
    pdf.showPage()
pdf.save()

pdf = document("mixed.pdf")
for width, height, angle in [(612, 792, 0), (400, 600, 90), (360, 240, 180), (320, 480, 270)]:
    pdf.setPageSize((width, height))
    pdf.setPageRotation(angle)
    # ReportLab swaps the media box axes for quarter turns.
    user_height = width if angle in (90, 270) else height
    pdf.drawString(30, user_height - 40, f"{width} x {height}, rotated {angle} degrees")
    if angle == 0:
        line = pdf.beginText(30, 650)
        line.setFont("Helvetica", 12)
        line.textOut("Small ")
        line.setFont("Helvetica", 18)
        line.textOut("large")
        pdf.drawText(line)
        pdf.saveState()
        pdf.translate(200, 500)
        pdf.rotate(90)
        pdf.drawString(0, 0, "Sideways")
        pdf.restoreState()
    if angle == 90:
        pdf.bookmarkPage("rotated", fit="XYZ", left=30, top=360, zoom=2)
        pdf.linkRect("", "rotated", (30, 356, 150, 372))
    pdf.setFillColorRGB(1, 0, 0)
    pdf.rect(20, 20, 60, 50, fill=1, stroke=0)
    pdf.showPage()
pdf.save()

pdf = document("outline.pdf")
for page, (title, level) in enumerate([("North", 0), ("River", 1), ("South", 0)]):
    if page == 1:
        pdf.bookmarkPage(str(page), fit="XYZ", left=40, top=700, zoom=1.5)
    else:
        pdf.bookmarkPage(str(page))
    pdf.addOutlineEntry(title, str(page), level)
    pdf.drawString(40, 700, title)
    pdf.showPage()
pdf.save()

with pikepdf.open(ROOT / "outline.pdf", allow_overwriting_input=True) as outline:
    outline.Root.PageLabels = pikepdf.Dictionary(Nums=[
        0, pikepdf.Dictionary(S=pikepdf.Name.r),
        1, pikepdf.Dictionary(S=pikepdf.Name.D, P="Station "),
    ])
    outline.save(ROOT / "outline.pdf")

pdf = document("links.pdf")
pdf.drawString(40, 700, "Go to page two")
pdf.linkRect("", "second", (40, 698, 160, 714))
pdf.drawString(40, 660, "External link")
pdf.linkURL("https://example.org/", (40, 658, 160, 674))
pdf.showPage()
pdf.bookmarkPage("second")
pdf.drawString(40, 700, "Page two")
pdf.save()

pdf = document("form.pdf")
pdf.drawString(40, 735, "Name")
pdf.acroForm.textfield(name="name", x=40, y=700, value="River")
pdf.acroForm.checkbox(name="checked", x=40, y=640, checked=True)
pdf.showPage()
pdf.save()

pdf = document("annotation.pdf")
pdf.drawString(40, 700, "See note")
pdf.textAnnotation("Check the water level.", Rect=(100, 700, 124, 724))
pdf.save()

pdf = document("scan.pdf")
Image.new("CMYK", (40, 24), (0, 255, 255, 0)).save(ROOT / "cmyk.jpg")

scan = Image.new("L", (612, 792), 245)
draw = ImageDraw.Draw(scan)
for row in range(30):
    draw.text((40, 40 + 20 * row), f"Survey log entry {row + 1} - image only", fill=40)
pdf.drawInlineImage(scan.rotate(1, fillcolor=250), 0, 0)
pdf.save()

# Encryption uses random salts, so keep the encrypted fixture unless regenerating it.
with pikepdf.open(ROOT / "text.pdf") as source:
    for name, encryption in [
        ("rc4.pdf", pikepdf.Encryption(owner="owner", user="recto", R=2, aes=False, metadata=False)),
        ("aes128.pdf", pikepdf.Encryption(owner="owner", user="recto", R=4)),
        ("owner.pdf", pikepdf.Encryption(owner="owner", user="", R=4)),
    ]:
        source.save(ROOT / name, encryption=encryption)
    source.save(ROOT / "password.pdf", encryption=pikepdf.Encryption(owner="owner", user="recto", R=6))

(ROOT / "corrupt.pdf").write_bytes((ROOT / "text.pdf").read_bytes()[:48])

# Review cases. The signing key is generated in memory and never saved.
from pikepdf import Name, Dictionary, Array, String
import pymupdf

def P(name):
    return ROOT / name


def base_doc(n=3, rotate=None):
    pdf = pikepdf.new()
    font = pdf.make_indirect(Dictionary(Type=Name.Font, Subtype=Name.Type1, BaseFont=Name.Helvetica))
    for i in range(n):
        pdf.add_blank_page(page_size=(612, 792))
        page = pdf.pages[i]
        page.obj.Resources = Dictionary(Font=Dictionary(F1=font))
        page.obj.Contents = pdf.make_stream(f"BT /F1 24 Tf 72 700 Td (Page {i+1}) Tj ET".encode())
        if rotate:
            page.obj.Rotate = rotate
    pdf.docinfo[Name.Title] = "Review corpus"
    return pdf


def classic(name, **kw):
    pdf = base_doc(**kw)
    pdf.save(P(name), object_stream_mode=pikepdf.ObjectStreamMode.disable, qdf=False)


classic("classic.pdf")
base_doc().save(P("objstm.pdf"), object_stream_mode=pikepdf.ObjectStreamMode.generate)
base_doc().save(P("linearized.pdf"), linearize=True)
base_doc().save(P("aes256_owner_only.pdf"), encryption=pikepdf.Encryption(user="", owner="owner", R=6,
                allow=pikepdf.Permissions(modify_annotation=False, modify_other=False, modify_form=False)))

data = P("classic.pdf").read_bytes()
P("prefixed.pdf").write_bytes(b"HTTP/1.1 200 OK\r\n\r\n" + data)
i = data.index(b"\n") + 1
P("broken_xref.pdf").write_bytes(data[:i] + b"%" + b"x" * 40 + b"\n" + data[i:])
with pymupdf.open(P("classic.pdf")) as doc:
    doc.save(P("prior_update.pdf"))
with pymupdf.open(P("prior_update.pdf")) as doc:
    doc[0].add_text_annot((300, 300), "earlier update")
    doc.saveIncr()

# Hybrid-reference file: classic table for objects 0..N plus an XRefStm that
# holds one extra object (the Info dictionary) in an object stream.
def hybrid():
    objs = {}
    objs[1] = b"<< /Type /Catalog /Pages 2 0 R >>"
    objs[2] = b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>"
    content = b"BT /F1 24 Tf 72 700 Td (Hybrid) Tj ET"
    objs[3] = b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>"
    objs[4] = b"<< /Length %d >>\nstream\n" % len(content) + content + b"\nendstream"
    objs[5] = b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"
    # object 6 lives in object stream 7, only visible via XRefStm
    inner = b"<< /Title (Hybrid info) >>"
    header = b"6 0 "
    objstm = header + inner
    objs[7] = b"<< /Type /ObjStm /N 1 /First %d /Length %d >>\nstream\n" % (len(header), len(objstm)) + objstm + b"\nendstream"
    out_b = bytearray(b"%PDF-1.5\n%\xe2\xe3\xcf\xd3\n")
    offsets = {}
    for n in sorted(objs):
        offsets[n] = len(out_b)
        out_b += b"%d 0 obj\n" % n + objs[n] + b"\nendobj\n"
    # xref stream (object 8) with entries for 6 (in objstm 7) and 8 itself
    xs_off = len(out_b)
    rows = b"\x02" + (7).to_bytes(2, "big") + (0).to_bytes(2, "big")
    rows += b"\x01" + xs_off.to_bytes(2, "big") + (0).to_bytes(2, "big")
    xs = b"<< /Type /XRef /Size 9 /W [1 2 2] /Index [6 1 8 1] /Length %d >>\nstream\n" % len(rows) + rows + b"\nendstream"
    out_b += b"8 0 obj\n" + xs + b"\nendobj\n"
    xref_off = len(out_b)
    out_b += b"xref\n0 6\n0000000000 65535 f \n"
    for n in range(1, 6):
        out_b += b"%010d 00000 n \n" % offsets[n]
    out_b += b"7 1\n%010d 00000 n \n" % offsets[7]
    out_b += b"trailer\n<< /Size 9 /Root 1 0 R /Info 6 0 R /XRefStm %d >>\nstartxref\n%d\n%%%%EOF\n" % (xs_off, xref_off)
    P("hybrid.pdf").write_bytes(out_b)
hybrid()

# Forms -------------------------------------------------------------------
def form_doc(name, rotate=None, need=True):
    pdf = base_doc(1, rotate=rotate)
    helv = pdf.make_indirect(Dictionary(Type=Name.Font, Subtype=Name.Type1, BaseFont=Name.Helvetica, Encoding=Name.WinAnsiEncoding))
    page = pdf.pages[0]
    fields = Array()
    annots = Array()
    for i, val in enumerate(["Alice", "Bob", "Carol"]):
        rect = [72, 600 - i * 60, 372, 630 - i * 60] if not rotate else [72 + i * 60, 72, 102 + i * 60, 372]
        f = Dictionary(Type=Name.Annot, Subtype=Name.Widget, FT=Name.Tx, T=String(f"f{i}"), V=String(val),
                       Rect=rect, F=4, DA=String("/Helv 12 Tf 0 g"), P=page.obj)
        if rotate:
            f.MK = Dictionary(R=rotate)
        f = pdf.make_indirect(f)
        fields.append(f)
        annots.append(f)
    page.obj.Annots = annots
    pdf.Root.AcroForm = pdf.make_indirect(Dictionary(Fields=fields, NeedAppearances=need, DA=String("/Helv 0 Tf 0 g"),
                                                     DR=Dictionary(Font=Dictionary(Helv=helv))))
    pdf.save(P(name))

form_doc("needappearances.pdf")
form_doc("rotated_form.pdf", rotate=90)

# Checkbox whose on-state is "On" and that has no Off appearance.
def checkbox():
    pdf = base_doc(1)
    page = pdf.pages[0]
    on = pdf.make_stream(b"0 0 1 rg 2 2 16 16 re f", Type=Name.XObject, Subtype=Name.Form, BBox=[0, 0, 20, 20])
    cb = pdf.make_indirect(Dictionary(Type=Name.Annot, Subtype=Name.Widget, FT=Name.Btn, T=String("agree"), V=Name.On,
                                      AS=Name.On, Rect=[72, 500, 92, 520], F=4, AP=Dictionary(N=Dictionary(On=on)), P=page.obj))
    page.obj.Annots = Array([cb])
    pdf.Root.AcroForm = pdf.make_indirect(Dictionary(Fields=Array([cb])))
    pdf.save(P("checkbox_on.pdf"))
checkbox()


src, dst = P("classic.pdf"), P("foreign.pdf")
doc = pymupdf.open(src)
p = doc[0]
ft = p.add_freetext_annot(pymupdf.Rect(72, 100, 400, 160), "Big red text", fontsize=24, text_color=(1, 0, 0), fill_color=(1, 1, 0.6), border_width=1)
ft.update()
sq = p.add_rect_annot(pymupdf.Rect(72, 200, 300, 300))
sq.set_colors(stroke=(0, 0, 1), fill=(0.6, 1, 0.6))
sq.set_border(width=3, dashes=[6, 3])
sq.update()
doc.save(dst)
doc.close()

src, dst = P("needappearances.pdf"), P("stale.pdf")
pdf = pikepdf.open(src)
helv = pdf.Root.AcroForm.DR.Font.Helv
for f in pdf.pages[0].obj.Annots:
    r = [float(v) for v in f.Rect]
    w, h = r[2]-r[0], r[3]-r[1]
    # stale appearance: shows OLD regardless of /V
    ap = pdf.make_stream(b"/Tx BMC BT /Helv 12 Tf 0 g 2 9 Td (OLD-VALUE-XXXX) Tj ET EMC", Type=Name.XObject, Subtype=Name.Form,
                         BBox=[0, 0, w, h], Resources=Dictionary(Font=Dictionary(Helv=helv)))
    f.AP = Dictionary(N=ap)
pdf.save(dst)

pdf.close()

import datetime
from cryptography import x509
from cryptography.x509.oid import NameOID
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from pyhanko.sign import signers
from pyhanko.sign.fields import MDPPerm, SigFieldSpec, append_signature_field
from pyhanko.pdf_utils.incremental_writer import IncrementalPdfFileWriter
from pyhanko_certvalidator.registry import SimpleCertificateStore
from asn1crypto import keys as asn1keys, x509 as asn1x509

src, dst = P("needappearances.pdf"), P("signed.pdf")
key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "Recto Review Test")])
now = datetime.datetime.now(datetime.timezone.utc)
cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
        .serial_number(1).not_valid_before(now - datetime.timedelta(days=1)).not_valid_after(now + datetime.timedelta(days=30))
        .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True).sign(key, hashes.SHA256()))
signing_key = asn1keys.PrivateKeyInfo.load(key.private_bytes(serialization.Encoding.DER, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
signing_cert = asn1x509.Certificate.load(cert.public_bytes(serialization.Encoding.DER))
signer = signers.SimpleSigner(signing_cert=signing_cert, signing_key=signing_key, cert_registry=SimpleCertificateStore.from_certs([signing_cert]))
for dst, meta in [
    (P("signed.pdf"), signers.PdfSignatureMetadata(field_name="Sig1")),
    (P("certified.pdf"), signers.PdfSignatureMetadata(
        field_name="Sig1", certify=True, docmdp_permissions=MDPPerm.FILL_FORMS)),
]:
    with open(src, "rb") as inf:
        w = IncrementalPdfFileWriter(inf)
        append_signature_field(w, SigFieldSpec(sig_field_name="Sig1", on_page=0, box=(300, 50, 500, 100)))
        with open(dst, "wb") as outf:
            signers.sign_pdf(w, meta, signer=signer, output=outf)

# Additional page-tree, navigation, optional content and malformed fixtures.
from runpy import run_path
run_path(str(ROOT / "organize.py"))

with open(P("text.pdf"), "rb") as inf:
    writer = IncrementalPdfFileWriter(inf)
    append_signature_field(writer, SigFieldSpec(sig_field_name="Sig1", on_page=0, box=(300, 50, 500, 100)))
    with open(P("emptysig.pdf"), "wb") as outf:
        writer.write(outf)
with open(P("emptysig.pdf"), "rb") as inf, open(P("signed3.pdf"), "wb") as outf:
    signers.sign_pdf(IncrementalPdfFileWriter(inf), signers.PdfSignatureMetadata(field_name="Sig1"),
                     signer=signer, output=outf)

for path in sorted(ROOT.glob("*.pdf")):
    assert path.stat().st_size < 200_000, path
    if path.name not in ("corrupt.pdf", "prefixed.pdf", "broken_xref.pdf"):
        with pikepdf.open(path, password="recto" if path.name in ("password.pdf", "rc4.pdf", "aes128.pdf") else "") as pdf:
            print(path.name, len(pdf.pages), path.stat().st_size)
