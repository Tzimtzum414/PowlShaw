use anyhow::{Result, ensure};
use rusqlite::{
    Connection, Error as SqliteError, ErrorCode, OptionalExtension, Transaction,
    TransactionBehavior, params,
};
use serde::Serialize;
use std::{
    fs,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
mod definition_ranges;
mod intervals;
mod migration_v4;
mod migration_v5;
mod migration_v6;
mod reader_catalog;
pub use definition_ranges::*;
pub use intervals::*;
pub use reader_catalog::*;
pub mod content;
pub mod maintenance;
mod progress;
pub use progress::*;
mod shelf;
pub use shelf::*;
mod share;
pub use share::*;

pub fn safe_key(s: &str) -> bool {
    (1..=128).contains(&s.len())
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c))
}
pub struct Partition {
    pub db: Connection,
    pub dir: PathBuf,
    pub scope: String,
}
pub struct Library {
    pub personal: Partition,
    pub account: Partition,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeniedBook {
    pub book_ref: String,
    pub slug: Option<String>,
    pub reason: String,
    pub denied_at: String,
}

/// A socket can persist a denial without acquiring the foreground library
/// lock, running migrations, or attempting pending file deletions.
#[derive(PartialEq, Eq)]
pub struct DenialWriter {
    path: PathBuf,
    scope: String,
}
impl DenialWriter {
    pub fn record_taken_down(&self, reference: &str) -> Result<()> {
        let db =
            Connection::open_with_flags(&self.path, rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        db.busy_timeout(BUSY_TIMEOUT)?;
        supported_version(&db)?;
        write_denial(&db, &self.scope, reference, None, "taken_down")
    }
}

fn write_denial(
    db: &Connection,
    scope: &str,
    reference: &str,
    slug: Option<&str>,
    reason: &str,
) -> Result<()> {
    ensure!(scope != "device" && !reference.is_empty() && !reason.is_empty());
    // This autocommit must survive a subsequent failure of UPDATE local_books.
    ensure!(db.is_autocommit());
    let written = db.execute(
        "INSERT INTO denied_books(account_scope,book_ref,slug,reason)
         SELECT scope,?2,coalesce(nullif(?3,''),(SELECT nullif(slug,'') FROM local_books
           WHERE source_kind='reading_book' AND coalesce(remote_ref,id)=?2)),?4
         FROM partition_identity WHERE scope=?1
         ON CONFLICT(account_scope,book_ref) DO UPDATE SET
           slug=coalesce(excluded.slug,denied_books.slug),
           reason=CASE WHEN denied_books.reason='taken_down' THEN 'taken_down' ELSE excluded.reason END,
           denied_at=excluded.denied_at",
        params![scope, reference, slug, reason],
    )?;
    ensure!(written == 1, "partition scope mismatch");
    Ok(())
}
impl Library {
    pub fn open(root: &Path, scope: &str) -> Result<Self> {
        ensure!(safe_key(scope));
        fs::create_dir_all(root.join("migration"))?;
        Ok(Self {
            personal: Partition::open(&root.join("personal"), "device")?,
            account: Partition::open(&root.join("accounts").join(scope), &format!("acct:{scope}"))?,
        })
    }
    pub fn project_bookshelf(&self) -> Result<Vec<ShelfBook>> {
        let mut books = self.personal.books()?;
        books.extend(self.account.books()?);
        Ok(books)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RemoveMode {
    RemoveEntry,
    ReleaseCopy,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StagedBookRemoval {
    pub book_id: String,
    pub title: String,
    pub storage_mode: String,
    pub linked_uri: Option<String>,
    pub remote_ref: Option<String>,
    pub slug: Option<String>,
    pub mode: RemoveMode,
}

const BUSY_TIMEOUT: Duration = Duration::from_secs(8);
const SQLITE_BUSY_SNAPSHOT: i32 = 517;

/// Cleanup committed, but the WAL still needs a truncating checkpoint.
#[derive(Debug)]
pub struct WalCheckpointBusy;

impl std::fmt::Display for WalCheckpointBusy {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("WAL checkpoint busy; cleanup must be retried")
    }
}

impl std::error::Error for WalCheckpointBusy {}

fn is_busy_snapshot(error: &anyhow::Error) -> bool {
    error.downcast_ref::<SqliteError>().is_some_and(|error| {
        matches!(
            error,
            SqliteError::SqliteFailure(error, _)
                if error.code == ErrorCode::DatabaseBusy
                    && error.extended_code == SQLITE_BUSY_SNAPSHOT
        )
    })
}

/// Also repair V3 databases imported by earlier builds. Capacitor's id is
/// the server bookId, while stable_identity remains the legacy sync key.
pub fn normalize_legacy_reading_refs(db: &Connection) -> Result<()> {
    db.execute(
        "UPDATE local_books SET slug=coalesce(nullif(trim(substr(remote_ref,9)),''),slug),
         remote_ref=id WHERE source_kind='reading_book' AND remote_ref GLOB 'reading:*'",
        [],
    )?;
    Ok(())
}

fn supported_version(db: &Connection) -> Result<i64> {
    let version: i64 = db.pragma_query_value(None, "user_version", |r| r.get(0))?;
    ensure!(version <= migration_v6::VERSION, "unsupported database");
    Ok(version)
}

pub fn initialize(db: &Connection, scope: &str) -> Result<()> {
    let personal = scope == "device";
    ensure!(personal || scope.strip_prefix("acct:").is_some_and(safe_key));
    db.busy_timeout(BUSY_TIMEOUT)?;
    let version = supported_version(db)?;
    ensure!(rusqlite::version_number() >= 3045000);
    ensure!(
        db.query_row("SELECT sqlite_compileoption_used('ENABLE_FTS5')", [], |r| r
            .get::<_, bool>(0))?
    );
    db.execute_batch("PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON; PRAGMA journal_mode=WAL;")?;
    configure_durability(db, scope)?;
    content::register(db)?;
    for key in ["foreign_keys", "secure_delete"] {
        ensure!(db.pragma_query_value(None, key, |r| r.get::<_, i64>(0))? == 1);
    }
    ensure!(db.pragma_query_value(None, "journal_mode", |r| r.get::<_, String>(0))? == "wal");
    // Avoid taking a writer lock or replaying V3 repairs on a current database.
    // Retain the repair path for older queue layouts and missing lookup indexes.
    if version == migration_v6::VERSION {
        ensure!(
            db.query_row(
                "SELECT scope FROM partition_identity WHERE singleton=1",
                [],
                |r| r.get::<_, String>(0)
            )? == scope,
            "partition mismatch"
        );
        if db.query_row(
            "SELECT count(*)=8
             AND (SELECT count(*) FROM pragma_table_info('local_books') WHERE name IN ('semantic_generation','semantic_version'))=2
             AND EXISTS(SELECT 1 FROM pragma_table_info('spine_items') WHERE name='title_meta_json')
             AND EXISTS(SELECT 1 FROM pragma_table_info('pending_fts_index') WHERE name='next_paragraph')
             FROM sqlite_schema WHERE name IN ('pending_book_purges','spine_completion_lookup','bookmarks_in_order','epub_links','epub_definitions','epub_links_chapter','epub_links_definition','epub_links_spine')",
            [], |r| r.get::<_,bool>(0),
        )? && migration_v5::is_current(db)?
            && migration_v6::is_current(db)?
        {
            return verify_fts_config(db);
        }
    }
    // Another opener may have migrated the partition while we waited for the writer lock.
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    let version = supported_version(&tx)?;
    tx.execute_batch("CREATE TABLE IF NOT EXISTS partition_identity(singleton INTEGER PRIMARY KEY CHECK(singleton=1),scope TEXT NOT NULL) STRICT")?;
    tx.execute(
        "INSERT OR IGNORE INTO partition_identity VALUES(1,?)",
        [scope],
    )?;
    ensure!(
        tx.query_row("SELECT scope FROM partition_identity", [], |r| r
            .get::<_, String>(0))?
            == scope,
        "partition scope mismatch"
    );
    tx.execute_batch(
        &include_str!("base.sql")
            .replace("@scope", scope)
            .replace("@in", if personal { "" } else { "NOT" })
            .replace(
                "@channel",
                if personal {
                    ""
                } else {
                    "CHECK(channel <> 'byos')"
                },
            ),
    )?;
    // Upgrade existing V3 files under the same write transaction as the schema.
    // table_xinfo includes generated columns, unlike table_info.
    let has_column = |name: &str| {
        tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_xinfo('local_books') WHERE name=?)",
            [name],
            |r| r.get::<_, bool>(0),
        )
    };
    if !has_column("local_file_released")? {
        tx.execute_batch(
            "ALTER TABLE local_books ADD COLUMN local_file_released INTEGER NOT NULL
             DEFAULT 0 CHECK(local_file_released IN (0,1))",
        )?;
    }
    if !has_column("installed_revision")? {
        tx.execute_batch(
            "ALTER TABLE local_books ADD COLUMN installed_revision INTEGER
             GENERATED ALWAYS AS (content_revision) VIRTUAL",
        )?;
    }
    if !has_column("remote_revision")? {
        tx.execute_batch(
            "ALTER TABLE local_books ADD COLUMN remote_revision INTEGER NOT NULL DEFAULT 0;
             UPDATE local_books SET remote_revision=installed_revision WHERE source_kind='reading_book';",
        )?;
    }
    if version < 4 {
        normalize_legacy_reading_refs(&tx)?;
    }
    // Replay the idempotent indexes on every V3 open, including existing libraries.
    tx.execute_batch(include_str!("v3.sql"))?;
    if !tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('pending_fts_index') WHERE name='next_paragraph')",
        [],
        |r| r.get::<_, bool>(0),
    )? {
        tx.execute_batch(
            "ALTER TABLE pending_fts_index ADD COLUMN next_paragraph INTEGER NOT NULL DEFAULT 0",
        )?;
    }
    for column in [
        "kind TEXT",
        "target_chapter INTEGER",
        "target_paragraph INTEGER",
        "unanchored INTEGER",
    ] {
        if !tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('epub_notes') WHERE name=?)",
            [column.split_whitespace().next().unwrap()],
            |r| r.get::<_, bool>(0),
        )? {
            tx.execute_batch(&format!("ALTER TABLE epub_notes ADD COLUMN {column}"))?;
        }
    }
    if version < 4 {
        migration_v4::migrate(&tx)?;
    }
    for (table, col, ty) in [
        ("spine_items", "title_meta_json", "TEXT"),
        (
            "local_books",
            "semantic_version",
            "INTEGER NOT NULL DEFAULT 0",
        ),
        (
            "local_books",
            "semantic_generation",
            "INTEGER NOT NULL DEFAULT 0",
        ),
    ] {
        if !tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?) WHERE name=?)",
            [table, col],
            |r| r.get::<_, bool>(0),
        )? {
            tx.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {col} {ty}"))?;
            if col == "title_meta_json" {
                // Older imports truncated opening text before checking the entire paragraph.
                // Repair once so TOCs and shelf queries need not inflate chapters on every read.
                let mut rows=tx.prepare("SELECT id,ordinal,title,paragraphs_json,paragraphs_blob FROM spine_items WHERE title IS NOT NULL AND title<>''")?;
                let mut rows = rows.query([])?;
                let mut redact = Vec::new();
                while let Some(row) = rows.next()? {
                    let title = row.get_ref(2)?.as_str()?;
                    let raw = row.get::<_, Option<String>>(3)?.or_else(|| {
                        row.get_ref(4)
                            .ok()?
                            .as_blob()
                            .ok()
                            .and_then(|b| content::unpack(b).ok())
                    });
                    if title.contains("[黑幕]")
                        || raw.as_deref().is_some_and(|s| {
                            s.contains("[黑幕]")
                                && serde_json::from_str::<Vec<String>>(s)
                                    .is_ok_and(|lines| hidden_opening(&lines))
                        })
                    {
                        redact.push((row.get::<_, String>(0)?, row.get::<_, usize>(1)?));
                    }
                }
                for (id, i) in redact {
                    tx.prepare_cached("UPDATE spine_items SET title=? WHERE id=?")?
                        .execute(params![safe_chapter_title("", i), id])?;
                }
            }
        }
    }
    tx.execute_batch(include_str!("semantics.sql"))?;
    migration_v5::migrate(&tx)?;
    migration_v6::migrate(&tx)?;
    verify_fts_config(&tx)?;
    tx.commit()?;
    Ok(())
}

// A whole-book purge must also discard stale and partially built generations.
fn clear_catalog_generations(db: &Connection, book: &str) -> Result<()> {
    db.execute("DELETE FROM epub_definition_ranges WHERE book_id=?", [book])?;
    delete_reader_catalog(db, book)
}

/// Call in the same transaction as a spine release or D94 purge.
pub fn clear_epub_semantics(db: &Connection, book: &str) -> Result<()> {
    clear_catalog_generations(db, book)?;
    db.execute("DELETE FROM epub_links WHERE book_id=?", [book])?;
    db.execute("DELETE FROM epub_definitions WHERE book_id=?", [book])?;
    db.execute("DELETE FROM epub_index_entries WHERE book_id=?", [book])?;
    db.execute(
        "UPDATE local_books SET semantic_version=0 WHERE id=?",
        [book],
    )?;
    Ok(())
}

pub fn safe_chapter_title(title: &str, index: usize) -> String {
    if title.contains("[黑幕]") || title.trim().is_empty() {
        format!("未命名章节 {}", index.saturating_add(1))
    } else {
        title.to_owned()
    }
}

pub fn title_metadata(title: &str, index: usize, source: &str) -> serde_json::Value {
    let safe = safe_chapter_title(title, index);
    serde_json::json!({"navigationTitle":safe,"source":if safe==title{source}else{"generated"},"display":"none"})
}

pub fn hidden_opening(lines: &[String]) -> bool {
    lines
        .iter()
        .find(|s| !s.trim().is_empty())
        .is_some_and(|s| s.contains("[黑幕]"))
}

pub fn read_title(
    title: &str,
    index: usize,
    raw: Option<String>,
    lines: &[String],
) -> serde_json::Value {
    if hidden_opening(lines) {
        return title_metadata("", index, "generated");
    }
    if let Some(mut meta) = raw.and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        && meta["navigationTitle"].as_str() == Some(title)
        && !title.trim().is_empty()
        && !meta.to_string().contains("[黑幕]")
    {
        if meta["source"] == "opening" {
            meta["display"] = serde_json::json!("none");
            meta.as_object_mut().unwrap().remove("independentTitle");
        }
        return meta;
    }
    title_metadata(title, index, "legacy")
}

fn verify_fts_config(db: &Connection) -> Result<()> {
    ensure!(
        db.query_row(
            "SELECT v FROM chapter_fts_config WHERE k='secure-delete'",
            [],
            |r| r.get::<_, i64>(0)
        )? == 1
    );
    Ok(())
}

pub fn index_chapter_fresh(
    db: &Connection,
    id: &str,
    ordinal: usize,
    text: &[String],
) -> Result<()> {
    db.prepare_cached("UPDATE spine_items SET paragraphs_json=? WHERE book_id=? AND ordinal=? AND paragraphs_json IS NULL AND paragraphs_blob IS NULL")?.execute(params![serde_json::to_string(text)?,id,ordinal])?;
    for (i, line) in text.iter().enumerate() {
        index_line(db, id, ordinal, i, line)?;
    }
    Ok(())
}

pub fn index_line(db: &Connection, id: &str, ordinal: usize, i: usize, line: &str) -> Result<()> {
    let row=db.prepare_cached("INSERT INTO fts_map(spine_id,paragraph) VALUES((SELECT id FROM spine_items WHERE book_id=? AND ordinal=?),?)")?.insert(params![id,ordinal,i])?;
    db.prepare_cached("INSERT INTO chapter_fts(rowid,body) VALUES(?,?)")?
        .execute(params![row, line])?;
    Ok(())
}

pub fn clear_book_index(db: &Connection, id: &str) -> Result<()> {
    db.execute(
        "DELETE FROM fts_map WHERE spine_id IN (SELECT id FROM spine_items WHERE book_id=?)",
        [id],
    )?;
    Ok(())
}
fn clear_chapter_index(db: &Connection, id: &str, ordinal: usize) -> Result<()> {
    db.prepare_cached("DELETE FROM fts_map WHERE spine_id=(SELECT id FROM spine_items WHERE book_id=? AND ordinal=?)")?.execute(params![id,ordinal])?;
    Ok(())
}

pub fn index_chapter(db: &Connection, id: &str, ordinal: usize, text: &[String]) -> Result<()> {
    clear_chapter_index(db, id, ordinal)?;
    index_chapter_fresh(db, id, ordinal, text)
}

pub const MAX_PARAGRAPHS: usize = 180;
const MAX_CHAPTERS: usize = 4;
const MAX_WRITE_TIME: Duration = Duration::from_millis(6);

#[derive(PartialEq)]
struct FtsJob {
    book: String,
    ordinal: usize,
    paragraph: usize,
    eligible: bool,
}

struct FtsChapter {
    ordinal: usize,
    kind: String,
    raw: Vec<u8>,
    lines: Vec<String>,
}

const FTS_CHAPTERS: &str = "SELECT ordinal,kind,coalesce(CAST(paragraphs_json AS BLOB),paragraphs_blob),paragraphs_json IS NULL FROM spine_items
     WHERE book_id=?1 AND ordinal>=?2 AND (paragraphs_json IS NOT NULL OR paragraphs_blob IS NOT NULL) ORDER BY ordinal LIMIT ?3";

impl FtsJob {
    fn head(db: &Connection) -> Result<Option<Self>> {
        Ok(db.prepare_cached(
            "SELECT q.book_id,q.next_ordinal,q.next_paragraph,
             EXISTS(SELECT 1 FROM local_books b WHERE b.id=q.book_id AND b.status!='taken_down'
               AND NOT EXISTS(SELECT 1 FROM pending_book_purges WHERE book_id=b.id)
               AND NOT EXISTS(SELECT 1 FROM denied_local_books d WHERE d.id=b.id AND d.reason='taken_down'))
             FROM pending_fts_index q ORDER BY q.queued_at LIMIT 1",
        )?.query_row([], |r| Ok(Self {
            book: r.get(0)?,
            ordinal: r.get(1)?,
            paragraph: r.get(2)?,
            eligible: r.get(3)?,
        })).optional()?)
    }

    fn chapters(&self, db: &Connection) -> Result<Vec<FtsChapter>> {
        if !self.eligible {
            return Ok(Vec::new());
        }
        let mut stmt = db.prepare_cached(FTS_CHAPTERS)?;
        let rows = stmt.query_map(params![self.book, self.ordinal, MAX_CHAPTERS], |r| {
            let raw: Vec<u8> = r.get(2)?;
            Ok(FtsChapter {
                ordinal: r.get(0)?,
                kind: r.get(1)?,
                lines: if r.get::<_, bool>(3)? {
                    // Match the plain-cache recovery path. One damaged chapter
                    // must not starve the rest of the index queue.
                    content::unpack(&raw)
                        .ok()
                        .and_then(|data| serde_json::from_str(&data).ok())
                        .unwrap_or_default()
                } else {
                    serde_json::from_slice(&raw).unwrap_or_default()
                },
                raw,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub book_id: String,
    pub book_title: String,
    pub chapter_index: usize,
    pub chapter_title: String,
    pub paragraph_index: usize,
    pub snippet: String,
    pub match_term: String,
}

const SEARCH_LIMIT: usize = 200;

#[derive(Clone, Copy, Debug, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SearchDirection {
    Earlier,
    Later,
}

#[derive(Clone, Copy, Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchCursor {
    pub chapter_index: usize,
    pub paragraph_index: usize,
    pub direction: SearchDirection,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchPage {
    pub hits: Vec<SearchHit>,
    pub has_more: bool,
}

impl SearchPage {
    fn from_hits(mut hits: Vec<SearchHit>) -> Self {
        let has_more = hits.len() > SEARCH_LIMIT;
        hits.truncate(SEARCH_LIMIT);
        Self { hits, has_more }
    }
}

pub fn detach_and_delete(db: &Connection, id: &str) -> Result<()> {
    detach_metadata_without_deleting_row(db, id)?;
    db.execute("DELETE FROM pending_book_purges WHERE book_id=?", [id])?;
    delete_book_row(db, id)
}

fn delete_book_row(db: &Connection, id: &str) -> Result<()> {
    clear_catalog_generations(db, id)?;
    db.execute("DELETE FROM local_books WHERE id=?", [id])?;
    Ok(())
}

fn detach_metadata_without_deleting_row(db: &Connection, id: &str) -> Result<()> {
    db.prepare_cached(
        "INSERT OR IGNORE INTO pending_unlinks
         SELECT book_id,relative_path FROM assets WHERE book_id=?1
         UNION ALL SELECT book_id,relative_path FROM cover_variants WHERE book_id=?1",
    )?
    .execute([id])?;
    if db.table_exists(None, "client_settings")? {
        let key = format!("memo:{id}");
        // A corrupt setting must not block a takedown, even for invalid UTF-8.
        let raw: Option<Vec<u8>> = db
            .query_row(
                "SELECT CAST(value AS BLOB) FROM client_settings WHERE key=? AND value IS NOT NULL",
                [&key],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(raw) = raw
            && let Ok(memo) = serde_json::from_slice::<String>(&raw)
            && !memo.trim().is_empty()
        {
            // The indexed ':'..';' range covers collision ids (':' + 32 hex
            // digits). Only a later import can save a new memo after deletion.
            db.execute(
                "WITH retired AS (
                   SELECT max(deleted_at) AS last_delete FROM mark_tombstones
                   WHERE id=?2 OR (id>=?2||':' AND id<?2||';' AND length(id)=length(?2)+33)
                 )
                 INSERT INTO marks(id,kind,note,anchor_state,visibility,origin_label,detached_at,updated_at)
                 SELECT CASE WHEN last_delete IS NOT NULL OR EXISTS(SELECT 1 FROM marks WHERE id=?2)
                             THEN ?2||':'||hex(randomblob(16)) ELSE ?2 END,
                        'book_note',?3,'detached','private_self',b.title,unixepoch()*1000,unixepoch()*1000
                 FROM retired LEFT JOIN local_books b ON b.id=?1
                 WHERE (last_delete IS NULL OR b.created_at>last_delete)
                   AND NOT EXISTS(
                     SELECT 1 FROM marks
                     WHERE (book_id=?1 OR id IN (SELECT id FROM detached_mark_links WHERE identity=b.stable_identity) OR id=?2 OR
                            (id>=?2||':' AND id<?2||';' AND length(id)=length(?2)+33))
                       AND coalesce(book_id,?1)=?1 AND owned=1 AND kind='book_note' AND note=?3
                   )",
                params![id, key, memo],
            )?;
        }
        db.execute(
            "DELETE FROM client_settings WHERE key IN
             ('cover:'||?1,'hide:'||?1,'finished:'||?1,'completed_at:'||?1,'memo:'||?1)",
            [id],
        )?;
    }
    db.prepare_cached(
        "DELETE FROM marks WHERE book_id=? AND (owned=0 OR trim(coalesce(note,''))='')",
    )?
    .execute([id])?;
    db.prepare_cached(
        "UPDATE marks SET book_id=NULL,anchor_state='detached',detached_at=unixepoch()*1000,
         origin_label=(SELECT title FROM local_books WHERE id=?1),quote=NULL,locator_json=NULL,
         canonical_work_slug=NULL,canonical_chapter_slug=NULL,visibility='private_self'
         WHERE book_id=?1",
    )?
    .execute([id])?;
    db.prepare_cached("DELETE FROM preferences WHERE target_kind='book' AND target_id=?")?
        .execute([id])?;
    // The legacy mirror may embed both the chapter bodies and quotation text.
    if let Some(raw) = db
        .query_row(
            "SELECT value_json FROM golden_kv WHERE key='state_v1'
                 AND (instr(value_json,?1)>0 OR instr(value_json,'\\u')>0)",
            [id],
            |r| r.get::<_, String>(0),
        )
        .optional()?
    {
        let mut state: serde_json::Value = serde_json::from_str(&raw)?;
        for (collection, key) in [("books", "id"), ("marks", "bookId")] {
            if let Some(rows) = state[collection].as_array_mut() {
                rows.retain(|row| row[key] != id);
            }
        }
        for key in ["progress", "memos"] {
            if let Some(map) = state[key].as_object_mut() {
                map.remove(id);
            }
        }
        db.execute(
            "UPDATE golden_kv SET value_json=? WHERE key='state_v1'",
            [state.to_string()],
        )?;
    }
    db.prepare_cached("DELETE FROM quarantine WHERE book_id=?")?
        .execute([id])?;
    db.prepare_cached("DELETE FROM pending_fts_index WHERE book_id=?")?
        .execute([id])?;
    Ok(())
}

// Restore explicitly on both commit and rollback. Drop is a fallback for
// unwinding or a failed first attempt. FTS5 secure-delete stays on throughout.
struct RestoreSecureDelete<'a>(Option<&'a Connection>);

impl RestoreSecureDelete<'_> {
    fn restore(&mut self) -> Result<()> {
        if let Some(db) = self.0 {
            let mode: i64 = db.query_row("PRAGMA main.secure_delete=ON", [], |r| r.get(0))?;
            ensure!(mode == 1, "failed to restore secure_delete");
            self.0 = None;
        }
        Ok(())
    }
}

impl Drop for RestoreSecureDelete<'_> {
    fn drop(&mut self) {
        if let Err(error) = self.restore() {
            eprintln!("Failed to restore SQLite secure_delete: {error}");
        }
    }
}

fn retire_remote_records(db: &Connection, id: &str, reference: &str) -> Result<()> {
    for sql in [
        "DELETE FROM remote_cache WHERE root_ref=?1 OR remote_ref=?1",
        "DELETE FROM sync_outbox WHERE root_ref=?1",
        "DELETE FROM publications WHERE book_ref=?1",
    ] {
        for key in [id, reference] {
            db.execute(sql, [key])?;
        }
    }
    Ok(())
}

fn configure_durability(db: &Connection, scope: &str) -> Result<()> {
    db.execute_batch(if scope == "device" {
        "PRAGMA synchronous=NORMAL"
    } else {
        "PRAGMA synchronous=FULL"
    })?;
    Ok(())
}

fn with_delete_settings(
    db: &Connection,
    personal: bool,
    delete: impl FnOnce() -> Result<()>,
) -> Result<()> {
    let mut restore = RestoreSecureDelete(personal.then_some(db));
    if personal {
        db.execute_batch("PRAGMA main.secure_delete=OFF")?;
    }
    let deletion = delete();
    if let Err(error) = restore.restore() {
        if let Err(deletion_error) = deletion {
            return Err(
                deletion_error.context(format!("secure_delete restoration failed: {error}"))
            );
        }
        return Err(error);
    }
    deletion
}

fn preserve_reading_data(db: &Connection, id: &str, purge: bool) -> Result<()> {
    let identity: String = db.query_row(
        "SELECT stable_identity FROM local_books WHERE id=?",
        [id],
        |r| r.get(0),
    )?;
    if purge {
        db.execute("DELETE FROM marks WHERE book_id=?1 OR id IN (SELECT id FROM detached_mark_links WHERE identity=?2)",params![id,identity])?;
        db.execute(
            "DELETE FROM detached_bookmarks WHERE identity=?",
            [&identity],
        )?;
        db.execute(
            "DELETE FROM detached_progress WHERE identity=?",
            [&identity],
        )?;
        if db.table_exists(None, "client_settings")? {
            db.execute("DELETE FROM client_settings WHERE key='memo:'||?1", [id])?;
        }
    } else {
        db.execute("INSERT OR REPLACE INTO detached_progress
            SELECT ?1,current_locator,furthest_locator,completed_json,reading_round,updated_at,furthest_index,furthest_offset
            FROM reading_progress WHERE book_id=?2",params![identity,id])?;
        db.execute("INSERT OR REPLACE INTO detached_bookmarks
            SELECT ?1,b.id,b.chapter_index,b.chapter_key,b.chapter_title,b.excerpt,b.created_at,p.value_json
            FROM bookmarks b LEFT JOIN preferences p ON p.target_kind='book' AND p.target_id=b.book_id
            AND p.key='bookmark.locator:'||b.id WHERE b.book_id=?2",params![identity,id])?;
        db.execute("INSERT OR REPLACE INTO detached_mark_links
            SELECT id,?1,anchor_state,locator_json,quote FROM marks WHERE book_id=?2 AND owned=1
            AND (kind IN ('highlight','bookmark') OR trim(coalesce(note,''))<>'' OR coalesce(quote,'')<>'')",params![identity,id])?;
        db.execute("UPDATE marks SET book_id=NULL,anchor_state='detached',detached_at=unixepoch()*1000,
            origin_label=(SELECT title FROM local_books WHERE id=?1),visibility='private_self',
            quote=CASE WHEN kind='highlight' OR trim(coalesce(note,''))='' THEN quote END,locator_json=NULL
            WHERE book_id=?1 AND id IN (SELECT id FROM detached_mark_links WHERE identity=?2)",params![id,identity])?;
    }
    db.execute("DELETE FROM reading_progress WHERE book_id=?", [id])?;
    db.execute("DELETE FROM bookmarks WHERE book_id=?", [id])?;
    Ok(())
}

pub fn reattach_reading_data(db: &Connection, id: &str) -> Result<()> {
    let identity:String=db.query_row("SELECT stable_identity FROM local_books WHERE id=? AND source_kind IN ('local','personal_cloud') AND scope_key='device'",[id],|r|r.get(0))?;
    db.execute(
        "UPDATE marks SET book_id=?1,anchor_state=l.anchor,detached_at=NULL,
        locator_json=l.locator,quote=l.quote FROM detached_mark_links l
        WHERE marks.id=l.id AND l.identity=?2 AND marks.owned=1 AND marks.book_id IS NULL",
        params![id, identity],
    )?;
    db.execute("INSERT OR IGNORE INTO reading_progress(book_id,current_locator,furthest_locator,completed_json,reading_round,updated_at,furthest_index,furthest_offset)
        SELECT ?1,current_locator,furthest_locator,completed_json,reading_round,updated_at,furthest_index,furthest_offset FROM detached_progress WHERE identity=?2",params![id,identity])?;
    db.execute("INSERT OR IGNORE INTO bookmarks SELECT id,?1,chapter_index,chapter_key,chapter_title,excerpt,created_at FROM detached_bookmarks WHERE identity=?2",params![id,identity])?;
    db.execute("INSERT OR IGNORE INTO preferences(target_kind,target_id,key,value_json)
        SELECT 'book',?1,'bookmark.locator:'||id,locator FROM detached_bookmarks WHERE identity=?2 AND locator IS NOT NULL",params![id,identity])?;
    for table in [
        "detached_mark_links",
        "detached_bookmarks",
        "detached_progress",
    ] {
        db.execute(
            &format!("DELETE FROM {table} WHERE identity=?"),
            [&identity],
        )?;
    }
    Ok(())
}

fn queue_cloud_delete(db: &Connection, id: &str) -> Result<()> {
    let (identity, target): (String, String) = db.query_row(
        "SELECT stable_identity,json_extract(value,'$') FROM local_books,client_settings
        WHERE id=? AND key='byos_originals_destination'",
        [id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let hash = identity
        .strip_prefix("sha256:")
        .and_then(|s| s.split_once(':'))
        .filter(|(h, n)| {
            h.len() == 64
                && h.bytes().all(|b| b.is_ascii_hexdigit())
                && n.parse::<u64>().is_ok_and(|n| n > 0)
        })
        .ok_or_else(|| anyhow::anyhow!("invalid book identity"))?
        .0;
    ensure!(!target.is_empty(), "no cloud destination");
    db.execute("INSERT INTO client_settings(key,value) VALUES(?1,json_object('Pending',json_object(
        'identity',?2,'token',lower(hex(randomblob(16))),'published',json('false'))))
        ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE json_type(client_settings.value,'$.Pending') IS NULL",
        params![format!("byos_delete:{target}:{hash}"),identity])?;
    Ok(())
}

fn record_shelf_removal(db: &Connection, id: &str) -> Result<()> {
    db.prepare_cached(
        "INSERT INTO preferences(target_kind,target_id,key,value_json)
         VALUES('book',?,'shelf.removed','true')",
    )?
    .execute([id])?;
    Ok(())
}

impl Partition {
    /// A worker may attach to an initialized partition without running
    /// migration or pending file cleanup on every network request.
    pub fn attach(dir: &Path, scope: &str) -> Result<Self> {
        Self::attach_with_timeout(dir, scope, BUSY_TIMEOUT)
    }

    /// Queue workers yield to foreground writers even during connection setup.
    pub fn attach_worker(dir: &Path, scope: &str) -> Result<Self> {
        Self::attach_with_timeout(dir, scope, Duration::ZERO)
    }

    fn attach_with_timeout(dir: &Path, scope: &str, timeout: Duration) -> Result<Self> {
        use rusqlite::OpenFlags;
        let file = if scope == "device" {
            "library.sqlite"
        } else {
            "account.sqlite"
        };
        let db = Connection::open_with_flags(
            dir.join(file),
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        db.busy_timeout(timeout)?;
        supported_version(&db)?;
        db.execute_batch("PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON;")?;
        configure_durability(&db, scope)?;
        content::register(&db)?;
        ensure!(
            db.query_row(
                "SELECT scope FROM partition_identity WHERE singleton=1",
                [],
                |r| r.get::<_, String>(0)
            )? == scope
        );
        Ok(Self {
            db,
            dir: dir.canonicalize()?,
            scope: scope.to_owned(),
        })
    }
    pub fn open(dir: &Path, scope: &str) -> Result<Self> {
        Self::open_inner(dir, scope, false)
    }

    /// The shell schedules ordinary device file cleanup on its purge worker.
    /// Never defer the copyright barrier or open account content through here.
    pub fn open_personal_for_startup(dir: &Path) -> Result<Self> {
        Self::open_inner(dir, "device", true)
    }

    pub fn finish_personal_unlinks(&self) -> Result<()> {
        ensure!(self.scope == "device");
        self.unlink_pending(None)
    }

    fn open_inner(dir: &Path, scope: &str, defer_unlinks: bool) -> Result<Self> {
        let personal = scope == "device";
        for sub in if personal {
            &["covers", "originals", "fonts"][..]
        } else {
            &["covers", "reading"][..]
        } {
            fs::create_dir_all(dir.join(sub))?;
        }
        let db = Connection::open(dir.join(if personal {
            "library.sqlite"
        } else {
            "account.sqlite"
        }))?;
        db.busy_timeout(BUSY_TIMEOUT)?;
        let version = supported_version(&db)?;
        ensure!(
            (3..=migration_v6::VERSION).contains(&version)
                || db.query_row(
                    "SELECT count(*)=0 FROM sqlite_master WHERE type='table'",
                    [],
                    |r| r.get::<_, bool>(0)
                )?,
            "migration required"
        );
        initialize(&db, scope)?;
        let p = Self {
            db,
            dir: dir.canonicalize()?,
            scope: scope.into(),
        };
        // A normal reader opening the library need not truncate another
        // connection's WAL. A durable denial also covers a prior busy checkpoint
        // after all rows and pending_unlinks had already been removed.
        let needs_cleanup: bool = p.db.query_row(
            "SELECT (NOT ?1 AND EXISTS(SELECT 1 FROM pending_unlinks u
                WHERE NOT EXISTS(SELECT 1 FROM pending_book_purges p WHERE p.book_id=u.book_id)))
             OR EXISTS(SELECT 1 FROM local_books WHERE status='taken_down')
             OR EXISTS(SELECT 1 FROM denied_books WHERE account_scope=?2 AND reason='taken_down')",
            params![defer_unlinks, p.scope],
            |row| row.get(0),
        )?;
        if needs_cleanup {
            p.finish_cleanup()?;
        }
        Ok(p)
    }
    pub fn queue_deferred_fts(&self, book_id: &str) -> Result<()> {
        self.db.execute(
            "INSERT OR REPLACE INTO pending_fts_index(book_id,queued_at,next_ordinal)
             VALUES(?1,unixepoch()*1000,0)",
            [book_id],
        )?;
        Ok(())
    }

    /// Move an existing job ahead of ordinary imports without resetting its
    /// chapter cursor. Returns false if the job has already finished or is absent.
    pub fn prioritize_fts_book(&self, book_id: &str) -> Result<bool> {
        let changed = self.db.execute(
            "UPDATE pending_fts_index SET queued_at=0 WHERE book_id=?1",
            [book_id],
        )?;
        Ok(changed > 0)
    }

    pub fn pending_fts_count(&self) -> Result<usize> {
        Ok(self
            .db
            .query_row("SELECT count(*) FROM pending_fts_index", [], |r| r.get(0))?)
    }

    pub fn is_book_fts_pending(&self, book_id: &str) -> Result<bool> {
        Ok(self
            .db
            .prepare_cached("SELECT EXISTS(SELECT 1 FROM pending_fts_index WHERE book_id=?)")?
            .query_row([book_id], |r| r.get(0))?)
    }

    pub fn drain_pending_fts_chunk(&mut self, max_paragraphs: usize) -> Result<(usize, bool)> {
        let Some(job) = FtsJob::head(&self.db)? else {
            return Ok((0, false));
        };
        // Finish the read and JSON decoding before reserving the WAL writer.
        let chapters = job.chapters(&self.db)?;
        self.write_fts_chunk(&job, &chapters, max_paragraphs, |start| start.elapsed())
    }

    fn write_fts_chunk(
        &mut self,
        job: &FtsJob,
        chapters: &[FtsChapter],
        max_paragraphs: usize,
        mut elapsed: impl FnMut(Instant) -> Duration,
    ) -> Result<(usize, bool)> {
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let start = Instant::now();
        // Recheck the priority winner, both offsets and any intervening purge or denial.
        let current = FtsJob::head(&tx)?;
        if current.as_ref() != Some(job) {
            return Ok((0, current.is_some()));
        }
        let id = &job.book;
        let mut indexed = 0;
        let mut next = None;
        if job.eligible {
            let limit = if max_paragraphs == 0 {
                MAX_PARAGRAPHS
            } else {
                max_paragraphs.min(MAX_PARAGRAPHS)
            };
            let mut remaining = limit;
            let mut source = tx.prepare_cached(FTS_CHAPTERS)?;
            let mut rows = source.query(params![id, job.ordinal, MAX_CHAPTERS])?;
            let mut clear = tx.prepare_cached(
                "DELETE FROM fts_map WHERE id IN (SELECT id FROM fts_map WHERE spine_id=(SELECT id FROM spine_items WHERE book_id=?1 AND ordinal=?2) LIMIT ?3)",
            )?;

            let mut seek = job.ordinal;
            'chapters: for (visited, chapter) in chapters.iter().enumerate() {
                if visited > 0 && (remaining == 0 || elapsed(start) >= MAX_WRITE_TIME) {
                    break;
                }
                // A reimport may reuse the same queued_at and offsets. Compare the
                // actual source, including invalid UTF-8, before using decoded data.
                let ordinal = chapter.ordinal;
                let Some(row) = rows.next()? else {
                    return Ok((0, true));
                };
                if row.get::<_, usize>(0)? != ordinal
                    || row.get_ref(1)?.as_str()? != chapter.kind
                    || row.get_ref(2)? != rusqlite::types::ValueRef::Blob(&chapter.raw)
                {
                    return Ok((0, true));
                }
                let mut offset = if ordinal == job.ordinal {
                    job.paragraph
                } else {
                    0
                };
                if offset == 0 {
                    // Offset zero doubles as the clearing phase. Never clear again
                    // after committing even one source slot in this chapter.
                    loop {
                        let batch = remaining.min(16);
                        let deleted = clear.execute(params![id, ordinal, batch])?;
                        remaining -= deleted;
                        if remaining == 0 || (deleted > 0 && elapsed(start) >= MAX_WRITE_TIME) {
                            next = Some((ordinal, 0));
                            break 'chapters;
                        }
                        if deleted < batch {
                            break;
                        }
                    }
                }
                let comic = chapter.kind == "comic_page";
                while let Some(line) = chapter.lines.get(offset) {
                    // Always make one unit of progress even on a slow first step.
                    if remaining == 0 || (remaining < limit && elapsed(start) >= MAX_WRITE_TIME) {
                        next = Some((ordinal, offset));
                        break 'chapters;
                    }
                    if !comic || !line.trim().is_empty() {
                        index_line(&tx, id, ordinal, offset, line)?;
                        indexed += 1;
                    }
                    offset += 1;
                    remaining -= 1;
                }
                seek = ordinal + 1;
            }
            if next.is_none() {
                // Key-only lookahead retires an exact-boundary EOF without loading
                // a fifth chapter and skips gaps or uncached spine items.
                next = tx
                    .prepare_cached(
                        "SELECT ordinal FROM spine_items WHERE book_id=?1 AND ordinal>=?2
                     AND (paragraphs_json IS NOT NULL OR paragraphs_blob IS NOT NULL) ORDER BY ordinal LIMIT 1",
                    )?
                    .query_row(params![id, seek], |r| Ok((r.get::<_, usize>(0)?, 0)))
                    .optional()?;
            }
        }
        if let Some((ordinal, paragraph)) = next {
            tx.execute(
                "UPDATE pending_fts_index SET next_ordinal=?2,next_paragraph=?3 WHERE book_id=?1",
                params![id, ordinal, paragraph],
            )?;
        } else {
            tx.execute("DELETE FROM pending_fts_index WHERE book_id=?", [id])?;
        }
        tx.commit()?;
        Ok((indexed, next.is_some() || self.pending_fts_count()? > 0))
    }

    pub fn search(&self, book: Option<&str>, term: &str) -> Result<Vec<SearchHit>> {
        Ok(self.search_page(book, term, None)?.hits)
    }

    /// A cursor is exclusive and relative to one book. Both directions return
    /// the closest hits first. The last hit can be used as the next cursor.
    pub fn search_page(
        &self,
        book: Option<&str>,
        term: &str,
        cursor: Option<SearchCursor>,
    ) -> Result<SearchPage> {
        ensure!(
            cursor.is_none() || book.is_some(),
            "search cursor requires book"
        );
        ensure!(!term.is_empty() && term.len() <= 512);
        let short = term.chars().count() < 3;
        // Trigrams cannot narrow short queries. A book being indexed also
        // needs a complete source of matches, including chapters not yet indexed.
        if let Some(id) = book
            && (short || self.is_book_fts_pending(id)?)
        {
            let tx = self
                .db
                .is_autocommit()
                .then(|| self.db.unchecked_transaction())
                .transpose()?;
            let visible = self
                .db
                .prepare_cached(
                    "SELECT coalesce(o.title,b.title), NOT EXISTS(
                     SELECT 1 FROM spine_items WHERE book_id=?1 AND paragraphs_json IS NULL AND paragraphs_blob IS NULL)
                 FROM local_books b LEFT JOIN book_metadata_overrides o ON o.book_id=b.id
                 WHERE b.id=?1 AND b.status!='taken_down' AND b.availability!='quarantine'
                 AND NOT EXISTS(SELECT 1 FROM removed_from_shelf WHERE book_id=b.id)
                 AND NOT EXISTS(SELECT 1 FROM pending_book_purges pbp WHERE pbp.book_id=b.id AND pbp.mode='remove_entry')
                 AND (b.source_kind IN ('local','personal_cloud') OR
                 (b.source_kind='reading_book' AND b.enrolled=1
                  AND NOT EXISTS(SELECT 1 FROM denied_local_books d WHERE d.id=b.id)))",
                )?
                .query_row([id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, bool>(1)?)))
                .optional()?;
            match visible {
                None => return Ok(SearchPage::from_hits(Vec::new())),
                Some((title, true)) => {
                    return self.search_book_spine_short(id, &title, term, cursor);
                }
                Some((_, false)) => drop(tx), // Legacy spines can lack the paragraph cache.
            }
        }
        let query = format!("\"{}\"", term.replace('"', "\"\""));
        let (comparison, order) = match cursor.map(|c| c.direction) {
            Some(SearchDirection::Earlier) => ("<", "DESC"),
            _ => (">", "ASC"),
        };
        let source = if short {
            "fts_map m"
        } else {
            "chapter_fts JOIN fts_map m ON m.id=chapter_fts.rowid"
        };
        let predicate = if short {
            "?1 IS NOT NULL"
        } else {
            "chapter_fts MATCH ?1"
        };
        let sql=format!(
            "SELECT b.id,coalesce(o.title,b.title),s.ordinal,coalesce(s.title,''),m.paragraph,s.id
             FROM {source} JOIN spine_items s ON s.id=m.spine_id JOIN local_books b ON b.id=s.book_id
             LEFT JOIN book_metadata_overrides o ON o.book_id=b.id
             WHERE {predicate} AND (?2 IS NULL OR b.id=?2)
             AND (?3 IS NULL OR (s.ordinal,m.paragraph) {comparison} (?3,?4))
             AND b.status!='taken_down' AND b.availability!='quarantine'
             AND NOT EXISTS(SELECT 1 FROM removed_from_shelf WHERE book_id=b.id)
             AND NOT EXISTS(SELECT 1 FROM pending_book_purges pbp WHERE pbp.book_id=b.id AND pbp.mode='remove_entry')
             AND (b.source_kind IN ('local','personal_cloud') OR (b.source_kind='reading_book'
                  AND b.enrolled=1 AND NOT EXISTS(SELECT 1 FROM denied_local_books d WHERE d.id=b.id)))
             ORDER BY b.id,s.ordinal {order},m.paragraph {order} LIMIT ?5");
        let mut stmt = self.db.prepare_cached(&sql)?;
        let mut rows = stmt.query(params![
            query,
            book,
            cursor.map(|c| c.chapter_index),
            cursor.map(|c| c.paragraph_index),
            if short { -1 } else { (SEARCH_LIMIT + 1) as i64 }
        ])?;
        let matcher = ShortMatcher::new(term);
        let mut hits = Vec::new();
        let mut last = None;
        let mut lines = Vec::<String>::new();
        while let Some(r) = rows.next()? {
            let spine: String = r.get(5)?;
            if last.as_ref() != Some(&spine) {
                lines=self.db.prepare_cached("SELECT coalesce(paragraphs_json,ps_inflate(paragraphs_blob)) FROM spine_items WHERE id=?")?.query_row([&spine],|row|Ok(cached_paragraphs(row.get_ref(0)?,None)))?;
                last = Some(spine);
            }
            let paragraph_index: usize = r.get(4)?;
            let body = lines.get(paragraph_index).map_or("", String::as_str);
            let pos = matcher.find(body);
            if short && pos.is_none() {
                continue;
            }
            hits.push(SearchHit {
                book_id: r.get(0)?,
                book_title: r.get(1)?,
                chapter_index: r.get(2)?,
                chapter_title: safe_chapter_title(r.get_ref(3)?.as_str()?, r.get(2)?),
                paragraph_index,
                snippet: extract_snippet(body, pos.unwrap_or(0)),
                match_term: term.into(),
            });
            if hits.len() > SEARCH_LIMIT {
                break;
            }
        }
        Ok(SearchPage::from_hits(hits))
    }

    fn search_book_spine_short(
        &self,
        book_id: &str,
        book_title: &str,
        term: &str,
        cursor: Option<SearchCursor>,
    ) -> Result<SearchPage> {
        let matcher = ShortMatcher::new(term);
        let earlier = cursor.is_some_and(|c| c.direction == SearchDirection::Earlier);
        let sql = if earlier {
            "SELECT ordinal,coalesce(title,''),coalesce(paragraphs_json,ps_inflate(paragraphs_blob)) FROM spine_items
             WHERE book_id=?1 AND ordinal<=?2 ORDER BY ordinal DESC"
        } else {
            "SELECT ordinal,coalesce(title,''),coalesce(paragraphs_json,ps_inflate(paragraphs_blob)) FROM spine_items
             WHERE book_id=?1 AND ordinal>=?2 ORDER BY ordinal"
        };
        let mut st = self.db.prepare_cached(sql)?;
        let mut rows = st.query(params![book_id, cursor.map_or(0, |c| c.chapter_index)])?;
        let mut hits = Vec::new();
        while let Some(r) = rows.next()? {
            let ordinal: usize = r.get(0)?;
            let chapter_title = safe_chapter_title(r.get_ref(1)?.as_str()?, ordinal);
            let paragraphs = cached_paragraphs(r.get_ref(2)?, Some(&matcher));
            let here = cursor.filter(|c| c.chapter_index == ordinal);
            let len = paragraphs.len();
            let range = match here {
                Some(c) if earlier => 0..c.paragraph_index.min(len),
                Some(c) => c.paragraph_index.saturating_add(1).min(len)..len,
                None => 0..len,
            };
            for i in 0..range.len() {
                let para_idx = if earlier {
                    range.end - 1 - i
                } else {
                    range.start + i
                };
                let body = &paragraphs[para_idx];
                if let Some(byte_idx) = matcher.find(body) {
                    hits.push(SearchHit {
                        book_id: book_id.to_owned(),
                        book_title: book_title.to_owned(),
                        chapter_index: ordinal,
                        chapter_title: chapter_title.clone(),
                        paragraph_index: para_idx,
                        snippet: extract_snippet(body, byte_idx),
                        match_term: term.to_owned(),
                    });
                    if hits.len() > SEARCH_LIMIT {
                        return Ok(SearchPage::from_hits(hits));
                    }
                }
            }
        }
        Ok(SearchPage::from_hits(hits))
    }

    pub fn resume_root(&self) -> PathBuf {
        self.dir.join(".ps-resume")
    }

    pub fn resume_book_dir(&self, book_ref: &str) -> PathBuf {
        let name = if safe_key(book_ref) && book_ref.len() <= 64 {
            book_ref.to_owned()
        } else {
            let mut h: u64 = 0xcbf29ce484222325;
            for b in book_ref.as_bytes() {
                h ^= u64::from(*b);
                h = h.wrapping_mul(0x100000001b3);
            }
            format!("ref-{:016x}-{}", h, book_ref.len())
        };
        self.resume_root().join(name)
    }

    pub fn purge_resume(&self, book_ref: &str) -> Result<()> {
        if book_ref.is_empty() {
            return Ok(());
        }
        let dir = self.resume_book_dir(book_ref);
        if let Err(err) = fs::remove_dir_all(&dir)
            && err.kind() != std::io::ErrorKind::NotFound
        {
            return Err(err.into());
        }
        Ok(())
    }

    pub fn purge_all_resumes(&self) -> Result<()> {
        let dir = self.resume_root();
        if let Err(err) = fs::remove_dir_all(&dir)
            && err.kind() != std::io::ErrorKind::NotFound
        {
            return Err(err.into());
        }
        Ok(())
    }

    /// Detach user metadata and hide entries atomically. The worker owns all
    /// FTS deletes, cascades and managed file removal.
    ///
    /// Only newly staged or upgraded entries are returned. Releasing an
    /// already released copy is a no-op, even after its purge finishes.
    /// RemoveEntry supersedes ReleaseCopy and cannot be downgraded.
    pub fn stage_remove_books(
        &mut self,
        ids: &[&str],
        mode: RemoveMode,
    ) -> Result<Vec<StagedBookRemoval>> {
        self.stage_remove_with_options(ids, mode, false, false)
    }
    pub fn stage_remove_with_options(
        &mut self,
        ids: &[&str],
        mode: RemoveMode,
        purge: bool,
        delete_cloud: bool,
    ) -> Result<Vec<StagedBookRemoval>> {
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut staged = Vec::new();
        let mut lookup = tx.prepare(
            "SELECT CAST(b.title AS BLOB),b.storage_mode,f.uri,b.remote_ref,b.slug,
                    b.source_kind IN ('local','personal_cloud') AND b.availability!='quarantine'
                    AND NOT EXISTS(SELECT 1 FROM quarantine WHERE book_id=b.id),p.mode,b.local_file_released
             FROM local_books b LEFT JOIN file_bindings f ON f.book_id=b.id
             LEFT JOIN pending_book_purges p ON p.book_id=b.id WHERE b.id=?1",
        )?;
        for &id in ids {
            let Some((book, sync_removal, pending, released)) = lookup
                .query_row([id], |r| {
                    Ok((
                        StagedBookRemoval {
                            book_id: id.to_owned(),
                            // A corrupt display title must not block quarantine cleanup.
                            title: String::from_utf8_lossy(r.get_ref(0)?.as_blob()?).into_owned(),
                            storage_mode: r.get(1)?,
                            linked_uri: r.get(2)?,
                            remote_ref: r.get(3)?,
                            slug: r.get(4)?,
                            mode,
                        },
                        r.get::<_, bool>(5)?,
                        r.get::<_, Option<String>>(6)?,
                        r.get::<_, bool>(7)?,
                    ))
                })
                .optional()?
            else {
                continue;
            };
            // A second request must not downgrade a removal or turn a
            // previously quarantined identity into a syncable tombstone.
            if pending.as_deref() == Some("remove_entry")
                || (pending.is_some() && mode == RemoveMode::ReleaseCopy)
            {
                continue;
            }
            let queued_mode = match mode {
                RemoveMode::ReleaseCopy => {
                    ensure!(
                        self.scope == "device" && book.storage_mode == "copy",
                        "only a managed personal copy can be released"
                    );
                    if released {
                        continue;
                    }
                    tx.prepare_cached(
                        "INSERT OR IGNORE INTO pending_unlinks
                         SELECT book_id,relative_path FROM assets
                         WHERE book_id=? AND relative_path LIKE 'originals/%'",
                    )?
                    .execute([id])?;
                    tx.prepare_cached(
                        "UPDATE local_books SET local_file_released=1,availability='missing' WHERE id=?",
                    )?
                    .execute([id])?;
                    tx.prepare_cached("UPDATE file_bindings SET status='missing' WHERE book_id=?")?
                        .execute([id])?;
                    tx.prepare_cached("DELETE FROM pending_fts_index WHERE book_id=?")?
                        .execute([id])?;
                    "release_copy"
                }
                RemoveMode::RemoveEntry => {
                    if self.scope == "device" && sync_removal {
                        if delete_cloud {
                            queue_cloud_delete(&tx, id)?;
                        }
                        preserve_reading_data(&tx, id, purge)?;
                    }
                    detach_metadata_without_deleting_row(&tx, id)?;
                    if self.scope == "device" && sync_removal && !purge {
                        tx.execute("INSERT OR IGNORE INTO detached_mark_links(id,identity,anchor)
                            SELECT m.id,b.stable_identity,'anchored' FROM marks m JOIN local_books b ON b.id=?1
                            WHERE m.kind='book_note' AND m.book_id IS NULL AND (m.id='memo:'||?1 OR substr(m.id,1,length(?1)+6)='memo:'||?1||':')",[id])?;
                    }
                    if self.scope == "device" && sync_removal {
                        record_shelf_removal(&tx, id)?;
                    }
                    "remove_entry"
                }
            };
            tx.prepare_cached(
                "INSERT OR REPLACE INTO pending_book_purges(book_id,mode,requested_at)
                 VALUES(?1,?2,unixepoch()*1000)",
            )?
            .execute(params![id, queued_mode])?;
            staged.push(book);
        }
        drop(lookup);
        tx.commit()?;
        for book in &staged {
            for key in [
                Some(book.book_id.as_str()),
                book.remote_ref.as_deref(),
                book.slug.as_deref(),
            ]
            .into_iter()
            .flatten()
            {
                let _ = self.purge_resume(key);
            }
        }
        Ok(staged)
    }

    pub fn has_pending_purges(&self) -> Result<bool> {
        Ok(self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM pending_book_purges)",
            [],
            |r| r.get(0),
        )?)
    }

    pub fn drain_pending_purges_chunk(&mut self, max_fts_rows: usize) -> Result<bool> {
        self.purge_chunk(None, max_fts_rows)
    }

    pub fn flush_purge_for_book(&mut self, id: &str) -> Result<()> {
        self.db
            .execute("DELETE FROM pending_fts_index WHERE book_id=?", [id])?;
        while self.purge_chunk(Some(id), 512)? {}
        Ok(())
    }

    // Select the job under the same writer lock as its deletes. In particular,
    // a stale worker must never purge a replacement import of the same id.
    fn purge_chunk(&self, only: Option<&str>, max_fts_rows: usize) -> Result<bool> {
        let tx = Transaction::new_unchecked(&self.db, TransactionBehavior::Immediate)?;
        let sql = if only.is_some() {
            "SELECT book_id,mode FROM pending_book_purges WHERE book_id=?"
        } else {
            "SELECT book_id,mode FROM pending_book_purges ORDER BY requested_at LIMIT 1"
        };
        let Some((id, mode)) = tx
            .query_row(sql, rusqlite::params_from_iter(only), |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })
            .optional()?
        else {
            return Ok(false);
        };
        let limit = max_fts_rows.max(64).min(i64::MAX as usize);
        let changed = tx.execute(
            "DELETE FROM fts_map WHERE id IN (SELECT m.id FROM spine_items s JOIN fts_map m ON m.spine_id=s.id WHERE s.book_id=?1 LIMIT ?2)",
            params![id, limit],
        )?;
        if changed >= limit {
            tx.commit()?;
            return Ok(true);
        }

        let personal = self.scope == "device";
        // A denial can arrive after staging. Retire the same records as
        // finish_cleanup before losing this identity, without draining other books.
        let takedown = if personal {
            None
        } else {
            tx.query_row(
                "SELECT coalesce(remote_ref,id),slug FROM local_books b WHERE b.id=?1
                 AND (b.status='taken_down' OR EXISTS(
                    SELECT 1 FROM denied_local_books d WHERE d.id=b.id AND d.reason='taken_down'))",
                [&id],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)),
            )
            .optional()?
        };
        with_delete_settings(&self.db, personal, || {
            if let Some((reference, _)) = &takedown {
                retire_remote_records(&tx, &id, reference)?;
                detach_and_delete(&tx, &id)?;
            } else {
                if mode == "release_copy" {
                    ensure!(personal, "invalid account copy release");
                    clear_epub_semantics(&tx, &id)?;
                    tx.execute("DELETE FROM spine_items WHERE book_id=?", [&id])?;
                    tx.execute(
                        "DELETE FROM assets WHERE book_id=? AND kind='source_book'",
                        [&id],
                    )?;
                } else {
                    delete_book_row(&tx, &id)?;
                }
                tx.execute("DELETE FROM pending_book_purges WHERE book_id=?", [&id])?;
            }
            tx.commit()?;
            Ok(())
        })?;
        if let Some((reference, slug)) = takedown {
            self.purge_resume(&id)?;
            self.purge_resume(&reference)?;
            if let Some(slug) = slug {
                self.purge_resume(&slug)?;
            }
        }
        self.unlink_pending(Some(&id))?;
        if personal {
            self.db
                .query_row("PRAGMA wal_checkpoint(PASSIVE)", [], |_| Ok(()))?;
        } else if let Err(error) = self.truncate_wal()
            && !error.is::<WalCheckpointBusy>()
        {
            return Err(error);
        }
        Ok(only.is_none() && self.has_pending_purges()?)
    }

    pub fn delete_book(&mut self, id: &str) -> Result<()> {
        let resume_keys: Option<(Option<String>, Option<String>)> = self
            .db
            .query_row(
                "SELECT remote_ref, slug FROM local_books WHERE id=?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let tx = self.db.unchecked_transaction()?;
        // Quarantined imports can have incomplete fingerprints. Keep the fast
        // personal cleanup path, but never sync a removal for that identity.
        let sync_removal = if self.scope == "device" {
            tx.query_row(
                "SELECT availability!='quarantine'
                    AND NOT EXISTS(SELECT 1 FROM quarantine WHERE book_id=?1)
                 FROM local_books WHERE id=?1 AND source_kind IN ('local','personal_cloud')",
                [id],
                |r| r.get::<_, bool>(0),
            )
            .optional()?
        } else {
            None
        };
        let personal = sync_removal.is_some();
        with_delete_settings(&self.db, personal, || {
            if sync_removal == Some(true) {
                preserve_reading_data(&tx, id, false)?;
            }
            detach_and_delete(&tx, id)?;
            if sync_removal == Some(true) {
                record_shelf_removal(&tx, id)?;
            }
            tx.commit()?;
            Ok(())
        })?;
        let _ = self.purge_resume(id);
        if let Some((remote_ref, slug)) = resume_keys {
            if let Some(r) = remote_ref.as_deref() {
                let _ = self.purge_resume(r);
            }
            if let Some(s) = slug.as_deref() {
                let _ = self.purge_resume(s);
            }
        }
        if !personal {
            return self.finish_cleanup();
        }
        self.unlink_pending(Some(id))?;
        // A reader may still hold a snapshot. Leave any remaining WAL frames
        // for a later checkpoint instead of waiting for that reader.
        self.db
            .query_row("PRAGMA wal_checkpoint(PASSIVE)", [], |_| Ok(()))?;
        Ok(())
    }
    pub fn denial_writer(&self) -> Result<DenialWriter> {
        ensure!(self.scope != "device");
        Ok(DenialWriter {
            path: self.dir.join("account.sqlite"),
            scope: self.scope.clone(),
        })
    }

    pub fn record_denied_book(
        &self,
        reference: &str,
        slug: Option<&str>,
        reason: &str,
    ) -> Result<()> {
        write_denial(&self.db, &self.scope, reference, slug, reason)
    }

    pub fn clear_denied_book(&self, reference: &str) -> Result<()> {
        ensure!(self.scope != "device");
        self.db.execute(
            "DELETE FROM denied_books WHERE account_scope=? AND book_ref=?",
            params![self.scope, reference],
        )?;
        Ok(())
    }

    /// A read grant may lift an enrollment denial, but must never cancel an
    /// unfinished copyright purge, including one left by an earlier process.
    pub fn clear_access_denial(&self, reference: &str) -> Result<()> {
        ensure!(self.scope != "device");
        self.db.execute(
            "DELETE FROM denied_books WHERE account_scope=? AND book_ref=? AND reason='access_denied'",
            params![self.scope, reference],
        )?;
        ensure!(!self.is_book_denied(reference)?, "book purge pending");
        Ok(())
    }

    pub fn is_book_denied(&self, reference: &str) -> Result<bool> {
        Ok(self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM denied_books WHERE account_scope=?1 AND book_ref=?2
             UNION ALL SELECT 1 FROM local_books b WHERE b.scope_key=?1 AND b.source_kind='reading_book'
             AND (b.id=?2 OR b.remote_ref=?2) AND (b.status='taken_down'
             OR EXISTS(SELECT 1 FROM denied_local_books d WHERE d.id=b.id)))",
            params![self.scope, reference],
            |row| row.get(0),
        )?)
    }

    pub fn list_denied_books(&self) -> Result<Vec<DeniedBook>> {
        Ok(self
            .db
            .prepare(
                "SELECT book_ref,slug,reason,denied_at FROM denied_books
                 WHERE account_scope=? ORDER BY book_ref",
            )?
            .query_map([&self.scope], |row| {
                Ok(DeniedBook {
                    book_ref: row.get(0)?,
                    slug: row.get(1)?,
                    reason: row.get(2)?,
                    denied_at: row.get(3)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?)
    }

    // The denial survives a crash even when a locked file prevents unlinking.
    pub fn purge_taken_down_book(&mut self, reference: &str) -> Result<()> {
        self.record_denied_book(reference, None, "taken_down")?;
        let _ = self.purge_resume(reference);
        self.db.execute("UPDATE local_books SET status='taken_down' WHERE source_kind='reading_book' AND coalesce(remote_ref,id)=?",[reference])?;
        self.finish_cleanup()?;
        self.clear_denied_book(reference)
    }
    pub fn finish_cleanup(&self) -> Result<()> {
        let mut resume_keys_to_purge: Vec<String> = Vec::new();
        for denied in self.list_denied_books()? {
            if matches!(denied.reason.as_str(), "taken_down" | "purged") {
                resume_keys_to_purge.push(denied.book_ref);
                if let Some(slug) = denied.slug {
                    resume_keys_to_purge.push(slug);
                }
            }
        }
        let mut committed = false;
        for attempt in 0..3 {
            let phase = (|| -> Result<()> {
                let tx = self.db.unchecked_transaction()?;
                let denied = tx
                    .prepare(
                        "SELECT id,coalesce(remote_ref,id),slug FROM local_books WHERE status='taken_down'
                         OR id IN (SELECT id FROM denied_local_books WHERE reason='taken_down')",
                    )?
                    .query_map([], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, Option<String>>(2)?,
                        ))
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                for (id, reference, slug) in denied {
                    resume_keys_to_purge.push(id.clone());
                    resume_keys_to_purge.push(reference.clone());
                    if let Some(s) = slug {
                        resume_keys_to_purge.push(s);
                    }
                    retire_remote_records(&tx, &id, &reference)?;
                    detach_and_delete(&tx, &id)?;
                }
                tx.commit()?;
                Ok(())
            })();
            match phase {
                Ok(()) => {
                    committed = true;
                    break;
                }
                Err(error) if is_busy_snapshot(&error) && attempt < 2 => continue,
                Err(error) => return Err(error),
            }
        }
        ensure!(committed, "cleanup transaction did not commit");
        for key in resume_keys_to_purge {
            self.purge_resume(&key)?;
        }
        self.unlink_pending(None)?;
        self.truncate_wal()
    }

    fn truncate_wal(&self) -> Result<()> {
        let busy: i64 = self
            .db
            .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0))?;
        if busy != 0 {
            return Err(WalCheckpointBusy.into());
        }
        Ok(())
    }

    fn unlink_pending(&self, book_id: Option<&str>) -> Result<()> {
        let sql = if book_id.is_some() {
            "SELECT relative_path FROM pending_unlinks WHERE book_id=?"
        } else {
            // Staged assets still have owners until the last purge chunk.
            "SELECT DISTINCT relative_path FROM pending_unlinks u
             WHERE NOT EXISTS(SELECT 1 FROM pending_book_purges p WHERE p.book_id=u.book_id)"
        };
        let paths = self
            .db
            .prepare(sql)?
            .query_map(rusqlite::params_from_iter(book_id), |r| {
                r.get::<_, String>(0)
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for rel in paths {
            let relative = Path::new(&rel);
            ensure!(
                relative
                    .components()
                    .all(|v| matches!(v, std::path::Component::Normal(_)))
                    && relative.components().count() > 1
            );
            ensure!(!relative.starts_with("migration"));
            let path = self.dir.join(relative);
            if path.try_exists()? {
                let dest = path.canonicalize()?;
                ensure!(
                    dest.starts_with(&self.dir)
                        && dest.parent() != Some(self.dir.as_path())
                        && !dest.starts_with(self.dir.join("migration"))
                        && !path.is_dir()
                );
                let in_use: bool = self.db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM assets WHERE relative_path=?1)
                     OR EXISTS(SELECT 1 FROM cover_variants WHERE relative_path=?1)",
                    [&rel],
                    |r| r.get(0),
                )?;
                if !in_use {
                    fs::remove_file(path)?;
                }
            }
            if let Some(id) = book_id {
                self.db.execute(
                    "DELETE FROM pending_unlinks WHERE book_id=? AND relative_path=?",
                    [id, &rel],
                )?;
            } else {
                self.db.execute(
                    "DELETE FROM pending_unlinks WHERE relative_path=? AND NOT EXISTS(
                       SELECT 1 FROM pending_book_purges p WHERE p.book_id=pending_unlinks.book_id)",
                    [rel],
                )?;
            }
        }
        Ok(())
    }
}

// Treat a malformed cache as an empty chapter. The worker then clears any
// stale hits and advances, and scoped searches can still read later chapters.
fn cached_paragraphs(
    raw: rusqlite::types::ValueRef<'_>,
    matcher: Option<&ShortMatcher<'_>>,
) -> Vec<String> {
    let Ok(json) = raw.as_str() else {
        return Vec::new();
    };
    if matcher.is_some_and(|m| !m.may_match_json(json)) {
        return Vec::new();
    }
    serde_json::from_str(json).unwrap_or_default()
}

struct ShortMatcher<'a> {
    term: &'a str,
    lower: Option<String>,
    can_precheck_json: bool,
}

impl<'a> ShortMatcher<'a> {
    fn new(term: &'a str) -> Self {
        let lower = if term.bytes().any(|b| b.is_ascii_alphabetic()) {
            Some(term.to_ascii_lowercase())
        } else {
            None
        };
        let can_precheck_json = term.bytes().all(|b| b >= 0x20 && b != b'"' && b != b'\\');
        Self {
            term,
            lower,
            can_precheck_json,
        }
    }

    fn may_match_json(&self, raw_json: &str) -> bool {
        if !self.can_precheck_json {
            return true;
        }
        if raw_json.contains("\\u") {
            return true;
        }
        self.find(raw_json).is_some()
    }

    fn find(&self, haystack: &str) -> Option<usize> {
        match &self.lower {
            Some(needle_lower) => find_ascii_ci(haystack, needle_lower),
            None => haystack.find(self.term),
        }
    }
}

fn find_ascii_ci(haystack: &str, needle_lower: &str) -> Option<usize> {
    let h = haystack.as_bytes();
    let n = needle_lower.as_bytes();
    if n.is_empty() {
        return Some(0);
    }
    if n.len() > h.len() {
        return None;
    }
    let first = n[0];
    let last = h.len() - n.len();
    for i in 0..=last {
        if h[i].to_ascii_lowercase() == first
            && h[i + 1..i + n.len()]
                .iter()
                .zip(&n[1..])
                .all(|(a, b)| a.to_ascii_lowercase() == *b)
        {
            return Some(i);
        }
    }
    None
}

fn extract_snippet(body: &str, match_byte_idx: usize) -> String {
    if body.contains("[黑幕]") {
        return "[黑幕]".to_owned();
    }
    let start_byte = body[..match_byte_idx]
        .char_indices()
        .rev()
        .nth(34)
        .map_or(0, |(idx, _)| idx);
    body[start_byte..].chars().take(120).collect()
}

#[cfg(test)]
mod schema_v6_tests {
    use super::*;

    #[test]
    fn upgrade_v5_and_repair_either_index_set_before_fast_open() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let p = Partition::open(dir.path(), "device")?;
        assert_eq!(supported_version(&p.db)?, 6);
        p.db.execute_batch(
            "DROP TABLE epub_definition_ranges;
             DROP TABLE reader_toc_nodes;
             DROP TABLE reader_catalog_state;
             PRAGMA user_version=5;",
        )?;
        drop(p);

        let mut p = Partition::open(dir.path(), "device")?;
        assert_eq!(supported_version(&p.db)?, 6);
        assert!(migration_v5::is_current(&p.db)? && migration_v6::is_current(&p.db)?);
        for change in [
            "DROP INDEX epub_index_entries_term",
            "DROP INDEX reader_toc_children",
            "DROP INDEX reader_toc_target",
            "DROP INDEX epub_definition_ranges_chapter",
        ] {
            p.db.execute_batch(change)?;
            drop(p);
            p = Partition::open(dir.path(), "device")?;
            assert!(migration_v5::is_current(&p.db)? && migration_v6::is_current(&p.db)?);
        }
        drop(p);
        let reopened = Partition::open(dir.path(), "device")?;
        assert_eq!(reopened.db.total_changes(), 0);
        Ok(())
    }

    #[test]
    fn future_version_blocks_even_an_empty_partition() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let db = Connection::open(dir.path().join("library.sqlite"))?;
        db.pragma_update(None, "user_version", 7)?;
        assert!(initialize(&db, "device").is_err());
        assert!(Partition::open(dir.path(), "device").is_err());
        assert!(db.query_row(
            "SELECT user_version=7 AND NOT EXISTS(SELECT 1 FROM sqlite_schema)
             FROM pragma_user_version",
            [],
            |r| r.get::<_, bool>(0),
        )?);
        Ok(())
    }

    #[test]
    fn release_removal_and_takedown_clear_only_the_target_book_across_generations() -> Result<()> {
        for mode in [
            Some(RemoveMode::ReleaseCopy),
            Some(RemoveMode::RemoveEntry),
            None,
        ] {
            let (scope, source) = if mode.is_some() {
                ("device", "local")
            } else {
                ("acct:reader", "reading_book")
            };
            let dir = tempfile::tempdir()?;
            let mut p = Partition::open(dir.path(), scope)?;
            p.db.execute(
                "INSERT INTO local_books(id,source_kind,stable_identity,title,format,created_at)
                 VALUES('a',?1,'a','A','EPUB',0),('b',?1,'b','B','EPUB',0)",
                [source],
            )?;
            p.db.execute_batch(
                "INSERT INTO reader_toc_nodes
                    (book_id,generation,node_id,ordinal,depth,title,title_source,role)
                 SELECT id,g,'n',0,0,'Title','nav','chapter'
                 FROM local_books CROSS JOIN (SELECT 1 g UNION ALL SELECT 2);
                 INSERT INTO epub_definition_ranges
                    (book_id,generation,definition_id,ordinal,chapter_key,chapter_index,
                     start_paragraph,start_utf16,end_paragraph,end_utf16,evidence)
                 SELECT book_id,generation,'d',0,'ch',0,0,0,0,1,'explicit_container'
                 FROM reader_toc_nodes;
                 INSERT INTO reader_catalog_state
                    (book_id,catalog_version,catalog_generation,node_count,chapter_count)
                 SELECT id,1,2,1,1 FROM local_books;",
            )?;
            if let Some(mode) = mode {
                p.stage_remove_books(&["a"], mode)?;
                p.flush_purge_for_book("a")?;
            } else {
                p.purge_taken_down_book("a")?;
            }
            for (book, expected) in [("a", 0), ("b", 5)] {
                let count: i64 = p.db.query_row(
                    "SELECT (SELECT count(*) FROM reader_toc_nodes WHERE book_id=?1)
                          + (SELECT count(*) FROM epub_definition_ranges WHERE book_id=?1)
                          + (SELECT count(*) FROM reader_catalog_state WHERE book_id=?1)",
                    [book],
                    |r| r.get(0),
                )?;
                assert_eq!(count, expected);
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod fts_tests {
    use super::*;

    fn queued(dir: &Path) -> Result<Partition> {
        let p = Partition::open(dir, "device")?;
        p.db.execute_batch(
            "INSERT INTO local_books(id,source_kind,stable_identity,title,format,created_at)
             VALUES('b','local','b','Book','TXT',0)",
        )?;
        p.queue_deferred_fts("b")?;
        Ok(p)
    }

    fn cursor(p: &Partition) -> Result<(usize, usize)> {
        let job = FtsJob::head(&p.db)?.unwrap();
        Ok((job.ordinal, job.paragraph))
    }

    fn step(p: &mut Partition, elapsed: Duration) -> Result<(usize, bool)> {
        let job = FtsJob::head(&p.db)?.unwrap();
        let chapters = job.chapters(&p.db)?;
        p.write_fts_chunk(&job, &chapters, MAX_PARAGRAPHS, |_| elapsed)
    }

    #[test]
    fn empty_and_malformed_chapters_charge_visits_and_time() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut p = queued(dir.path())?;
        p.db.execute_batch(
            "WITH RECURSIVE seq(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM seq WHERE n<349)
             INSERT INTO spine_items(id,book_id,ordinal,kind,href,fts_rowid,paragraphs_json)
             SELECT 'c'||n,'b',n*2,'chapter','c'||n,n,CASE n%2 WHEN 0 THEN '[]' ELSE '{' END FROM seq",
        )?;
        assert_eq!(step(&mut p, Duration::from_millis(5))?, (0, true));
        assert_eq!(cursor(&p)?, (8, 0));
        assert_eq!(step(&mut p, Duration::from_millis(6))?, (0, true));
        assert_eq!(cursor(&p)?, (10, 0));
        Ok(())
    }

    #[test]
    fn oversized_spine_resumes_after_clear_and_partial_comic_without_duplicates() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut p = queued(dir.path())?;
        let mut captions = vec!["caption"; 1200];
        captions[0] = " ";
        p.db.execute(
            "INSERT INTO spine_items(id,book_id,ordinal,kind,href,fts_rowid,paragraphs_json)
             VALUES('a','b',0,'chapter','a',1,?1),('c','b',9,'comic_page','c',2,?2)",
            params![
                serde_json::to_string(&vec!["first"; 179])?,
                serde_json::to_string(&captions)?
            ],
        )?;
        index_chapter(&p.db, "b", 0, &vec!["stale".into(); 32])?;
        assert_eq!(step(&mut p, MAX_WRITE_TIME)?, (0, true));
        assert_eq!(cursor(&p)?, (0, 0));
        assert_eq!(p.search(None, "stale")?.len(), 16);
        p.queue_deferred_fts("b")?;
        assert_eq!(step(&mut p, Duration::ZERO)?, (164, true));
        assert!(p.search(None, "stale")?.is_empty());
        assert_eq!(step(&mut p, MAX_WRITE_TIME)?, (1, true));
        assert_eq!(cursor(&p)?, (0, 165));
        assert_eq!(step(&mut p, Duration::ZERO)?, (179, true));
        assert_eq!(cursor(&p)?, (9, 166));
        assert!(p.prioritize_fts_book("b")?);
        drop(p);
        let mut p = Partition::open(dir.path(), "device")?;
        assert_eq!(cursor(&p)?, (9, 166));
        assert_eq!(p.drain_pending_fts_chunk(1)?, (1, true));
        assert_eq!(cursor(&p)?, (9, 167));
        while step(&mut p, Duration::ZERO)?.1 {}
        let hits: (usize, usize, usize, usize) = p.db.query_row(
            "SELECT count(*),count(DISTINCT paragraph),min(paragraph),max(paragraph)
             FROM fts_map m JOIN spine_items s ON m.spine_id=s.id WHERE ordinal=9",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )?;
        assert_eq!(hits, (1199, 1199, 1, 1199));
        p.queue_deferred_fts("b")?;
        assert_eq!(cursor(&p)?, (0, 0));
        Ok(())
    }

    #[test]
    fn same_cursor_reimport_and_intervening_purge_discard_prepared_text() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut p = queued(dir.path())?;
        p.db.execute_batch(
            r#"INSERT INTO spine_items(id,book_id,ordinal,kind,href,fts_rowid,paragraphs_json)
               VALUES('a','b',0,'chapter','a',1,'["old"]')"#,
        )?;
        let job = FtsJob::head(&p.db)?.unwrap();
        let chapters = job.chapters(&p.db)?;
        let other = Partition::attach(dir.path(), "device")?;
        other
            .db
            .execute_batch(r#"UPDATE spine_items SET paragraphs_json='["new"]'"#)?;
        other.queue_deferred_fts("b")?;
        assert_eq!(
            p.write_fts_chunk(&job, &chapters, 180, |_| Duration::ZERO)?,
            (0, true)
        );
        let chapters = job.chapters(&p.db)?;
        other
            .db
            .execute_batch("INSERT INTO pending_book_purges VALUES('b','remove_entry',1)")?;
        assert_eq!(
            p.write_fts_chunk(&job, &chapters, 180, |_| Duration::ZERO)?,
            (0, true)
        );
        assert_eq!(p.drain_pending_fts_chunk(180)?, (0, false));
        assert_eq!(
            p.db.query_row("SELECT count(*) FROM chapter_fts", [], |r| r
                .get::<_, usize>(0))?,
            0
        );
        Ok(())
    }

    #[test]
    fn existing_v3_upgrades_indexes_and_cursor_once_on_open() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let p = queued(dir.path())?;
        p.db.execute_batch(
            "DROP INDEX spine_completion_lookup;
             DROP INDEX bookmarks_in_order;
             ALTER TABLE pending_fts_index DROP COLUMN next_paragraph;
             UPDATE pending_fts_index SET next_ordinal=7",
        )?;
        drop(p);
        let p = Partition::open(dir.path(), "device")?;
        assert_eq!(cursor(&p)?, (7, 0));
        p.db.execute_batch("UPDATE pending_fts_index SET next_paragraph=77")?;
        let version: i64 =
            p.db.pragma_query_value(None, "schema_version", |r| r.get(0))?;
        drop(p);
        let p = Partition::open(dir.path(), "device")?;
        assert_eq!(cursor(&p)?, (7, 77));
        for (pragma, value) in [
            ("schema_version", version),
            ("user_version", migration_v6::VERSION),
        ] {
            assert_eq!(
                p.db.pragma_query_value(None, pragma, |r| r.get::<_, i64>(0))?,
                value
            );
        }
        for (name, query) in [
            (
                "spine_completion_lookup",
                "SELECT 1 FROM spine_items WHERE book_id='b' AND coalesce(stable_chapter_key,href)='key'",
            ),
            (
                "bookmarks_in_order",
                "SELECT id FROM bookmarks WHERE book_id='b' ORDER BY chapter_index,created_at,id",
            ),
        ] {
            let plan: String =
                p.db.query_row(&format!("EXPLAIN QUERY PLAN {query}"), [], |r| r.get(3))?;
            assert!(plan.contains(name), "{plan}");
        }
        p.queue_deferred_fts("b")?;
        assert_eq!(cursor(&p)?, (0, 0));
        Ok(())
    }
}

#[cfg(test)]
mod cursor_tests {
    use super::*;

    #[test]
    fn nearest_hits_precede_the_cap_in_both_directions() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let p = Partition::open(temp.path(), "device")?;
        let tx = p.db.unchecked_transaction()?;
        tx.execute(
            "INSERT INTO local_books(id,source_kind,stable_identity,title,format,created_at)
             VALUES('b','local','b','Book','TXT',0)",
            [],
        )?;
        let lines = vec!["match".to_owned(); SEARCH_LIMIT + 1];
        // Deliberately insert chapters in reverse order.
        for chapter in (0..3usize).rev() {
            tx.execute(
                "INSERT INTO spine_items(id,book_id,ordinal,kind,title,href,fts_rowid,paragraphs_json)
                 VALUES(?1,'b',?2,'chapter',?1,?1,?2+1,?3)",
                params![
                    format!("c{chapter}"),
                    chapter,
                    serde_json::to_string(&lines)?
                ],
            )?;
            index_chapter_fresh(&tx, "b", chapter, &lines)?;
        }
        tx.commit()?;
        let cursor = |chapter_index, paragraph_index, direction| {
            Some(SearchCursor {
                chapter_index,
                paragraph_index,
                direction,
            })
        };
        use SearchDirection::{Earlier, Later};
        let before = cursor(1, 0, Earlier);
        assert!(p.search_page(None, "match", before).is_err());
        for term in ["m", "ma", "match"] {
            let page = p.search_page(Some("b"), term, before)?;
            assert!(page.has_more);
            assert_eq!(page.hits.len(), SEARCH_LIMIT);
            assert_eq!(page.hits[0].chapter_index, 0);
            assert_eq!(page.hits[0].paragraph_index, SEARCH_LIMIT);
            let last = page.hits.last().unwrap();
            let rest = p.search_page(
                Some("b"),
                term,
                cursor(last.chapter_index, last.paragraph_index, Earlier),
            )?;
            assert!(!rest.has_more);
            assert_eq!(rest.hits.len(), 1);
            assert_eq!(rest.hits[0].paragraph_index, 0);
            let after = p.search_page(Some("b"), term, cursor(1, SEARCH_LIMIT - 1, Later))?;
            assert!(after.has_more);
            assert_eq!(after.hits[0].paragraph_index, SEARCH_LIMIT);
            assert_eq!(after.hits[1].chapter_index, 2);
            assert_eq!(after.hits[1].paragraph_index, 0);
            let exact = p.search_page(Some("b"), term, cursor(2, 0, Later))?;
            assert_eq!(exact.hits.len(), SEARCH_LIMIT);
            assert!(!exact.has_more);
            assert!(
                p.search_page(Some("b"), term, cursor(0, 0, Earlier))?
                    .hits
                    .is_empty()
            );
        }
        p.db.execute(
            "UPDATE spine_items SET paragraphs_json=NULL WHERE ordinal=2",
            [],
        )?;
        let legacy = p.search_page(Some("b"), "ma", before)?;
        assert!(legacy.has_more);
        assert_eq!(legacy.hits[0].paragraph_index, SEARCH_LIMIT);
        p.db.execute("UPDATE local_books SET availability='quarantine'", [])?;
        for term in ["m", "match"] {
            let hidden = p.search_page(Some("b"), term, before)?;
            assert!(hidden.hits.is_empty() && !hidden.has_more);
        }
        Ok(())
    }
}
