import UIKit
import WebKit

/// Measures what this phone's web engine can do, for the "real Claude Code inside the page" experiment
/// (ios/runtime/lab/, card #89; Destin 2026-12-07: "start running some tests to figure out how this would work").
///
/// Nobody sees it and it does nothing unless asked: it runs only when the file `Documents/Logs/lab-request` exists
/// (put there over USB), in a second web view of its own that is never shown. Each finding is one line in
/// `Documents/Logs/lab.jsonl`. The request file is removed when the run ends, so it runs once per request.
///
/// WHY a web view of its own: every web view's page runs in its own process with its own memory allowance, so
/// filling memory until iOS ends that process (which is what stages 1-3 do on purpose) cannot touch the app's page.
/// It is also how the real thing would be built, so the numbers are the ones that matter.
final class LabRunner: NSObject, WKScriptMessageHandler, WKNavigationDelegate, WKURLSchemeHandler {
    static let shared = LabRunner()
    private static let scheme = "youcoded-lab"
    private static let lastStage = 3
    private var webView: WKWebView?
    private var stage = 0
    private var watchdog: Timer?
    private let logs = AppPaths.home.appendingPathComponent("Logs", isDirectory: true)
    private var request: URL { logs.appendingPathComponent("lab-request") }
    private var output: URL { logs.appendingPathComponent("lab.jsonl") }

    /// Starts a run if one was asked for. `host` is any view on screen: a web view that is in no window is slowed
    /// down by iOS, so the hidden one is attached, one point in size and invisible.
    func startIfRequested(in host: UIView) {
        guard webView == nil, FileManager.default.fileExists(atPath: request.path) else { return }
        try? FileManager.default.removeItem(at: output)
        write(["labStarted": ISO8601DateFormatter().string(from: Date()),
               "ios": UIDevice.current.systemVersion,
               "physicalMemoryMB": Int(ProcessInfo.processInfo.physicalMemory / 1_048_576)])
        let configuration = WKWebViewConfiguration()
        configuration.setURLSchemeHandler(self, forURLScheme: Self.scheme)
        configuration.userContentController.add(self, name: "lab")
        let view = WKWebView(frame: CGRect(x: 0, y: 0, width: 1, height: 1), configuration: configuration)
        view.alpha = 0.01
        view.isUserInteractionEnabled = false
        view.navigationDelegate = self
        host.insertSubview(view, at: 0)
        webView = view
        load()
    }

    private func load() {
        guard let webView, let url = URL(string: "\(Self.scheme)://lab/probe.html?stage=\(stage)") else { return }
        write(["stage": stage, "loading": true])
        webView.load(URLRequest(url: url))
        // A stage that neither finishes nor is ended by iOS must not hold up the ones after it.
        watchdog?.invalidate()
        watchdog = Timer.scheduledTimer(withTimeInterval: 300, repeats: false) { [weak self] _ in
            guard let self else { return }
            self.write(["stage": self.stage, "timedOut": true])
            self.next()
        }
    }

    private func next() {
        watchdog?.invalidate()
        guard stage < Self.lastStage else { finish(); return }
        stage += 1
        // A moment for iOS to take back the memory the stage before used.
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { self.load() }
    }

    private func finish() {
        write(["labFinished": ISO8601DateFormatter().string(from: Date())])
        try? FileManager.default.removeItem(at: request)
        webView?.removeFromSuperview()
        webView = nil
    }

    private func write(_ object: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: object) else { return }
        append(data)
    }

    private func append(_ data: Data) {
        let fm = FileManager.default
        try? fm.createDirectory(at: logs, withIntermediateDirectories: true)
        if !fm.fileExists(atPath: output.path) { fm.createFile(atPath: output.path, contents: nil) }
        guard let handle = try? FileHandle(forWritingTo: output) else { return }
        defer { try? handle.close() }
        _ = try? handle.seekToEnd()
        try? handle.write(contentsOf: data + Data("\n".utf8))
    }

    // MARK: The page's findings

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let line = message.body as? String else { return }
        append(Data(line.utf8))
        if line.contains("\"done\":true") { next() }
    }

    /// iOS ended the page's process: for the memory stages that IS the finding (the last line before it says how far
    /// it got).
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        write(["stage": stage, "processEndedByIOS": true])
        next()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        write(["stage": stage, "loadFailed": error.localizedDescription])
        next()
    }

    // MARK: Serving the lab's two files

    /// WHY its own address and these two headers: memory shared between threads (which a fast emulated computer
    /// needs) is only given to a page that is "cross-origin isolated", and whether iOS grants that to a page an app
    /// serves itself is one of the things being measured.
    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url else { return }
        let name = url.lastPathComponent
        let file = AppPaths.webDir.appendingPathComponent("lab", isDirectory: true).appendingPathComponent(name)
        let known = ["probe.html": "text/html; charset=utf-8", "probe-worker.js": "text/javascript; charset=utf-8"]
        guard let type = known[name], let data = try? Data(contentsOf: file),
              let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: [
                "Content-Type": type,
                "Content-Length": String(data.count),
                "Cache-Control": "no-store",
                "Cross-Origin-Opener-Policy": "same-origin",
                "Cross-Origin-Embedder-Policy": "require-corp",
                "Cross-Origin-Resource-Policy": "same-origin",
              ]) else {
            task.didFailWithError(URLError(.fileDoesNotExist)); return
        }
        task.didReceive(response)
        task.didReceive(data)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
}
