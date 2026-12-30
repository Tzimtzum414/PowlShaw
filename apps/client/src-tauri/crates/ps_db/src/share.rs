use super::*;

/// No caller-supplied URL or path can cross the cover IPC.
#[derive(Debug)]
pub enum ExportCoverSource {
    DataUrl(String),
    File {
        path: PathBuf,
        digest: Option<String>,
    },
}

impl Partition {
    pub fn export_cover_source(&self, book: &str) -> Result<ExportCoverSource> {
        let personal = self.scope == "device";
        // Reuse shelf eligibility, including pending removal, enrollment and partition checks.
        ensure!(!self.books_filtered(Some(&[book.to_owned()]))?.is_empty());
        if personal
            && let Some(url) = self
                .db
                .query_row(
                    "SELECT json_extract(value,'$') FROM client_settings WHERE key='cover:'||?",
                    [book],
                    |r| r.get::<_, Option<String>>(0),
                )
                .optional()?
                .flatten()
        {
            return Ok(ExportCoverSource::DataUrl(url));
        }

        // An account thumbnail can be the first private illustration. Only the exact
        // verified 480px asset from an explicit coverMediaRef can leave the reader.
        let (path, digest): (String, Option<String>) = if personal {
            self.db.query_row(
                "SELECT coalesce(
                   (SELECT relative_path FROM assets WHERE book_id=b.id AND id=o.cover_asset_id AND kind='cover' AND state='ready'),
                   (SELECT relative_path FROM cover_variants WHERE book_id=b.id ORDER BY width DESC LIMIT 1),
                   (SELECT relative_path FROM assets WHERE book_id=b.id AND id=b.cover_asset_id AND kind='cover' AND state='ready'))
                 FROM local_books b LEFT JOIN book_metadata_overrides o ON o.book_id=b.id WHERE b.id=?",
                [book], |r| Ok((r.get(0)?, None)))?
        } else {
            self.db.query_row(
                "SELECT a.relative_path,a.digest FROM local_books b
                 JOIN assets a ON a.id=b.cover_asset_id AND a.book_id=b.id AND a.scope_key=b.scope_key
                 WHERE b.id=? AND b.source_kind='reading_book' AND b.availability='ready'
                 AND a.kind='cover' AND a.state='ready' AND a.origin='coverMediaRef'",
                [book], |r| Ok((r.get(0)?, Some(r.get(1)?))))?
        };
        let file = self.dir.join(path).canonicalize()?;
        ensure!(file.is_file() && file.starts_with(self.dir.join("covers")));
        Ok(ExportCoverSource::File { path: file, digest })
    }

    // The sync protocol also stores revision numbers in chapter_completions.completed_at.
    // Record only actual local completion events, in the progress write transaction.
    pub fn complete_chapter(&self, book: &str, key: &str) -> Result<()> {
        let tx = self
            .db
            .is_autocommit()
            .then(|| self.db.unchecked_transaction())
            .transpose()?;
        self.complete(book, key, true)?;
        if self.db.changes() == 1 && self.db.query_row(
            "SELECT NOT EXISTS(SELECT 1 FROM spine_items s WHERE s.book_id=?1
             AND NOT EXISTS(SELECT 1 FROM chapter_completions c WHERE c.book_id=s.book_id
             AND c.reading_round=coalesce((SELECT reading_round FROM reading_progress WHERE book_id=?1),1)
             AND c.chapter_key=coalesce(s.stable_chapter_key,s.href)))",
            [book], |r| r.get::<_,bool>(0))? {
            self.remember_completion(book)?;
        }
        if let Some(tx) = tx {
            tx.commit()?;
        }
        Ok(())
    }

    fn remember_completion(&self, book: &str) -> Result<()> {
        self.db.execute(
            "INSERT OR IGNORE INTO client_settings(key,value)
            VALUES('completed_at:'||?,json_quote(strftime('%Y-%m-%dT%H:%M:%fZ','now')))",
            [book],
        )?;
        Ok(())
    }

    pub fn mark_finished(&self, book: &str, done: bool) -> Result<()> {
        let tx = self.db.unchecked_transaction()?;
        let keys = tx
            .prepare("SELECT coalesce(stable_chapter_key,href) FROM spine_items WHERE book_id=?")?
            .query_map([book], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for key in keys {
            self.complete(book, &key, done)?;
        }
        tx.execute(
            "INSERT OR REPLACE INTO client_settings VALUES('finished:'||?,?)",
            params![book, done.to_string()],
        )?;
        if done {
            self.remember_completion(book)?;
        } else {
            tx.execute(
                "DELETE FROM client_settings WHERE key='completed_at:'||?",
                [book],
            )?;
        }
        tx.commit()?;
        Ok(())
    }
}
