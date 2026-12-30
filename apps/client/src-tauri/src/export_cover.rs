use super::Client;
use crate::remote::lock_readable;
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use ps_db::ExportCoverSource;
use ps_reader_host::MAX_EXPORT_COVER_BYTES as MAX_BYTES;
use serde_json::{Value as V, json};
use sha2::{Digest, Sha256};
use std::{fs::File, io::Read};

fn raster(bytes: &[u8], declared: Option<&str>) -> Result<V> {
    let image = ps_reader_host::validate_export_cover(bytes, declared)?;
    Ok(json!({"mime":image.mime,"base64":STANDARD.encode(bytes),
        "width":image.width,"height":image.height}))
}

fn override_cover(url: &str) -> Result<V> {
    let (mime, encoded) = url
        .strip_prefix("data:")
        .and_then(|s| s.split_once(";base64,"))
        .context("cover")?;
    ensure!(encoded.len() <= MAX_BYTES.div_ceil(3) * 4);
    raster(&STANDARD.decode(encoded)?, Some(mime))
}

impl Client {
    pub(crate) fn export_cover(&self, book: &str, purpose: &V) -> Result<V> {
        ensure!(matches!(purpose.as_str(), Some("excerpt" | "bookplate")));
        let p = self.part(book)?;
        let (file, digest) = match p.export_cover_source(book)? {
            ExportCoverSource::DataUrl(url) => return override_cover(&url),
            ExportCoverSource::File { path, digest } => (path, digest),
        };
        let mut bytes = Vec::new();
        File::open(file)?
            .take(MAX_BYTES as u64 + 1)
            .read_to_end(&mut bytes)?;
        ensure!(bytes.len() <= MAX_BYTES);
        if let Some(expected) = digest {
            ensure!(format!("{:x}", Sha256::digest(&bytes)) == expected);
        }
        let result = raster(&bytes, None)?;
        if p.scope != "device" {
            let reference = Self::readable_book_ref(p, book)?.context("book unavailable")?;
            self.ensure_readable(p, book)?;
            let _gate = lock_readable(&self.reconciler, book, &reference)?;
        }
        Ok(result)
    }
}
