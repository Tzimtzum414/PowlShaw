CREATE TABLE IF NOT EXISTS epub_definitions(
 book_id TEXT NOT NULL REFERENCES local_books(id) ON DELETE CASCADE,
 generation INTEGER NOT NULL, definition_id TEXT NOT NULL, document_key TEXT NOT NULL,
 fragment TEXT, kind TEXT NOT NULL, series_key TEXT, normalized_marker TEXT,
 body_text TEXT NOT NULL, body_runs_json TEXT, truncated INTEGER NOT NULL DEFAULT 0,
 target_chapter_key TEXT, target_chapter INTEGER, target_paragraph INTEGER, target_offset_utf16 INTEGER,
 PRIMARY KEY(book_id,generation,definition_id)
) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS epub_links(
 book_id TEXT NOT NULL REFERENCES local_books(id) ON DELETE CASCADE,
 generation INTEGER NOT NULL, link_id TEXT NOT NULL,
 spine_id TEXT NOT NULL REFERENCES spine_items(id) ON DELETE CASCADE,
 chapter_index INTEGER NOT NULL, paragraph_index INTEGER NOT NULL, ordinal INTEGER NOT NULL,
 channel TEXT NOT NULL CHECK(channel IN ('annotation','navigation')), kind TEXT NOT NULL,
 series_key TEXT, definition_id TEXT, source_kind TEXT NOT NULL,
 start_utf16 INTEGER, end_utf16 INTEGER, image_occurrence INTEGER,
 label TEXT NOT NULL, presentation TEXT, group_id TEXT,
 target_document_key TEXT NOT NULL, target_fragment TEXT, target_chapter_key TEXT,
 target_chapter INTEGER, target_paragraph INTEGER, target_offset_utf16 INTEGER,
 PRIMARY KEY(book_id,generation,link_id),
 FOREIGN KEY(book_id,generation,definition_id) REFERENCES epub_definitions(book_id,generation,definition_id) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS epub_links_chapter ON epub_links(book_id,generation,chapter_index,paragraph_index,ordinal);
CREATE INDEX IF NOT EXISTS epub_links_spine ON epub_links(spine_id);
CREATE INDEX IF NOT EXISTS epub_links_definition ON epub_links(book_id,generation,definition_id);
