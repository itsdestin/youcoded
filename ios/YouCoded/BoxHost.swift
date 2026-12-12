import UIKit
import WebKit

/// Holds "the box": the hidden page in which a small Linux computer runs the real Claude Code (card #89; the design
/// is in runtime/box/bridge.ts). An iPhone app may not start programs, but the phone's own web engine may run one,
/// so the backend asks for this page ("boxStart") the first time something needs Claude Code.
///
/// Swift's whole part: open the page, carry the box's internet (LabRelay), and note in a log when the page reports
/// or when iOS ends it. Everything else happens between the page and the backend, over the backend's own door.
final class BoxHost: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
    /// "1", or the number 2 to 8 written in Documents/Logs/box-cpus.txt (test tooling, see `open`).
    static func askedProcessors() -> String {
        // Our copy only (see DevCable.swift): the public copy always uses one processor.
        #if !DEV_TOOLS
        return "1"
        #else
        let file = AppPaths.home.appendingPathComponent("Logs/box-cpus.txt")
        guard let text = try? String(contentsOf: file, encoding: .utf8),
              let n = Int(text.trimmingCharacters(in: .whitespacesAndNewlines)), (2...8).contains(n) else { return "1" }
        return String(n)
        #endif
    }

    static let shared = BoxHost()
    /// The box needs a web engine feature that arrived with iOS 27. The backend is told at start-up
    /// (BackendRunner: YOUCODED_BOX), so on older iPhones Claude Code stays "Needs a computer".
    static var supported: Bool { ProcessInfo.processInfo.operatingSystemVersion.majorVersion >= 27 }

    private var webView: WKWebView?
    private var relay: LabRelay?
    private let log = AppPaths.home.appendingPathComponent("Logs", isDirectory: true).appendingPathComponent("box.log")

    /// Opens the page (again, if one is open: the backend only asks when it has no box). `host` is any view on
    /// screen: a web view in no window is slowed down by iOS, so the hidden one is attached, one point in size.
    func start(in host: UIView, bridgePort: Int, bridgeToken: String, home: String, done: @escaping (String?) -> Void) {
        guard Self.supported else { done("This iPhone's iOS cannot run Claude Code."); return }
        stop()
        try? FileManager.default.removeItem(at: log)
        let configuration = WKWebViewConfiguration()
        // The page's files are served by the same handler as the lab's (LabRunner): same folder, same headers.
        configuration.setURLSchemeHandler(LabRunner.shared, forURLScheme: "youcoded-lab")
        configuration.userContentController.add(self, name: "box")
        let view = WKWebView(frame: CGRect(x: 0, y: 0, width: 1, height: 1), configuration: configuration)
        view.alpha = 0.01
        view.isUserInteractionEnabled = false
        view.navigationDelegate = self
        host.insertSubview(view, at: 0)
        webView = view
        let relay = LabRelay()
        self.relay = relay
        relay.start { [weak self] port in
            DispatchQueue.main.async {
                guard let self, self.relay === relay else { return }
                guard let port else { self.stop(); done("The app could not open a local connection for Claude Code."); return }
                var parts = URLComponents()
                parts.scheme = "youcoded-lab"
                parts.host = "lab"
                parts.path = "/host.html"
                parts.queryItems = [
                    URLQueryItem(name: "relay", value: String(port)), URLQueryItem(name: "token", value: relay.token),
                    URLQueryItem(name: "bridge", value: String(bridgePort)), URLQueryItem(name: "btoken", value: bridgeToken),
                    URLQueryItem(name: "home", value: home), URLQueryItem(name: "mem", value: "1280"),
                    // One processor. WHY not four (build 44 on Destin's iPhone, 2026-12-11): the box got its four, then
                    // its kernel exited while sharing the home folder, so Claude Code did not start until the app was
                    // reopened. TEST TOOLING: a number in Documents/Logs/box-cpus.txt asks for more, to keep trying
                    // over the cable without a build each time (host-worker.mjs falls back to one by itself).
                    URLQueryItem(name: "cpus", value: BoxHost.askedProcessors()),
                    URLQueryItem(name: "build", value: Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "0"),
                ]
                guard let url = parts.url else { self.stop(); done("The app could not open Claude Code's page."); return }
                self.note("opening the box")
                view.load(URLRequest(url: url))
                done(nil)
            }
        }
    }

    func stop() {
        webView?.configuration.userContentController.removeScriptMessageHandler(forName: "box")
        webView?.removeFromSuperview()
        webView = nil
        relay?.stop()
        relay = nil
    }

    private func note(_ line: String) {
        let text = "\(ISO8601DateFormatter().string(from: Date())) \(line)\n"
        try? FileManager.default.createDirectory(at: log.deletingLastPathComponent(), withIntermediateDirectories: true)
        if let handle = try? FileHandle(forWritingTo: log) {
            defer { try? handle.close() }
            _ = try? handle.seekToEnd()
            try? handle.write(contentsOf: Data(text.utf8))
        } else {
            try? Data(text.utf8).write(to: log)
        }
    }

    // MARK: What the page reports (a few lines per start)

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let line = message.body as? String else { return }
        note(String(line.prefix(600)))
        // The page came back from a pause and found the internet relay's port unanswered (host-worker.mjs,
        // `checkRelay`): listen on it again, so the box that survived the pause has its internet back.
        if line.contains("\"relayDead\":true") {
            relay?.reopen { [weak self] ok in
                DispatchQueue.main.async { self?.note(ok ? "the relay's port was opened again" : "the relay's port could not be opened again") }
            }
        }
    }

    /// iOS ended the page's process (memory, usually). The backend sees its connections to the box close and
    /// reports each session as ended; the page is taken away so the next request starts a fresh box.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        note("the box's page was ended by iOS")
        stop()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        note("the box's page did not load: \(error.localizedDescription)")
        stop()
    }
}
