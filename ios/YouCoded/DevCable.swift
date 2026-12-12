import UIKit
import WebKit

// OUR COPY ONLY (compile flag DEV_TOOLS, set by build-resources.sh when YOUCODED_IOS_TOOLS=1). Destin, 2026-12-11:
// "we should still retain those tools for our own use ... most future development/updates/etc will be built
// autonomously this way". The copy outside testers and the App Store get is built without the flag, so none of
// this code is in it: these tools let a plugged-in computer drive the app, which is right for our test phone only.
#if DEV_TOOLS
/// TEST TOOLING, in our own copy of the app only (see the note above `#if DEV_TOOLS`).
///
/// WHY (Destin, 2026-12-11: "feels like we're wasting a lot of time here brother between iterations"): every look at
/// a change on the real phone cost a 15-minute TestFlight build, an update by hand, and Destin describing the screen
/// in words; two builds went out with a fault nobody at the desk could see. Over the USB cable (the app's Documents
/// folder, which only a trusted, unlocked computer can reach) the desk can now:
///   - put a newer copy of the page in `Documents/Logs/web-test/` (used instead of the bundled page while its
///     `index.html` exists; delete the folder to go back), and
///   - leave `Documents/Logs/dev-request.json`, read every two seconds while the app is on screen:
///       {"shot": true}     the screen as a picture       -> Logs/dev-screen.png
///       {"js": "..."}      run in the page                -> Logs/dev-result.txt (the value, or the error)
///       {"reload": true}   load the page again
///       {"log": 200}       the last 200 KB of the backend's log -> Logs/dev-backend-tail.log
///     Each request is removed when done and answered in `Logs/dev-done.json`.
/// Nothing here runs unless such a file is put there.
final class DevCable {
    static let shared = DevCable()
    private static let logs = AppPaths.home.appendingPathComponent("Logs", isDirectory: true)
    private static let testPage = logs.appendingPathComponent("web-test", isDirectory: true)

    /// The page folder to serve: the test copy when one was put there, else the page the app was built with.
    static func pageRoot(bundled: URL) -> URL {
        FileManager.default.fileExists(atPath: testPage.appendingPathComponent("index.html").path) ? testPage : bundled
    }

    private var timer: Timer?
    private var seq = 0

    func start(webView: WKWebView, in view: UIView) {
        guard timer == nil else { return }
        timer = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak webView, weak view] _ in
            guard let webView, let view else { return }
            self.poll(webView: webView, view: view)
        }
    }

    /// True while this file, not the app, is holding the screen awake.
    private var holdingAwake = false

    private func poll(webView: WKWebView, view: UIView) {
        // An empty file Documents/Logs/stay-awake keeps the screen from sleeping while the app is on screen, for
        // long test runs over the cable (Destin, 2026-12-11: "is there a way to prevent the iphone from
        // sleeping/locking so you can like test overnight"). Removing the file gives the screen back to the app's
        // own rule (awake only while the assistant is working).
        let wanted = FileManager.default.fileExists(atPath: Self.logs.appendingPathComponent("stay-awake").path)
        if wanted { UIApplication.shared.isIdleTimerDisabled = true; holdingAwake = true }
        else if holdingAwake { UIApplication.shared.isIdleTimerDisabled = false; holdingAwake = false }
        let request = Self.logs.appendingPathComponent("dev-request.json")
        guard let data = try? Data(contentsOf: request),
              let ask = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return }
        try? FileManager.default.removeItem(at: request)
        seq += 1
        var did: [String: Any] = ["n": seq, "id": ask["id"] ?? NSNull()]
        let finish = {
            if let out = try? JSONSerialization.data(withJSONObject: did) {
                try? out.write(to: Self.logs.appendingPathComponent("dev-done.json"), options: .atomic)
            }
        }
        if ask["reload"] as? Bool == true { webView.reload(); did["reload"] = true }
        let shoot = {
            if ask["shot"] as? Bool == true, let window = view.window {
                let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
                    window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
                }
                try? image.pngData()?.write(to: Self.logs.appendingPathComponent("dev-screen.png"), options: .atomic)
                did["shot"] = true
            }
            finish()
        }
        // {"log": 200}: the last 200 KB of the backend's log, as a real file. WHY: Logs/backend.log is a link into a
        // folder the cable cannot reach, and the cable does not follow links.
        if let kb = ask["log"] as? Int, let handle = try? FileHandle(forReadingFrom: AppPaths.backendLog) {
            let size = (try? handle.seekToEnd()) ?? 0
            let want = UInt64(max(1, min(kb, 4096)) * 1024)
            try? handle.seek(toOffset: size > want ? size - want : 0)
            let tail = (try? handle.readToEnd()) ?? Data()
            try? handle.close()
            try? tail.write(to: Self.logs.appendingPathComponent("dev-backend-tail.log"), options: .atomic)
            did["log"] = tail.count
        }
        // A request may ask for both: the script runs first, the picture is taken a moment after it.
        let wait = (ask["wait"] as? Double) ?? 0.6
        if let js = ask["js"] as? String {
            webView.evaluateJavaScript(js) { value, error in
                let text = error.map { "ERROR: \($0.localizedDescription) \(($0 as NSError).userInfo["WKJavaScriptExceptionMessage"] ?? "")" }
                    ?? String(describing: value ?? "undefined")
                try? text.write(to: Self.logs.appendingPathComponent("dev-result.txt"), atomically: true, encoding: .utf8)
                did["js"] = true
                DispatchQueue.main.asyncAfter(deadline: .now() + wait, execute: shoot)
            }
        } else if ask["reload"] as? Bool == true {
            DispatchQueue.main.asyncAfter(deadline: .now() + max(wait, 4), execute: shoot)
        } else { shoot() }
    }
}
#else
/// The public copy: no cable tools. The page is always the one the app was built with.
enum DevCable {
    static func pageRoot(bundled: URL) -> URL { bundled }
}
#endif
