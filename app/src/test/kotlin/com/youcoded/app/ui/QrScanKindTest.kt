package com.youcoded.app.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Pins which scanned text each scan kind lets through to the page (Mesh Join must not be dropped; nothing else gets in). */
class QrScanKindTest {
    @Test fun `mesh kind accepts only pair codes`() {
        assertTrue(QrScanKind.MESH_DEVICE.accepts("youcoded-pair:ABCD-EFGH"))
        assertTrue(QrScanKind.MESH_DEVICE.accepts("YouCoded-Pair:abcd"))
        assertFalse(QrScanKind.MESH_DEVICE.accepts("http://192.168.1.5:9900/?pw=x"))
        assertFalse(QrScanKind.MESH_DEVICE.accepts("hello"))
        assertFalse(QrScanKind.MESH_DEVICE.accepts("youcoded-pair:" + "A".repeat(600)))
    }

    @Test fun `computer pairing keeps accepting links and refuses pair codes`() {
        assertTrue(QrScanKind.PAIR_COMPUTER.accepts("http://192.168.1.5:9900/"))
        assertFalse(QrScanKind.PAIR_COMPUTER.accepts("youcoded-pair:ABCD"))
    }

    @Test fun `unknown or missing kind is the old computer pairing`() {
        assertEquals(QrScanKind.PAIR_COMPUTER, QrScanKind.fromWire(null))
        assertEquals(QrScanKind.PAIR_COMPUTER, QrScanKind.fromWire("whatever"))
        assertEquals(QrScanKind.MESH_DEVICE, QrScanKind.fromWire("mesh-device"))
    }
}
