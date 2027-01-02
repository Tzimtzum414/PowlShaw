use super::*;

// Scope these boundaries to one read snapshot. Never infer ownership from
// the jump target, the source chapter, or the order of printed numbers.
type Boundaries = BTreeMap<(u64, u64), Option<String>>;

#[derive(Default)]
pub(super) struct NodeOwners {
    complete: Option<bool>,
    chapters: HashMap<u64, Boundaries>,
}

impl NodeOwners {
    pub(super) fn attach(&mut self, db: &Connection, book: &str, note: &mut V) -> Result<()> {
        if note["resolution"] != "confirmed" || note.get("ownerNodeId").is_some() {
            return Ok(());
        }
        let Some([span]) = note["definitionRanges"].as_array().map(Vec::as_slice) else {
            return Ok(());
        };
        // A stale spine key or broken parent chain can hide a boundary even if
        // the node counts match. Check the active generation once per snapshot.
        if self.complete.is_none() {
            self.complete = Some(
                window::catalog_ready(db, book)?
                    && db
                        .prepare_cached(
                            "SELECT EXISTS(
                     SELECT 1 FROM reader_catalog_state c JOIN reader_toc_nodes n
                       ON n.book_id=c.book_id AND n.generation=c.catalog_generation
                      LEFT JOIN spine_items s ON s.book_id=n.book_id AND s.ordinal=n.chapter_index
                        AND coalesce(s.stable_chapter_key,s.href)=n.chapter_key
                      LEFT JOIN reader_toc_nodes p ON p.book_id=n.book_id AND p.generation=n.generation
                        AND p.node_id=n.parent_id AND p.depth=n.depth-1
                     WHERE c.book_id=? GROUP BY c.book_id
                     HAVING count(*)=c.node_count AND sum(n.count_as_chapter)=c.chapter_count
                        AND count(s.ordinal)=count(n.chapter_index)
                        AND count(p.node_id)=count(n.parent_id)
                 )",
                        )?
                        .query_row([book], |r| r.get::<_, bool>(0))?,
            );
        }
        if self.complete != Some(true) {
            return Ok(());
        }
        let span = ReaderDefinitionRange::deserialize(span)?;
        let index = span.chapter_index;
        let boundaries = match self.chapters.entry(index) {
            Entry::Occupied(e) => e.into_mut(),
            Entry::Vacant(e) => {
                let mut positions = Boundaries::new();
                // ReaderCanvas groups sections and continuations under their
                // chapter. Follow only the current file's parent chains.
                let mut stmt = db.prepare_cached(
                        "WITH RECURSIVE path(generation,id,parent,depth,para,off,chapter) AS (
                           SELECT n.generation,n.node_id,n.parent_id,n.depth,
                                  coalesce(n.paragraph_index,0),coalesce(n.offset_utf16,0),
                                  (n.count_as_chapter OR n.role='chapter')
                           FROM reader_catalog_state c JOIN reader_toc_nodes n
                             ON n.book_id=c.book_id AND n.generation=c.catalog_generation
                           WHERE c.book_id=?1 AND n.chapter_index=?2 AND n.chapter_key=?3
                           UNION ALL
                           SELECT p.generation,p.node_id,p.parent_id,p.depth,a.para,a.off,
                                  (p.count_as_chapter OR p.role='chapter') AND p.chapter_key IS NOT NULL
                           FROM path a JOIN reader_toc_nodes p ON p.book_id=?1
                             AND p.generation=a.generation AND p.node_id=a.parent
                             AND p.depth=a.depth-1 WHERE NOT a.chapter
                         )
                         SELECT CASE WHEN chapter THEN id END,para,off FROM path
                         WHERE chapter OR parent IS NULL",
                    )?;
                let mut rows = stmt.query(params![book, index, span.chapter_key])?;
                while let Some(row) = rows.next()? {
                    let owner: Option<String> = row.get(0)?;
                    positions
                        .entry((row.get(1)?, row.get(2)?))
                        .and_modify(|id| {
                            if *id != owner {
                                *id = None;
                            }
                        })
                        .or_insert(owner);
                }
                e.insert(positions)
            }
        };
        // A section boundary within the same chapter does not split its notes.
        let start = (span.start_paragraph_index, span.start_utf16);
        let end = (span.end_paragraph_index, span.end_utf16);
        // A span may end exactly at the next heading, but must not cross it.
        if let Some((at, Some(id))) = boundaries.range(..=start).next_back()
            && boundaries
                .range(*at..end)
                .all(|(_, other)| other.as_ref() == Some(id))
        {
            note["ownerNodeId"] = json!(id);
        }
        Ok(())
    }
}

impl Client {
    /// Read only confirmed endnotes belonging to the requested physical or logical owner.
    pub(in crate::reader) fn read_endnotes(&self, book: &str, request: &V) -> Result<V> {
        let logical = request.get("logicalNodeId").is_some();
        let (owner, field) = if logical {
            (text(request, "logicalNodeId")?, "ownerNodeId")
        } else {
            (text(request, "chapterKey")?, "ownerChapterKey")
        };
        ensure!(!owner.trim().is_empty(), "missing endnote owner");
        let p = self.part(book)?;
        let tx = p.db.unchecked_transaction()?;
        let (generation, version): (u64, i64) = tx.query_row(
            "SELECT semantic_generation,semantic_version FROM local_books WHERE id=? AND availability='ready'",
            [book],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let mut bodies = json!({});
        if version == ps_importer::EPUB_SEMANTIC_VERSION
            && generation > 0
            && request
                .get("semanticGeneration")
                .is_none_or(|g| g == generation)
        {
            let mut ids = tx.prepare_cached(
                "WITH RECURSIVE subtree(generation,id,depth,idx) AS (
                   SELECT n.generation,n.node_id,n.depth,n.chapter_index
                   FROM reader_catalog_state c JOIN reader_toc_nodes n
                     ON n.book_id=c.book_id AND n.generation=c.catalog_generation
                   WHERE ?3 AND c.book_id=?1 AND c.catalog_version=1 AND n.node_id=?4
                     AND (n.count_as_chapter OR n.role='chapter') AND n.chapter_key IS NOT NULL
                   UNION ALL
                   SELECT n.generation,n.node_id,n.depth,n.chapter_index
                   FROM subtree p JOIN reader_toc_nodes n ON n.book_id=?1
                     AND n.generation=p.generation AND n.parent_id=p.id AND n.depth=p.depth+1
                   WHERE NOT n.count_as_chapter AND n.role<>'chapter'
                 )
                 SELECT DISTINCT r.definition_id FROM epub_definition_ranges r
                 JOIN epub_definitions d USING(book_id,generation,definition_id)
                 WHERE r.book_id=?1 AND r.generation=?2 AND d.kind='endnote'
                   AND r.chapter_index IN (
                       SELECT idx FROM subtree UNION ALL
                       SELECT ordinal FROM spine_items WHERE NOT ?3 AND book_id=?1
                         AND coalesce(stable_chapter_key,href)=?4
                   )",
            )?;
            let mut query = tx.prepare_cached(DEFINITION_SQL)?;
            let mut nodes = NodeOwners::default();
            let mut rows = ids.query(params![book, generation, logical, owner])?;
            while let Some(row) = rows.next()? {
                let id = row.get_ref(0)?.as_str()?;
                let mut definitions = query.query(params![book, generation, id])?;
                if let Some(def) = definitions.next()? {
                    let mut body = definition(def, id)?;
                    nodes.attach(&tx, book, &mut body)?;
                    if body["resolution"] == "confirmed" && body[field] == owner {
                        bodies[id] = body;
                    }
                }
            }
            attach_backlinks(&tx, book, generation, &V::Null, &mut bodies)?;
        }
        tx.commit()?;
        self.part(book)?;
        Ok(json!({"semanticGeneration":generation, "annotationBodies":bodies}))
    }
}

#[cfg(all(test, desktop))]
#[test]
fn endnotes_match_current_ranges_not_citations_or_sibling_nodes() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut c = test_client(root.path())?;
    c.personal.db.execute_batch(
        r#"INSERT INTO local_books(id,source_kind,stable_identity,title,format,created_at,semantic_version,semantic_generation)
           VALUES('b','local','b','book','TXT',0,4,7);
           INSERT INTO spine_items(id,book_id,ordinal,kind,href,fts_rowid,paragraphs_json)
           VALUES ('s','b',0,'chapter','notes',1,'["𠮷甲乙丙"]');
           INSERT INTO reader_catalog_state VALUES('b',1,8,4,2);
           INSERT INTO reader_toc_nodes VALUES
             ('b',8,'one',NULL,0,0,'甲','nav','chapter','notes',0,NULL,0,0,1,0),
             ('b',8,'section','one',1,1,'一','nav','section','notes',0,NULL,0,2,0,0),
             ('b',8,'two',NULL,2,0,'乙','nav','chapter','notes',0,NULL,0,3,1,0),
             ('b',8,'cont','two',3,1,'乙（续）','continuation','auxiliary','tail',1,NULL,NULL,NULL,0,0);
           INSERT INTO spine_items(id,book_id,ordinal,kind,href,fts_rowid,paragraphs_json)
           VALUES ('t','b',1,'chapter','tail',2,'["后注"]');
           INSERT INTO epub_definitions(book_id,generation,definition_id,document_key,kind,body_text)
           VALUES ('b',7,'a','notes','endnote','甲'),('b',7,'b','notes','endnote','乙'),
                  ('b',7,'c','notes','endnote','跨界'),('b',7,'f','notes','footnote','丙'),
                  ('b',7,'tail','tail','endnote','后注');
           INSERT INTO epub_definition_ranges VALUES
             ('b',7,'a',0,'notes',0,0,2,0,3,'explicit_container',1),
             ('b',7,'b',0,'notes',0,0,3,0,4,'explicit_container',1),
             ('b',7,'c',0,'notes',0,0,2,0,4,'bounded_marker',0),
             ('b',7,'f',0,'notes',0,0,4,0,5,'bounded_marker',0),
             ('b',7,'tail',0,'tail',1,0,0,0,2,'explicit_container',1);"#
    )?;
    let mut query = json!({"mode":"annotationBodies","logicalNodeId":"one","semanticGeneration":7});
    let first = c.load_window("b", &query)?;
    let notes = &first["annotationBodies"];
    assert_eq!(notes.as_object().unwrap().len(), 1);
    assert_eq!(notes["a"]["ownerNodeId"], "one");
    assert!(notes["a"].get("trustedMarker").is_none());
    assert!(first.get("windowId").is_none());
    let chapter = c.load_window("b", &json!({"mode":"chapter","chapterIndex":0}))?;
    let bodies = &chapter["chapters"][0]["annotationBodies"];
    assert_eq!(bodies["a"], notes["a"]);
    assert_eq!(bodies["b"]["ownerNodeId"], "two");
    assert!(bodies["c"].get("ownerNodeId").is_none());
    query["logicalNodeId"] = json!("two");
    let second = c.load_window("b", &query)?;
    assert_eq!(second["annotationBodies"]["tail"]["ownerNodeId"], "two");
    assert_eq!(
        second["annotationBodies"]["tail"]["ownerChapterKey"],
        "tail"
    );
    query["semanticGeneration"] = json!(6);
    assert_eq!(c.load_window("b", &query)?["annotationBodies"], json!({}));
    let physical = json!({"mode":"annotationBodies","chapterKey":"notes"});
    let all = c.load_window("b", &physical)?;
    assert_eq!(all["annotationBodies"].as_object().unwrap().len(), 3);
    assert!(all["annotationBodies"].get("f").is_none());
    // The catalog counts can still match after a sibling's spine key goes stale.
    c.personal.db.execute(
        "UPDATE reader_toc_nodes SET chapter_key='old' WHERE node_id='two'",
        [],
    )?;
    let first_owner = json!({"mode":"annotationBodies","logicalNodeId":"one"});
    let stale = c.load_window("b", &first_owner)?;
    assert!(stale["annotationBodies"].get("b").is_none());
    assert!(stale["annotationBodies"].get("c").is_none());
    let resident = c.load_window("b", &json!({"mode":"chapter","chapterIndex":0}))?;
    let second_note = &resident["chapters"][0]["annotationBodies"]["b"];
    assert_eq!(second_note["ownerChapterKey"], "notes");
    assert!(second_note.get("ownerNodeId").is_none());
    c.personal.db.execute(
        "UPDATE reader_toc_nodes SET chapter_key='notes' WHERE node_id='two'",
        [],
    )?;
    c.personal.db.execute(
        "UPDATE reader_toc_nodes SET parent_id='absent' WHERE node_id='section'",
        [],
    )?;
    assert_eq!(
        c.load_window("b", &first_owner)?["annotationBodies"],
        json!({})
    );
    c.personal.db.execute(
        "UPDATE reader_toc_nodes SET parent_id='one' WHERE node_id='section'",
        [],
    )?;
    assert_eq!(c.load_window("b", &first_owner)?, first);
    // A missing boundary must not move the second chapter's notes into the first.
    c.personal
        .db
        .execute("DELETE FROM reader_toc_nodes WHERE node_id='two'", [])?;
    let damaged = c.load_window("b", &first_owner)?;
    assert_eq!(damaged["annotationBodies"], json!({}));
    let fallback = c.load_window("b", &physical)?;
    assert_eq!(
        fallback["annotationBodies"]["b"]["ownerChapterKey"],
        "notes"
    );
    assert!(
        fallback["annotationBodies"]["b"]
            .get("ownerNodeId")
            .is_none()
    );
    Ok(())
}
