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
    private fun decide(f: File) = ShareOut.decide(f.path, File(tmp.root, "home"), File(tmp.root, "userdata"))
    private fun refused(f: File) = (decide(f) as ShareOut.Decision.Refused).message

    @Test fun aFileInProjectsMayBeShared() {
        assertTrue(decide(file("home/YouCoded/Projects/Trip/plan.zip")) is ShareOut.Decision.Allowed)
    }

    // A new chat on the phone starts in "No folder", beside the app's own private files.
    @Test fun aFileFromANoFolderChatMayBeShared() {
        assertTrue(decide(file("userdata/No folder/plan.txt")) is ShareOut.Decision.Allowed)
        assertEquals(ShareOut.PRIVATE, refused(file("userdata/No folder/.env")))
        assertEquals(ShareOut.OUTSIDE, refused(file("userdata/backend.log")))
    }

    @Test fun nothingOutsideThoseFoldersLeaves() {
        assertEquals(ShareOut.OUTSIDE, refused(file("home/.claude/settings.json")))
        assertEquals(ShareOut.OUTSIDE, refused(file("home/notes.txt")))
        file("home/secret.txt")
        assertEquals(ShareOut.OUTSIDE, refused(File(tmp.root, "home/YouCoded/Projects/Trip/../../../secret.txt")))
    }

    @Test fun hiddenAndKeyFilesStayOnThePhone() {
        for (path in listOf(".env", "Trip/.git/config", "Trip/server.pem", "Trip/ID_RSA")) {
            assertEquals(path, ShareOut.PRIVATE, refused(file("home/YouCoded/Projects/$path")))
        }
    }

    @Test fun theCopyKeepsTheNameAndReplacesTheLastOne() {
        val cache = tmp.newFolder("cache")
        val first = ShareOut.copy(file("home/YouCoded/Projects/a.txt"), cache, "1")
        val second = ShareOut.copy(file("home/YouCoded/Projects/b.txt"), cache, "2")
        assertEquals("b.txt", second.name)
        assertTrue(!first.exists() && second.isFile)
    }
}
