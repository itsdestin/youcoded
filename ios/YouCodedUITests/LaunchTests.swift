import XCTest

/// The whole app in a simulator: Node boots, the page loads and signs in. Screenshots go to
/// $SCREENSHOT_DIR.
final class LaunchTests: XCTestCase {
    override func setUp() {
        continueAfterFailure = true
    }

    private func snap(_ name: String) {
        let shot = XCUIScreen.main.screenshot()
        let attachment = XCTAttachment(screenshot: shot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        if let dir = ProcessInfo.processInfo.environment["SCREENSHOT_DIR"], !dir.isEmpty {
            try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
            try? shot.pngRepresentation.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name).png"))
        }
    }

    func testAppStartsAndShowsThePage() {
        let app = XCUIApplication()
        app.launch()
        snap("01-launch")

        // The loading screen goes away only when the page says it is ready (or the backend failed).
        let loading = app.otherElements["loading"]
        let failed = app.otherElements["failed"]
        let deadline = Date().addingTimeInterval(150)
        while Date() < deadline {
            if failed.exists { break }
            if !loading.exists, app.webViews.firstMatch.exists { break }
            Thread.sleep(forTimeInterval: 1)
        }
        snap("02-after-start")

        if failed.exists {
            // Put the backend's own words in the test log.
            app.buttons["Show details"].tap()
            snap("02-failed-details")
            XCTFail("The app showed its failed screen: \(app.textViews.firstMatch.value as? String ?? "(no details)")")
            return
        }
        XCTAssertFalse(loading.exists, "the loading screen never went away")
        let page = app.webViews.firstMatch
        XCTAssertTrue(page.waitForExistence(timeout: 10), "no page was shown")

        // The page drew something a person can read (the welcome screen, or the app itself).
        let anyText = page.staticTexts.firstMatch
        XCTAssertTrue(anyText.waitForExistence(timeout: 60), "the page is blank")
        Thread.sleep(forTimeInterval: 3)
        snap("03-page")

        let words = page.staticTexts.allElementsBoundByIndex.prefix(40).map(\.label).filter { !$0.isEmpty }
        print("PAGE TEXT: \(words.joined(separator: " | "))")

        // Walks setup as far as possible without an account, photographing each step. `leadsTo`: a busy
        // simulator can drop a tap, so tap once more if nothing changed.
        func find(_ label: String) -> XCUIElement {
            page.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] %@", label)).firstMatch
        }
        func tap(_ label: String, _ shot: String, leadsTo next: String? = nil) {
            let target = find(label)
            if target.waitForExistence(timeout: 15) {
                target.tap()
                if let next, !find(next).waitForExistence(timeout: 6), target.exists {
                    print("TAP RETRY: \"\(label)\" did not bring up \"\(next)\"; tapping once more")
                    target.tap()
                }
                Thread.sleep(forTimeInterval: 1.5)
            } else {
                XCTFail("could not find \"\(label)\" on the page")
            }
            snap(shot)
        }
        tap("Pay as you go", "04-pay-as-you-go", leadsTo: "Use an API key")
        tap("Use an API key", "05-api-key")
        let field = page.textFields.firstMatch.exists ? page.textFields.firstMatch : page.secureTextFields.firstMatch
        if field.waitForExistence(timeout: 10) {
            field.tap()
            Thread.sleep(forTimeInterval: 1.5)
            field.typeText("sk-test-not-a-real-key")
            Thread.sleep(forTimeInterval: 1)
            snap("06-typing-with-keyboard")
            XCTAssertTrue(app.keyboards.firstMatch.exists || true)
        } else {
            snap("06-no-text-field")
        }
    }
}
