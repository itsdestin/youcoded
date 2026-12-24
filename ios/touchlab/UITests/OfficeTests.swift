import XCTest

/// Word, Excel and PowerPoint editing under a finger. The app's page and the editor inside it are two addresses, so each
/// reports for itself (lab.js, officelab.js) and places in the editor are added to where the page puts it.
final class OfficeTests: XCTestCase {
    private var app: XCUIApplication!
    private var shift = CGVector.zero
    private var name_ = "", page = 0, step = 0

    override func setUp() { continueAfterFailure = true }
    /// The app-style window keeps reporting under the same port while it lives.
    override func tearDown() { XCUIApplication().terminate() }

    private func json(_ url: String) -> [String: Any] {
        var out = Data(); let done = expectation(description: url)
        URLSession.shared.dataTask(with: URL(string: url)!) { d, _, _ in out = d ?? Data(); done.fulfill() }.resume()
        wait(for: [done], timeout: 60)
        return (try? JSONSerialization.jsonObject(with: out)) as? [String: Any] ?? [:]
    }
    private func editor(_ after: TimeInterval = 1.0) -> [String: Any] { Thread.sleep(forTimeInterval: after); return json("http://127.0.0.1:\(page + 1000)/__read") }
    private func host() -> [String: Any] { json("http://127.0.0.1:\(page)/__read?who=\(name_.hasPrefix("app") ? "app" : "safari")") }
    private func numbers(_ v: Any?) -> [CGFloat] { (v as? [Any])?.compactMap { ($0 as? NSNumber).map { CGFloat(truncating: $0) } } ?? [] }
    private var keyboard: CGFloat { let k = app.keyboards.firstMatch; return k.exists ? k.frame.height : 0 }

    @discardableResult private func snap(_ what: String) -> [String: Any] {
        var s = editor(); step += 1; s["host"] = host(); s["keyboard"] = keyboard
        let file = String(format: "%@-%02d-%@", name_, step, what)
        let dir = ProcessInfo.processInfo.environment["SHOTS"] ?? NSTemporaryDirectory()
        try? XCUIScreen.main.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/\(file).png"))
        try? JSONSerialization.data(withJSONObject: s, options: [.prettyPrinted, .sortedKeys]).write(to: URL(fileURLWithPath: "\(dir)/\(file).json"))
        print("LAB \(file) text=\(s["text"] ?? "") cell=\(s["address"] ?? "") menu=\(numbers(s["menu"])) keyboard=\(keyboard) focus=\(s["focus"] ?? "")")
        return s
    }
    private func at(_ x: CGFloat, _ y: CGFloat) -> XCUICoordinate { app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: x + shift.dx, dy: y + shift.dy)) }
    /// A place in the editor's own measure.
    private func inside(_ x: CGFloat, _ y: CGFloat) -> XCUICoordinate { let f = numbers(host()["frame"]); return f.count == 4 ? at(f[0] + x, f[1] + y) : at(x, y) }
    private func item(_ s: [String: Any], _ label: String) -> XCUICoordinate? {
        guard let hit = (s["items"] as? [[Any]])?.first(where: { ($0.first as? String) == label }) else { return nil }
        let b = numbers(hit.last); return b.count == 4 ? inside((b[0] + b[2]) / 2, (b[1] + b[3]) / 2) : nil
    }
    private func button(_ label: String) -> XCUICoordinate? {
        let b = numbers((host()["buttons"] as? [String: Any])?[label]); return b.count == 4 ? at((b[0] + b[2]) / 2, (b[1] + b[3]) / 2) : nil
    }

    private func open(_ name: String, _ port: Int, inApp: Bool) -> Bool {
        name_ = (inApp ? "app-" : "safari-") + name; page = port
        let more = "&connection=remote&open=1&officePort=\(port + 1000)"
        _ = json("http://127.0.0.1:\(port + 1000)/__forget")
        if inApp { app = XCUIApplication(); app.launchEnvironment = ["PORT": "\(port)", "MORE": more]; app.launch() }
        else { app = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari"); app.terminate(); app.launch(); Thread.sleep(forTimeInterval: 6); app.open(URL(string: "http://127.0.0.1:\(port)/?mode=workbench&child=1&scenario=default&who=safari\(more)")!) }
        let end = Date().addingTimeInterval(150)
        while Date() < end { let e = editor(); if e["drawn"] as? Bool == true, e["at"] != nil { break } }
        Thread.sleep(forTimeInterval: 5)
        let s = snap("open")
        if s["at"] == nil { print("LAB \(name_) stuck pages=\(s["pages"] ?? "") served=\(s["served"] ?? "") waiting=\(s["waiting"] ?? "") events=\(s["events"] ?? "")") }
        return s["at"] != nil
    }
    /// Touches a place in the editor and corrects by where the editor felt it: Safari's own bars move the page down.
    private func aim(_ x: CGFloat, _ y: CGFloat) {
        inside(x, y).tap()
        let l = numbers(editor()["last"])
        if l.count == 2 { shift = CGVector(dx: shift.dx + x - l[0], dy: shift.dy + y - l[1]) }
        print("LAB \(name_) shift \(shift)")
    }

    private func words(_ port: Int, _ name: String, inApp: Bool, hold: @escaping () -> (CGFloat, CGFloat), by: CGVector) {
        func word() -> XCUICoordinate { let h = hold(); return inside(h.0, h.1) }
        guard open(name, port, inApp: inApp) else { XCTFail("the editor did not open"); return }
        let first_ = hold(); aim(first_.0, first_.1)
        var s = snap("tapped")
        word().press(forDuration: 1.0)
        s = snap("hold")
        XCTAssertFalse((s["text"] as? String ?? "").isEmpty, "hold picked no word"); XCTAssertEqual(numbers(s["menu"]).count, 4, "no menu")
        let first = s["text"] as? String ?? "", e = numbers(s["end"])
        if e.count == 2 {
            inside(e[0], e[1] + 6).press(forDuration: 0.05, thenDragTo: inside(e[0] + by.dx, e[1] + 6 + by.dy), withVelocity: .slow, thenHoldForDuration: 0.2)
            s = snap("dragged"); XCTAssertNotEqual(s["text"] as? String, first, "the marker did not move the selection")
        }
        if let c = item(s, "Copy") { c.tap(); s = snap("copied"); XCTAssertTrue(numbers(s["menu"]).isEmpty, "the menu stayed after Copy") } else { XCTFail("no Copy") }
        if let b = button("Bold") { b.tap(); s = snap("bold"); b.tap() } else { XCTFail("no Bold button") }
        word().tap()
        s = snap("tapped-to-type"); XCTAssertGreaterThan(keyboard, 100, "no keyboard")
        if keyboard > 0 { app.typeText("Zebra "); s = snap("typed") }
        Thread.sleep(forTimeInterval: 1)
        word().press(forDuration: 1.0); s = snap("hold-with-keyboard")
        if let a = item(s, "Select all") { a.tap(); s = snap("select-all"); XCTAssertTrue((s["text"] as? String ?? "").contains("Zebra"), "typing did not arrive") } else { XCTFail("no Select all") }
        if let b = button("Save") { b.tap(); Thread.sleep(forTimeInterval: 2); snap("saved") }
    }

    func testWordSafari() { words(5401, "word", inApp: false, hold: { (272, 300) }, by: CGVector(dx: -60, dy: 30)) }
    func testWordApp() { words(5401, "word", inApp: true, hold: { (272, 300) }, by: CGVector(dx: -60, dy: 30)) }
    /// The slide sits in the middle of whatever height is left.
    func testPowerPointSafari() {
        words(5403, "slides", inApp: false, hold: { let f = self.numbers(self.host()["frame"]); return (170, f.count == 4 ? (f[3] - f[1]) / 2 - 30 : 287) }, by: CGVector(dx: 70, dy: 0))
    }

    func testExcelSafari() {
        guard open("sheet", 5402, inApp: false) else { XCTFail("the editor did not open"); return }
        aim(242, 147); inside(242, 147).tap(); var s = snap("tapped"); XCTAssertEqual(s["address"] as? String, "B4")
        inside(242, 172).press(forDuration: 1.0)
        s = snap("hold"); XCTAssertEqual(numbers(s["menu"]).count, 4, "no menu")
        if let c = item(s, "Copy") { c.tap(); s = snap("copied") } else { XCTFail("no Copy") }
        inside(242, 270).doubleTap(); s = snap("double-tapped"); XCTAssertGreaterThan(keyboard, 100, "no keyboard")
        if keyboard > 0 { app.typeText("42\n"); snap("typed") }
        inside(242, 270).press(forDuration: 0.02, thenDragTo: inside(242, 120), withVelocity: .fast, thenHoldForDuration: 0); snap("scrolled")
        if let b = button("Save") { b.tap(); Thread.sleep(forTimeInterval: 2); snap("saved") }
    }
}
