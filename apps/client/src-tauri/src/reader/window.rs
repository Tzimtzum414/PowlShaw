//! Directory entries carry no book text. Each loaded chapter owns just its
//! own lazy images so flipping forward cannot invalidate the previous page.
use super::*;

fn prefix(book: &str) -> String {
    format!("window:{}:{book}:", book.len())
}

fn contents(p: &Partition, book: &str) -> Result<(Vec<V>, bool)> {
    // TEMP is scoped to this connection. Local writes invalidate just the
    // affected chapters. Another WAL writer changes main.data_version, so
    // never reuse counts across an unobserved commit or partition change.
    let tx = p.db.unchecked_transaction()?;
    tx.execute_batch(
        "CREATE TEMP TABLE IF NOT EXISTS reader_counts(
            id TEXT PRIMARY KEY, book TEXT NOT NULL, version INTEGER NOT NULL, chars INTEGER NOT NULL
         ) WITHOUT ROWID;
         CREATE TEMP TRIGGER IF NOT EXISTS reader_counts_update
         AFTER UPDATE OF id,kind,html,paragraphs_json,paragraphs_blob,plain_chars ON main.spine_items
         BEGIN DELETE FROM reader_counts WHERE id=old.id; END;
         CREATE TEMP TRIGGER IF NOT EXISTS reader_counts_insert AFTER INSERT ON main.spine_items
         BEGIN DELETE FROM reader_counts WHERE id=new.id; END;
         CREATE TEMP TRIGGER IF NOT EXISTS reader_counts_delete AFTER DELETE ON main.spine_items
         BEGIN DELETE FROM reader_counts WHERE id=old.id; END;")?;
    let version: i64 = tx.query_row("PRAGMA main.data_version", [], |r| r.get(0))?;
    tx.execute(
        "DELETE FROM temp.reader_counts WHERE book<>? OR version<>?",
        params![book, version],
    )?;
    tx.prepare_cached(
        "INSERT INTO temp.reader_counts(id,book,version,chars)
         SELECT id,book_id,?2,CASE WHEN kind='comic_page' THEN 0
                 WHEN plain_chars IS NOT NULL THEN plain_chars WHEN json_valid(paragraphs_json) THEN
                    (SELECT coalesce(sum(length(value)),0) FROM json_each(paragraphs_json))
                 ELSE length(coalesce(html,'')) END
         FROM spine_items s WHERE book_id=?1
         AND NOT EXISTS(SELECT 1 FROM temp.reader_counts WHERE id=s.id)",
    )?
    .execute(params![book, version])?;
    let mut query = tx.prepare_cached(
        "SELECT ordinal,coalesce(stable_chapter_key,href),coalesce(s.title,''),kind,c.chars,title_meta_json,content_version,b.semantic_generation
         FROM spine_items s JOIN temp.reader_counts c ON c.id=s.id JOIN local_books b ON b.id=s.book_id
         WHERE book_id=? ORDER BY ordinal",
    )?;
    let mut rows = query.query([book])?;
    let mut toc = Vec::new();
    let mut comic = true;
    while let Some(row) = rows.next()? {
        comic &= row.get_ref(3)?.as_str()? == "comic_page";
        let index = row.get(0)?;
        let meta = ps_db::read_title(row.get_ref(2)?.as_str()?, index, row.get(5)?, &[]);
        toc.push(json!({"index":index, "key":row.get_ref(1)?.as_str()?, "title":meta["navigationTitle"],"titleMetadata":meta,"contentVersion":row.get::<_,u64>(6)?,"semanticGeneration":row.get::<_,u64>(7)?, "wordCount":row.get::<_,u64>(4)?}));
    }
    drop(rows);
    drop(query);
    tx.commit()?;
    Ok((toc, comic))
}

impl Client {
    pub(super) fn release_book_windows(&mut self, book: &str) {
        let start = prefix(book);
        self.sessions.retain(|name, token| {
            if name.starts_with(&start) {
                self.host.close(token);
                false
            } else {
                true
            }
        });
    }

    pub fn release_window(&mut self, book: &str, token: &str) {
        let key = format!("{}{token}", prefix(book));
        if let Some(active) = self.sessions.remove(&key) {
            self.host.close(&active);
        }
    }

    pub fn load_window(
        &mut self,
        book: &str,
        #[cfg(target_os = "android")] app: &AppHandle,
        request: &V,
    ) -> Result<V> {
        let mode = text(request, "mode")?;
        // This is a snapshot read, independent of the current window, its
        // image session, and the reading position. Never enter the bind path.
        if mode == "annotationBody" {
            return self.read_annotation_body(book, request);
        }
        let mut view = json!({});
        let selected = match mode {
            "open" | "contents" => {
                let (toc, comic) = contents(self.part(book)?, book)?;
                if mode == "contents" {
                    self.part(book)?;
                    view["toc"] = V::Array(toc);
                    return Ok(view);
                }
                let target = request["chapterKey"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .and_then(|key| toc.iter().find(|ch| ch["key"] == key))
                    .or_else(|| toc.iter().find(|ch| ch["index"] == request["chapterIndex"]))
                    .or_else(|| toc.first())
                    .context("empty book")?;
                // Comic readers need every page URL for spreads, strips and thumbnails.
                // They contain no decoded pixels and share a single lazy archive.
                if comic {
                    None
                } else {
                    let index = target["index"].as_u64().context("chapter index")?;
                    view["toc"] = V::Array(toc);
                    Some(index)
                }
            }
            "chapter" => Some(request["chapterIndex"].as_u64().context("chapter index")?),
            _ => anyhow::bail!("invalid reader window"),
        };
        let report = if mode == "open" {
            publisher::prepare(self.part(book)?, book)?
        } else {
            None
        };
        let (mut chapters, token) = self.load_spine(
            book,
            #[cfg(target_os = "android")]
            app,
            selected,
            report,
            mode == "open",
        )?;
        // Each bind owns a fresh generation, even when no URLs were needed.
        // Releasing an older windowId can never close a newer generation.
        let generation = json!(uuid::Uuid::new_v4().to_string());
        for ch in chapters.as_array_mut().context("chapter window")? {
            ch["windowGeneration"] = generation.clone();
        }
        view["windowGeneration"] = generation;
        if let Some(status) = chapters[0].get("publisherStatus") {
            // Opening reports the whole extraction, even on an unstyled
            // chapter. A live attachment error still takes precedence.
            view["publisherStatus"] = match (report, status.as_str()) {
                (Some(summary), Some("restored" | "no_styles")) => json!(summary),
                _ => status.clone(),
            };
        }
        ensure!(
            chapters.as_array().is_some_and(|v| !v.is_empty()),
            "missing chapter"
        );
        if let Some(token) = token {
            self.sessions
                .insert(format!("{}{token}", prefix(book)), token.clone());
            view["windowId"] = V::String(token);
        }
        view["chapters"] = chapters;
        Ok(view)
    }

    // Compatibility for older callers expecting an array and a single image session.
    pub fn chapters(
        &mut self,
        book: &str,
        #[cfg(target_os = "android")] app: &AppHandle,
        index: Option<u64>,
    ) -> Result<V> {
        let report = if index.is_none() {
            publisher::prepare(self.part(book)?, book)?
        } else {
            None
        };
        let (chapters, token) = self.load_spine(
            book,
            #[cfg(target_os = "android")]
            app,
            index,
            report,
            true,
        )?;
        if let Some(token) = token
            && let Some(old) = self.sessions.insert(format!("pages:{book}"), token)
        {
            self.host.close(&old);
        }
        Ok(chapters)
    }
}
