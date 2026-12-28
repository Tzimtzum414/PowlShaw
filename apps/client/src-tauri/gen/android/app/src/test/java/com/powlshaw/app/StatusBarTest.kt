package com.powlshaw.app

import org.junit.Assert.assertEquals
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
