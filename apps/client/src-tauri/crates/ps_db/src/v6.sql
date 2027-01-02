-- Writers check cross-row references in the same transaction.
CREATE TABLE IF NOT EXISTS reader_toc_nodes(
 book_id TEXT NOT NULL REFERENCES local_books(id) ON DELETE CASCADE CHECK(length(trim(book_id)) > 0),
 generation INTEGER NOT NULL CHECK(generation >= 0),
 node_id TEXT NOT NULL CHECK(length(trim(node_id)) > 0),
 parent_id TEXT CHECK(parent_id IS NULL OR (length(trim(parent_id)) > 0 AND parent_id <> node_id)),
 ordinal INTEGER NOT NULL CHECK(ordinal >= 0),
 depth INTEGER NOT NULL CHECK(depth >= 0),
 title TEXT NOT NULL CHECK(length(trim(title)) > 0),
 title_source TEXT NOT NULL CHECK(length(trim(title_source)) > 0),
 role TEXT NOT NULL CHECK(length(trim(role)) > 0),
 chapter_key TEXT CHECK(length(trim(chapter_key)) > 0),
 chapter_index INTEGER CHECK(chapter_index >= 0),
 fragment TEXT,
 paragraph_index INTEGER CHECK(paragraph_index >= 0),
 offset_utf16 INTEGER CHECK(offset_utf16 >= 0),
 count_as_chapter INTEGER NOT NULL DEFAULT 0 CHECK(count_as_chapter IN (0,1)),
 default_collapsed INTEGER NOT NULL DEFAULT 0 CHECK(default_collapsed IN (0,1)),
 PRIMARY KEY(book_id,generation,node_id),
 UNIQUE(book_id,generation,ordinal),
 CHECK((parent_id IS NULL AND depth = 0) OR (parent_id IS NOT NULL AND depth > 0)),
 CHECK((chapter_key IS NOT NULL AND chapter_index IS NOT NULL) OR
       (chapter_key IS NULL AND chapter_index IS NULL AND paragraph_index IS NULL AND offset_utf16 IS NULL))
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS reader_toc_children ON reader_toc_nodes(book_id,generation,parent_id,ordinal);
CREATE INDEX IF NOT EXISTS reader_toc_target ON reader_toc_nodes(book_id,generation,chapter_index,paragraph_index);

CREATE TABLE IF NOT EXISTS epub_definition_ranges(
 book_id TEXT NOT NULL REFERENCES local_books(id) ON DELETE CASCADE CHECK(length(trim(book_id)) > 0),
 generation INTEGER NOT NULL CHECK(generation >= 0),
 definition_id TEXT NOT NULL CHECK(length(trim(definition_id)) > 0),
 ordinal INTEGER NOT NULL CHECK(ordinal >= 0),
 chapter_key TEXT NOT NULL CHECK(length(trim(chapter_key)) > 0),
 chapter_index INTEGER NOT NULL CHECK(chapter_index >= 0),
 start_paragraph INTEGER NOT NULL CHECK(start_paragraph >= 0),
 start_utf16 INTEGER NOT NULL CHECK(start_utf16 >= 0),
 end_paragraph INTEGER NOT NULL CHECK(end_paragraph >= 0),
 end_utf16 INTEGER NOT NULL CHECK(end_utf16 >= 0),
 evidence TEXT NOT NULL CHECK(evidence IN ('explicit_container','reciprocal_anchor','bounded_marker')),
 hide_eligible INTEGER NOT NULL DEFAULT 0 CHECK(hide_eligible IN (0,1)),
 PRIMARY KEY(book_id,generation,definition_id,ordinal),
 CHECK(end_paragraph > start_paragraph OR
       (end_paragraph = start_paragraph AND end_utf16 > start_utf16))
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS epub_definition_ranges_chapter ON epub_definition_ranges(book_id,generation,chapter_index,start_paragraph);

CREATE TABLE IF NOT EXISTS reader_catalog_state(
 book_id TEXT PRIMARY KEY REFERENCES local_books(id) ON DELETE CASCADE CHECK(length(trim(book_id)) > 0),
 catalog_version INTEGER NOT NULL CHECK(catalog_version >= 0),
 catalog_generation INTEGER NOT NULL CHECK(catalog_generation >= 0),
 node_count INTEGER NOT NULL CHECK(node_count >= 0),
 chapter_count INTEGER NOT NULL CHECK(chapter_count BETWEEN 0 AND node_count)
) STRICT;
