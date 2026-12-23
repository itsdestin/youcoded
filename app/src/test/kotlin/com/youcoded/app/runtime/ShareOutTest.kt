package com.youcoded.app.runtime

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class ShareOutTest {
    @get:Rule val tmp = TemporaryFolder()

    private fun file(path: String) = File(tmp.root, path).apply { parentFile!!.mkdirs(); writeText("x") }
    private fun decide(f: File) = ShareOut.decide(f.path, tmp.root)
    private fun refused(f: File) = (decide(f) as ShareOut.Decision.Refused).message

    @Test fun aFileInProjectsMayBeShared() {
        assertTrue(decide(file("YouCoded/Projects/Trip/plan.zip")) is ShareOut.Decision.Allowed)
    }

    @Test fun nothingOutsideProjectsLeaves() {
        assertEquals(ShareOut.OUTSIDE, refused(file(".claude/settings.json")))
        assertEquals(ShareOut.OUTSIDE, refused(file("notes.txt")))
        file("secret.txt")
        assertEquals(ShareOut.OUTSIDE, refused(File(tmp.root, "YouCoded/Projects/Trip/../../../secret.txt")))
    }

    @Test fun hiddenAndKeyFilesStayOnThePhone() {
        for (path in listOf(".env", "Trip/.git/config", "Trip/server.pem", "Trip/ID_RSA")) {
            assertEquals(path, ShareOut.PRIVATE, refused(file("YouCoded/Projects/$path")))
        }
    }

    @Test fun theCopyKeepsTheNameAndReplacesTheLastOne() {
        val cache = tmp.newFolder("cache")
        val first = ShareOut.copy(file("YouCoded/Projects/a.txt"), cache, "1")
        val second = ShareOut.copy(file("YouCoded/Projects/b.txt"), cache, "2")
        assertEquals("b.txt", second.name)
        assertTrue(!first.exists() && second.isFile)
    }
}
