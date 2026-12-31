use super::*;
use rusqlite::OptionalExtension;
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{Read, Write},
};
use tempfile::TempPath;
pub struct OriginalFileResolver<'a> {
    pub db: &'a Connection,
    pub root: &'a Path,
}
impl OriginalFileResolver<'_> {
    pub fn prepare(&self, book_id: &str) -> Result<TempPath> {
        self.prepare_with(book_id, |uri| {
            #[cfg(target_os = "android")]
            if uri.starts_with("content://") {
                let app = crate::library_ops::READER_APP
                    .get()
                    .context("original_missing")?;
                return crate::native::descriptor(app, uri, "r");
            }
            let path = Path::new(uri);
            ensure!(
                path.is_absolute() && path.is_file() && !path.is_symlink(),
                "original_missing"
            );
            File::open(path).context("original_missing")
        })
    }
    pub fn prepare_with(
        &self,
        book_id: &str,
        open_link: impl FnOnce(&str) -> Result<File>,
    ) -> Result<TempPath> {
        let (uri, fingerprint, identity, mode, book_format): (
            String,
            String,
            String,
            String,
            String,
        ) = self
            .db
            .query_row(
                "SELECT coalesce(f.uri,a.relative_path),coalesce(f.fingerprint,a.digest),b.stable_identity,b.storage_mode,b.format
                 FROM local_books b LEFT JOIN file_bindings f ON f.book_id=b.id
                 LEFT JOIN assets a ON a.book_id=b.id AND a.kind='source_book' AND a.state='ready'
                 WHERE b.id=? AND b.source_kind IN ('local','personal_cloud') AND b.local_file_released=0 AND b.status!='taken_down'
                  AND NOT EXISTS(SELECT 1 FROM denied_local_books WHERE id=b.id)
                 AND coalesce(f.status,'ready')='ready' AND coalesce(f.uri,a.relative_path) IS NOT NULL",
                [book_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .optional()?
            .context("original_missing")?;
        let (mut input, ext) = if mode == "link" {
            let file = open_link(&uri).context("original_missing")?;
            let from_uri = Path::new(&uri)
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            let ext = if matches!(
                from_uri.as_str(),
                "epub" | "txt" | "md" | "cbz" | "zip" | "mobi" | "azw3" | "markdown"
            ) {
                from_uri
            } else {
                match book_format.as_str() {
                    "EPUB" | "FIXED_EPUB" => "epub".into(),
                    "TXT" => "txt".into(),
                    "MD" => "md".into(),
                    "CBZ" => "cbz".into(),
                    "ZIP" => "zip".into(),
                    "MOBI" => "mobi".into(),
                    "AZW3" => "azw3".into(),
                    _ => String::new(),
                }
            };
            (file, ext)
        } else {
            let path = confined(self.root, &uri)?;
            let ext = path
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            (File::open(path).context("original_missing")?, ext)
        };
        ensure!(
            matches!(
                ext.as_str(),
                "epub" | "txt" | "md" | "cbz" | "zip" | "mobi" | "azw3" | "markdown"
            ),
            "unsupported_original"
        );
        let mut out = temporary(self.root, &format!(".{ext}"))?;
        let mut hash = Sha256::new();
        let mut buf = vec![0; 256 * 1024];
        let mut size = 0u64;
        let expected = fingerprint
            .rsplit(':')
            .next()
            .and_then(|n| n.parse::<u64>().ok())
            .context("original_changed")?;
        ensure!(
            input.metadata()?.is_file() && input.metadata()?.len() == expected,
            "original_changed"
        );
        loop {
            let n = input.read(&mut buf)?;
            if n == 0 {
                break;
            }
            size += n as u64;
            ensure!(size <= expected, "original_changed");
            hash.update(&buf[..n]);
            out.write_all(&buf[..n])?;
        }
        let digest = format!("sha256:{:x}:{size}", hash.finalize());
        ensure!(
            digest == fingerprint && digest == identity,
            "original_changed"
        );
        out.as_file().sync_all()?;
        Ok(out.into_temp_path())
    }
}
#[test]
fn copies_and_links_detect_mutation() -> Result<()> {
    let root = tempfile::tempdir()?;
    let db = Connection::open_in_memory()?;
    db.execute_batch(
        "CREATE TABLE local_books(id,stable_identity,storage_mode,source_kind,local_file_released,format);
        CREATE TABLE file_bindings(book_id,uri,fingerprint,status);
        CREATE TABLE assets(book_id,relative_path,kind,state,digest);",
    )?;
    db.execute_batch("ALTER TABLE local_books ADD COLUMN status TEXT DEFAULT 'active'; CREATE TABLE denied_local_books(id)")?;
    let resolver = OriginalFileResolver {
        db: &db,
        root: root.path(),
    };
    let file = root.path().join("book.txt");
    let fingerprint = format!("sha256:{:x}:4", Sha256::digest(b"book"));
    for mode in ["copy", "link"] {
        let uri = if mode == "copy" {
            "book.txt"
        } else {
            file.to_str().unwrap()
        };
        db.execute(
            "INSERT INTO local_books VALUES(?,?,?,'local',0,'TXT','active')",
            [mode, &fingerprint, mode],
        )?;
        db.execute(
            "INSERT INTO file_bindings VALUES(?,?,?,'ready')",
            [mode, uri, &fingerprint],
        )?;
        std::fs::write(&file, "book")?;
        assert_eq!(std::fs::read(resolver.prepare(mode)?)?, b"book");
        std::fs::write(&file, "edit")?;
        assert!(resolver.prepare(mode).is_err());
    }
    Ok(())
}
