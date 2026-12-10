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
    /// Stage 4 (2026-12-08, the phone is on iOS 27): a Linux computer inside the page with Claude Code in it
    /// (runtime/lab/box.html). Asked for on its own, by the word "box" in the request file, because stages 1-3 fill
    /// memory until iOS ends the page and need not be repeated every time. "mem=<MB>" in the file sets the box's memory.
    private static let boxStage = 4
    /// Stage 5 (2026-12-10): a bare terminal into that box, filling the screen, with Claude Code started in it
    /// (runtime/lab/box-term.html), so Destin can sign in on his own phone and get a first real answer. Asked for by
    /// the word "term". A measuring tool, not a design: nothing in the app leads to it.
    /// WHY its request file is kept: signing in means leaving for the browser, and iOS may end the app meanwhile;
    /// the terminal must come back at the next launch. It is taken away over USB when the test is over.
    private static let termStage = 5
    private var termOnly = false
    private var boxOnly = false
    private var boxQuery = ""
    private var relay: LabRelay?
    /// Name lookups still being answered: a reply to a request the page has dropped would crash the app.
    private var liveTasks = Set<ObjectIdentifier>()
    private var keptAwake = false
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
        let asked = (try? String(contentsOf: request, encoding: .utf8)) ?? ""
        termOnly = asked.contains("term")
        boxOnly = termOnly || asked.contains("box")
        stage = termOnly ? Self.termStage : boxOnly ? Self.boxStage : 0
        let memory = asked.split(whereSeparator: { $0 == " " || $0 == "\n" }).first(where: { $0.hasPrefix("mem=") }).map { String($0) } ?? "mem=1280"
        // WHY kept awake: the box stage takes minutes (it downloads Claude Code), and a phone that locks itself
        // pauses the page. Put back when the run ends.
        keptAwake = UIApplication.shared.isIdleTimerDisabled
        UIApplication.shared.isIdleTimerDisabled = true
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
        if termOnly {
            // The one stage a person looks at: over the whole app, taking touches and the keyboard.
            view.frame = host.bounds
            view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            view.alpha = 1
            view.isOpaque = true
            view.backgroundColor = .black
            view.scrollView.isScrollEnabled = false
            view.scrollView.contentInsetAdjustmentBehavior = .never
            view.isUserInteractionEnabled = true
            host.addSubview(view)
        } else {
            host.insertSubview(view, at: 0)
        }
        webView = view
        guard boxOnly else { load(); return }
        let relay = LabRelay()
        self.relay = relay
        relay.start { [weak self] port in
            DispatchQueue.main.async {
                guard let self else { return }
                guard let port else { self.write(["stage": self.stage, "relayFailedToStart": true]); self.finish(); return }
                self.boxQuery = "relay=\(port)&token=\(relay.token)&\(memory)"
                self.load()
            }
        }
    }

    private func load() {
        let page = stage == Self.termStage ? "box-term.html?\(boxQuery)" : stage == Self.boxStage ? "box.html?\(boxQuery)" : "probe.html?stage=\(stage)"
        guard let webView, let url = URL(string: "\(Self.scheme)://lab/\(page)") else { return }
        write(["stage": stage, "loading": true])
        webView.load(URLRequest(url: url))
        // A stage that neither finishes nor is ended by iOS must not hold up the ones after it.
        watchdog?.invalidate()
        // The terminal ends when its Close button is pressed, however long that takes.
        guard !termOnly else { return }
        watchdog = Timer.scheduledTimer(withTimeInterval: stage == Self.boxStage ? 1500 : 300, repeats: false) { [weak self] _ in
            guard let self else { return }
            self.write(["stage": self.stage, "timedOut": true])
            self.next()
        }
    }

    private func next() {
        watchdog?.invalidate()
        guard !boxOnly, stage < Self.lastStage else { finish(); return }
        stage += 1
        // A moment for iOS to take back the memory the stage before used.
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { self.load() }
    }

    private func finish() {
        guard let relay else { end(); return }
        self.relay = nil
        relay.stats { [weak self] numbers in
            DispatchQueue.main.async { self?.write(numbers); relay.stop(); self?.end() }
        }
    }

    private func end() {
        write(["labFinished": ISO8601DateFormatter().string(from: Date())])
        if !termOnly { try? FileManager.default.removeItem(at: request) }
        webView?.removeFromSuperview()
        webView = nil
        liveTasks.removeAll()
        UIApplication.shared.isIdleTimerDisabled = keptAwake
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
        // The terminal's two requests of the phone. Neither is written to the log: the address is a one-time sign-in
        // link and the clipboard is the person's own.
        if line.contains("\"host\":"), let object = (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any],
           let ask = object["host"] as? String {
            if ask == "open", let text = object["url"] as? String, let url = URL(string: text), url.scheme == "https" {
                UIApplication.shared.open(url)
            } else if ask == "paste", let text = UIPasteboard.general.string,
                      let json = try? JSONSerialization.data(withJSONObject: [text]), let list = String(data: json, encoding: .utf8) {
                // Handed over as a JSON list so that no character of the text can be read as code.
                webView?.evaluateJavaScript("window.labPaste((\(list))[0])", completionHandler: nil)
            }
            return
        }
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

    // MARK: Serving the lab's files

    private static let types = ["html": "text/html; charset=utf-8", "js": "text/javascript; charset=utf-8",
                                "mjs": "text/javascript; charset=utf-8", "css": "text/css; charset=utf-8", "wasm": "application/wasm", "json": "application/json"]
    private static let isolation = [
        "Cache-Control": "no-store",
        "Cross-Origin-Opener-Policy": "same-origin",
        "Cross-Origin-Embedder-Policy": "require-corp",
        "Cross-Origin-Resource-Policy": "same-origin",
    ]

    /// WHY its own address and these headers: memory shared between threads (which a fast emulated computer
    /// needs) is only given to a page that is "cross-origin isolated", and whether iOS grants that to a page an app
    /// serves itself is one of the things being measured.
    /// Serves any file under the bundle's `web/lab` folder, whole or as a byte range (the box reads its Linux image
    /// in pieces and refuses a server that cannot do that), and answers `lookup?name=` with the name's addresses.
    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url else { return }
        let parts = url.path.split(separator: "/").map(String.init)
        if parts == ["lookup"] { lookup(url, task); return }
        let root = AppPaths.webDir.appendingPathComponent("lab", isDirectory: true)
        guard !parts.isEmpty, !parts.contains(".."), !parts.contains("."),
              let data = try? Data(contentsOf: parts.reduce(root) { $0.appendingPathComponent($1) }, options: .mappedIfSafe) else {
            task.didFailWithError(URLError(.fileDoesNotExist)); return
        }
        var headers = Self.isolation
        headers["Content-Type"] = Self.types[url.pathExtension] ?? "application/octet-stream"
        headers["Accept-Ranges"] = "bytes"
        var status = 200
        var body = data
        if let range = task.request.value(forHTTPHeaderField: "Range"), range.hasPrefix("bytes="), !data.isEmpty {
            let ends = range.dropFirst(6).split(separator: "-", omittingEmptySubsequences: false)
            if let first = ends.first, let from = Int(first), from < data.count {
                let to = min(ends.count > 1 ? (Int(ends[1]) ?? data.count - 1) : data.count - 1, data.count - 1)
                if to >= from {
                    status = 206
                    body = data.subdata(in: from..<(to + 1))
                    headers["Content-Range"] = "bytes \(from)-\(to)/\(data.count)"
                }
            }
        }
        headers["Content-Length"] = String(body.count)
        guard let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers) else {
            task.didFailWithError(URLError(.badServerResponse)); return
        }
        task.didReceive(response)
        task.didReceive(body)
        task.didFinish()
    }

    private func lookup(_ url: URL, _ task: WKURLSchemeTask) {
        let name = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "name" }?.value ?? ""
        let id = ObjectIdentifier(task)
        liveTasks.insert(id)
        DispatchQueue.global(qos: .userInitiated).async {
            let found = name.isEmpty ? [] : LabRelay.lookup(name)
            let body = (try? JSONSerialization.data(withJSONObject: found)) ?? Data("[]".utf8)
            DispatchQueue.main.async {
                // The page may have dropped the request meanwhile (webView(_:stop:)); answering then is a crash.
                guard self.liveTasks.remove(id) != nil else { return }
                var headers = Self.isolation
                headers["Content-Type"] = "application/json"
                headers["Content-Length"] = String(body.count)
                guard let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: headers) else {
                    task.didFailWithError(URLError(.badServerResponse)); return
                }
                task.didReceive(response)
                task.didReceive(body)
                task.didFinish()
            }
        }
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {
        liveTasks.remove(ObjectIdentifier(task))
    }
}
