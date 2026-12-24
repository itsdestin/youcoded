import UIKit
import WebKit

/// The page under the real app's address, so it behaves as the iPhone app; its files come from the bench's server.
final class Proxy: NSObject, WKURLSchemeHandler {
    private var live = Set<ObjectIdentifier>()
    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        live.insert(ObjectIdentifier(task))
        var parts = URLComponents(url: task.request.url!, resolvingAgainstBaseURL: false)!
        parts.scheme = "http"; parts.host = "127.0.0.1"; parts.port = Int(ProcessInfo.processInfo.environment["PORT"] ?? "") ?? 5400
        var request = URLRequest(url: parts.url!)
        request.setValue(task.request.value(forHTTPHeaderField: "Accept"), forHTTPHeaderField: "Accept")
        URLSession.shared.dataTask(with: request) { data, response, error in
            DispatchQueue.main.async {
                guard self.live.remove(ObjectIdentifier(task)) != nil else { return }
                guard let data, let http = response as? HTTPURLResponse else { task.didFailWithError(error ?? URLError(.unknown)); return }
                let headers = ["Content-Type": http.value(forHTTPHeaderField: "Content-Type") ?? "application/octet-stream", "Access-Control-Allow-Origin": "*"]
                task.didReceive(HTTPURLResponse(url: task.request.url!, statusCode: http.statusCode, httpVersion: "HTTP/1.1", headerFields: headers)!)
                task.didReceive(data)
                task.didFinish()
            }
        }.resume()
    }
    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) { live.remove(ObjectIdentifier(task)) }
}

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    var window: UIWindow?
    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        let configuration = WKWebViewConfiguration()
        configuration.setURLSchemeHandler(Proxy(), forURLScheme: "youcoded-app")
        let web = WKWebView(frame: .zero, configuration: configuration)
        // As ios/YouCoded/AppWebView.swift.
        web.allowsLinkPreview = false
        web.scrollView.isScrollEnabled = false
        web.scrollView.bounces = false
        web.scrollView.contentInsetAdjustmentBehavior = .never
        web.scrollView.pinchGestureRecognizer?.isEnabled = false
        let root = UIViewController()
        root.view = web
        window = UIWindow(frame: UIScreen.main.bounds)
        window?.rootViewController = root
        window?.makeKeyAndVisible()
        web.load(URLRequest(url: URL(string: "youcoded-app://app/?mode=workbench&child=1&scenario=default&who=app\(ProcessInfo.processInfo.environment["MORE"] ?? "")")!))
        return true
    }
}
