//! The first pass captures every personal row. Later passes read only keys
//! touched since the last transaction, including edits made by other SQLite
//! connections while a transfer was waiting for the network.
use super::*;

const SOURCES: &[(&str, &[&str])] = &[
    ("marks", &["id"]),
    ("mark_tombstones", &["id"]),
    ("local_books", &["id"]),
    ("shelves", &["id"]),
    ("shelf_books", &["shelf_id", "book_id"]),
    ("book_metadata_overrides", &["book_id"]),
    ("preferences", &["target_kind", "target_id", "key"]),
    ("reading_progress", &["book_id"]),
    (
        "chapter_completions",
        &["book_id", "reading_round", "chapter_key"],
    ),
    ("reading_sessions", &["id"]),
    ("bookmarks", &["id"]),
];

const SCHEMA_VERSION: i64 = 1;
const DEVICE: &str = "scope_key='device'";

// Opening an old journal, capturing and resolving all run in a transaction or
// savepoint. Never advance the version or the initial scan marker on failure.
pub(super) fn ensure_schema(db: &Connection) -> Result<()> {
    ensure!(!db.is_autocommit());
    migrate_journal_schema(db)
}

fn migrate_journal_schema(db: &Connection) -> Result<()> {
    let has_projection = db.table_exists(None, "journal_project")?;
    db.execute_batch("
        CREATE TABLE IF NOT EXISTS journal_schema (
            singleton INTEGER PRIMARY KEY CHECK(singleton=1), version INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS client_settings(key TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS journal_changes(source TEXT,entity TEXT,PRIMARY KEY(source,entity)) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS journal_project(entity TEXT PRIMARY KEY) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS journal_capture(singleton INTEGER PRIMARY KEY CHECK(singleton=1));"
    )?;
    let version: i64 = db.query_row(
        "SELECT coalesce((SELECT version FROM journal_schema WHERE singleton=1),0)",
        [],
        |r| r.get(0),
    )?;
    ensure!(
        (0..=SCHEMA_VERSION).contains(&version),
        JournalIssue::UnsupportedEntityVersion
    );
    if !has_projection {
        db.execute(
            "INSERT OR IGNORE INTO journal_project SELECT entity FROM journal_ops WHERE live=1",
            [],
        )?;
    }
    verify_capture_triggers(db)?;
    if version < SCHEMA_VERSION {
        library::retry_compatible(db)?;
        // Earlier sparse validators skipped rows with visualScale. Global v1
        // is already read by its singleton key on every preferences pass.
        if captured(db)? {
            schedule_incremental_backfill(db, &["preferences"])?;
        }
        db.execute(
            "INSERT OR REPLACE INTO journal_schema(singleton,version) VALUES(1,?)",
            [SCHEMA_VERSION],
        )?;
    }
    Ok(())
}

fn captured(db: &Connection) -> Result<bool> {
    Ok(
        db.query_row("SELECT EXISTS(SELECT 1 FROM journal_capture)", [], |r| {
            r.get(0)
        })?,
    )
}

struct Trigger {
    name: String,
    sql: String,
    source: &'static str,
}

fn capture_triggers() -> Vec<Trigger> {
    let mut triggers = Vec::new();
    let mut add = |source: &'static str, name: String, body: String| {
        let sql = format!("CREATE TRIGGER {name} {body}");
        triggers.push(Trigger { name, sql, source });
    };
    add(
        "journal_ops",
        "project_received_op".into(),
        "AFTER INSERT ON journal_ops BEGIN
            INSERT INTO journal_project VALUES(NEW.entity) ON CONFLICT DO NOTHING;
        END"
        .into(),
    );
    add("local_books", "project_removed_book".into(),
        "AFTER DELETE ON local_books BEGIN
            INSERT INTO journal_project VALUES(json_array('personal-backup','local_books',OLD.id)) ON CONFLICT DO NOTHING;
        END".into());
    // All identifiers come from SOURCES. A scope move also changes the
    // logical key, even when the three portable preference fields are equal.
    for &(table, fields) in SOURCES {
        for (event, row) in [("INSERT", "NEW"), ("UPDATE", "NEW"), ("DELETE", "OLD")] {
            let key = fields
                .iter()
                .map(|k| format!("{row}.{k}"))
                .collect::<Vec<_>>()
                .join(",");
            let (insert, changed) = if table == "preferences" {
                (
                    format!(
                        "SELECT '{table}',json_array('personal-backup','{table}',{key}) WHERE {row}.{DEVICE}"
                    ),
                    format!(
                        "OLD.{DEVICE} AND (NEW.scope_key IS NOT OLD.scope_key OR json_array({})<>json_array({key}))",
                        key.replace("NEW.", "OLD.")
                    ),
                )
            } else {
                (
                    format!("VALUES('{table}',json_array('personal-backup','{table}',{key}))"),
                    format!(
                        "json_array({})<>json_array({key})",
                        key.replace("NEW.", "OLD.")
                    ),
                )
            };
            let old = if event == "UPDATE" {
                let prior = key.replace("NEW.", "OLD.");
                format!("INSERT INTO journal_changes SELECT '{table}',json_array('personal-backup','{table}',{prior})
                  WHERE {changed} ON CONFLICT DO NOTHING;")
            } else {
                String::new()
            };
            add(
                table,
                format!("journal_{table}_{event}"),
                format!(
                    "AFTER {event} ON {table} BEGIN
                  INSERT INTO journal_changes {insert} ON CONFLICT DO NOTHING;
                  {old}
                 END"
                ),
            );
        }
    }
    for (event, row) in [
        ("INSERT", "NEW"),
        ("UPDATE", "NEW"),
        ("UPDATE", "OLD"),
        ("DELETE", "OLD"),
    ] {
        add(
            "book_settings",
            format!("journal_settings_{event}_{row}"),
            format!(
                "AFTER {event} ON client_settings
             WHEN {row}.key GLOB 'memo:?*' OR {row}.key GLOB 'hide:?*'
             BEGIN
               INSERT INTO journal_changes VALUES('book_settings',
                 json_array('personal-backup','book_settings',substr({row}.key,6),
                   CASE substr({row}.key,1,5) WHEN 'hide:' THEN 'hide_annotations' ELSE 'memo' END))
                 ON CONFLICT DO NOTHING;
             END"
            ),
        );
    }
    triggers
}

// sqlite_schema stores CREATE TRIGGER without IF NOT EXISTS or the final
// semicolon. Compare the body too: a stale trigger can have the right name.
fn outdated(db: &Connection) -> Result<Vec<Trigger>> {
    let mut lookup = db.prepare_cached(
        "SELECT sql FROM main.sqlite_schema WHERE type='trigger' AND name=? COLLATE NOCASE",
    )?;
    let mut stale = Vec::new();
    for trigger in capture_triggers() {
        let sql = lookup
            .query_row([&trigger.name], |r| r.get::<_, String>(0))
            .optional()?;
        if sql.as_ref() != Some(&trigger.sql) {
            stale.push(trigger);
        }
    }
    Ok(stale)
}

fn verify_capture_triggers(db: &Connection) -> Result<()> {
    if !outdated(db)?.is_empty() {
        rebuild_capture_triggers(db)?;
        ensure!(outdated(db)?.is_empty(), "journal trigger repair failed");
    }
    Ok(())
}

fn rebuild_capture_triggers(db: &Connection) -> Result<()> {
    let mut affected = Vec::new();
    for trigger in outdated(db)? {
        db.execute_batch(&format!(
            "DROP TRIGGER IF EXISTS main.{}; {};",
            trigger.name, trigger.sql
        ))?;
        if !affected.contains(&trigger.source) {
            affected.push(trigger.source);
        }
    }
    if captured(db)? {
        // Recover changes made during a missing-trigger window, including
        // hard deletes. Never reset journal_capture or replay every head.
        if affected.contains(&"journal_ops") {
            db.execute_batch(
                "INSERT OR IGNORE INTO journal_project
                SELECT o.entity FROM journal_ops o LEFT JOIN journal_applied a ON a.entity=o.entity
                WHERE o.live=1 AND a.hash IS NOT o.hash",
            )?;
        }
        schedule_incremental_backfill(db, &affected)?;
    }
    Ok(())
}

fn schedule_incremental_backfill(db: &Connection, sources: &[&str]) -> Result<()> {
    for &(source, fields) in SOURCES {
        if sources.contains(&source) {
            db.execute(&format!(
                "INSERT OR IGNORE INTO journal_changes SELECT '{source}',json_array('personal-backup','{source}',{}) FROM {source}{}",
                fields.join(","), filter(source, true)?
            ), [])?;
        }
    }
    if sources.contains(&"book_settings") {
        db.execute("INSERT OR IGNORE INTO journal_changes SELECT 'book_settings',
            json_array('personal-backup','book_settings',substr(key,6),CASE substr(key,1,5) WHEN 'hide:' THEN 'hide_annotations' ELSE 'memo' END)
            FROM client_settings WHERE key GLOB 'memo:?*' OR key GLOB 'hide:?*'",[])?;
    }
    for source in [
        "bookmarks",
        "reading_progress",
        "chapter_completions",
        "book_settings",
        "preferences",
    ] {
        if sources.contains(&source) {
            // journal_applied is keyed by the canonical JSON entity. Bound
            // the index scan to this table, even for a very large journal.
            let prefix = format!(r#"["personal-backup","{source}","#);
            db.execute(
                "INSERT OR IGNORE INTO journal_changes
                 SELECT ?1,entity FROM journal_applied
                 WHERE entity>=?2 AND entity<(?2 || char(0x10ffff))",
                params![source, prefix],
            )?;
        }
    }
    Ok(())
}

pub(super) fn queue_deferred(db: &Connection, tables: &[&str]) -> Result<()> {
    let mut deferred = Vec::new();
    for &(source, _) in SOURCES {
        let table = if source == "mark_tombstones" {
            "marks"
        } else {
            source
        };
        if !tables.contains(&table) || (table == "preferences" && !tables.contains(&"local_books"))
        {
            deferred.push(source);
        }
    }
    if !tables.contains(&"book_settings") {
        deferred.push("book_settings");
    }
    schedule_incremental_backfill(db, &deferred)
}

pub(super) fn needs_full_capture(db: &Connection) -> Result<bool> {
    ensure_schema(db)?;
    Ok(!captured(db)?)
}

pub(super) fn filter(table: &str, full: bool) -> Result<String> {
    let mut conditions = Vec::new();
    if table == "preferences" {
        conditions.push(DEVICE.to_owned());
    }
    if !full {
        let (_, fields) = SOURCES
            .iter()
            .find(|(name, _)| *name == table)
            .context("missing journal key")?;
        let fetch = (2..2 + fields.len())
            .map(|i| format!("json_extract(entity,'$[{i}]')"))
            .collect::<Vec<_>>()
            .join(",");
        conditions.push(format!(
            "({}) IN (SELECT {fetch} FROM journal_changes WHERE source='{table}')",
            fields.join(",")
        ));
    }
    Ok(if conditions.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", conditions.join(" AND "))
    })
}
