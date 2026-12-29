package com.powlshaw.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class StatusBarTest {
    @Test
    fun usesVisibleBarsDuringImmersiveTransitions() {
        assertEquals(72, safeTop(true, 72, 36, 0))
        assertEquals(36, safeTop(false, 72, 36, 0))
        assertEquals(0, safeTop(false, 72, 0, 0))
        assertEquals(48, safeTop(true, 24, 0, 48))
    }
}

class SafFolderFilterTest {
    @Test
    fun extractsRootLeafFromPrimaryAndRemovableStorageIds() {
        assertEquals("科幻书库", SafFolderFilter.extractTreeRootName("primary:Download/科幻书库"))
        assertEquals("Books", SafFolderFilter.extractTreeRootName("primary:Download/Books/", "  "))
        assertEquals("Ebooks", SafFolderFilter.extractTreeRootName("1234-5678:Ebooks"))
        assertEquals("已选文件夹", SafFolderFilter.extractTreeRootName("primary:"))
        assertEquals("已选文件夹", SafFolderFilter.extractTreeRootName(null))
    }

    @Test
    fun prefersTheProvidersRootLabelAndFallsBackForControlOnlyLabels() {
        val id = "primary:Download/Books"
        assertEquals("我的书库", SafFolderFilter.extractTreeRootName(id, " 我的书库 "))
        assertEquals("Books", SafFolderFilter.extractTreeRootName(id, "\r\n\u0000"))
        assertEquals("Library", SafFolderFilter.extractTreeRootName("primary:", "Library"))
    }

    @Test
    fun acceptsDocumentUrisIncludingEncodedTreePaths() {
        assertTrue(isValidDeleteUri("content://provider/document/42"))
        val tree = "content://test.documents/tree/primary%3ABooks"
        assertTrue(isValidDeleteUri("$tree/document/primary%3ABooks%2FVol%201.epub"))
    }

    @Test
    fun rejectsMissingAndNonContentTargets() {
        for (value in listOf(
            null, "", "   ", "file:///book.epub", "https://example.invalid/book.epub",
            "content:book", "content:///document/42", "content://provider", "content://provider/",
            "content://provider/%20", "content://provider/%ZZ",
        )) {
            assertFalse(isValidDeleteUri(value))
        }
    }

    @Test
    fun rejectsRawAndEscapedControlCharactersBeforeDeletion() {
        for (control in listOf("\n", "\r", "\u0000", "\t", "%0a", "%0D", "%00", "%09")) {
            assertFalse(isValidDeleteUri("content://provider/document/a${control}b"))
            assertFalse(isValidDeleteUri("content://provider/document/42?name=$control"))
        }
    }

    @Test
    fun preservesMixedCaseMarkdownWithoutAppendingAnotherSuffix() {
        val name = "Notes.v2.MaRkDoWn"
        assertTrue(SafFolderFilter.isSupportedEbook(name, "text/plain"))
        assertEquals(name, SafFolderFilter.sanitizeFileName(name, "text/plain"))
        assertFalse(SafFolderFilter.isSupportedEbook("$name.bak", "text/markdown"))
    }

    @Test
    fun acceptsSupportedExtensionsIgnoringCaseAndGenericMime() {
        for (ext in listOf("EpUb", "TXT", "mD", "MarkDown", "cBz", "ZiP", "MOBI", "Azw3")) {
            assertTrue(ext, SafFolderFilter.isSupportedEbook("vol.1.$ext", "application/octet-stream"))
            assertTrue(ext, SafFolderFilter.isSupportedEbook("书.$ext", null))
        }
    }

    @Test
    fun usesMimeForExtensionlessBooksAndSuppliesAnImportableSuffix() {
        val types = mapOf(
            "application/epub+zip" to ".epub",
            "text/plain" to ".txt",
            "text/markdown" to ".md",
            "application/vnd.comicbook+zip" to ".cbz",
            "application/zip" to ".zip",
            "application/x-zip-compressed" to ".zip",
            "application/x-mobipocket-ebook" to ".mobi",
            "application/vnd.amazon.ebook" to ".azw3",
        )
        for ((mime, suffix) in types) {
            assertTrue(mime, SafFolderFilter.isSupportedEbook("Book", mime))
            assertEquals("Book$suffix", SafFolderFilter.sanitizeFileName("Book", mime))
        }
        val mime = " TEXT/PLAIN; charset=utf-8"
        assertTrue(SafFolderFilter.isSupportedEbook("notes", mime))
        assertEquals("notes.txt", SafFolderFilter.sanitizeFileName("notes", mime))
        assertEquals("book.txt", SafFolderFilter.sanitizeFileName(null, mime))
        assertEquals("notes.MD", SafFolderFilter.sanitizeFileName("notes.MD", mime))
    }

    @Test
    fun rejectsDirectoriesAndNeverLetsMimeOverrideAnUnsupportedExtension() {
        for (ext in listOf("jpg", "PNG", "pdf", "mp4", "bin", "dat", "ini", "ttf")) {
            assertFalse(ext, SafFolderFilter.isSupportedEbook("cover.epub.$ext", "text/plain"))
        }
        assertFalse(SafFolderFilter.isSupportedEbook("unknown", null))
        assertFalse(SafFolderFilter.isSupportedEbook("unknown", "application/octet-stream"))
        assertFalse(SafFolderFilter.isSupportedEbook("font", "font/ttf"))
        assertFalse(SafFolderFilter.isSupportedEbook("fake.epub", "vnd.android.document/directory"))
    }

    @Test
    fun ignoresHiddenAndSystemDirectoriesButKeepsUserCollections() {
        val ignored = listOf(
            ".git", ".hidden", ".trash", "__MACOSX", "Android", "DCIM", "Node_Modules",
            "\$Recycle.Bin", "System Volume Information", "LOST+FOUND",
        )
        for (name in ignored) assertTrue(name, SafFolderFilter.isIgnoredDirName(name))
        for (name in listOf("科幻", "推理小说", "2026", "Fiction", "Android Books")) {
            assertFalse(name, SafFolderFilter.isIgnoredDirName(name))
        }
    }

    @Test
    fun stripsFilePathsAndKeepsSubfolderLabelsToOneSafeComponent() {
        assertEquals("a_b_c.epub", SafFolderFilter.sanitizeFileName("dir/part\\a:b\u0000c.epub "))
        assertEquals("book", SafFolderFilter.sanitizeFileName(" \t "))
        assertEquals("book", SafFolderFilter.sanitizeFileName("../.."))
        assertEquals("科幻_1_2_3_4", SafFolderFilter.sanitizeSubfolderName(" 科幻:1/2\\3\n4 "))
        assertEquals("folder", SafFolderFilter.sanitizeSubfolderName("  "))
        assertEquals("folder", SafFolderFilter.sanitizeSubfolderName(".."))
    }

    @Test
    fun walksBreadthFirstAndRetainsTheFirstTopLevelLabelAcrossCycles() {
        val queue = SafFolderQueue("root")
        val root = checkNotNull(queue.next())
        assertNull(root.topSubfolder)
        queue.enqueue(root, "a", "科幻:2026")
        queue.enqueue(root, "b", "Fiction")
        queue.enqueue(root, "hidden", ".git")
        val first = checkNotNull(queue.next())
        assertEquals("a", first.docId)
        queue.enqueue(first, "root", "loop")
        queue.enqueue(first, "c", "nested")
        val second = checkNotNull(queue.next())
        assertEquals("b", second.docId)
        assertEquals("Fiction", second.topSubfolder)
        queue.enqueue(second, "c", "duplicate")
        val nested = checkNotNull(queue.next())
        assertEquals("c", nested.docId)
        assertEquals("科幻_2026", nested.topSubfolder)
        assertNull(queue.next())
    }

    @Test
    fun skipsHiddenDirectoriesAtEveryDepthWithoutLosingVisibleSiblings() {
        val queue = SafFolderQueue("root")
        queue.enqueue(checkNotNull(queue.next()), "a", "科幻")
        val first = checkNotNull(queue.next())
        queue.enqueue(first, "hidden", ".cache")
        queue.enqueue(first, "b", "Series")
        val second = checkNotNull(queue.next())
        assertEquals("b", second.docId)
        assertEquals(2, second.depth)
        queue.enqueue(second, "trash", ".trash")
        queue.enqueue(second, "system", "AnDrOiD")
        queue.enqueue(second, "c", "Book 1")
        val third = checkNotNull(queue.next())
        assertEquals("c", third.docId)
        assertEquals("科幻", third.topSubfolder)
        assertNull(queue.next())
    }

    @Test
    fun scansThroughDepthSixteenAndStopsBeforeSeventeen() {
        val queue = SafFolderQueue("root")
        for (depth in 0..16) {
            val frame = checkNotNull(queue.next())
            assertEquals(depth, frame.depth)
            queue.enqueue(frame, "child-$depth", "level")
        }
        assertNull(queue.next())
    }

    @Test
    fun onlyAnAdditionalMatchingBookTriggersTruncation() {
        val limit = SafFolderFilter.FILE_LIMIT
        assertEquals(5000, limit)
        val names = listOf("last.txt", "cover.jpg", "readme.pdf", "extra.MaRkDoWn")
        var accepted = limit - 1
        val overflow = names.firstOrNull { name ->
            if (!SafFolderFilter.isSupportedEbook(name, null)) return@firstOrNull false
            if (SafFolderFilter.atFileLimit(accepted)) return@firstOrNull true
            accepted++
            false
        }
        assertEquals(limit, accepted)
        assertEquals("extra.MaRkDoWn", overflow)
    }

    @Test
    fun allowsTheFiveThousandthFileButNotAnAdditionalMatch() {
        assertFalse(SafFolderFilter.atFileLimit(4999))
        assertTrue(SafFolderFilter.atFileLimit(5000))
        assertTrue(SafFolderFilter.atFileLimit(5001))
    }
}
