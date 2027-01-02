//! Version-one logical TOCs. A missing state row means a legacy book, whereas
//! an active generation with no nodes is an explicitly empty catalog.
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

const VERSION: u32 = 1;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReaderCatalog {
    pub version: u32,
    pub generation: i64,
    pub chapter_count: i64,
    pub nodes: Vec<ReaderTocNode>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReaderTocNode {
    pub id: String,
    pub parent_id: Option<String>,
    pub order: i64,
    pub depth: i64,
    pub kind: String,
    pub title: String,
    pub title_source: String,
    pub target: Option<ReaderTocTarget>,
    /// Derived exclusive boundary. Version one stores only the start target.
    pub end_target: Option<ReaderTocTarget>,
    pub fragment: Option<String>,
    pub count_as_chapter: bool,
    pub default_collapsed: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReaderTocTarget {
    pub chapter_key: String,
    pub chapter_index: i64,
    pub paragraph_index: Option<i64>,
    pub start_utf16: Option<i64>,
}

fn validate_nodes(nodes: &[ReaderTocNode]) -> Result<()> {
    let mut depths = HashMap::with_capacity(nodes.len());
    let mut orders = HashSet::with_capacity(nodes.len());
    for node in nodes {
        ensure!(!node.id.trim().is_empty(), "empty TOC node id");
        ensure!(
            depths.insert(node.id.as_str(), node.depth).is_none(),
            "duplicate TOC node id"
        );
        ensure!(
            node.order >= 0 && orders.insert(node.order),
            "invalid or duplicate TOC ordinal"
        );
        ensure!(node.depth >= 0, "negative TOC depth");
        ensure!(
            !node.title.trim().is_empty()
                && !node.title_source.trim().is_empty()
                && !node.kind.trim().is_empty(),
            "empty TOC title, source or kind"
        );
        for target in node.target.iter().chain(&node.end_target) {
            ensure!(
                !target.chapter_key.trim().is_empty() && target.chapter_index >= 0,
                "invalid TOC chapter"
            );
            ensure!(
                target.paragraph_index.is_none_or(|index| index >= 0)
                    && target.start_utf16.is_none_or(|offset| offset >= 0),
                "invalid TOC paragraph or UTF-16 offset"
            );
        }
    }

    // Each edge must strictly decrease depth toward a root. This also rules
    // out cycles, including disconnected cycles, without recursive traversal.
    for node in nodes {
        if let Some(parent) = node.parent_id.as_deref() {
            ensure!(parent != node.id, "self-parenting TOC node");
            let depth = depths.get(parent).context("orphan TOC node")?;
            ensure!(*depth == node.depth - 1, "TOC cycle or inconsistent depth");
        } else {
            ensure!(node.depth == 0, "nonzero TOC root depth");
        }
    }
    Ok(())
}

// Works both in autocommit mode and inside an importer's Transaction.
// A failed outermost RELEASE (e.g. SQLITE_BUSY) also needs a rollback.
fn in_savepoint<T>(db: &Connection, operation: impl FnOnce() -> Result<T>) -> Result<T> {
    db.execute_batch("SAVEPOINT ps_reader_catalog")?;
    let result = operation().and_then(|value| {
        db.execute_batch("RELEASE ps_reader_catalog")?;
        Ok(value)
    });
    if result.is_err() {
        db.execute_batch("ROLLBACK TO ps_reader_catalog; RELEASE ps_reader_catalog")?;
    }
    result
}

/// Atomically activate the next generation. A caller may prune old rows in
/// the same transaction. Input may be shuffled, but ordinal denotes preorder.
pub fn write_reader_catalog(
    db: &Connection,
    book_id: &str,
    nodes: &[ReaderTocNode],
) -> Result<i64> {
    write_generation(db, book_id, None, nodes)
}

/// Assign a fresh generation shared with other import data. Never overwrite
/// an active generation or merge with rows from an interrupted import.
pub fn write_reader_catalog_generation(
    db: &Connection,
    book_id: &str,
    generation: i64,
    nodes: &[ReaderTocNode],
) -> Result<i64> {
    write_generation(db, book_id, Some(generation), nodes)
}

fn write_generation(
    db: &Connection,
    book_id: &str,
    requested: Option<i64>,
    nodes: &[ReaderTocNode],
) -> Result<i64> {
    ensure!(!book_id.trim().is_empty(), "empty catalog book id");
    validate_nodes(nodes)?;
    let chapter_count = nodes.iter().filter(|n| n.count_as_chapter).count();
    in_savepoint(db, || {
        // Include unreferenced rows so a leftover generation cannot be mixed
        // into a new catalog, even if its ordinals do not overlap.
        let last: i64 = db.query_row(
            "SELECT max(
                coalesce((SELECT catalog_generation FROM reader_catalog_state WHERE book_id=?1),0),
                coalesce((SELECT max(generation) FROM reader_toc_nodes WHERE book_id=?1),0)
             )",
            [book_id],
            |row| row.get(0),
        )?;
        let generation = match requested {
            Some(generation) => {
                ensure!(generation > last, "stale catalog generation");
                generation
            }
            None => last.checked_add(1).context("catalog generation overflow")?,
        };
        let mut insert = db.prepare(
            "INSERT INTO reader_toc_nodes(
                book_id,generation,node_id,parent_id,ordinal,depth,title,title_source,role,
                chapter_key,chapter_index,fragment,paragraph_index,offset_utf16,
                count_as_chapter,default_collapsed
             ) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16)",
        )?;
        for node in nodes {
            let target = node.target.as_ref();
            insert.execute(params![
                book_id,
                generation,
                node.id,
                node.parent_id,
                node.order,
                node.depth,
                node.title,
                node.title_source,
                node.kind,
                target.map(|t| t.chapter_key.as_str()),
                target.map(|t| t.chapter_index),
                node.fragment,
                target.and_then(|t| t.paragraph_index),
                target.and_then(|t| t.start_utf16),
                node.count_as_chapter,
                node.default_collapsed,
            ])?;
        }
        db.execute(
            "INSERT INTO reader_catalog_state(
                book_id,catalog_version,catalog_generation,node_count,chapter_count
             ) VALUES(?1,?2,?3,?4,?5)
             ON CONFLICT(book_id) DO UPDATE SET
                catalog_version=excluded.catalog_version,
                catalog_generation=excluded.catalog_generation,
                node_count=excluded.node_count,
                chapter_count=excluded.chapter_count",
            params![book_id, VERSION, generation, nodes.len(), chapter_count],
        )?;
        Ok(generation)
    })
}

/// Read the state and nodes from one SQLite snapshot, even during pruning.
/// A missing or incomplete generation returns None so the importer can rebuild it.
pub fn read_reader_catalog(db: &Connection, book_id: &str) -> Result<Option<ReaderCatalog>> {
    in_savepoint(db, || {
        let state = db
            .query_row(
                "SELECT catalog_version,catalog_generation,node_count,chapter_count
                 FROM reader_catalog_state WHERE book_id=?1",
                [book_id],
                |row| {
                    Ok((
                        row.get::<_, u32>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, usize>(2)?,
                        row.get::<_, i64>(3)?,
                    ))
                },
            )
            .optional()?;
        let Some((version, generation, node_count, chapter_count)) = state else {
            return Ok(None);
        };
        ensure!(version == VERSION, "unsupported reader catalog version");
        let nodes = read_reader_catalog_generation(db, book_id, generation)?;
        if nodes.len() != node_count
            || nodes.iter().filter(|n| n.count_as_chapter).count() as i64 != chapter_count
        {
            return Ok(None);
        }
        Ok(Some(ReaderCatalog {
            version,
            generation,
            chapter_count,
            nodes,
        }))
    })
}

/// Returns nodes in global TOC order. Empty and pruned generations both
/// yield an empty vector. Only the state row identifies an active empty TOC.
pub fn read_reader_catalog_generation(
    db: &Connection,
    book_id: &str,
    generation: i64,
) -> Result<Vec<ReaderTocNode>> {
    ensure!(generation >= 0, "negative catalog generation");
    let mut stmt = db.prepare(
        "SELECT node_id,parent_id,ordinal,depth,role,title,title_source,chapter_key,
                chapter_index,paragraph_index,offset_utf16,fragment,count_as_chapter,default_collapsed
         FROM reader_toc_nodes WHERE book_id=?1 AND generation=?2 ORDER BY ordinal",
    )?;
    let mut rows = stmt.query(params![book_id, generation])?;
    let mut nodes = Vec::new();
    while let Some(row) = rows.next()? {
        let target = match (row.get(7)?, row.get(8)?, row.get(9)?, row.get(10)?) {
            (Some(chapter_key), Some(chapter_index), paragraph_index, start_utf16) => {
                Some(ReaderTocTarget {
                    chapter_key,
                    chapter_index,
                    paragraph_index,
                    start_utf16,
                })
            }
            (None, None, None, None) => None,
            _ => anyhow::bail!("incomplete TOC target"),
        };
        nodes.push(ReaderTocNode {
            id: row.get(0)?,
            parent_id: row.get(1)?,
            order: row.get(2)?,
            depth: row.get(3)?,
            kind: row.get(4)?,
            title: row.get(5)?,
            title_source: row.get(6)?,
            target,
            end_target: None,
            fragment: row.get(11)?,
            count_as_chapter: row.get(12)?,
            default_collapsed: row.get(13)?,
        });
    }
    derive_end_targets(&mut nodes);
    Ok(nodes)
}

// In preorder, the first following node at the same or a shallower depth
// ends the subtree. Carry its next usable target across targetless headings.
fn derive_end_targets(nodes: &mut [ReaderTocNode]) {
    let mut following: Vec<(i64, Option<usize>)> = Vec::new();
    let mut next_target = None;
    for i in (0..nodes.len()).rev() {
        let depth = nodes[i].depth;
        while following.last().is_some_and(|&(d, _)| d > depth) {
            following.pop();
        }
        nodes[i].end_target = following
            .last()
            .and_then(|&(_, next)| next)
            .and_then(|index| nodes[index].target.clone());
        if nodes[i].target.is_some() {
            next_target = Some(i);
        }
        // Keep only the closest sibling for each depth, even for a flat TOC.
        if following.last().is_some_and(|&(d, _)| d == depth) {
            following.pop();
        }
        following.push((depth, next_target));
    }
}

/// Stored (node_count, chapter_count) without loading or verifying the nodes.
pub fn reader_catalog_counts(db: &Connection, book_id: &str) -> Result<Option<(i64, i64)>> {
    Ok(db
        .query_row(
            "SELECT node_count,chapter_count FROM reader_catalog_state WHERE book_id=?1",
            [book_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?)
}

/// Multiple logical headings can point into a single physical chapter.
pub fn reader_catalog_nodes_for_chapter(
    db: &Connection,
    book_id: &str,
    chapter_index: i64,
) -> Result<Vec<String>> {
    ensure!(chapter_index >= 0, "negative chapter index");
    let mut stmt = db.prepare(
        "SELECT n.node_id FROM reader_catalog_state s
         JOIN reader_toc_nodes n ON n.book_id=s.book_id AND n.generation=s.catalog_generation
         WHERE s.book_id=?1 AND n.chapter_index=?2 ORDER BY n.ordinal",
    )?;
    Ok(stmt
        .query_map(params![book_id, chapter_index], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?)
}

/// Remove only older rows, preserving the active generation and any staged rows.
pub fn prune_reader_catalog(db: &Connection, book_id: &str) -> Result<usize> {
    Ok(db.execute(
        "DELETE FROM reader_toc_nodes WHERE book_id=?1 AND generation <
         (SELECT catalog_generation FROM reader_catalog_state WHERE book_id=?1)",
        [book_id],
    )?)
}

/// Remove the state and all generations for one book, including orphan rows.
pub fn delete_reader_catalog(db: &Connection, book_id: &str) -> Result<()> {
    in_savepoint(db, || {
        db.execute("DELETE FROM reader_toc_nodes WHERE book_id=?1", [book_id])?;
        db.execute(
            "DELETE FROM reader_catalog_state WHERE book_id=?1",
            [book_id],
        )?;
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn database() -> Result<Connection> {
        let db = Connection::open_in_memory()?;
        db.execute_batch(
            "CREATE TABLE local_books(id TEXT PRIMARY KEY);
                          INSERT INTO local_books VALUES('book'),('a'),('b');",
        )?;
        db.execute_batch(include_str!("v6.sql"))?;
        Ok(db)
    }

    fn node(id: &str, order: i64, parent: Option<&str>) -> ReaderTocNode {
        ReaderTocNode {
            id: id.into(),
            parent_id: parent.map(String::from),
            order,
            depth: i64::from(parent.is_some()),
            kind: "chapter".into(),
            title: id.into(),
            title_source: "nav".into(),
            target: Some(ReaderTocTarget {
                chapter_key: "part".into(),
                chapter_index: 0,
                paragraph_index: Some(order),
                start_utf16: Some(2),
            }),
            end_target: None,
            fragment: Some(format!("#{id}")),
            count_as_chapter: true,
            default_collapsed: false,
        }
    }

    #[test]
    fn rejects_self_parent_orphan_and_disconnected_cycle() -> Result<()> {
        let db = database()?;
        let root = node("root", 0, None);
        for invalid in [
            vec![node("a", 1, Some("a"))],
            vec![node("a", 1, Some("missing"))],
            vec![
                root.clone(),
                node("a", 1, Some("b")),
                node("b", 2, Some("a")),
            ],
        ] {
            assert!(write_reader_catalog(&db, "book", &invalid).is_err());
        }
        assert_eq!(reader_catalog_counts(&db, "book")?, None);
        assert!(read_reader_catalog_generation(&db, "book", 1)?.is_empty());
        Ok(())
    }

    #[test]
    fn rejects_duplicate_ids_ordinals_and_invalid_coordinates() {
        let root = node("root", 0, None);
        for other in [node("root", 1, None), node("other", 0, None)] {
            assert!(validate_nodes(&[root.clone(), other]).is_err());
        }
        let child = node("child", 1, Some("root"));
        for depth in [-1, 0, 2, i64::MAX] {
            let mut bad = child.clone();
            bad.depth = depth;
            assert!(validate_nodes(&[root.clone(), bad]).is_err());
        }
        assert!(validate_nodes(&[node("negative", -1, None)]).is_err());
        let mut bad = root;
        let mut target = bad.target.take().unwrap();
        for (index, paragraph, start) in [(-1, 0, 0), (0, -1, 0), (0, 0, -1)] {
            target.chapter_index = index;
            target.paragraph_index = Some(paragraph);
            target.start_utf16 = Some(start);
            bad.target = Some(target.clone());
            assert!(validate_nodes(std::slice::from_ref(&bad)).is_err());
        }
    }

    #[test]
    fn unordered_forest_round_trips_in_ordinal_order_and_camel_case() -> Result<()> {
        let db = database()?;
        let mut group = node("main", 10, None);
        group.kind = "group".into();
        group.target = None;
        group.count_as_chapter = false;
        group.default_collapsed = true;
        let front = node("front", 0, None);
        let body = node("body", 20, Some("main"));
        let back = node("back", 30, None);
        let generation = write_reader_catalog(&db, "book", &[body, back, group, front])?;
        let catalog = read_reader_catalog(&db, "book")?.unwrap();
        assert_eq!((catalog.version, catalog.generation), (1, generation));
        assert_eq!(reader_catalog_counts(&db, "book")?, Some((4, 3)));
        assert_eq!(
            reader_catalog_nodes_for_chapter(&db, "book", 0)?,
            ["front", "body", "back"]
        );
        let n = &catalog.nodes;
        assert_eq!(n[0].end_target, n[2].target);
        assert_eq!(n[1].end_target, n[3].target);
        assert_eq!(n[2].end_target, n[3].target);
        assert!(n[3].end_target.is_none());
        let json = serde_json::to_value(&catalog)?;
        assert_eq!(json["chapterCount"], 3);
        assert_eq!(json["nodes"][1]["kind"], "group");
        assert_eq!(json["nodes"][1]["defaultCollapsed"], true);
        let child = &json["nodes"][2];
        assert_eq!(child["parentId"], "main");
        assert_eq!(child["order"], 20);
        assert_eq!(child["titleSource"], "nav");
        assert_eq!(child["target"]["chapterKey"], "part");
        assert_eq!(child["target"]["startUtf16"], 2);
        assert_eq!(child["endTarget"]["paragraphIndex"], 30);
        assert_eq!(child["countAsChapter"], true);
        assert_eq!(child["fragment"], "#body");
        assert_eq!(serde_json::from_value::<ReaderCatalog>(json)?, catalog);
        Ok(())
    }

    #[test]
    fn switching_pruning_and_deleting_are_scoped_to_one_book() -> Result<()> {
        let db = database()?;
        assert_eq!(read_reader_catalog(&db, "a")?, None);
        let first = write_reader_catalog(&db, "a", &[node("old", 0, None)])?;
        write_reader_catalog(&db, "b", &[node("other", 0, None)])?;
        let second = write_reader_catalog(&db, "a", &[])?;
        assert_eq!(second, first + 1);
        let empty = read_reader_catalog(&db, "a")?.unwrap();
        assert_eq!(empty.generation, second);
        assert!(empty.nodes.is_empty());
        assert_eq!(reader_catalog_counts(&db, "a")?, Some((0, 0)));
        assert!(reader_catalog_nodes_for_chapter(&db, "a", 0)?.is_empty());
        assert_eq!(
            read_reader_catalog_generation(&db, "a", first)?[0].id,
            "old"
        );
        assert_eq!(prune_reader_catalog(&db, "a")?, 1);
        assert!(read_reader_catalog_generation(&db, "a", first)?.is_empty());
        let third = write_reader_catalog(&db, "a", &[node("new", 0, None)])?;
        assert_eq!(third, second + 1);
        assert_eq!(prune_reader_catalog(&db, "a")?, 0);
        assert_eq!(reader_catalog_nodes_for_chapter(&db, "a", 0)?, ["new"]);
        delete_reader_catalog(&db, "a")?;
        assert_eq!(read_reader_catalog(&db, "a")?, None);
        assert!(read_reader_catalog_generation(&db, "a", third)?.is_empty());
        assert_eq!(reader_catalog_counts(&db, "b")?, Some((1, 1)));
        assert_eq!(reader_catalog_nodes_for_chapter(&db, "b", 0)?, ["other"]);
        Ok(())
    }

    #[test]
    fn incomplete_active_generation_can_be_rebuilt_without_reviving_old_nodes() -> Result<()> {
        let db = database()?;
        let first = write_reader_catalog(&db, "a", &[node("old", 0, None)])?;
        let nodes = [node("current", 0, None)];
        let second = write_reader_catalog(&db, "a", &nodes)?;
        db.execute(
            "DELETE FROM reader_toc_nodes WHERE book_id='a' AND generation=?1",
            [second],
        )?;
        assert_eq!(read_reader_catalog(&db, "a")?, None);
        assert_eq!(
            read_reader_catalog_generation(&db, "a", first)?[0].id,
            "old"
        );
        assert_eq!(write_reader_catalog(&db, "a", &nodes)?, second + 1);
        assert_eq!(
            read_reader_catalog(&db, "a")?.unwrap().nodes[0].id,
            "current"
        );
        Ok(())
    }

    #[test]
    fn state_selects_the_visible_generation_and_prevents_reuse() -> Result<()> {
        let db = database()?;
        let nodes = [node("old", 0, None)];
        assert!(write_reader_catalog_generation(&db, "a", 0, &nodes).is_err());
        assert_eq!(write_reader_catalog_generation(&db, "a", 7, &nodes)?, 7);
        assert!(write_reader_catalog_generation(&db, "a", 7, &[]).is_err());
        assert!(write_reader_catalog_generation(&db, "a", 6, &[]).is_err());
        assert_eq!(read_reader_catalog(&db, "a")?.unwrap().generation, 7);
        db.execute("DELETE FROM reader_catalog_state WHERE book_id='a'", [])?;
        assert_eq!(read_reader_catalog(&db, "a")?, None);
        assert_eq!(prune_reader_catalog(&db, "a")?, 0);
        assert_eq!(write_reader_catalog(&db, "a", &[])?, 8);
        assert_eq!(prune_reader_catalog(&db, "a")?, 1);
        write_reader_catalog_generation(&db, "a", i64::MAX, &[])?;
        assert!(write_reader_catalog(&db, "a", &nodes).is_err());
        assert_eq!(read_reader_catalog(&db, "a")?.unwrap().generation, i64::MAX);
        Ok(())
    }

    #[test]
    fn failed_state_switch_rolls_back_nodes_and_keeps_outer_transaction() -> Result<()> {
        let mut db = database()?;
        let tx = db.transaction()?;
        let old = write_reader_catalog(&tx, "a", &[node("old", 0, None)])?;
        tx.execute_batch(
            "CREATE TEMP TRIGGER fail_switch BEFORE UPDATE ON reader_catalog_state
             BEGIN SELECT RAISE(ABORT,'switch failed'); END;",
        )?;
        assert!(write_reader_catalog(&tx, "a", &[node("new", 1, None)]).is_err());
        assert!(read_reader_catalog_generation(&tx, "a", old + 1)?.is_empty());
        assert_eq!(read_reader_catalog(&tx, "a")?.unwrap().nodes[0].id, "old");
        tx.rollback()?;
        assert_eq!(read_reader_catalog(&db, "a")?, None);
        Ok(())
    }
}
