package com.powlshaw.app

import java.io.Closeable
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import org.junit.After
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

class InsetFramesTest {
    private val queued = mutableListOf<Runnable>()
    private val delivered = mutableListOf<InsetSnapshot>()
    private var refreshFrame: (InsetSnapshot) -> InsetSnapshot? = { it }
    private var acknowledge: ((Boolean) -> Unit) -> Unit = { it(true) }
    private val frames = InsetFrames(
        post = { queued.add(it) },
        cancel = { assertTrue(queued.remove(it)) },
        refresh = { refreshFrame(it) },
        deliver = { snapshot, callback ->
            delivered.add(snapshot)
            acknowledge(callback)
        },
    )

    private fun snapshot(top: Int) = InsetSnapshot(
        listOf(top, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10), density = 2f, scale = 2f,
    )

    private fun flush() {
        assertEquals(1, queued.size)
        queued.removeAt(0).run()
    }

    @Test
    fun deliversFirstImmediatelyAndCoalescesRepeatedFrames() {
        frames.submit(snapshot(72))
        assertEquals(listOf(snapshot(72)), delivered)
        frames.submit(snapshot(72))
        assertTrue(queued.isEmpty())

        for (top in listOf(72, 36, 36)) frames.submit(snapshot(top))
        assertEquals(1, delivered.size)
        flush()
        frames.submit(snapshot(36))
        assertTrue(queued.isEmpty())
        assertEquals(listOf(snapshot(72), snapshot(36)), delivered)
    }

    @Test
    fun missingDocumentRootRetriesIdenticalPixelsUntilAcknowledged() {
        val replies = mutableListOf<(Boolean) -> Unit>()
        acknowledge = { replies.add(it) }
        val initial = snapshot(72)
        frames.submit(initial)
        replies.single()(false)
        frames.submit(initial)
        flush()
        replies.last()(false)
        // The document can become ready without another apply-insets event.
        flush()
        replies.last()(true)
        frames.submit(initial)
        assertTrue(queued.isEmpty())
        assertEquals(listOf(initial, initial, initial), delivered)
    }

    @Test
    fun oldDocumentCannotPrimeOrRequeueAfterRebind() {
        val replies = mutableListOf<(Boolean) -> Unit>()
        acknowledge = { replies.add(it) }
        val initial = snapshot(72)
        frames.submit(initial)
        frames.invalidate()
        frames.submit(initial)
        replies[0](true)
        frames.submit(initial)
        flush()
        replies[2](true)
        replies[1](false)
        frames.submit(initial)
        assertTrue(queued.isEmpty())
        assertEquals(listOf(initial, initial, initial), delivered)
        frames.invalidate()
        frames.submit(initial)
        frames.invalidate()
        replies.last()(false)
        assertTrue(queued.isEmpty())
    }

    @Test
    fun deferredReplyKeepsNewerGeometryAndIgnoresLateSuccess() {
        val replies = mutableListOf<(Boolean) -> Unit>()
        acknowledge = { replies.add(it) }
        frames.submit(snapshot(72))
        frames.submit(snapshot(36))
        replies[0](false)
        flush()
        frames.submit(snapshot(48))
        flush()
        replies[2](true)
        replies[1](true)
        frames.submit(snapshot(48))
        assertTrue(queued.isEmpty())
        assertEquals(listOf(snapshot(72), snapshot(36), snapshot(48)), delivered)
    }

    @Test
    fun preservesARealReturnAcrossFramesButDropsAnInterruptedTransition() {
        frames.submit(snapshot(72))
        frames.submit(snapshot(36))
        flush()
        frames.submit(snapshot(72))
        flush()
        frames.submit(snapshot(36))
        frames.submit(snapshot(72))
        flush()
        assertEquals(listOf(snapshot(72), snapshot(36), snapshot(72)), delivered)
    }

    @Test
    fun comparesEveryEdgeAndUsesTheWholeFinalSnapshot() {
        var current = snapshot(72)
        frames.submit(current)
        for (index in 0..10) {
            val values = current.values.toMutableList()
            values[index] += 1
            current = current.copy(values = values)
            frames.submit(snapshot(36))
            frames.submit(current)
            flush()
            assertEquals(current, delivered.last())
        }
        assertEquals(12, delivered.size)
    }

    @Test
    fun rebindReplaysIdenticalPixelsAndIgnoresAnOldViewsLateFrame() {
        frames.submit(snapshot(72))
        frames.submit(snapshot(36))
        val stale = queued.single()
        frames.invalidate()
        assertTrue(queued.isEmpty())
        frames.submit(snapshot(72))
        frames.submit(snapshot(48))
        stale.run()
        assertEquals(listOf(snapshot(72), snapshot(72)), delivered)
        flush()
        assertEquals(snapshot(48), delivered.last())
    }

    @Test
    fun detachCancelsOnceAndReattachDeliversBeforeAnyFrame() {
        frames.submit(snapshot(72))
        frames.submit(snapshot(36))
        val stale = queued.single()
        frames.invalidate()
        frames.invalidate()
        assertTrue(queued.isEmpty())
        refreshFrame = { error("A detached view must not be sampled") }
        stale.run()
        assertEquals(listOf(snapshot(72)), delivered)

        frames.submit(snapshot(72))
        assertEquals(listOf(snapshot(72), snapshot(72)), delivered)
        assertTrue(queued.isEmpty())
    }

    @Test
    fun checksScaleBeforeDroppingAFrameThatReturnsToItsOriginalPixels() {
        val initial = snapshot(72)
        val zoomed = initial.copy(scale = 3f)
        frames.submit(initial)
        frames.submit(snapshot(36))
        frames.submit(initial)
        refreshFrame = { it.copy(scale = 3f) }
        flush()
        assertEquals(listOf(initial, zoomed), delivered)
        frames.submit(zoomed)
        assertTrue(queued.isEmpty())
    }

    @Test
    fun missingRootAtFlushDropsProgressAndReplaysNextAvailableInsets() {
        frames.submit(snapshot(72))
        frames.submit(snapshot(36))
        refreshFrame = { null }
        flush()
        assertEquals(listOf(snapshot(72)), delivered)
        frames.submit(snapshot(72))
        assertEquals(listOf(snapshot(72), snapshot(72)), delivered)
        assertTrue(queued.isEmpty())
    }

    @Test
    fun densityAndWebScaleEachCancelPendingWorkAndReplay() {
        val initial = snapshot(72)
        val denser = initial.copy(density = 3f)
        val zoomed = denser.copy(scale = 3f)
        frames.submit(initial)
        frames.submit(snapshot(36))
        frames.submit(denser)
        assertTrue(queued.isEmpty())
        frames.submit(snapshot(36).copy(density = 3f))
        frames.submit(zoomed)
        assertTrue(queued.isEmpty())
        assertEquals(listOf(initial, denser, zoomed), delivered)
    }
}

class SafDescriptorQueueTest {
    private val workers = ThreadPoolExecutor(2, 2, 30L, TimeUnit.SECONDS, ArrayBlockingQueue(64))
    private val timers = ScheduledThreadPoolExecutor(1).apply { removeOnCancelPolicy = true }

    @After
    fun stopExecutors() {
        workers.shutdownNow()
        timers.shutdownNow()
    }

    @Test
    fun stalledProvidersExpireQueuedWorkAndCloseLateRepliesWithoutDetaching() {
        val queue = SafDescriptorQueue(workers, timers, timeoutMs = 1_000)
        val started = CountDownLatch(2)
        val release = CountDownLatch(1)
        val cancelled = CountDownLatch(2)
        val finished = CountDownLatch(3)
        val opens = AtomicInteger()
        val closes = AtomicInteger()
        val detaches = AtomicInteger()
        val rejects = AtomicInteger()
        repeat(3) {
            queue.submit(
                open = {
                    opens.incrementAndGet()
                    started.countDown()
                    release.await() // Simulate a provider ignoring CancellationSignal.
                    Closeable { closes.incrementAndGet() }
                },
                cancel = { cancelled.countDown() },
                detach = { detaches.incrementAndGet() },
                closeFd = { error("No raw fd expected") },
                resolve = { error("Late open resolved") },
                reject = {
                    rejects.incrementAndGet()
                    finished.countDown()
                },
            )
        }
        assertTrue(started.await(5, TimeUnit.SECONDS))
        assertEquals(1, workers.queue.size)
        assertTrue(finished.await(5, TimeUnit.SECONDS))
        assertTrue(cancelled.await(5, TimeUnit.SECONDS))
        assertTrue(workers.queue.isEmpty())
        release.countDown()
        workers.shutdown()
        assertTrue(workers.awaitTermination(5, TimeUnit.SECONDS))
        assertEquals(2, opens.get())
        assertEquals(2, closes.get())
        assertEquals(0, detaches.get())
        assertEquals(3, rejects.get())
    }

    @Test
    fun expiredWorkSkipsProviderEvenIfTimerIsDelayed() {
        val release = CountDownLatch(1)
        timers.execute { release.await() }
        val finished = CountDownLatch(1)
        val opens = AtomicInteger()
        SafDescriptorQueue(workers, timers, timeoutMs = 0).submit(
            open = {
                opens.incrementAndGet()
                Closeable {}
            },
            cancel = { error("No active provider") },
            detach = { 42 },
            closeFd = {},
            resolve = { error("Expired open resolved") },
            reject = { finished.countDown() },
        )
        assertTrue(finished.await(5, TimeUnit.SECONDS))
        release.countDown()
        assertEquals(0, opens.get())
    }

    @Test
    fun executorRejectionDisarmsTheDeadlineWithoutOpening() {
        workers.shutdown()
        val rejects = AtomicInteger()
        SafDescriptorQueue(workers, timers).submit<Closeable>(
            open = { error("Rejected task started") },
            cancel = { error("No active provider") },
            detach = { error("No fd expected") },
            closeFd = { error("No fd expected") },
            resolve = { error("Rejected task resolved") },
            reject = { rejects.incrementAndGet() },
        )
        assertEquals(1, rejects.get())
        assertTrue(timers.queue.isEmpty())
    }

    @Test
    fun onlyFailedHandoffClosesTheDetachedFd() {
        val queue = SafDescriptorQueue(workers, timers)
        val delivered = AtomicInteger()
        val closed = AtomicInteger()
        val rejected = AtomicInteger()
        for (fd in listOf(41, 42)) {
            queue.submit(
                open = { Closeable {} },
                cancel = { error("Unexpected timeout") },
                detach = { fd },
                closeFd = { closed.addAndGet(it) },
                resolve = {
                    check(it != 42) { "Receiver gone" }
                    delivered.addAndGet(it)
                },
                reject = { rejected.incrementAndGet() },
            )
        }
        workers.shutdown()
        assertTrue(workers.awaitTermination(5, TimeUnit.SECONDS))
        assertEquals(41, delivered.get())
        assertEquals(42, closed.get())
        assertEquals(1, rejected.get())
        assertTrue(timers.queue.isEmpty())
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
