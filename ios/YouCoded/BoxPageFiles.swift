import UIKit
import WebKit

/// Serves the files of "the box" (ios/runtime/box/page: the hidden page Claude Code runs in, see BoxHost.swift) to its
/// own web view, and answers the page's name lookups.
final class BoxPageFiles: NSObject, WKURLSchemeHandler {
    static let shared = BoxPageFiles()
    /// The page's address. NEVER change either word: the phone keeps the box's lasting disk (the installed Claude Code and
    /// its tools) under this address, so a new one would make every person download it all again. They are called
    /// "lab" because the box began as an experiment of that name (card #89).
    static let scheme = "youcoded-lab"
    static let host = "lab"
    /// Name lookups still being answered: a reply to a request the page has dropped would crash the app.
    private var liveTasks = Set<ObjectIdentifier>()

    private static let types = ["html": "text/html; charset=utf-8", "js": "text/javascript; charset=utf-8",
                                "mjs": "text/javascript; charset=utf-8", "css": "text/css; charset=utf-8", "wasm": "application/wasm", "json": "application/json"]
    private static let isolation = [
        "Cache-Control": "no-store",
        "Cross-Origin-Opener-Policy": "same-origin",
        "Cross-Origin-Embedder-Policy": "require-corp",
        "Cross-Origin-Resource-Policy": "same-origin",
    ]

    /// WHY its own address and the `isolation` headers: memory shared between threads (which a fast emulated computer
    /// needs) is only given to a page that is "cross-origin isolated".
    /// Serves any file under the bundle's `web/box` folder, whole or as a byte range (the box reads its Linux image
    /// in pieces and refuses a server that cannot do that), and answers `lookup?name=` with the name's addresses.
    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url else { return }
        let parts = url.path.split(separator: "/").map(String.init)
        if parts == ["lookup"] { lookup(url, task); return }
        let root = AppPaths.webDir.appendingPathComponent("box", isDirectory: true)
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
            let found = name.isEmpty ? [] : BoxRelay.lookup(name)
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
