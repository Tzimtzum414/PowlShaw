CREATE TABLE IF NOT EXISTS epub_index_entries(
 book_id TEXT NOT NULL REFERENCES local_books(id) ON DELETE CASCADE,
 generation INTEGER NOT NULL, entry_id TEXT NOT NULL, chapter_index INTEGER NOT NULL,
 term TEXT NOT NULL, printed_label TEXT,
 target_chapter_key TEXT, target_chapter INTEGER, target_paragraph INTEGER,
 target_offset_utf16 INTEGER, target_occurrence INTEGER,
 source_start_utf16 INTEGER NOT NULL DEFAULT 0, source_end_utf16 INTEGER NOT NULL DEFAULT 0,
 is_range_end INTEGER NOT NULL DEFAULT 0, context_excerpt TEXT,
 PRIMARY KEY(book_id,generation,entry_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS epub_index_entries_chapter ON epub_index_entries(book_id,generation,chapter_index);
CREATE INDEX IF NOT EXISTS epub_index_entries_term ON epub_index_entries(book_id,term);

-- Local attempt history, independent of the synced data.
CREATE TABLE IF NOT EXISTS byos_sync_attempts(
 attempt_id TEXT PRIMARY KEY, destination_id TEXT NOT NULL, provider TEXT NOT NULL,
 trigger_kind TEXT NOT NULL, started_at INTEGER NOT NULL, finished_at INTEGER,
 outcome TEXT NOT NULL, phase TEXT NOT NULL, error_code TEXT, http_status INTEGER,
 retryable INTEGER NOT NULL DEFAULT 0, upload_count INTEGER NOT NULL DEFAULT 0,
 download_count INTEGER NOT NULL DEFAULT 0, omitted_count INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX IF NOT EXISTS byos_sync_attempts_destination ON byos_sync_attempts(destination_id,started_at DESC);
