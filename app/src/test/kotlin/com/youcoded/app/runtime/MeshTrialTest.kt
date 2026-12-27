package com.youcoded.app.runtime

import com.youcoded.app.BuildConfig
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class MeshTrialTest {
    @get:Rule val tmp = TemporaryFolder()

    /** Also run with -PmeshTrialFile: a release build still carries nothing. */
    @Test fun `a release build carries no trial relay`() {
        if (!BuildConfig.DEBUG) assertEquals("", BuildConfig.MESH_TRIAL_RELAY)
    }

    @Test fun `without a trial relay the Mesh is left as it was`() {
        assertEquals(emptyMap<String, String>(), MeshTrial.environment(tmp.root, ""))
        assertFalse(File(tmp.root, "mesh-switch.json").exists())
    }

    @Test fun `a trial relay turns the Mesh on and names the relay`() {
        val env = MeshTrial.environment(tmp.root, "ws://100.64.0.1:8987")
        assertEquals("ws://100.64.0.1:8987", env["YOUCODED_MESH_TRIAL_RELAY"])
        assertTrue(File(tmp.root, "mesh-switch.json").readText().contains("\"enabled\": true"))
    }
}
