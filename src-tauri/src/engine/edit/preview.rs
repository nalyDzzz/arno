// SPDX-License-Identifier: GPL-3.0-or-later
//! PDFium requests arbitrary ranges, sometimes crossing the incremental boundary.
//! Keep the locked prefix on disk instead of copying it for every mouse-up.
use super::*;
use pdfium_render::prelude::{PdfDocument, Pdfium};
use std::io::{self, Seek, SeekFrom, Write};

struct Suffix {
    skip: usize,
    bytes: Vec<u8>,
}

impl Write for Suffix {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let skip = self.skip.min(buf.len());
        self.skip -= skip;
        self.bytes.extend_from_slice(&buf[skip..]);
        Ok(buf.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

struct Revision {
    source: File,
    prefix: u64,
    suffix: std::sync::Arc<[u8]>,
    pos: u64,
}

impl Seek for Revision {
    fn seek(&mut self, from: SeekFrom) -> io::Result<u64> {
        self.pos = match from {
            SeekFrom::Start(n) => Some(n),
            SeekFrom::End(n) => (self.prefix + self.suffix.len() as u64).checked_add_signed(n),
            SeekFrom::Current(n) => self.pos.checked_add_signed(n),
        }
        .ok_or(io::ErrorKind::InvalidInput)?;
        Ok(self.pos)
    }
}

impl Read for Revision {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let count = self.prefix.saturating_sub(self.pos).min(buf.len() as u64) as usize;
        if count > 0 {
            self.source.seek(SeekFrom::Start(self.pos))?;
            self.source.read_exact(&mut buf[..count])?;
            self.pos += count as u64;
        }
        let mut total = count;
        if count < buf.len() {
            let offset = (self.pos - self.prefix) as usize;
            if let Some(slice) = self.suffix.get(offset..) {
                let n = slice.len().min(buf.len() - count);
                buf[count..count + n].copy_from_slice(&slice[..n]);
                self.pos += n as u64;
                total += n;
            }
        }
        Ok(total)
    }
}

impl Editor {
    pub(super) fn shared_reader(&self, doc: &Document) -> Result<PdfDocument<'static>> {
        let source = File::open(&doc.path)
            .map_err(|e| AppError::new(ErrorCode::SaveFailed, e.to_string()))?;
        let reader = Revision {
            source,
            prefix: self.file.get_prev_documents_bytes().len() as u64,
            suffix: self.suffix.clone(),
            pos: 0,
        };
        doc.pdfium
            .load_pdf_from_reader(reader, doc.password.as_deref())
            .map_err(|e| AppError::new(ErrorCode::SaveFailed, e.to_string()))
    }

    pub(super) fn preview(
        &mut self,
        pdfium: &'static Pdfium,
        password: Option<&str>,
    ) -> Result<(PdfDocument<'static>, std::sync::Arc<[u8]>)> {
        let prefix = self.file.get_prev_documents_bytes().len();
        let mut suffix = Suffix {
            skip: prefix,
            bytes: Vec::new(),
        };
        self.write_incremental(&mut suffix)?;
        if suffix.skip != 0 || prefix + suffix.bytes.len() > u32::MAX as usize {
            return Err(unsupported("Invalid or oversized incremental revision"));
        }
        let bytes: std::sync::Arc<[u8]> = suffix.bytes.into();
        let bad = |e| invalid(format!("Cannot preview the proposed edit: {e}"));
        let Some(lock) = self.lock.as_ref() else {
            let mut full = self.file.get_prev_documents_bytes().to_vec();
            full.extend_from_slice(&bytes);
            return Ok((
                pdfium.load_pdf_from_byte_vec(full, password).map_err(bad)?,
                bytes,
            ));
        };
        let reader = Revision {
            source: lock.try_clone()?,
            prefix: prefix as u64,
            suffix: bytes.clone(),
            pos: 0,
        };
        pdfium
            .load_pdf_from_reader(reader, password)
            .map(|pdf| (pdf, bytes))
            .map_err(bad)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reads_across_the_boundary_and_seeks_relative_to_the_revision() {
        let mut source = tempfile::tempfile().unwrap();
        source.write_all(b"base").unwrap();
        let mut sink = Suffix {
            skip: 4,
            bytes: vec![],
        };
        sink.write_all(b"ba").unwrap();
        sink.write_all(b"se-update").unwrap();
        let mut reader = Revision {
            source,
            prefix: 4,
            suffix: sink.bytes.into(),
            pos: 0,
        };
        reader.seek(SeekFrom::Start(1)).unwrap();
        let mut bytes = [0; 5];
        assert_eq!(reader.read(&mut bytes).unwrap(), 5);
        assert_eq!(&bytes, b"ase-u");
        reader.seek(SeekFrom::End(-4)).unwrap();
        assert_eq!(reader.read(&mut bytes).unwrap(), 4);
        assert_eq!(&bytes[..4], b"date");
        assert_eq!(reader.read(&mut bytes).unwrap(), 0);
        assert!(reader.seek(SeekFrom::Current(-12)).is_err());
    }
}
