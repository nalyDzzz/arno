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
for path in sorted(ROOT.glob("*.pdf")):
    assert path.stat().st_size < 200_000, path
    if path.name != "corrupt.pdf":
        with pikepdf.open(path, password="recto" if path.name in ("password.pdf", "rc4.pdf", "aes128.pdf") else "") as pdf:
            print(path.name, len(pdf.pages), path.stat().st_size)
