ALTER TABLE spine_items ADD COLUMN content_codec TEXT NOT NULL DEFAULT 'plain' CHECK(content_codec IN ('plain','deflate_v1'));
ALTER TABLE spine_items ADD COLUMN paragraphs_blob BLOB;
ALTER TABLE spine_items ADD COLUMN html_blob BLOB;
ALTER TABLE spine_items ADD COLUMN plain_chars INTEGER;
ALTER TABLE spine_items ADD COLUMN content_version INTEGER NOT NULL DEFAULT 0;

ALTER TABLE spine_images ADD COLUMN width INTEGER;
ALTER TABLE spine_images ADD COLUMN height INTEGER;
ALTER TABLE spine_images ADD COLUMN mime TEXT;
ALTER TABLE spine_images ADD COLUMN digest TEXT;
CREATE TABLE spine_image_slots(
 spine_id TEXT NOT NULL, occurrence INTEGER NOT NULL, image_ordinal INTEGER NOT NULL,
 paragraph_index INTEGER NOT NULL CHECK(paragraph_index>=0), offset_utf16 INTEGER,
 kind TEXT NOT NULL CHECK(kind IN ('illustration','glyph','inline','formula','note-icon','fixed-page')),
 alt TEXT NOT NULL DEFAULT '', PRIMARY KEY(spine_id,occurrence),
 FOREIGN KEY(spine_id,image_ordinal) REFERENCES spine_images(spine_id,ordinal) ON UPDATE CASCADE ON DELETE CASCADE
) STRICT;
CREATE INDEX slots_by_image ON spine_image_slots(spine_id,image_ordinal);
CREATE TABLE translation_cache(
 book_id TEXT NOT NULL REFERENCES local_books(id) ON DELETE CASCADE,
 chapter_key TEXT NOT NULL, paragraph_index INTEGER NOT NULL,
 provider_id TEXT NOT NULL, target_lang TEXT NOT NULL, source_hash TEXT NOT NULL,
 translated_text TEXT NOT NULL, created_at INTEGER NOT NULL,
 PRIMARY KEY(book_id,chapter_key,paragraph_index,provider_id,target_lang,source_hash)
) STRICT;
CREATE TABLE translation_profiles(
 id TEXT PRIMARY KEY, config TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE translation_book_settings(
 book_id TEXT PRIMARY KEY, mode TEXT NOT NULL, target_lang TEXT NOT NULL
) STRICT;
CREATE TABLE dictionaries(
 id TEXT PRIMARY KEY, name TEXT NOT NULL, format TEXT NOT NULL, relative_path TEXT NOT NULL,
 enabled INTEGER NOT NULL DEFAULT 1, sort_order INTEGER NOT NULL DEFAULT 0,
 word_count INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
) STRICT;
CREATE TABLE storage_locations(
 id TEXT PRIMARY KEY, kind TEXT NOT NULL, uri TEXT NOT NULL, display_name TEXT NOT NULL,
 enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
) STRICT;
CREATE TABLE maintenance_jobs(
 id TEXT PRIMARY KEY, kind TEXT NOT NULL, state TEXT NOT NULL, phase TEXT NOT NULL,
 completed INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0,
 error_code TEXT, result_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
) STRICT;

ALTER TABLE reading_sessions ADD COLUMN session_id TEXT;
ALTER TABLE reading_sessions ADD COLUMN segment_index INTEGER;
ALTER TABLE reading_sessions ADD COLUMN local_day TEXT;
ALTER TABLE reading_sessions ADD COLUMN utc_offset_min INTEGER;
ALTER TABLE reading_sessions ADD COLUMN timezone_id TEXT;
ALTER TABLE reading_sessions ADD COLUMN read_chars INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX sessions_idempotency ON reading_sessions(session_id,segment_index) WHERE session_id IS NOT NULL;
CREATE INDEX sessions_local_day ON reading_sessions(local_day,book_id);

ALTER TABLE epub_notes RENAME TO old_notes;
CREATE TABLE epub_notes(
 spine_id TEXT NOT NULL REFERENCES spine_items(id) ON DELETE CASCADE,
 book_id TEXT NOT NULL, chapter_index INTEGER NOT NULL,
 paragraph_index INTEGER NOT NULL CHECK(paragraph_index>=0),
 ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 0 AND 1023),
 label TEXT NOT NULL CHECK(length(label)>0),
 body_text TEXT NOT NULL CHECK(length(body_text) BETWEEN 1 AND 16384),
 start_utf16 INTEGER NOT NULL CHECK(start_utf16>=0),
 end_utf16 INTEGER NOT NULL CHECK(end_utf16>start_utf16),
 kind TEXT,target_chapter INTEGER,target_paragraph INTEGER,unanchored INTEGER,
 PRIMARY KEY(spine_id,paragraph_index,ordinal),
 FOREIGN KEY(book_id,chapter_index) REFERENCES spine_items(book_id,ordinal) ON DELETE CASCADE
) STRICT;
INSERT INTO epub_notes SELECT spine_id,book_id,chapter_index,paragraph_index,ordinal,label,body_text,start_utf16,end_utf16,kind,target_chapter,target_paragraph,unanchored FROM old_notes;
DROP TABLE old_notes;
CREATE INDEX epub_notes_chapter ON epub_notes(book_id,chapter_index);

DROP TRIGGER IF EXISTS drop_book_index;
DROP INDEX IF EXISTS idx_chapter_fts_book_ordinal;
DROP INDEX IF EXISTS idx_chapter_fts_book;
ALTER TABLE chapter_fts RENAME TO old_fts;
CREATE INDEX old_lookup ON old_fts_content(c0,c1,c2);
CREATE VIRTUAL TABLE chapter_fts USING fts5(body, content='', contentless_delete=1, tokenize='trigram');
INSERT INTO chapter_fts(chapter_fts,rank) VALUES('secure-delete',1);
CREATE TABLE fts_map(
 id INTEGER PRIMARY KEY, spine_id TEXT NOT NULL REFERENCES spine_items(id) ON DELETE CASCADE,
 paragraph INTEGER NOT NULL CHECK(paragraph>=0), UNIQUE(spine_id,paragraph)
) STRICT;
CREATE TRIGGER drop_fts_row AFTER DELETE ON fts_map BEGIN
 DELETE FROM chapter_fts WHERE rowid=OLD.id;
END;
-- Recover old index-only chapters before dropping the last text copy.
UPDATE spine_items AS s SET paragraphs_json=(
 SELECT json_group_array(body) FROM (SELECT body FROM old_fts_content c
 JOIN old_fts f ON f.rowid=c.id WHERE c.c0=s.book_id AND c.c1=s.ordinal ORDER BY c.c2)
) WHERE paragraphs_json IS NULL AND EXISTS(SELECT 1 FROM old_fts_content WHERE c0=s.book_id AND c1=s.ordinal);
INSERT OR IGNORE INTO fts_map(id,spine_id,paragraph)
 SELECT f.rowid,s.id,f.paragraph FROM old_fts f JOIN spine_items s ON s.book_id=f.book_id AND s.ordinal=f.ordinal;
INSERT INTO chapter_fts(rowid,body) SELECT m.id,f.body FROM fts_map m JOIN old_fts f ON f.rowid=m.id;
DROP TABLE old_fts;
PRAGMA user_version=4;
