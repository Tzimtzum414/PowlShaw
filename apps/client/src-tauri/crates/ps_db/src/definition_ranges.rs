//! Exact EPUB definition spans. Coordinates are chapter-local, half-open UTF-16 ranges.
use anyhow::{Result, ensure};
use rusqlite::{Connection, Row, params};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DefinitionRangeRow {
    pub book_id: String,
    pub generation: i64,
    pub definition_id: String,
    pub ordinal: i64,
    pub chapter_key: String,
    pub chapter_index: i64,
    pub start_paragraph_index: i64,
    pub start_utf16: i64,
    pub end_paragraph_index: i64,
    pub end_utf16: i64,
    pub evidence: String,
    pub hide_eligible: bool,
}

/// Import input. Only the importer can attest confirmation and source-text safety
/// (including actual paragraph lengths and UTF-16 boundaries). JSON grants neither.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DefinitionRange {
    #[serde(flatten)]
    pub row: DefinitionRangeRow,
    #[serde(skip)]
    pub confirmed: bool,
    #[serde(skip)]
    pub safe: bool,
}

// The reader represents all of these SQLite integers as JavaScript numbers.
fn valid_index(value: i64) -> bool {
    (0..=9_007_199_254_740_991).contains(&value)
}

fn check_scope(book_id: &str, generation: i64) -> Result<()> {
    ensure!(!book_id.trim().is_empty(), "missing book id");
    ensure!(valid_index(generation), "invalid semantic generation");
    Ok(())
}

impl DefinitionRangeRow {
    fn start(&self) -> (i64, i64) {
        (self.start_paragraph_index, self.start_utf16)
    }

    fn end(&self) -> (i64, i64) {
        (self.end_paragraph_index, self.end_utf16)
    }

    fn validate(&self) -> Result<()> {
        ensure!(
            !self.definition_id.trim().is_empty(),
            "missing definition id"
        );
        ensure!(!self.chapter_key.trim().is_empty(), "missing chapter key");
        ensure!(
            [
                self.ordinal,
                self.chapter_index,
                self.start_paragraph_index,
                self.start_utf16,
                self.end_paragraph_index,
                self.end_utf16,
            ]
            .into_iter()
            .all(valid_index),
            "invalid definition range coordinate"
        );
        ensure!(
            self.start() < self.end(),
            "empty or reversed definition range"
        );
        ensure!(
            matches!(
                self.evidence.as_str(),
                "explicit_container" | "reciprocal_anchor" | "bounded_marker"
            ),
            "invalid definition range evidence"
        );
        Ok(())
    }

    fn from_row(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            book_id: row.get(0)?,
            generation: row.get(1)?,
            definition_id: row.get(2)?,
            ordinal: row.get(3)?,
            chapter_key: row.get(4)?,
            chapter_index: row.get(5)?,
            start_paragraph_index: row.get(6)?,
            start_utf16: row.get(7)?,
            end_paragraph_index: row.get(8)?,
            end_utf16: row.get(9)?,
            evidence: row.get(10)?,
            hide_eligible: row.get::<_, i64>(11)? == 1,
        })
    }
}

const SELECT_RANGES: &str =
    "SELECT book_id,generation,definition_id,ordinal,chapter_key,chapter_index,
            start_paragraph,start_utf16,end_paragraph,end_utf16,evidence,hide_eligible
     FROM epub_definition_ranges WHERE book_id=?1 AND generation=?2";

pub fn definition_ranges_for_definition(
    db: &Connection,
    book_id: &str,
    generation: i64,
    definition_id: &str,
) -> Result<Vec<DefinitionRangeRow>> {
    check_scope(book_id, generation)?;
    ensure!(!definition_id.trim().is_empty(), "missing definition id");
    let mut stmt = db.prepare_cached(&format!(
        "{SELECT_RANGES} AND definition_id=?3 ORDER BY ordinal"
    ))?;
    let rows = stmt.query_map(
        params![book_id, generation, definition_id],
        DefinitionRangeRow::from_row,
    )?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

/// Source order, with deterministic ties for spans shared by different definitions.
pub fn definition_ranges_for_chapter(
    db: &Connection,
    book_id: &str,
    generation: i64,
    chapter_index: i64,
) -> Result<Vec<DefinitionRangeRow>> {
    check_scope(book_id, generation)?;
    ensure!(valid_index(chapter_index), "invalid chapter index");
    let mut stmt = db.prepare_cached(&format!(
        "{SELECT_RANGES} AND chapter_index=?3
         ORDER BY start_paragraph,start_utf16,end_paragraph,end_utf16,definition_id,ordinal"
    ))?;
    let rows = stmt.query_map(
        params![book_id, generation, chapter_index],
        DefinitionRangeRow::from_row,
    )?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

/// Insert one book generation atomically, even inside an import transaction.
/// Existing ordinals are never overwritten. An empty batch leaves the scope intact.
pub fn insert_definition_ranges(
    db: &Connection,
    book_id: &str,
    generation: i64,
    ranges: &[DefinitionRange],
) -> Result<usize> {
    check_scope(book_id, generation)?;
    if ranges.is_empty() {
        return Ok(0);
    }
    for range in ranges {
        let row = &range.row;
        ensure!(
            row.book_id == book_id && row.generation == generation,
            "definition range scope mismatch"
        );
        row.validate()?;
    }

    db.execute_batch("SAVEPOINT ps_definition_ranges")?;
    let result = insert_batch(db, book_id, generation, ranges).and_then(|()| {
        db.execute_batch("RELEASE ps_definition_ranges")?;
        Ok(ranges.len())
    });
    if result.is_err() {
        db.execute_batch("ROLLBACK TO ps_definition_ranges; RELEASE ps_definition_ranges")?;
    }
    result
}

fn insert_batch(
    db: &Connection,
    book_id: &str,
    generation: i64,
    ranges: &[DefinitionRange],
) -> Result<()> {
    // A later definition can make an earlier span unsafe. Only return intersections,
    // including those with earlier inserts in this batch. A same-definition match
    // aborts the savepoint and restores every flag changed by the UPDATE.
    let mut intersections = db.prepare_cached(
        "UPDATE epub_definition_ranges SET hide_eligible=0
         WHERE book_id=?1 AND generation=?2 AND chapter_index=?3
           AND (start_paragraph,start_utf16) < (?6,?7)
           AND (end_paragraph,end_utf16) > (?4,?5)
         RETURNING definition_id=?8",
    )?;
    // The compound primary key rejects duplicate ordinals within and across batches.
    let mut insert = db.prepare_cached(
        "INSERT OR ABORT INTO epub_definition_ranges(
            book_id,generation,definition_id,ordinal,chapter_key,chapter_index,
            start_paragraph,start_utf16,end_paragraph,end_utf16,evidence,hide_eligible
         ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
    )?;
    for range in ranges {
        let row = &range.row;
        let mut eligible = row.hide_eligible && range.confirmed && range.safe;
        let mut matches = intersections.query(params![
            book_id,
            generation,
            row.chapter_index,
            row.start_paragraph_index,
            row.start_utf16,
            row.end_paragraph_index,
            row.end_utf16,
            row.definition_id,
        ])?;
        while let Some(hit) = matches.next()? {
            ensure!(
                !hit.get::<_, bool>(0)?,
                "overlapping ranges for one definition"
            );
            eligible = false;
        }
        insert.execute(params![
            book_id,
            generation,
            row.definition_id,
            row.ordinal,
            row.chapter_key,
            row.chapter_index,
            row.start_paragraph_index,
            row.start_utf16,
            row.end_paragraph_index,
            row.end_utf16,
            row.evidence,
            eligible,
        ])?;
    }
    Ok(())
}

/// Delete exactly the specified generation, leaving other generations untouched.
pub fn clear_definition_ranges(db: &Connection, book_id: &str, generation: i64) -> Result<usize> {
    check_scope(book_id, generation)?;
    Ok(db.execute(
        "DELETE FROM epub_definition_ranges WHERE book_id=?1 AND generation=?2",
        params![book_id, generation],
    )?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn database() -> Result<Connection> {
        let db = Connection::open_in_memory()?;
        db.execute_batch(
            "CREATE TABLE local_books(id TEXT PRIMARY KEY);
                          INSERT INTO local_books VALUES('book'),('other');",
        )?;
        db.execute_batch(include_str!("v6.sql"))?;
        Ok(db)
    }

    fn span(id: &str, ordinal: i64, start: i64, end: i64) -> DefinitionRange {
        DefinitionRange {
            row: DefinitionRangeRow {
                book_id: "book".into(),
                generation: 1,
                definition_id: id.into(),
                ordinal,
                chapter_key: "ch0".into(),
                chapter_index: 0,
                start_paragraph_index: 1,
                start_utf16: start,
                end_paragraph_index: 1,
                end_utf16: end,
                evidence: "explicit_container".into(),
                hide_eligible: true,
            },
            confirmed: true,
            safe: true,
        }
    }

    #[test]
    fn rejects_invalid_spans_before_writing() -> Result<()> {
        let db = database()?;
        let valid = span("d", 0, 0, 2);
        let invalidate: &[fn(&mut DefinitionRangeRow)] = &[
            |row| row.end_paragraph_index = 0,
            |row| row.end_utf16 = 1,
            |row| row.end_utf16 = row.start_utf16,
            |row| row.ordinal = -1,
            |row| row.chapter_index = -1,
            |row| row.start_paragraph_index = -1,
            |row| row.start_utf16 = -1,
            |row| {
                row.end_paragraph_index = 2;
                row.end_utf16 = -1;
            },
            |row| row.end_utf16 = i64::MAX,
            |row| row.evidence = "bounded_marker ".into(),
            |row| row.chapter_key.clear(),
            |row| row.definition_id.clear(),
        ];
        for change in invalidate {
            let mut item = span("d", 1, 2, 4);
            change(&mut item.row);
            assert!(item.row.validate().is_err());
            assert!(insert_definition_ranges(&db, "book", 1, &[valid.clone(), item]).is_err());
        }
        assert!(definition_ranges_for_chapter(&db, "book", 1, 0)?.is_empty());
        Ok(())
    }

    #[test]
    fn touching_ranges_different_chapters_and_both_query_orders() -> Result<()> {
        let db = database()?;
        let mut first = span("d", 2, 8, 1);
        first.row.end_paragraph_index = 2;
        first.row.evidence = "reciprocal_anchor".into();
        let mut second = span("d", 0, 1, 4);
        second.row.start_paragraph_index = 2;
        second.row.end_paragraph_index = 2;
        second.row.evidence = "bounded_marker".into();
        let mut other = span("d", 1, 8, 9);
        other.row.chapter_index = 1;
        other.row.chapter_key = "ch1".into();
        let batch = [second.clone(), other.clone(), first.clone()];
        assert_eq!(insert_definition_ranges(&db, "book", 1, &batch)?, 3);
        assert_eq!(
            definition_ranges_for_chapter(&db, "book", 1, 0)?,
            [first.row.clone(), second.row.clone()]
        );
        assert_eq!(
            definition_ranges_for_definition(&db, "book", 1, "d")?,
            [second.row, other.row, first.row]
        );
        Ok(())
    }

    #[test]
    fn duplicate_keys_and_overlaps_roll_back_only_the_invalid_batch() -> Result<()> {
        let db = database()?;
        let tx = db.unchecked_transaction()?;
        let original = span("d", 0, 1, 10);
        insert_definition_ranges(&tx, "book", 1, std::slice::from_ref(&original))?;
        for batch in [
            [span("a", 0, 2, 3), span("d", 1, 4, 6)],
            [span("a", 0, 2, 3), span("a", 1, 1, 4)],
            [span("a", 0, 2, 3), span("a", 0, 4, 6)],
            [span("a", 0, 2, 3), span("d", 0, 12, 14)],
        ] {
            assert!(insert_definition_ranges(&tx, "book", 1, &batch).is_err());
            assert_eq!(
                definition_ranges_for_chapter(&tx, "book", 1, 0)?,
                std::slice::from_ref(&original.row)
            );
        }
        tx.rollback()?;
        assert!(definition_ranges_for_definition(&db, "book", 1, "d")?.is_empty());
        Ok(())
    }

    #[test]
    fn overlapping_definitions_disable_hiding_for_all_intersecting_spans() -> Result<()> {
        let db = database()?;
        insert_definition_ranges(&db, "book", 1, &[span("outer", 0, 0, 10)])?;
        let batch = [span("a", 0, 1, 2), span("b", 0, 7, 8), span("c", 0, 10, 12)];
        insert_definition_ranges(&db, "book", 1, &batch)?;
        let rows = definition_ranges_for_chapter(&db, "book", 1, 0)?;
        let hidden: Vec<_> = rows.iter().map(|row| row.hide_eligible).collect();
        assert_eq!(hidden, [false, false, false, true]);
        Ok(())
    }

    #[test]
    fn wire_shape_and_hiding_require_independent_confirmation_and_safety() -> Result<()> {
        let db = database()?;
        let mut input = span("d", 0, 0, 2);
        let wire = json!({
            "bookId": "book", "generation": 1, "definitionId": "d", "ordinal": 0,
            "chapterKey": "ch0", "chapterIndex": 0, "startParagraphIndex": 1,
            "startUtf16": 0, "endParagraphIndex": 1, "endUtf16": 2,
            "evidence": "explicit_container", "hideEligible": true
        });
        assert_eq!(serde_json::to_value(&input)?, wire);
        assert_eq!(serde_json::to_value(&input.row)?, wire);
        let decoded: DefinitionRange = serde_json::from_value(wire)?;
        assert!(!decoded.confirmed && !decoded.safe);
        input.confirmed = false;
        let mut unsafe_text = span("d", 1, 2, 4);
        unsafe_text.safe = false;
        let mut visible = span("d", 2, 4, 6);
        visible.row.hide_eligible = false;
        insert_definition_ranges(&db, "book", 1, &[input, unsafe_text, visible])?;
        let rows = definition_ranges_for_definition(&db, "book", 1, "d")?;
        assert_eq!(rows.len(), 3);
        assert!(rows.iter().all(|row| !row.hide_eligible));
        Ok(())
    }

    #[test]
    fn empty_batches_and_repeated_clears_are_scoped_to_one_book_generation() -> Result<()> {
        let db = database()?;
        for (book, generation) in [("book", 1), ("book", 2), ("other", 1)] {
            let mut item = span("d", 0, 1, 3);
            item.row.book_id = book.into();
            item.row.generation = generation;
            if (book, generation) != ("book", 1) {
                let mismatched = [span("extra", 0, 4, 6), item.clone()];
                assert!(insert_definition_ranges(&db, "book", 1, &mismatched).is_err());
            }
            insert_definition_ranges(&db, book, generation, &[item])?;
        }
        assert_eq!(insert_definition_ranges(&db, "book", 1, &[])?, 0);
        assert!(definition_ranges_for_definition(&db, "book", -1, "d").is_err());
        assert!(definition_ranges_for_chapter(&db, "book", 1, -1).is_err());
        assert!(clear_definition_ranges(&db, "book", -1).is_err());
        assert!(clear_definition_ranges(&db, " ", 1).is_err());
        assert_eq!(clear_definition_ranges(&db, "book", 1)?, 1);
        assert_eq!(clear_definition_ranges(&db, "book", 1)?, 0);
        assert!(definition_ranges_for_definition(&db, "book", 1, "d")?.is_empty());
        assert!(definition_ranges_for_chapter(&db, "book", 1, 0)?.is_empty());
        for (book, generation) in [("book", 2), ("other", 1)] {
            let rows = definition_ranges_for_definition(&db, book, generation, "d")?;
            assert_eq!(rows.len(), 1);
            assert_eq!(
                rows,
                definition_ranges_for_chapter(&db, book, generation, 0)?
            );
            assert!(rows[0].hide_eligible);
        }
        Ok(())
    }
}
