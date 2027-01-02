//! Extract before taking a writer lock. Publish the whole generation together,
//! retrying stale WAL snapshots from the read of the user's locators.
use super::*;
use serde_json::{Value as V, json};
use std::{thread, time::Duration};

// A version-zero state must be repairable. The full catalog reader quite
// correctly rejects it, so check the stamps and counts before decoding nodes.
fn catalog_status(db: &Connection, book: &str) -> Result<(i64, bool)> {
    use rusqlite::OptionalExtension;

    let (version, generation, damaged): (i64, i64, bool) = db
        .prepare_cached(
            "SELECT c.catalog_version,c.catalog_generation,
                count(n.node_id)<>c.node_count OR coalesce(sum(n.count_as_chapter),0)<>c.chapter_count
                OR coalesce(max(n.generation<>c.catalog_generation),0)
             FROM reader_catalog_state c LEFT JOIN reader_toc_nodes n ON n.book_id=c.book_id
             WHERE c.book_id=? GROUP BY c.book_id",
        )?
        .query_row([book], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
        .optional()?
        .unwrap_or((0, 0, true));
    ensure!(version <= 1, "newer EPUB catalog");
    Ok((generation, version < 1 || generation <= 0 || damaged))
}

/// A semantic-only upgrade must not rewrite chapter blobs or user coordinates.
struct Plan {
    generation: i64,
    catalog_generation: i64,
    refresh_semantics: bool,
    refresh_catalog_and_titles: bool,
    refresh_content: bool,
    refresh_images: bool,
    // Local damage does not invalidate the bindings of the other chapters.
    chapters: HashSet<usize>,
}

impl Plan {
    fn read(db: &Connection, book: &str) -> Result<Self> {
        let (generation, semantic, classifier, layout, links): (i64, i64, i64, bool, Option<i64>) =
            db.prepare_cached(
                "SELECT b.semantic_generation,b.semantic_version,
                    coalesce(CASE WHEN json_valid(p.manifest) THEN json_extract(p.manifest,'$._classifier') END,0),
                    coalesce(CASE WHEN json_valid(p.manifest) THEN p.version IN (1,2)
                      AND json_extract(p.manifest,'$._inline')=?2 END,0),
                    CASE WHEN json_valid(p.manifest) THEN json_extract(p.manifest,'$._links') END
                 FROM local_books b LEFT JOIN publisher_books p ON p.book_id=b.id
                 WHERE b.id=?1 AND b.source_kind='local' AND b.status!='taken_down'
                   AND b.availability='ready' AND b.local_file_released=0
                   AND b.format IN ('EPUB','FIXED_EPUB')",
            )?.query_row(params![book, EPUB_CONTENT_VERSION], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?)))?;
        ensure!(
            semantic <= EPUB_SEMANTIC_VERSION && classifier <= EPUB_CLASSIFIER_VERSION,
            "newer EPUB generation"
        );
        let (catalog_generation, mut refresh_catalog_and_titles) = catalog_status(db, book)?;
        let mut chapters = HashSet::new();
        let mut stmt = db.prepare_cached(
            "SELECT s.ordinal,s.content_version,coalesce(max(x.classifier_version),0),
                s.content_version<>?2 OR (s.kind='chapter' AND NOT EXISTS(
                    SELECT 1 FROM publisher_chapters c WHERE c.spine_id=s.id
                    AND c.digest='inline'||?2||':'||s.content_digest)) AS bad_content,
                coalesce(min(x.classifier_version)<?3 OR max(x.classifier_version)>?3
                    OR max((x.kind IN ('glyph','inline','note-icon') OR
                        (x.kind='formula' AND coalesce(x.placement,'inline')<>'block'))
                        AND (x.offset_utf16 IS NULL OR x.offset_utf16<0)),0)
                    OR EXISTS(SELECT 1 FROM spine_images i WHERE i.spine_id=s.id AND NOT EXISTS(
                        SELECT 1 FROM spine_image_slots a WHERE a.spine_id=s.id AND a.image_ordinal=i.ordinal))
                    AS bad_images,
                CASE WHEN json_valid(s.title_meta_json) THEN
                    json_extract(s.title_meta_json,'$.navigationTitle') IS NOT s.title
                    OR length(trim(s.title))=0
                    OR coalesce(json_extract(s.title_meta_json,'$.source'),'') IN ('','opening','legacy')
                    OR (s.kind='chapter' AND json_extract(s.title_meta_json,'$.source')='filename')
                ELSE 1 END AS bad_title
             FROM spine_items s LEFT JOIN spine_image_slots x ON x.spine_id=s.id
             WHERE s.book_id=?1 GROUP BY s.id
             HAVING bad_content OR bad_images OR bad_title",
        )?;
        let mut rows = stmt.query(params![book, EPUB_CONTENT_VERSION, EPUB_CLASSIFIER_VERSION])?;
        while let Some(row) = rows.next()? {
            ensure!(
                row.get::<_, i64>(1)? <= EPUB_CONTENT_VERSION
                    && row.get::<_, i64>(2)? <= EPUB_CLASSIFIER_VERSION,
                "newer EPUB chapter"
            );
            if row.get::<_, bool>(3)? || row.get::<_, bool>(4)? {
                chapters.insert(row.get(0)?);
            }
            refresh_catalog_and_titles |= row.get::<_, bool>(5)?;
        }
        let count: i64 = db
            .prepare_cached("SELECT count(*) FROM epub_links WHERE book_id=? AND generation=?")?
            .query_row(params![book, generation], |r| r.get(0))?;
        Ok(Self {
            generation,
            catalog_generation,
            refresh_semantics: semantic < EPUB_SEMANTIC_VERSION
                || generation <= 0
                || links != Some(count),
            refresh_catalog_and_titles,
            refresh_content: !layout,
            refresh_images: classifier < EPUB_CLASSIFIER_VERSION,
            chapters,
        })
    }

    fn needed(&self) -> bool {
        self.refresh_semantics
            || self.refresh_catalog_and_titles
            || self.refresh_content
            || self.refresh_images
            || !self.chapters.is_empty()
    }
}

impl EpubUpgrade {
    pub fn needed(db: &Connection, book: &str) -> Result<bool> {
        Ok(Plan::read(db, book)?.needed())
    }

    /// The native reader opens platform-specific URIs. Pass None if access was
    /// lost. Never turn a missing original into a missing or revoked book.
    pub fn run(
        p: &Partition,
        book: &str,
        source: Option<&mut File>,
        first: Option<usize>,
        committed: impl FnMut(usize),
    ) -> Result<Self> {
        ensure!(p.scope == "device" && p.db.is_autocommit());
        if let Some(file) = source {
            return upgrade(p, book, file, first, committed, false);
        }
        let tx = p.db.unchecked_transaction()?;
        let plan = Plan::read(&tx, book)?;
        if !plan.needed() {
            return Ok(Self::Current);
        }
        tx.execute(
            "INSERT INTO jobs(id,kind,root_ref,generation,phase)
             VALUES('epub-upgrade:'||?1,'migrate',?1,?2,'source_required')
             ON CONFLICT(id) DO UPDATE SET generation=excluded.generation,phase=excluded.phase
             WHERE jobs.generation<>excluded.generation OR jobs.phase<>excluded.phase",
            params![book, plan.generation],
        )?;
        tx.commit()?;
        Ok(Self::SourceRequired)
    }

    /// Explicit repair also covers damage which leaves the version stamps intact.
    pub fn reparse(
        p: &Partition,
        book: &str,
        file: &mut File,
        committed: impl FnMut(usize),
    ) -> Result<Self> {
        upgrade(p, book, file, None, committed, true)
    }
}

pub fn upgrade_epub(p: &Partition, book: &str, file: &mut File) -> Result<()> {
    upgrade_epub_prioritized(p, book, file, None, |_| {})
}

pub fn upgrade_epub_prioritized(
    p: &Partition,
    book: &str,
    file: &mut File,
    first: Option<usize>,
    committed: impl FnMut(usize),
) -> Result<()> {
    EpubUpgrade::run(p, book, Some(file), first, committed)?;
    Ok(())
}

fn upgrade(
    p: &Partition,
    book: &str,
    file: &mut File,
    first: Option<usize>,
    mut committed: impl FnMut(usize),
    force: bool,
) -> Result<EpubUpgrade> {
    ensure!(p.scope == "device" && p.db.is_autocommit());
    if !force && !EpubUpgrade::needed(&p.db, book)? {
        return Ok(EpubUpgrade::Current);
    }
    let stamp = file.metadata()?.modified().ok();
    file.rewind()?;
    let mut hash = Sha256::new();
    let size = std::io::copy(&mut file.take(MAX + 1), &mut hash)?;
    ensure!(size <= MAX);
    let identity = format!("sha256:{:x}:{size}", hash.finalize());
    let verify = |db: &Connection| -> Result<()> {
        ensure!(db.query_row("SELECT EXISTS(SELECT 1 FROM local_books WHERE id=? AND stable_identity=? AND source_kind='local' AND status!='taken_down' AND availability='ready' AND format IN ('EPUB','FIXED_EPUB'))",params![book,identity],|r|r.get::<_,bool>(0))?,"EPUB source changed");
        Ok(())
    };
    verify(&p.db)?;
    let prepared = prepare(file, false, None)?;
    ensure!(prepared.semantic_complete, "could not align EPUB semantics");
    let write = || -> Result<EpubUpgrade> {
        let tx = p.db.unchecked_transaction()?;
        verify(&tx)?;
        let outcome = prepared.publish_upgrade(&tx, book, first, force)?;
        ensure!(
            file.metadata()?.modified().ok() == stamp && file.metadata()?.len() == size,
            "source changed during extraction"
        );
        tx.commit()?;
        Ok(outcome)
    };
    let mut retries = 0;
    let outcome = loop {
        match write() {
            Err(e)
                if retries < 12
                    && e.downcast_ref::<rusqlite::Error>().is_some_and(|e| {
                        matches!(
                            e.sqlite_error_code(),
                            Some(
                                rusqlite::ErrorCode::DatabaseBusy
                                    | rusqlite::ErrorCode::DatabaseLocked
                            )
                        )
                    }) =>
            {
                retries += 1;
                thread::sleep(Duration::from_millis(10 * retries));
            }
            result => break result?,
        }
    };
    if outcome == EpubUpgrade::Upgraded {
        for index in prepared.order(first) {
            committed(index);
        }
    }
    Ok(outcome)
}

impl Prepared {
    fn order(&self, first: Option<usize>) -> impl Iterator<Item = usize> {
        let len = self.chapters.len();
        first
            .filter(|&i| i < len)
            .into_iter()
            .chain((0..len).filter(move |&i| Some(i) != first))
    }

    pub(super) fn link_count(&self) -> usize {
        self.chapters.iter().map(|c| c.notes.len()).sum()
    }

    pub(crate) fn insert_versioned(self, sink: &mut Sink) -> Result<Meta> {
        let complete = self.semantic_complete;
        let links = self.link_count();
        let meta = self.insert(sink)?;
        sink.db.execute(
            "UPDATE spine_items SET content_version=? WHERE book_id=?",
            params![EPUB_CONTENT_VERSION, sink.id],
        )?;
        if complete {
            finish_generation(sink, links)?;
        }
        Ok(meta)
    }

    pub(crate) fn publish_upgrade(
        &self,
        db: &Connection,
        book: &str,
        first: Option<usize>,
        force: bool,
    ) -> Result<EpubUpgrade> {
        ensure!(!db.is_autocommit(), "EPUB upgrade needs a transaction");
        let plan = Plan::read(db, book)?;
        if !force && !plan.needed() {
            return Ok(EpubUpgrade::Current);
        }
        ensure!(self.semantic_complete, "could not align EPUB semantics");
        let sink = Sink::new(db, book)?;
        let all = force || plan.refresh_content || plan.refresh_images;
        if all || !plan.chapters.is_empty() {
            self.presentation.save(&sink)?;
        }
        let mut reindex = false;
        let mut refresh_semantics = plan.refresh_semantics;
        for index in self.order(first) {
            let ch = &self.chapters[index];
            let digest = format!("{:x}", Sha256::digest(&ch.html));
            let (spine, same): (String, bool) = db
                .prepare_cached(
                    "SELECT id,content_digest IS ? FROM spine_items
                 WHERE book_id=? AND ordinal=? AND href=? AND kind=?",
                )?
                .query_row(
                    params![
                        digest,
                        book,
                        index,
                        ch.key,
                        if ch.comic { "comic_page" } else { "chapter" }
                    ],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .context("EPUB spine changed")?;
            // Only the content bindings are digest-dependent. The catalog pass
            // below checks every physical title, including skipped chapters.
            if same && !all && !plan.chapters.contains(&index) {
                continue;
            }
            refresh_semantics = true;
            let old = ps_db::content::read_chapter_content(db, &spine)?;
            let changed = old.paragraphs != ch.lines;
            let edits = if changed {
                let edits = Reflow::new(&old.paragraphs, ch)
                    .context("unsafe EPUB reflow")?
                    .plan(db, book, index, &ch.key)?
                    .context("unmapped EPUB locators")?;
                reindex = true;
                edits
            } else {
                Vec::new()
            };
            if changed || old.html.as_deref() != Some(&ch.html) {
                ps_db::content::write_chapter_content(db, &spine, &ch.lines, Some(&ch.html))?;
            }
            // Reader-side guard triggers validate against the new paragraphs.
            for edit in edits {
                edit.apply(db, book)?;
            }
            db.execute(
                "UPDATE spine_items SET content_version=?,content_digest=? WHERE id=?",
                params![EPUB_CONTENT_VERSION, digest, spine],
            )?;
            ch.style(db, &spine)?;
            ch.bind(&sink, &spine)?;
        }
        if reindex {
            db.execute(
                "INSERT OR REPLACE INTO pending_fts_index(book_id,queued_at,next_ordinal)
                 VALUES(?,unixepoch()*1000,0)",
                [book],
            )?;
        }
        // Stage a complete tree before refresh_notes reads the catalog. This
        // also repairs a V1 state with missing nodes, which the strict reader
        // would reject. Its refresh_catalog pass reuses this tree, prunes old
        // generations and conditionally saves titles for the whole spine.
        let catalog_generation = ps_db::write_reader_catalog(db, book, &self.catalog)?;
        ensure!(
            catalog_generation > plan.catalog_generation,
            "EPUB catalog generation did not advance"
        );
        let generation = if refresh_semantics || !self.sources_match(&sink, plan.generation)? {
            self.refresh_notes(&sink)?;
            finish_generation(&sink, self.link_count())?;
            plan.generation
                .checked_add(1)
                .context("EPUB generation overflow")?
        } else {
            // A catalog or title repair must leave live annotation IDs and ranges intact.
            self.refresh_catalog(&sink)?;
            clear_upgrade_job(&sink)?;
            plan.generation
        };
        self.validate_generation(&sink, generation, catalog_generation)?;
        Ok(EpubUpgrade::Upgraded)
    }

    // Check the rows that will actually be visible, including late trigger
    // changes. An auxiliary definition or an unavailable preview may have no
    // target. Neither is authority to infer a position in a different chapter.
    fn validate_generation(
        &self,
        sink: &Sink,
        generation: i64,
        catalog_generation: i64,
    ) -> Result<()> {
        let db = sink.db;
        let book = sink.id;
        let published = Plan::read(db, book)?;
        ensure!(
            published.generation == generation
                && published.catalog_generation == catalog_generation
                && !published.needed(),
            "incomplete EPUB publication"
        );
        let mut catalog = ps_db::read_reader_catalog(db, book)?.context("missing EPUB catalog")?;
        for node in &mut catalog.nodes {
            // End targets are derived on read and are not part of the V1 rows.
            node.end_target = None;
        }
        ensure!(catalog.nodes == self.catalog, "invalid EPUB catalog");
        for target in catalog.nodes.iter().filter_map(|n| n.target.as_ref()) {
            let dest = self
                .chapters
                .get(usize::try_from(target.chapter_index)?)
                .context("invalid EPUB catalog chapter")?;
            ensure!(target.chapter_key == dest.key, "invalid EPUB catalog key");
            if let Some(paragraph) = target.paragraph_index {
                let offset = usize::try_from(target.start_utf16.unwrap_or(0))?;
                ensure!(
                    dest.lines
                        .get(usize::try_from(paragraph)?)
                        .and_then(|line| byte(line, offset))
                        .is_some(),
                    "invalid EPUB catalog offset"
                );
            }
        }
        let mut stmt = db.prepare(
            "SELECT l.chapter_index,l.ordinal,l.paragraph_index,l.start_utf16,l.end_utf16,
                    l.image_occurrence,l.target_chapter,l.target_chapter_key,l.target_paragraph,
                    l.target_offset_utf16,l.target_occurrence,
                    s.book_id=l.book_id AND s.ordinal=l.chapter_index
                    AND l.source_range_start IS l.start_utf16
                    AND l.source_range_end IS coalesce(l.end_utf16,l.start_utf16)
                    AND (l.channel='navigation' OR d.definition_id IS NOT NULL)
                    AND l.target_start_utf16 IS l.target_offset_utf16
                    AND l.target_end_utf16 IS l.target_offset_utf16
                    AND (l.target_chapter IS NULL OR l.target_document_key=l.target_chapter_key)
                    AND (l.definition_id IS NULL OR
                        (d.document_key=l.target_document_key AND d.fragment IS l.target_fragment
                         AND d.target_chapter IS l.target_chapter
                         AND d.target_chapter_key IS l.target_chapter_key
                         AND d.target_paragraph IS l.target_paragraph
                         AND d.target_offset_utf16 IS l.target_offset_utf16))
                    AND (l.source_kind='image')=(l.image_occurrence IS NOT NULL)
                    AND (l.source_kind<>'image' OR
                        (x.paragraph_index=l.paragraph_index AND coalesce(x.offset_utf16,0)=l.start_utf16
                         AND EXISTS(SELECT 1 FROM epub_links a WHERE a.book_id=l.book_id
                            AND a.generation=l.generation AND a.link_id=x.target_ref_id
                            AND a.spine_id=l.spine_id AND a.image_occurrence=x.occurrence)))
             FROM epub_links l JOIN spine_items s ON s.id=l.spine_id
             LEFT JOIN epub_definitions d ON d.book_id=l.book_id AND d.generation=l.generation
                AND d.definition_id=l.definition_id
             LEFT JOIN spine_image_slots x ON x.spine_id=l.spine_id AND x.occurrence=l.image_occurrence
             WHERE l.book_id=? AND l.generation=?",
        )?;
        let mut rows = stmt.query(params![book, generation])?;
        let mut seen = HashSet::new();
        while let Some(row) = rows.next()? {
            let chapter: usize = row.get(0)?;
            let ordinal: usize = row.get(1)?;
            let ch = self
                .chapters
                .get(chapter)
                .context("invalid EPUB source chapter")?;
            let note = ch.notes.get(ordinal).context("invalid EPUB reference")?;
            let paragraph: usize = row.get(2)?;
            let start: usize = row.get(3)?;
            let end: Option<usize> = row.get(4)?;
            let line = ch
                .lines
                .get(paragraph)
                .context("invalid EPUB source paragraph")?;
            ensure!(
                row.get::<_, bool>(11)?
                    && seen.insert((chapter, ordinal))
                    && note.paragraph == paragraph
                    && note.start == start
                    && note.point == end.is_none()
                    && note.image == row.get::<_, Option<usize>>(5)?
                    && byte(line, start).is_some()
                    && end.is_none_or(|e| e >= start && byte(line, e).is_some()),
                "invalid EPUB reference mapping"
            );
            let target: Option<usize> = row.get(6)?;
            let key: Option<String> = row.get(7)?;
            let paragraph: Option<usize> = row.get(8)?;
            let offset: Option<usize> = row.get(9)?;
            let occurrence: Option<usize> = row.get(10)?;
            if let Some(index) = target {
                let dest = self
                    .chapters
                    .get(index)
                    .context("invalid EPUB target chapter")?;
                ensure!(key.as_ref() == Some(&dest.key), "invalid EPUB target key");
                if let Some(p) = paragraph {
                    ensure!(
                        dest.lines.get(p).and_then(|s| byte(s, offset?)).is_some(),
                        "invalid EPUB target offset"
                    );
                }
                if let Some(i) = occurrence {
                    ensure!(
                        dest.slots.iter().any(|(slot, _, _)| slot.occurrence == i),
                        "invalid EPUB target image"
                    );
                }
            }
            ensure!(
                paragraph.is_some() == offset.is_some()
                    && (target.is_some()
                        || (key.is_none() && paragraph.is_none() && occurrence.is_none())),
                "partial EPUB target"
            );
        }
        ensure!(seen.len() == self.link_count(), "missing EPUB reference");
        ensure!(!db.query_row(
            "SELECT EXISTS(SELECT 1 FROM epub_links WHERE book_id=?1 AND generation<>?2)
             OR EXISTS(SELECT 1 FROM epub_index_entries e
             LEFT JOIN epub_links l ON l.book_id=e.book_id AND l.generation=e.generation AND l.link_id=e.entry_id
             WHERE e.book_id=?1 AND (e.generation<>?2 OR l.definition_id IS NULL
               OR e.chapter_index<>l.chapter_index OR e.source_start_utf16 IS NOT l.source_range_start
               OR e.source_end_utf16 IS NOT l.source_range_end OR e.target_chapter IS NOT l.target_chapter
               OR e.target_chapter_key IS NOT l.target_chapter_key OR e.target_paragraph IS NOT l.target_paragraph
               OR e.target_offset_utf16 IS NOT l.target_offset_utf16 OR e.target_occurrence IS NOT l.target_occurrence))
             OR EXISTS(SELECT 1 FROM epub_definitions d WHERE d.book_id=?1 AND (d.generation<>?2 OR
               NOT EXISTS(SELECT 1 FROM epub_links l WHERE l.book_id=?1 AND l.generation=?2
                 AND l.definition_id=d.definition_id)))",
            params![book, generation], |r| r.get::<_,bool>(0),
        )?, "invalid EPUB definition or index");
        self.validate_definition_ranges(sink, generation)
    }

    // Ranges describe the definition body. Its start need not coincide with
    // the point anchor, and ambiguous candidates can span different chapters.
    fn validate_definition_ranges(&self, sink: &Sink, generation: i64) -> Result<()> {
        let mut stmt = sink.db.prepare(
            "SELECT r.chapter_index,r.chapter_key,r.start_paragraph,r.start_utf16,
                    r.end_paragraph,r.end_utf16,r.generation=?2 AND d.definition_id IS NOT NULL
             FROM epub_definition_ranges r LEFT JOIN epub_definitions d
               ON d.book_id=r.book_id AND d.generation=r.generation AND d.definition_id=r.definition_id
             WHERE r.book_id=?1",
        )?;
        let mut rows = stmt.query(params![sink.id, generation])?;
        while let Some(row) = rows.next()? {
            let dest = self
                .chapters
                .get(row.get::<_, usize>(0)?)
                .context("invalid EPUB definition chapter")?;
            let start: (usize, usize) = (row.get(2)?, row.get(3)?);
            let end: (usize, usize) = (row.get(4)?, row.get(5)?);
            ensure!(
                row.get::<_, bool>(6)?
                    && row.get::<_, String>(1)? == dest.key
                    && start < end
                    && [start, end].into_iter().all(|(p, offset)| {
                        dest.lines
                            .get(p)
                            .and_then(|line| byte(line, offset))
                            .is_some()
                    }),
                "invalid EPUB definition range"
            );
        }
        Ok(())
    }
}

/// Only a matching layout can describe this generation. Never relabel a stale
/// chapter digest or manifest during a semantic-only upgrade.
pub(super) fn stamp_presentation(sink: &Sink, links: usize) -> Result<()> {
    ensure!(
        sink.db.execute(
            "UPDATE publisher_books SET manifest=json_set(manifest,'$._links',?2)
             WHERE book_id=?1 AND json_extract(manifest,'$._inline')=?3
               AND json_extract(manifest,'$._classifier')=?4",
            params![
                sink.id,
                links,
                EPUB_CONTENT_VERSION,
                EPUB_CLASSIFIER_VERSION
            ],
        )? == 1,
        "incomplete EPUB presentation"
    );
    Ok(())
}

fn finish_generation(sink: &Sink, links: usize) -> Result<()> {
    let db = sink.db;
    let book = sink.id;
    ensure!(!db.is_autocommit());
    stamp_presentation(sink, links)?;
    ensure!(
        db.execute(
            "UPDATE local_books SET semantic_version=?2 WHERE id=?1 AND status!='taken_down'
           AND semantic_generation>0 AND (SELECT count(*) FROM epub_links l
             WHERE l.book_id=?1 AND l.generation=local_books.semantic_generation)=?3",
            params![book, EPUB_SEMANTIC_VERSION, links],
        )? == 1,
        "incomplete EPUB generation"
    );
    clear_upgrade_job(sink)
}

fn clear_upgrade_job(sink: &Sink) -> Result<()> {
    sink.db.execute(
        "DELETE FROM jobs WHERE id='epub-upgrade:'||? AND kind='migrate'",
        [sink.id],
    )?;
    Ok(())
}

enum Edit {
    Mark(String, V, String),
    Bookmark(String, V),
    Progress(bool, V),
}
impl Edit {
    fn apply(self, db: &Connection, book: &str) -> Result<()> {
        match self {
            Self::Mark(id, v, q) => {
                db.execute("UPDATE marks SET locator_json=?,quote=CASE WHEN quote IS NULL THEN NULL ELSE ? END WHERE id=? AND book_id=?",params![v.to_string(),q,id,book])?;
            }
            Self::Bookmark(id, v) => {
                db.execute("INSERT INTO preferences(target_kind,target_id,key,value_json) VALUES('book',?,?,?)
              ON CONFLICT(scope_key,target_kind,target_id,key) DO UPDATE SET value_json=excluded.value_json,revision=preferences.revision+1",params![book,format!("bookmark.locator:{id}"),v.to_string()])?;
            }
            Self::Progress(false, v) => {
                db.execute(
                    "UPDATE reading_progress SET current_locator=? WHERE book_id=?",
                    params![v.to_string(), book],
                )?;
            }
            Self::Progress(true, v) => {
                let point: ps_db::TextLocator = serde_json::from_value(v.clone())?;
                db.execute("UPDATE reading_progress SET furthest_locator=?,furthest_index=?,furthest_offset=? WHERE book_id=?",params![v.to_string(),point.chapter_index,ps_db::pack_locator_offset(point.paragraph_index,point.offset_utf16),book])?;
            }
        }
        Ok(())
    }
}

struct Reflow<'a> {
    old: &'a [String],
    new: &'a [String],
    before: Vec<usize>,
    after: Vec<usize>,
    images: HashMap<usize, (usize, usize)>,
    removed: Vec<RemovedIcon>,
}
fn visible(lines: &[String]) -> impl Iterator<Item = char> + '_ {
    lines
        .iter()
        .flat_map(|s| s.chars())
        .filter(|c| !c.is_whitespace())
}
fn starts(lines: &[String]) -> Vec<usize> {
    let mut total = 0;
    lines
        .iter()
        .map(|s| {
            let start = total;
            total += visible_len(s);
            start
        })
        .collect()
}
struct RemovedIcon {
    // Non-whitespace scalar index in the old chapter, not a UTF-16 offset.
    old_pos: usize,
    target: (usize, usize),
}

/// A run of identical markers can contain real text on either side of an icon.
/// Compare the entire run, consuming each DOM point at most once. If only part
/// of an ambiguous run disappeared we cannot safely choose a user's anchor.
fn align_legacy_note_icons(
    old: &[String],
    ch: &Chapter,
    starts: &[usize],
) -> Option<Vec<RemovedIcon>> {
    let mut points = Vec::new();
    for note in &ch.notes {
        if note.image.is_none() && !note.point {
            continue;
        }
        let line = ch.lines.get(note.paragraph)?;
        let cut = byte(line, note.start)?;
        let pos = starts[note.paragraph] + visible_len(&line[..cut]);
        points.push((pos, note.paragraph, note.start));
    }
    points.sort_unstable();
    let mut before = visible(old).peekable();
    let mut after = visible(&ch.lines).peekable();
    let mut removed = Vec::new();
    let mut pos = 0;
    while let Some(c) = before.next() {
        if c != '※' {
            if after.next()? != c {
                return None;
            }
            pos += 1;
            continue;
        }
        let mut count = 1usize;
        while before.next_if_eq(&'※').is_some() {
            count += 1;
        }
        let start = pos;
        while after.next_if_eq(&'※').is_some() {
            count = count.checked_sub(1)?;
            pos += 1;
        }
        if count == 0 {
            continue;
        }
        let left = points.partition_point(|p| p.0 < start);
        let right = points.partition_point(|p| p.0 <= pos);
        if right - left != count {
            return None;
        }
        for &(at, paragraph, offset) in &points[left..right] {
            removed.push(RemovedIcon {
                old_pos: at + removed.len(),
                target: (paragraph, offset),
            });
        }
    }
    after.next().is_none().then_some(removed)
}

fn visible_len(s: &str) -> usize {
    s.chars().filter(|c| !c.is_whitespace()).count()
}
fn byte(s: &str, offset: usize) -> Option<usize> {
    let mut units = 0;
    for (i, c) in s.char_indices() {
        if units == offset {
            return Some(i);
        }
        units += c.len_utf16();
    }
    (units == offset).then_some(s.len())
}
fn coord(v: &V, k: &str) -> Option<usize> {
    v[k].as_u64()?.try_into().ok()
}

fn in_chapter(v: &V, index: usize, key: &str) -> bool {
    coord(v, "paragraphIndex").is_some()
        && match coord(v, "chapterIndex") {
            Some(i) => i == index,
            None => v["chapterKey"].as_str() == Some(key),
        }
}

impl<'a> Reflow<'a> {
    fn new(old: &'a [String], ch: &'a Chapter) -> Option<Self> {
        let new = &ch.lines;
        if new.is_empty() {
            return None;
        }
        let before = starts(old);
        let after = starts(new);
        let removed = if visible(old).eq(visible(new)) {
            Vec::new()
        } else {
            align_legacy_note_icons(old, ch, &after)?
        };
        // Legacy all-block imports have one empty paragraph per image occurrence.
        // A retained illustration and the following text share a character offset.
        let mut images = HashMap::new();
        let blanks = old.iter().enumerate().filter(|(_, s)| s.is_empty());
        if blanks.clone().count() == ch.slots.len() {
            for ((p, _), (slot, _, _)) in blanks.zip(&ch.slots) {
                images.insert(p, (slot.paragraph, slot.offset_utf16.unwrap_or(0)));
            }
        } else {
            // In mixed imports an inline occurrence has no blank of its own.
            // Keep a retained illustration at its paragraph, not the following
            // text with the same visible index. Require matching boundaries.
            let blocks = ch.slots.iter().filter(|(s, _, _)| s.offset_utf16.is_none());
            if blanks.clone().count() == blocks.clone().count() {
                for ((p, _), (slot, _, _)) in blanks.zip(blocks) {
                    let skipped = removed.partition_point(|icon| icon.old_pos < before[p]);
                    if before[p] - skipped == *after.get(slot.paragraph)? {
                        images.insert(p, (slot.paragraph, 0));
                    }
                }
            }
        }
        Some(Self {
            old,
            new,
            before,
            after,
            images,
            removed,
        })
    }
    fn point(&self, p: usize, offset: usize) -> Option<(usize, usize)> {
        let line = self.old.get(p)?;
        let cut = byte(line, offset)?;
        if let Some(image) = self.images.get(&p) {
            return Some(*image);
        }
        let raw_pos = self.before[p] + visible_len(&line[..cut]);
        let skipped = self.removed.partition_point(|icon| icon.old_pos < raw_pos);
        // Both edges of an old placeholder collapse to the very same DOM
        // point, including when the paragraph now contains only an image.
        if line[cut..].starts_with('※')
            && let Some(icon) = self.removed.get(skipped).filter(|i| i.old_pos == raw_pos)
        {
            return Some(icon.target);
        }
        if line[..cut].ends_with('※') && skipped > 0 {
            let icon = &self.removed[skipped - 1];
            if icon.old_pos + 1 == raw_pos {
                return Some(icon.target);
            }
        }
        let pos = raw_pos - skipped;
        let end = cut == line.len() && cut > 0;
        let target = self
            .after
            .partition_point(|&n| n <= pos - usize::from(end && pos > 0))
            .saturating_sub(1);
        let text = &self.new[target];
        if self.before[p].checked_sub(skipped) == Some(self.after[target]) && line == text {
            return Some((target, offset));
        }
        let local = pos - self.after[target];
        let i = text
            .char_indices()
            .filter(|(_, c)| !c.is_whitespace())
            .nth(local)
            .map_or(text.len(), |(i, _)| i);
        Some((target, text[..i].encode_utf16().count()))
    }
    fn move_point(&self, v: &mut V) -> Option<()> {
        let paragraph = coord(v, "paragraphIndex")?;
        let (p, o) = self.point(
            paragraph,
            coord(v, "startUtf16")
                .or_else(|| coord(v, "offsetUtf16"))
                .or_else(|| coord(v, "offset"))
                .unwrap_or(0),
        )?;
        if let Some(end) = coord(v, "endUtf16") {
            let (last, end) = self.point(paragraph, end)?;
            if last != p || end < o {
                return None;
            }
            v["endUtf16"] = json!(end);
        }
        v["paragraphIndex"] = json!(p);
        v["offsetUtf16"] = json!(o);
        for k in ["startUtf16", "offset"] {
            if v.get(k).is_some() {
                v[k] = json!(o);
            }
        }
        Some(())
    }

    // Derive a new quote only from an exact old selection. A global search
    // for the old marker could anchor a highlight to unrelated printed text.
    fn mapped_quote<'q>(&self, span: &V, q: &'q str) -> Option<Cow<'q, str>> {
        if self.removed.is_empty() || !q.contains('※') {
            return Some(Cow::Borrowed(q));
        }
        let p = coord(span, "paragraphIndex")?;
        let line = self.old.get(p)?;
        let start = coord(span, "startUtf16")?;
        let cut = byte(line, start)?;
        if !line[cut..].starts_with(q)
            || coord(span, "endUtf16").is_some_and(|end| end != start + q.encode_utf16().count())
        {
            return None;
        }
        let mut pos = self.before[p] + visible_len(&line[..cut]);
        let mut next = self.removed.partition_point(|icon| icon.old_pos < pos);
        let mut text = String::with_capacity(q.len());
        for c in q.chars() {
            if c == '※'
                && self
                    .removed
                    .get(next)
                    .is_some_and(|icon| icon.old_pos == pos)
            {
                next += 1;
            } else {
                text.push(c);
            }
            pos += usize::from(!c.is_whitespace());
        }
        Some(Cow::Owned(text))
    }

    fn range(&self, span: &V, q: &str) -> Option<(usize, usize, usize)> {
        // A unique quote cannot legitimize an offset inside a surrogate pair.
        let line = self.old.get(coord(span, "paragraphIndex")?)?;
        for field in ["startUtf16", "endUtf16"] {
            if !span[field].is_null() {
                byte(line, coord(span, field)?)?;
            }
        }
        let mapped = self.mapped_quote(span, q)?;
        let q = mapped.as_ref();
        let exact = |p: usize, b: usize| {
            let text = self.new.get(p)?;
            let rest = text.get(b..)?;
            if !rest.starts_with(q) {
                return None;
            }
            let start = text[..b].encode_utf16().count();
            Some((p, start, start + q.encode_utf16().count()))
        };
        if let Some(start) = coord(span, "startUtf16")
            && let Some((p, o)) = self.point(coord(span, "paragraphIndex")?, start)
            && let Some(hit) = exact(p, byte(&self.new[p], o)?)
        {
            return Some(hit);
        }
        if matches!(mapped, Cow::Owned(_)) {
            return None;
        }
        let pre = span["prefix"].as_str().unwrap_or_default();
        let post = span["suffix"].as_str().unwrap_or_default();
        if let Some((p, b)) = restore::only_hit(self.new, &format!("{pre}{q}{post}")) {
            return exact(p, b + pre.len());
        }
        let (p, b) = restore::only_hit(self.new, q)?;
        exact(p, b)
    }
    fn mark(&self, v: &mut V, quote: &mut String) -> Option<()> {
        if quote.is_empty() {
            return self.move_point(v);
        }
        let mut ranges: Vec<(usize, usize, usize)> = vec![];
        if let Some(spans) = v["spans"].as_array().filter(|s| s.len() > 1) {
            restore::same_spans(v, quote, self.old)?;
            for span in spans {
                let text = &self.old[coord(span, "paragraphIndex")?];
                let q = &text[byte(text, coord(span, "startUtf16")?)?
                    ..byte(text, coord(span, "endUtf16")?)?];
                let (p, a, b) = self.range(span, q)?;
                if let Some(last) = ranges.last_mut()
                    && last.0 == p
                {
                    if last.2 > a
                        || !self.new[p][byte(&self.new[p], last.2)?..byte(&self.new[p], a)?]
                            .trim()
                            .is_empty()
                    {
                        return None;
                    }
                    last.2 = b;
                } else {
                    ranges.push((p, a, b));
                }
            }
        } else {
            ranges.push(self.range(v, quote)?);
        }
        if ranges.iter().any(|&(_, a, b)| a < b) {
            ranges.retain(|&(_, a, b)| a < b);
        } else {
            // A note on the icon alone is now a point at the image.
            ranges.truncate(1);
        }
        let mut parts = vec![];
        let mut spans = vec![];
        for (p, a, b) in ranges {
            let text = &self.new[p];
            let i = byte(text, a)?;
            let j = byte(text, b)?;
            parts.push(&text[i..j]);
            let prefix = txt::quote_context(text[..i].chars().rev())
                .chars()
                .rev()
                .collect::<String>();
            spans.push(json!({"paragraphIndex":p,"startUtf16":a,"endUtf16":b,"prefix":prefix,"suffix":txt::quote_context(text[j..].chars())}));
        }
        *quote = parts.join("\n");
        v["exact"] = json!(quote);
        for k in ["offsetUtf16", "offset"] {
            if v.get(k).is_some() {
                v[k] = spans[0]["startUtf16"].clone();
            }
        }
        for k in [
            "paragraphIndex",
            "startUtf16",
            "endUtf16",
            "prefix",
            "suffix",
        ] {
            v[k] = spans[0][k].clone();
        }
        if spans.len() > 1 {
            v["spans"] = V::Array(spans);
        } else {
            v.as_object_mut()?.remove("spans");
        }
        Some(())
    }

    fn plan(
        &self,
        db: &Connection,
        book: &str,
        index: usize,
        key: &str,
    ) -> Result<Option<Vec<Edit>>> {
        let mut edits = Vec::new();
        let mut marks=db.prepare("SELECT id,locator_json,quote FROM marks WHERE book_id=? AND locator_json IS NOT NULL AND anchor_state='anchored'")?;
        let mut rows = marks.query([book])?;
        while let Some(row) = rows.next()? {
            let mut v = serde_json::from_str::<V>(row.get_ref(1)?.as_str()?)
                .context("invalid EPUB mark locator")?;
            if !in_chapter(&v, index, key) {
                continue;
            }
            v["chapterIndex"] = json!(index);
            let mut quote = row
                .get::<_, Option<String>>(2)?
                .unwrap_or_else(|| v["exact"].as_str().unwrap_or_default().into());
            if self.mark(&mut v, &mut quote).is_none() {
                return Ok(None);
            }
            edits.push(Edit::Mark(row.get(0)?, v, quote));
        }
        let mut bookmarks=db.prepare("SELECT b.id,l.value_json,b.chapter_key FROM bookmarks b LEFT JOIN preferences l
            ON l.target_kind='book' AND l.target_id=b.book_id AND l.key='bookmark.locator:'||b.id WHERE b.book_id=? AND b.chapter_index=?")?;
        let mut rows = bookmarks.query(params![book, index])?;
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            let mut v = row
                .get::<_, Option<String>>(1)?
                .map(|s| serde_json::from_str::<V>(&s))
                .transpose()
                .context("invalid EPUB bookmark locator")?
                .unwrap_or_default();
            if coord(&v, "paragraphIndex").is_none() {
                let mut parts = id.splitn(4, ':');
                let (Some("rb"), Some(p), Some(o), Some(_)) =
                    (parts.next(), parts.next(), parts.next(), parts.next())
                else {
                    continue;
                };
                let (Ok(p), Ok(o)) = (p.parse::<usize>(), o.parse::<usize>()) else {
                    continue;
                };
                v = json!({"paragraphIndex":p,"offsetUtf16":o});
            }
            v["chapterIndex"] = json!(index);
            v["chapterKey"] = json!(row.get::<_, String>(2)?);
            if self.move_point(&mut v).is_none() {
                return Ok(None);
            }
            edits.push(Edit::Bookmark(id, v));
        }
        if let Some(pair) = db
            .query_row(
                "SELECT current_locator,furthest_locator FROM reading_progress WHERE book_id=?",
                [book],
                |r| Ok([r.get::<_, Option<String>>(0)?, r.get(1)?]),
            )
            .optional()?
        {
            for (i, s) in pair.iter().enumerate() {
                let Some(raw) = s else {
                    continue;
                };
                let mut v =
                    serde_json::from_str::<V>(raw).context("invalid EPUB progress locator")?;
                if !in_chapter(&v, index, key) {
                    continue;
                }
                v["chapterIndex"] = json!(index);
                if v["chapterKey"].is_null() {
                    v["chapterKey"] = json!(key);
                }
                if self.move_point(&mut v).is_none() {
                    return Ok(None);
                }
                edits.push(Edit::Progress(i == 1, v));
            }
        }
        Ok(Some(edits))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use zip::{ZipWriter, write::SimpleFileOptions};

    struct Legacy {
        p: Partition,
        account: Partition,
        id: String,
        path: PathBuf,
        _dir: tempfile::TempDir,
    }

    impl Legacy {
        fn open() -> Result<Self> {
            let dir = tempfile::tempdir()?;
            let mut p = Partition::open(&dir.path().join("db"), "device")?;
            let library = dir.path().join("books");
            fs::create_dir(&library)?;
            let path = library.join("legacy.epub");
            let mut zip = ZipWriter::new(File::create(&path)?);
            for (name, content) in [
                (
                    "book.opf",
                    "<package><manifest><item id='a' href='chapter.xhtml'/><item id='b' href='notes.xhtml'/><item id='nav' href='nav.xhtml' properties='nav' media-type='application/xhtml+xml'/></manifest><spine><itemref idref='a'/><itemref idref='b'/></spine></package>",
                ),
                (
                    "nav.xhtml",
                    "<html xmlns:epub='http://www.idpf.org/2007/ops'><body><nav epub:type='toc'><ol><li><a href='chapter.xhtml'>第一章</a><ol><li><a href='notes.xhtml'>注释</a></li></ol></li></ol></nav></body></html>",
                ),
                (
                    "chapter.xhtml",
                    "<html><body><p>𠮷abcdef<a role='doc-noteref' href='notes.xhtml#fn1'>1</a></p></body></html>",
                ),
                (
                    "notes.xhtml",
                    "<html><body><aside role='doc-footnote' id='fn1'><p>Explanation</p></aside></body></html>",
                ),
            ] {
                zip.start_file(name, SimpleFileOptions::default())?;
                zip.write_all(content.as_bytes())?;
            }
            zip.finish()?;
            let id = import(&mut p, &path, Mode::Link)?;
            ensure!(!EpubUpgrade::needed(&p.db, &id)?);
            p.db.execute_batch(
                r#"UPDATE local_books SET semantic_version=2;
                   UPDATE spine_items SET content_version=4,paragraphs_json='["𠮷a","bcdef1"]',
                      paragraphs_blob=NULL WHERE ordinal=0;
                   UPDATE publisher_books SET manifest=json_set(manifest,'$._classifier',1,'$._inline',4);
                   DELETE FROM pending_fts_index;
                   INSERT INTO bookmarks SELECT 'rb:1:1:test',id,0,'chapter.xhtml','chapter','bc',1 FROM local_books;
                   INSERT INTO marks(id,book_id,kind,locator_json,quote,note,updated_at)
                   SELECT 'mark',id,'highlight','{"chapterIndex":0,"paragraphIndex":1,"startUtf16":1,"endUtf16":3}',
                     'cd','keep',17 FROM local_books;"#,
            )?;
            let account = Partition::open(&dir.path().join("account"), "acct:reader")?;
            account.db.execute(
                r#"INSERT INTO remote_cache(kind,remote_ref,root_ref,payload_json)
                   VALUES('bubble','shared',?,'{"chapterIndex":0,"paragraphIndex":-1}')"#,
                [&id],
            )?;
            p.save_locator(
                &id,
                &ps_db::TextLocator {
                    chapter_index: 0,
                    chapter_key: "chapter.xhtml".into(),
                    paragraph_index: 1,
                    offset_utf16: 1,
                },
                Some(55.0),
            )?;
            Ok(Self {
                p,
                account,
                id,
                path,
                _dir: dir,
            })
        }

        fn current() -> Result<Self> {
            let b = Self::open()?;
            upgrade_epub(&b.p, &b.id, &mut File::open(&b.path)?)?;
            b.p.db.execute_batch(
                "DELETE FROM pending_fts_index;
                 CREATE TEMP TRIGGER protect_content BEFORE UPDATE OF
                     content_version,content_digest,paragraphs_json,paragraphs_blob,html ON spine_items
                 BEGIN SELECT RAISE(ABORT,'unexpected content update'); END;",
            )?;
            Ok(b)
        }

        fn assert_intact(&self) -> Result<()> {
            assert!(self.p.db.is_autocommit());
            assert!(self.p.db.query_row(
                "SELECT availability='ready' AND semantic_version=2 AND semantic_generation=1
                 AND (SELECT content_version=4 FROM spine_items WHERE book_id=?1 AND ordinal=0)
                 AND (SELECT count(*)=1 FROM epub_links WHERE generation=1)
                 AND (SELECT count(*)=1 FROM epub_definitions WHERE generation=1)
                 AND (SELECT catalog_generation=1 FROM reader_catalog_state WHERE book_id=?1)
                 AND NOT EXISTS(SELECT 1 FROM reader_toc_nodes WHERE generation<>1)
                 AND NOT EXISTS(SELECT 1 FROM epub_definition_ranges WHERE generation<>1)
                 AND (SELECT count(*)=1 FROM bookmarks) AND NOT EXISTS(SELECT 1 FROM preferences
                   WHERE key='bookmark.locator:rb:1:1:test')
                 AND (SELECT note='keep' AND quote='cd' AND updated_at=17 AND json_extract(locator_json,'$.paragraphIndex')=1
                      FROM marks WHERE id='mark')
                 AND (SELECT json_extract(current_locator,'$.paragraphIndex')=1
                      AND json_extract(furthest_locator,'$.paragraphIndex')=1 FROM reading_progress WHERE book_id=?1)
                 AND NOT EXISTS(SELECT 1 FROM pending_fts_index) FROM local_books WHERE id=?1",
                [&self.id], |r|r.get::<_,bool>(0),
            )?);
            Ok(())
        }
    }

    #[test]
    fn failed_publish_and_invalid_mapping_restore_reader_state() -> Result<()> {
        let b = Legacy::open()?;
        for damage in [
            "SELECT RAISE(ABORT,'late failure')",
            "UPDATE epub_links SET start_utf16=1,source_range_start=1 WHERE generation=NEW.semantic_generation",
            "DELETE FROM epub_definitions WHERE generation=NEW.semantic_generation",
            "UPDATE epub_links SET target_chapter=17 WHERE generation=NEW.semantic_generation",
            "UPDATE epub_links SET target_end_utf16=target_offset_utf16+1 WHERE generation=NEW.semantic_generation",
            "INSERT OR REPLACE INTO epub_definition_ranges(
                 book_id,generation,definition_id,ordinal,chapter_index,chapter_key,
                 start_paragraph,start_utf16,end_paragraph,end_utf16,evidence)
             SELECT book_id,generation,definition_id,0,0,'chapter.xhtml',0,1,0,2,'explicit_container'
             FROM epub_definitions WHERE generation=NEW.semantic_generation",
        ] {
            b.p.db.execute_batch(&format!(
                "CREATE TEMP TRIGGER damage AFTER UPDATE OF semantic_generation ON local_books BEGIN {damage}; END;"
            ))?;
            let mut observed = Vec::new();
            let result =
                upgrade_epub_prioritized(&b.p, &b.id, &mut File::open(&b.path)?, None, |i| {
                    observed.push(i)
                });
            assert!(result.is_err(), "{damage}");
            assert!(observed.is_empty());
            b.assert_intact()?;
            b.p.db.execute_batch("DROP TRIGGER damage")?;
        }
        Ok(())
    }

    #[test]
    fn missing_source_keeps_book_readable_and_retry_is_idempotent() -> Result<()> {
        let mut b = Legacy::open()?;
        let folder = b.path.parent().unwrap();
        let original = b.path.with_extension("bak");
        fs::rename(&b.path, &original)?;
        scan_report(&mut b.p, folder, false)?;
        assert_eq!(
            EpubUpgrade::run(&b.p, &b.id, None, None, |_| panic!())?,
            EpubUpgrade::SourceRequired
        );
        b.assert_intact()?;
        assert_eq!(
            ps_db::content::read_chapter_content(&b.p.db, &format!("{}-0", b.id))?.paragraphs,
            ["𠮷a", "bcdef1"]
        );
        assert!(b.p.db.query_row(
            "SELECT count(*)=1 FROM jobs WHERE kind='migrate' AND phase='source_required'",
            [],
            |r| r.get::<_, bool>(0)
        )?);
        fs::rename(&original, &b.path)?;
        let report = scan_report(&mut b.p, folder, false)?;
        assert!(report.failures.is_empty(), "{:?}", report.failures);
        let changes = b.p.db.total_changes();
        let mut file = File::open(&b.path)?;
        assert_eq!(
            EpubUpgrade::run(&b.p, &b.id, Some(&mut file), None, |_| panic!())?,
            EpubUpgrade::Current
        );
        assert_eq!(file.stream_position()?, 0);
        assert_eq!(b.p.db.total_changes(), changes);
        assert!(b.p.db.query_row(
            "SELECT semantic_generation=2 AND semantic_version=4
             AND NOT EXISTS(SELECT 1 FROM jobs WHERE phase='source_required')
             AND (SELECT count(*)=2 FROM spine_items WHERE content_version=5)
             AND (SELECT count(*)=1 FROM epub_links WHERE generation=2)
             AND (SELECT count(*)=1 FROM pending_fts_index)
             AND (SELECT json_extract(value_json,'$.offsetUtf16')=4 FROM preferences WHERE key='bookmark.locator:rb:1:1:test')
             AND (SELECT json_extract(locator_json,'$.startUtf16')=4 AND note='keep' AND quote='cd' AND updated_at=17 FROM marks WHERE id='mark')
             AND (SELECT json_extract(current_locator,'$.offsetUtf16')=4 AND json_extract(furthest_locator,'$.offsetUtf16')=4 FROM reading_progress)
             FROM local_books WHERE id=?",
            [&b.id],|r|r.get::<_,bool>(0),
        )?);
        Ok(())
    }

    #[test]
    fn v3_same_digest_replaces_stale_titles_and_logical_catalog() -> Result<()> {
        let b = Legacy::current()?;
        let db = &b.p.db;
        let before = ps_db::read_reader_catalog(db, &b.id)?.unwrap();
        assert!(!before.nodes.is_empty());
        db.execute_batch(
            "UPDATE local_books SET semantic_version=3;
             UPDATE spine_items SET title='𠮷abcdef',title_meta_json=json_object(
                 'source','opening','navigationTitle','𠮷abcdef') WHERE ordinal=0;
             UPDATE reader_toc_nodes SET title='stale';",
        )?;
        let plan = Plan::read(db, &b.id)?;
        assert!(plan.refresh_semantics && plan.refresh_catalog_and_titles);
        assert!(!plan.refresh_content && !plan.refresh_images && plan.chapters.is_empty());
        upgrade_epub(&b.p, &b.id, &mut File::open(&b.path)?)?;
        let after = ps_db::read_reader_catalog(db, &b.id)?.unwrap();
        assert_eq!(after.generation, before.generation + 1);
        assert_eq!(after.nodes, before.nodes);
        assert!(db.query_row(
            "SELECT title='第一章' AND json_extract(title_meta_json,'$.navigationTitle')=title
                 AND json_extract(title_meta_json,'$.source') IN ('toc','nav','ncx')
                 AND NOT EXISTS(SELECT 1 FROM pending_fts_index)
                 AND NOT EXISTS(SELECT 1 FROM reader_toc_nodes WHERE generation<>?2)
             FROM spine_items WHERE book_id=?1 AND ordinal=0",
            params![b.id, after.generation],
            |row| row.get::<_, bool>(0),
        )?);
        assert!(!EpubUpgrade::needed(db, &b.id)?);
        Ok(())
    }

    #[test]
    fn v3_point_targets_survive_v4_definition_ranges() -> Result<()> {
        let b = Legacy::current()?;
        let db = &b.p.db;
        db.execute_batch(
            "UPDATE local_books SET semantic_version=3;
             DELETE FROM epub_definition_ranges;
             CREATE TEMP TRIGGER no_rewrite BEFORE UPDATE ON spine_items
             BEGIN SELECT RAISE(ABORT,'chapter rewritten'); END;",
        )?;
        let plan = Plan::read(db, &b.id)?;
        assert!(plan.refresh_semantics && !plan.refresh_catalog_and_titles);
        upgrade_epub(&b.p, &b.id, &mut File::open(&b.path)?)?;
        assert!(db.query_row(
            "SELECT EXISTS(SELECT 1 FROM epub_links l
             JOIN epub_definition_ranges r USING(book_id,generation,definition_id)
             JOIN local_books b ON b.id=l.book_id AND b.semantic_generation=l.generation
             WHERE b.id=? AND b.semantic_version=4 AND l.target_offset_utf16 IS NOT NULL
               AND l.target_start_utf16 IS l.target_offset_utf16
               AND l.target_end_utf16 IS l.target_offset_utf16
               AND (r.start_paragraph,r.start_utf16)<(r.end_paragraph,r.end_utf16))",
            [&b.id],
            |row| row.get::<_, bool>(0),
        )?);
        assert!(!EpubUpgrade::needed(db, &b.id)?);
        Ok(())
    }

    #[test]
    fn catalog_version_zero_and_missing_nodes_independently_require_upgrade() -> Result<()> {
        let b = Legacy::current()?;
        let db = &b.p.db;
        for damage in [
            "UPDATE reader_catalog_state SET catalog_version=0",
            "DELETE FROM reader_toc_nodes",
            "DELETE FROM reader_catalog_state",
            "UPDATE spine_items SET title_meta_json=json_set(title_meta_json,'$.source','opening')",
        ] {
            db.execute_batch(damage)?;
            let plan = Plan::read(db, &b.id)?;
            assert!(plan.needed() && plan.refresh_catalog_and_titles, "{damage}");
            assert!(!plan.refresh_semantics && plan.chapters.is_empty());
            assert_eq!(
                EpubUpgrade::run(&b.p, &b.id, None, None, |_| panic!())?,
                EpubUpgrade::SourceRequired
            );
            upgrade_epub(&b.p, &b.id, &mut File::open(&b.path)?)?;
            assert!(!EpubUpgrade::needed(db, &b.id)?);
            assert!(db.query_row(
                "SELECT NOT EXISTS(SELECT 1 FROM pending_fts_index)
                    AND NOT EXISTS(SELECT 1 FROM jobs WHERE phase='source_required')",
                [],
                |row| row.get::<_, bool>(0),
            )?);
        }
        Ok(())
    }

    #[test]
    fn unchanged_file_scan_and_semantic_only_upgrade_skip_current_chapters() -> Result<()> {
        let mut b = Legacy::open()?;
        let folder = b.path.parent().unwrap();
        let report = scan_report(&mut b.p, folder, false)?;
        assert!(
            report.changed && report.imported.is_empty(),
            "{:?}",
            report.failures
        );
        b.p.db.execute_batch(
            "UPDATE local_books SET semantic_version=2 WHERE source_kind='local';
             CREATE TEMP TRIGGER no_rewrite BEFORE UPDATE ON spine_items BEGIN SELECT RAISE(ABORT,'chapter rewritten'); END;",
        )?;
        let mut order = Vec::new();
        upgrade_epub_prioritized(&b.p, &b.id, &mut File::open(&b.path)?, Some(1), |i| {
            assert!(b.p.db.is_autocommit());
            order.push(i);
        })?;
        assert_eq!(order, [1, 0]);
        assert!(!EpubUpgrade::needed(&b.p.db, &b.id)?);
        assert!(EpubUpgrade::run(&b.account, &b.id, None, None, |_| panic!()).is_err());
        assert!(b.account.db.query_row(
            "SELECT json_extract(payload_json,'$.paragraphIndex')=-1 FROM remote_cache WHERE root_ref=?",
            [&b.id], |row|row.get::<_,bool>(0),
        )?);
        Ok(())
    }
}
