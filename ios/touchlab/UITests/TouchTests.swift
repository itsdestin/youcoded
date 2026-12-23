import XCTest

final class TouchTests: XCTestCase {
    private var app: XCUIApplication!
    private var shift = CGVector.zero
    private var name_ = ""
    private var step = 0

    override func setUp() { continueAfterFailure = true }

    private func get(_ path: String) -> Data {
        var out = Data(); let done = expectation(description: path)
        URLSession.shared.dataTask(with: URL(string: "http://127.0.0.1:5400\(path)")!) { d, _, _ in out = d ?? Data(); done.fulfill() }.resume()
        wait(for: [done], timeout: 60); return out
    }
    private func state(after: TimeInterval = 0.9) -> [String: Any] {
        Thread.sleep(forTimeInterval: after)
        return (try? JSONSerialization.jsonObject(with: get("/__read"))) as? [String: Any] ?? [:]
    }
    @discardableResult private func snap(_ what: String) -> [String: Any] {
        let s = state(); step += 1
        let file = String(format: "%@-%02d-%@", name_, step, what)
        let dir = ProcessInfo.processInfo.environment["SHOTS"] ?? NSTemporaryDirectory()
        try? XCUIScreen.main.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/\(file).png"))
        try? JSONSerialization.data(withJSONObject: s, options: [.prettyPrinted, .sortedKeys]).write(to: URL(fileURLWithPath: "\(dir)/\(file).json"))
        // Apple's own menu, which must never be there.
        let own = app.menuItems.allElementsBoundByIndex.map(\.label).joined(separator: ",")
        print("LAB \(file) sel=\(s["sel"] ?? "") painted=\(s["painted"] ?? "") menu=\(s["menu"] ?? "") handles=\(s["handles"] ?? "") apple=[\(own)]")
        return s
    }
    private func at(_ x: CGFloat, _ y: CGFloat) -> XCUICoordinate {
        app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: x + shift.dx, dy: y + shift.dy))
    }
    private func middle(_ box: Any?) -> (CGFloat, CGFloat)? {
        guard let b = box as? [Any] else { return nil }
        let n = b.compactMap { ($0 as? NSNumber).map { CGFloat(truncating: $0) } }
        guard n.count == 4 else { return nil }
        return ((n[0] + n[2]) / 2, (n[1] + n[3]) / 2)
    }
    private func word(_ s: [String: Any], _ w: String) -> (CGFloat, CGFloat)? { middle((s["words"] as? [String: Any])?[w]) }
    private func handle(_ s: [String: Any], _ e: String) -> (CGFloat, CGFloat)? { middle(((s["handles"] as? [String: Any])?[e] as? [Any]).map { Array($0.dropFirst()) }) }
    private func item(_ s: [String: Any], _ label: String) -> (CGFloat, CGFloat)? {
        (s["items"] as? [[Any]])?.first { ($0.first as? String) == label }.flatMap { middle($0.last) }
    }

    private func walk() {
        let end = Date().addingTimeInterval(240)
        while Date() < end, ((state()["words"] as? [String: Any])?.count ?? 0) < 2 { }
        // Where the page starts on screen: touch a known spot and compare with what the page saw.
        at(200, 330).tap()
        var s = state()
        if let l = s["last"] as? [NSNumber], l.count == 2 { shift = CGVector(dx: 200 - CGFloat(truncating: l[0]), dy: 330 - CGFloat(truncating: l[1])) }
        print("LAB shift \(shift)")
        s = snap("start")
        guard let latency = word(s, "latency") else { XCTFail("no words on the page: \(s["body"] ?? "")"); return }

        at(latency.0, latency.1).press(forDuration: 1.0)
        s = snap("hold")
        XCTAssertEqual(s["sel"] as? String, "latency")
        XCTAssertNotNil(s["menu"] as? [Any], "our menu did not open")
        if let h = handle(s, "end"), let to = word(s, "asked") {
            at(h.0, h.1).press(forDuration: 0.05, thenDragTo: at(to.0, to.1 + 22), withVelocity: .slow, thenHoldForDuration: 0.2)
            s = snap("drag-end"); XCTAssertTrue((s["sel"] as? String ?? "").contains("PDF"), "end marker did not move the selection")
        } else { XCTFail("no end marker") }
        if let h = handle(s, "start"), let to = word(s, "Appearance") {
            at(h.0, h.1).press(forDuration: 0.05, thenDragTo: at(to.0, to.1 + 22), withVelocity: .slow, thenHoldForDuration: 0.2)
            s = snap("drag-start"); XCTAssertTrue((s["sel"] as? String ?? "").contains("toggles"), "start marker did not move the selection")
        } else { XCTFail("no start marker") }
        if let c = item(s, "Copy") { at(c.0, c.1).tap(); s = snap("copied"); XCTAssertNil(s["menu"] as? [Any]); XCTAssertTrue((s["copied"] as? String ?? "").contains("PDF"), "Copy took nothing") } else { XCTFail("no Copy") }

        Thread.sleep(forTimeInterval: 1.6)
        if let w = word(s, "Appearance"), let to = word(s, "latency") {
            at(w.0, w.1).press(forDuration: 0.8, thenDragTo: at(to.0, to.1), withVelocity: .slow, thenHoldForDuration: 0.3)
            s = snap("hold-and-slide"); XCTAssertTrue((s["sel"] as? String ?? "").contains("toggles"), "slide did not stretch")
        }
        if let a = item(s, "Select all") { Thread.sleep(forTimeInterval: 1.6); at(a.0, a.1).tap(); s = snap("select-all"); XCTAssertGreaterThan((s["sel"] as? String ?? "").count, 60) }
        Thread.sleep(forTimeInterval: 1.6)
        at(12, 420).tap(); s = snap("tapped-away"); XCTAssertEqual(s["sel"] as? String, "")
        Thread.sleep(forTimeInterval: 1)
        if let w = word(s, "settings") { at(w.0, w.1).press(forDuration: 1.0); s = snap("own-bubble"); XCTAssertEqual(s["sel"] as? String, "settings"); at(12, 420).tap(); Thread.sleep(forTimeInterval: 1.8); at(12, 420).tap() }
        let before = s["scroll"] as? NSNumber
        at(200, 330).press(forDuration: 0.02, thenDragTo: at(200, 520), withVelocity: .fast, thenHoldForDuration: 0)
        s = snap("scrolled"); XCTAssertNotEqual(s["scroll"] as? NSNumber, before, "the page no longer scrolls")
    }

    func testApp() {
        name_ = "app"; _ = get("/__clear"); app = XCUIApplication(); app.launch(); walk()
    }

    func testSafari() {
        name_ = "safari"; _ = get("/__clear"); app = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
        app.terminate(); app.launch(); app.open(URL(string: "http://127.0.0.1:5400/?mode=workbench&child=1&scenario=default")!); walk()
    }
}
