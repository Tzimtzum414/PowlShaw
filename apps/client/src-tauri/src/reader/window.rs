//! Directory entries carry no book text. Each loaded chapter owns just its
//! own lazy images so flipping forward cannot invalidate the previous page.
use super::*;

fn prefix(book: &str) -> String {
    format!("window:{}:{book}:", book.len())
}

// A pre-v6 database may not have either table. A version-zero state is also
// repairable, but the strict catalog reader rejects it.
pub(super) fn catalog_ready(db: &rusqlite::Connection, book: &str) -> Result<bool> {
    let installed: bool = db
        .prepare_cached(
            "SELECT count(*)=2 FROM sqlite_schema WHERE type='table'
             AND name IN ('reader_catalog_state','reader_toc_nodes')",
        )?
        .query_row([], |r| r.get(0))?;
    if !installed {
        return Ok(false);
    }
    Ok(db
        .prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM reader_catalog_state WHERE book_id=?
             AND catalog_version=1 AND catalog_generation>0)",
        )?
        .query_row([book], |r| r.get(0))?)
}

pub(super) fn read_catalog(
    db: &rusqlite::Connection,
    book: &str,
) -> Result<Option<ps_db::ReaderCatalog>> {
    if !catalog_ready(db, book)? {
        return Ok(None);
    }
    let mut catalog = match ps_db::read_reader_catalog(db, book) {
        Ok(Some(catalog)) => catalog,
        Ok(None) => return Ok(None),
        // A stale or incomplete catalog must not block the opening that repairs it.
        Err(error) if !error.is::<rusqlite::Error>() => return Ok(None),
        Err(error) => return Err(error),
    };
    for node in &mut catalog.nodes {
        let index = node.target.as_ref().map_or(node.order, |t| t.chapter_index);
        if node.title.contains("[黑幕]") || opening_title(&node.title, &node.title_source) {
            node.title = ps_db::safe_chapter_title("", index as usize);
            node.title_source = "generated".into();
        }
    }
    Ok(Some(catalog))
}

fn target_json(target: Option<&ps_db::ReaderTocTarget>) -> V {
    let Some(t) = target else {
        return V::Null;
    };
    let mut value = json!({"chapterKey":t.chapter_key,"chapterIndex":t.chapter_index});
    if let Some(index) = t.paragraph_index {
        value["paragraphIndex"] = json!(index);
    }
    if let Some(offset) = t.start_utf16 {
        value["startUtf16"] = json!(offset);
    }
    value
}

fn node_json(node: &ps_db::ReaderTocNode) -> V {
    // v6 stores the role in the field ps_db exposes as kind. Preserve the
    // specific page role even when the wire kind is a broader category.
    let kind = match node.kind.as_str() {
        "volume" | "chapter" | "section" | "subsection" | "frontmatter" | "preface"
        | "appendix" | "auxiliary" => node.kind.as_str(),
        "cover" | "titlepage" | "copyright" | "toc" => "auxiliary",
        "part" => "volume",
        _ if node.count_as_chapter => "chapter",
        _ => "auxiliary",
    };
    let source = match node.title_source.as_str() {
        "nav" | "ncx" | "heading" | "inferred" | "generated" | "page_role" | "continuation" => {
            node.title_source.as_str()
        }
        "toc" => "nav",
        _ => "inferred",
    };
    json!({
        "id":node.id, "parentId":node.parent_id, "order":node.order, "depth":node.depth,
        "kind":kind, "role":node.kind, "title":node.title, "titleSource":source,
        "target":target_json(node.target.as_ref()), "endTarget":target_json(node.end_target.as_ref()),
        "fragment":node.fragment, "countAsChapter":node.count_as_chapter,
        "defaultCollapsed":node.default_collapsed
    })
}

fn logical_toc(catalog: Option<ps_db::ReaderCatalog>, toc: &[V]) -> V {
    if let Some(catalog) = catalog {
        let mut result = json!({"version":1, "generation":catalog.generation,
            "chapterCount":catalog.chapter_count});
        result["nodes"] = V::Array(catalog.nodes.iter().map(node_json).collect());
        return result;
    }
    let nodes: Vec<_> = toc.iter().enumerate().map(|(order, entry)| {
        let source = match entry["titleMetadata"]["source"].as_str() {
            Some("heading") => "heading",
            Some("toc") => "nav",
            Some("generated") => "generated",
            _ => "inferred",
        };
        json!({
            "id":format!("physical:{}:{}", entry["index"], entry["key"].as_str().unwrap_or_default()),
            "parentId":null,
            "order":order, "depth":0, "kind":"chapter", "role":"chapter",
            "title":entry["title"], "titleSource":source,
            "target":{"chapterKey":entry["key"], "chapterIndex":entry["index"]},
            "endTarget":null, "fragment":null, "countAsChapter":true, "defaultCollapsed":false
        })
    }).collect();
    let mut result = json!({"version":1, "generation":0, "chapterCount":nodes.len()});
    result["nodes"] = V::Array(nodes);
    result
}

fn contents(p: &Partition, book: &str) -> Result<(Vec<V>, V, bool)> {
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
        let mut header = chapter_header(row, &[])?;
        header["semanticGeneration"] = json!(row.get::<_, u64>(7)?);
        header["wordCount"] = json!(row.get::<_, u64>(4)?);
        toc.push(header);
    }
    drop(rows);
    drop(query);
    let logical = logical_toc(read_catalog(&tx, book)?, &toc);
    tx.commit()?;
    Ok((toc, logical, comic))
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
        if mode == "annotationBodies" {
            return self.read_endnotes(book, request);
        }
        let mut view = json!({"semanticVersion":ps_importer::EPUB_SEMANTIC_VERSION});
        let selected = match mode {
            "open" | "contents" => {
                let (toc, logical, comic) = contents(self.part(book)?, book)?;
                view["logicalToc"] = logical;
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

#[cfg(all(test, desktop))]
mod tests {
    use super::*;

    fn fixture(root: &Path) -> Result<Client> {
        let c = test_client(root)?;
        c.personal.db.execute_batch(
            r#"INSERT INTO local_books(id,source_kind,stable_identity,title,format,created_at,semantic_version)
               VALUES('b','local','b','Book','TXT',0,3);
               INSERT INTO spine_items(id,book_id,ordinal,kind,href,fts_rowid,html,paragraphs_json,title,title_meta_json)
               VALUES('a','b',0,'chapter','cover',1,'','[]','封面',NULL),
                     ('b','b',1,'chapter','body',2,'<p>甲</p><p>乙丙丁</p>','["甲","乙丙丁"]','第一章',
                      '{"navigationTitle":"第一章","source":"heading","display":"existing_heading","headingLevel":2,"depth":1}');"#,
        )?;
        Ok(c)
    }

    fn catalog(p: &Partition) -> Result<()> {
        p.db.execute_batch(
            "INSERT INTO reader_catalog_state(book_id,catalog_version,catalog_generation,node_count,chapter_count)
             VALUES('b',1,7,5,2);
             INSERT INTO reader_toc_nodes(book_id,generation,node_id,parent_id,ordinal,depth,title,
                title_source,role,chapter_key,chapter_index,fragment,paragraph_index,offset_utf16,
                count_as_chapter,default_collapsed)
             VALUES('b',6,'obsolete',NULL,0,0,'旧目录','nav','chapter','body',1,NULL,NULL,NULL,1,0),
                   ('b',7,'front',NULL,0,0,'卷首','page_role','frontmatter',NULL,NULL,NULL,NULL,NULL,0,1),
                   ('b',7,'cover','front',1,1,'封面','page_role','cover','cover',0,NULL,NULL,NULL,0,0),
                   ('b',7,'one',NULL,2,0,'第一章','nav','chapter','body',1,'a',0,0,1,0),
                   ('b',7,'sub','one',3,1,'子节','heading','section','body',1,'s',1,1,0,0),
                   ('b',7,'two',NULL,4,0,'第二章','ncx','chapter','body',1,'b',1,2,1,0);",
        )?;
        Ok(())
    }

    #[test]
    fn open_keeps_physical_indices_and_projects_the_active_tree() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut c = fixture(root.path())?;
        catalog(&c.personal)?;
        let view = c.load_window("b", &json!({"mode":"open","chapterKey":"body"}))?;
        assert_eq!(view["semanticVersion"], 4);
        assert_eq!(view["toc"].as_array().unwrap().len(), 2);
        let chapter = &view["chapters"][0];
        assert_eq!(chapter["index"], 1);
        assert_eq!(chapter["headingLevel"], 2);
        assert_eq!(chapter["depth"], 1);
        for field in [
            "key",
            "index",
            "title",
            "titleMetadata",
            "headingLevel",
            "depth",
        ] {
            assert_eq!(view["toc"][1][field], chapter[field]);
        }
        let logical = &view["logicalToc"];
        assert_eq!(logical["version"], 1);
        assert_eq!(logical["generation"], 7);
        assert_eq!(logical["chapterCount"], 2);
        let nodes = logical["nodes"].as_array().unwrap();
        assert_eq!(nodes.len(), 5);
        assert!(nodes[0]["target"].is_null());
        assert_eq!(nodes[0]["defaultCollapsed"], true);
        assert_eq!(nodes[1]["role"], "cover");
        assert_eq!(
            nodes[1]["target"],
            json!({"chapterKey":"cover","chapterIndex":0})
        );
        assert_eq!(
            nodes[3],
            json!({
                "id":"sub", "parentId":"one", "order":3, "depth":1,
                "kind":"section", "role":"section", "title":"子节", "titleSource":"heading",
                "target":{"chapterKey":"body","chapterIndex":1,"paragraphIndex":1,"startUtf16":1},
                "endTarget":{"chapterKey":"body","chapterIndex":1,"paragraphIndex":1,"startUtf16":2},
                "fragment":"s", "countAsChapter":false, "defaultCollapsed":false
            })
        );
        assert_eq!(nodes[2]["endTarget"], nodes[4]["target"]);
        let directory = c.load_window("b", &json!({"mode":"contents"}))?;
        assert_eq!(directory["logicalToc"], *logical);
        assert_eq!(directory["toc"], view["toc"]);
        assert!(directory.get("chapters").is_none());
        Ok(())
    }

    #[test]
    fn bookmark_titles_follow_utf16_boundaries_without_moving_locators() -> Result<()> {
        let root = tempfile::tempdir()?;
        let c = fixture(root.path())?;
        catalog(&c.personal)?;
        c.personal.db.execute_batch(
            "INSERT INTO bookmarks(id,book_id,chapter_index,chapter_key,chapter_title,excerpt,created_at)
             VALUES('rb:1:0:a','b',1,'body','旧','乙',1),
                   ('rb:1:1:b','b',1,'body','旧','丙',2),
                   ('rb:1:2:c','b',1,'body','旧','丁',3);",
        )?;
        let items = execute(&c, "reader_list_bookmarks", &json!({"bookId":"b"}))?;
        for (offset, title) in ["第一章", "第一章 · 子节", "第二章"].iter().enumerate()
        {
            let item = &items[offset];
            assert_eq!(item["chapterTitle"], *title);
            assert_eq!(item["chapterKey"], "body");
            assert_eq!(item["chapterIndex"], 1);
            assert_eq!(item["paragraphIndex"], 1);
            assert_eq!(item["startUtf16"], offset);
        }
        Ok(())
    }

    #[test]
    fn v3_opening_is_not_reused_by_the_fallback_directory_or_body() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut c = fixture(root.path())?;
        c.personal.db.execute_batch(
            r#"UPDATE spine_items SET title='正文摘录',
                title_meta_json='{"source":"opening","navigationTitle":"正文摘录","independentTitle":"正文摘录"}'
                WHERE id='b';"#,
        )?;
        let view = c.load_window("b", &json!({"mode":"open","chapterIndex":1}))?;
        let logical = &view["logicalToc"];
        assert_eq!(logical["generation"], 0);
        assert_eq!(logical["chapterCount"], 2);
        assert_eq!(logical["nodes"][1]["titleSource"], "generated");
        assert_eq!(
            logical["nodes"][1]["target"],
            json!({"chapterKey":"body","chapterIndex":1})
        );
        for item in [&view["toc"][1], &view["chapters"][0], &logical["nodes"][1]] {
            assert_eq!(item["title"], "未命名章节 2");
            assert!(!item.to_string().contains("正文摘录"));
        }
        let excerpt = "这是一个旧版导入器截取的首段正文片段…";
        assert_eq!(
            navigation_metadata(excerpt, 1, None, &[])["source"],
            "generated"
        );
        let raw = ps_db::title_metadata(excerpt, 1, "heading").to_string();
        assert_eq!(
            navigation_metadata(excerpt, 1, Some(raw), &[])["source"],
            "heading"
        );
        Ok(())
    }

    #[test]
    fn physical_title_sources_and_continuations_match_the_reader_contract() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut c = fixture(root.path())?;
        catalog(&c.personal)?;
        c.personal.db.execute_batch(
            r#"UPDATE spine_items SET title_meta_json='{"source":"page_role","navigationTitle":"封面","display":"none"}' WHERE id='a';
               UPDATE reader_toc_nodes SET title='第一章（续）',title_source='continuation',role='auxiliary' WHERE node_id='sub';"#,
        )?;
        let view = c.load_window("b", &json!({"mode":"contents"}))?;
        assert_eq!(view["toc"][0]["titleMetadata"]["source"], "legacy");
        assert_eq!(view["toc"][0]["title"], "封面");
        assert_eq!(view["logicalToc"]["nodes"][1]["titleSource"], "page_role");
        let mut titles = BookTitles::load(&c.personal, "b")?;
        assert_eq!(titles.title(&c.personal, "b", (1, 1, 1))?, "第一章（续）");
        for (source, expected) in [("generated", "未命名章节 1"), ("heading", "第 1 章")] {
            let raw = ps_db::title_metadata("第 1 章", 0, source).to_string();
            assert_eq!(
                navigation_metadata("第 1 章", 0, Some(raw), &[])["navigationTitle"],
                expected
            );
        }
        Ok(())
    }

    #[test]
    fn intentionally_empty_catalog_does_not_resurrect_suppressed_entries() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut c = fixture(root.path())?;
        c.personal
            .db
            .execute_batch("INSERT INTO reader_catalog_state VALUES('b',1,7,0,0);")?;
        let view = c.load_window("b", &json!({"mode":"contents"}))?;
        assert_eq!(view["toc"].as_array().unwrap().len(), 2);
        assert_eq!(
            view["logicalToc"],
            json!({"version":1,"generation":7,"chapterCount":0,"nodes":[]})
        );
        Ok(())
    }

    #[test]
    fn old_database_without_catalog_tables_is_readable() -> Result<()> {
        let db = rusqlite::Connection::open_in_memory()?;
        assert!(read_catalog(&db, "legacy")?.is_none());
        Ok(())
    }
}
