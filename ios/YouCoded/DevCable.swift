import UIKit
import WebKit

// OUR COPY ONLY (DEV_TOOLS): lets a plugged-in computer drive the app. The testers' and App Store
// builds contain none of it.
#if DEV_TOOLS
/// TEST TOOLING over the cable:
///   Documents/Logs/web-test/          a newer page, used while its index.html exists
///   Documents/Logs/dev-request.json   read every 2s: {"shot":true} -> dev-screen.png, {"js":"..."} ->
///   dev-result.txt, {"reload":true}, {"log":200} -> dev-backend-tail.log. Answered in dev-done.json.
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
        // Documents/Logs/stay-awake keeps the screen on for long test runs.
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
