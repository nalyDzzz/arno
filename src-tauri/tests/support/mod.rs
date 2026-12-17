// SPDX-License-Identifier: GPL-3.0-or-later
use std::{
    fmt::Write,
    path::PathBuf,
    sync::atomic::{AtomicUsize, Ordering},
};

pub struct TestPdf(PathBuf);

impl Drop for TestPdf {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

impl TestPdf {
    pub fn path(&self) -> String {
        self.0.to_string_lossy().into_owned()
    }

    pub fn new(objects: &[String]) -> Self {
        let mut pdf = String::from("%PDF-1.5\n");
        let mut offsets = Vec::new();
        for object in objects {
            offsets.push(pdf.len());
            writeln!(pdf, "{} 0 obj\n{object}\nendobj", offsets.len()).unwrap();
        }
        let start = pdf.len();
        let size = offsets.len() + 1;
        writeln!(pdf, "xref\n0 {size}\n0000000000 65535 f ").unwrap();
        for offset in offsets {
            writeln!(pdf, "{offset:010} 00000 n ").unwrap();
        }
        writeln!(
            pdf,
            "trailer\n<< /Size {size} /Root 1 0 R >>\nstartxref\n{start}\n%%EOF"
        )
        .unwrap();
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let path = std::env::temp_dir().join(format!(
            "recto-{}-{}.pdf",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::io::Write::write_all(
            &mut std::fs::File::create_new(&path).unwrap(),
            pdf.as_bytes(),
        )
        .unwrap();
        Self(path)
    }

    // One shared content stream, independent page dictionaries. XYZ
    // destinations exercise the lazy geometry path on every target.
    pub fn pages(count: usize, stream: &str, outline: bool) -> Self {
        let first = 6 + count;
        let catalog = if outline {
            format!("/Outlines {} 0 R", first - 1)
        } else {
            String::new()
        };
        let kids = (5..5 + count)
            .map(|i| format!("{i} 0 R "))
            .collect::<String>();
        let mut objects = vec![
            format!("<< /Type /Catalog /Pages 2 0 R {catalog} >>"),
            format!(
                "<< /Type /Pages /Kids [{kids}] /Count {count} /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> >>"
            ),
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".into(),
            format!(
                "<< /Length {} >>\nstream\n{stream}\nendstream",
                stream.len()
            ),
        ];
        objects
            .extend((0..count).map(|_| "<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>".into()));
        if outline {
            objects.push(format!(
                "<< /Type /Outlines /First {first} 0 R /Last {} 0 R /Count {count} >>",
                first + count - 1
            ));
            for i in 0..count {
                let next = if i + 1 < count {
                    format!("/Next {} 0 R", first + i + 1)
                } else {
                    String::new()
                };
                objects.push(format!(
                    "<< /Title (Page {i}) /Parent {} 0 R {next} /Dest [{} 0 R /XYZ 40 700 1] >>",
                    first - 1,
                    i + 5
                ));
            }
        }
        Self::new(&objects)
    }
}
