import AuthenticationServices
import Network
import PhotosUI
import QuickLook
import UIKit
import UniformTypeIdentifiers
import WebKit

/// The app's one screen: "starting…", then the shared page; or a plain message when the backend cannot run.
/// (Android: MainActivity.kt.) Also the place every phone-only thing the page or the backend asks for is shown:
/// the QR scanner, the attach menu, sign-in pages, downloads.
final class RootViewController: UIViewController {
    private let bridge = HostJsBridge()
    private let hostToken = SecretKeyStore.randomTokenHex()
    private lazy var hostSocket = HostSocketServer(token: hostToken)
    private var webView: WKWebView!
    private let loadingView = BrandLoadingView()
    private var failedView: FailedView?
    private var pageReadyTimer: Timer?
    private var pageShown = false
    private var reloadTimes: [Date] = []
    private var loadedToken: String?
    private var backStackEmpty = true
    private var signInSession: ASWebAuthenticationSession?
    private var keepAwake = false
    private var backgroundTask: UIBackgroundTaskIdentifier = .invalid
    private var pickCompletion: (([URL]) -> Void)?
    private var downloads: [ObjectIdentifier: URL] = [:]
    private var previewItem: URL?
    private var lastImeOffset: CGFloat = -1
    private var barStyle: UIStatusBarStyle = .default

    override var preferredStatusBarStyle: UIStatusBarStyle { barStyle }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground

        bridge.ui = self
        webView = AppWebView.make(bridge: bridge)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.scrollView.delegate = self
        webView.configuration.userContentController.add(ChromeColorReceiver { [weak self] color in self?.applyChromeColor(color) }, name: "youcodedChrome")
        webView.configuration.userContentController.addUserScript(
            WKUserScript(source: Self.chromeColorScript, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        webView.alpha = 0
        webView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(webView)

        loadingView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(loadingView)

        // The page keeps clear of the notch and the home bar: it is laid out inside the safe area, and the strips
        // outside it take the page's own background colour (applyChromeColor), so the app reads as one surface.
        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            webView.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor),
            webView.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor),
            loadingView.topAnchor.constraint(equalTo: view.topAnchor),
            loadingView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            loadingView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            loadingView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
        ])

        // The iPhone's "back": a swipe in from the left edge closes the page's topmost popup or drawer.
        let back = UIScreenEdgePanGestureRecognizer(target: self, action: #selector(edgeSwipe(_:)))
        back.edges = .left
        back.delegate = self
        view.addGestureRecognizer(back)

        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(keyboardWillChange(_:)), name: UIResponder.keyboardWillChangeFrameNotification, object: nil)
        center.addObserver(self, selector: #selector(keyboardDidChange(_:)), name: UIResponder.keyboardDidChangeFrameNotification, object: nil)
        center.addObserver(self, selector: #selector(keyboardWillHide(_:)), name: UIResponder.keyboardWillHideNotification, object: nil)
        center.addObserver(self, selector: #selector(didBecomeActive), name: UIApplication.didBecomeActiveNotification, object: nil)
        center.addObserver(self, selector: #selector(willResignActive), name: UIApplication.willResignActiveNotification, object: nil)
        center.addObserver(self, selector: #selector(didEnterBackground), name: UIApplication.didEnterBackgroundNotification, object: nil)

        Notifier.shared.onOpenSession = { [weak self] sessionId in self?.bridge.openSession(sessionId) }
        Notifier.shared.onOpenLink = { [weak self] url in self?.openLink(url) }

        startBackend()
    }

    // MARK: - Backend

    private func startBackend() {
        hostSocket.handler = { [weak self] method, params, reply in
            guard let self else { reply(.failure(HostSocketServer.HostError(message: "The app is closing."))); return }
            self.handleHostCall(method, params, reply)
        }
        // The backend may connect (or reconnect, after iOS suspended the app) at any time: tell it where things stand.
        hostSocket.onBackendConnected = { [weak self] in self?.tellForeground() }
        guard let hostPort = hostSocket.start() else {
            show(failure: "The app could not open a local connection for the assistant.")
            return
        }
        let runner = BackendRunner.shared
        runner.onState = { [weak self] state in self?.apply(state) }
        runner.start(hostPort: hostPort, hostToken: hostToken)
        apply(runner.state)
    }

    private func apply(_ state: BackendRunner.State) {
        switch state {
        case .starting:
            break
        case .ready(let port, let token):
            guard loadedToken != token else { return }
            loadedToken = token
            bridge.expectedToken = token
            webView.load(URLRequest(url: AppWebView.pageURL(port: port, token: token)))
            waitForPage()
            tellForeground()
        case .failed(let message):
            show(failure: message)
        }
    }

    /// The page says when it is ready (`window.__ycBootReady`, set by App.tsx / remote-gate.tsx); until then the
    /// loading screen stays up. Twenty seconds at most, so a page that never says so is never hidden for good.
    private func waitForPage() {
        let started = Date()
        pageReadyTimer?.invalidate()
        pageReadyTimer = Timer.scheduledTimer(withTimeInterval: 0.15, repeats: true) { [weak self] timer in
            guard let self else { timer.invalidate(); return }
            if Date().timeIntervalSince(started) > 20 { timer.invalidate(); self.revealPage(); return }
            self.webView.evaluateJavaScript("!!window.__ycBootReady") { value, _ in
                if (value as? Bool) == true { timer.invalidate(); self.revealPage() }
            }
        }
    }

    private func revealPage() {
        guard !pageShown else { return }
        pageShown = true
        // Our copy only: see DevCable.swift. A few seconds later, so the test tools never compete with the app starting.
        #if DEV_TOOLS
        DispatchQueue.main.asyncAfter(deadline: .now() + 5) { [weak self] in
            guard let self else { return }
            DevCable.shared.start(webView: self.webView, in: self.view)
        }
        #endif
        UIView.animate(withDuration: 0.25, animations: {
            self.webView.alpha = 1
            self.loadingView.alpha = 0
        }, completion: { _ in
            self.loadingView.stop()
            self.loadingView.removeFromSuperview()
        })
    }

    /// Take the failure cover away again (only the "Try again" of a failure that can be retried does this).
    private func dismissFailure() {
        failedView?.removeFromSuperview()
        failedView = nil
        webView.alpha = 1
    }

    private func show(failure message: String, retry: (() -> Void)? = nil) {
        pageReadyTimer?.invalidate()
        guard failedView == nil else { return }
        let failed = FailedView(message: message, retry: retry, details: { BackendRunner.shared.logTail() })
        failed.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(failed)
        NSLayoutConstraint.activate([
            failed.topAnchor.constraint(equalTo: view.topAnchor),
            failed.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            failed.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            failed.trailingAnchor.constraint(equalTo: view.trailingAnchor),
        ])
        failedView = failed
        loadingView.stop()
        loadingView.removeFromSuperview()
        webView.alpha = 0
    }

    // MARK: - What the backend asks of the phone (headless/host-bridge.ts)

    private func handleHostCall(_ method: String, _ params: [String: Any], _ reply: @escaping HostSocketServer.Reply) {
        switch method {
        case "openExternal":
            let text = params["url"] as? String ?? ""
            guard let url = URL(string: text), let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else {
                reply(.failure(HostSocketServer.HostError(message: "Only web links can be opened.")))
                return
            }
            // iOS does not let an app that is off screen open anything; then the link waits in a notification.
            if UIApplication.shared.applicationState == .active { openLink(url) } else { Notifier.shared.showLink(title: "Open link", url: url) }
            reply(.success(nil))
        case "openPath":
            let path = params["path"] as? String ?? ""
            guard !path.isEmpty else { reply(.failure(HostSocketServer.HostError(message: "No file to open."))); return }
            openPath(URL(fileURLWithPath: path))
            reply(.success(nil))
        // The backend says a sign-in just finished: put YouCoded back in front of the sign-in page.
        case "bringToFront":
            signInSession?.cancel()
            signInSession = nil
            reply(.success(nil))
        // The backend needs Claude Code: open the hidden page that holds "the box" (BoxHost.swift).
        case "boxStart":
            guard let port = params["port"] as? Int, let token = params["token"] as? String, let home = params["home"] as? String else {
                reply(.failure(HostSocketServer.HostError(message: "The request to start Claude Code was incomplete.")))
                return
            }
            BoxHost.shared.start(in: view, bridgePort: port, bridgeToken: token, home: home) { problem in
                if let problem { reply(.failure(HostSocketServer.HostError(message: problem))) } else { reply(.success(nil)) }
            }
        case "keepAwake":
            setKeepAwake((params["on"] as? Bool) ?? false)
            reply(.success(nil))
        case "status":
            tellForeground()
            Notifier.shared.showStatus(params, appIsActive: UIApplication.shared.applicationState == .active)
            reply(.success(nil))
        case "notify":
            Notifier.shared.show(title: params["title"] as? String ?? "", body: params["body"] as? String ?? "")
            reply(.success(nil))
        // The assistant's network commands (ios/runtime/shell/net-commands.ts → NetworkTools.swift).
        case "netPing":
            NetworkTools.ping(address: params["address"] as? String ?? "", count: params["count"] as? Int ?? 4,
                              timeoutMs: params["timeoutMs"] as? Int ?? 1000) { result in reply(result.map { $0 as Any? }) }
        case "netSweep":
            NetworkTools.sweep(base: params["base"] as? String ?? "", timeoutMs: params["timeoutMs"] as? Int ?? 1500) { result in reply(result.map { $0 as Any? }) }
        case "netDiscover":
            NetworkTools.discover(types: params["types"] as? [String] ?? [], seconds: params["seconds"] as? Double ?? 4) { result in reply(result.map { $0 as Any? }) }
        // The assistant's `python` (ios/runtime/shell/python-command.ts): the program runs in a worker of the page,
        // the only part of the app with the engine Python needs (ios/runtime/python/python-worker.mjs).
        case "pyRun":
            guard pageShown, failedView == nil else { reply(.failure(HostSocketServer.HostError(message: "the page is not open"))); return }
            webView.callAsyncJavaScript(
                "if (!window.__ycPython) throw new Error('Python is not loaded in this page'); return await window.__ycPython(job);",
                arguments: ["job": params], in: nil, in: .page
            ) { result in
                switch result {
                case .success(let value): reply(.success(value))
                case .failure(let error): reply(.failure(HostSocketServer.HostError(message: error.localizedDescription)))
                }
            }
        case "pyStop":
            let id = params["id"] as? String ?? ""
            webView.callAsyncJavaScript("return window.__ycPythonStop ? window.__ycPythonStop(id) : false;", arguments: ["id": id], in: nil, in: .page) { _ in reply(.success(nil)) }
        default:
            reply(.failure(HostSocketServer.HostError(message: "The phone has no '\(method)'.")))
        }
    }

    private func openLink(_ url: URL) {
        // Sign-in pages open INSIDE the app, so the app is still in front (and its backend still running) when the
        // sign-in sends the browser back to the phone's own address, and so "bringToFront" can close the page.
        if SignInLinks.isSignInLink(url) {
            // WHY Apple's sign-in sheet (ASWebAuthenticationSession) and not a plain in-app browser page
            // (SFSafariViewController, used until 2026-12-03): the plain page starts with no logins at all, so
            // somebody already signed in to OpenRouter in Safari was treated as a stranger and sent to
            // OpenRouter's sign-UP page, where "Continue with Google" failed for the owner on a real iPhone while
            // the same sign-in worked in Safari. This sheet shares Safari's logins. iOS asks once per sign-in
            // whether the app may use that site to sign in; that question is Apple's and cannot be removed.
            // No callback scheme: these sign-ins come back to the phone's own loopback address, which loads
            // inside the sheet, and the backend then says "bringToFront", which closes it.
            signInSession?.cancel()
            let session = ASWebAuthenticationSession(url: url, callbackURLScheme: nil) { [weak self] _, _ in
                // Runs when the person taps Cancel or the sheet is closed by "bringToFront".
                DispatchQueue.main.async { self?.signInSession = nil }
            }
            session.presentationContextProvider = self
            session.prefersEphemeralWebBrowserSession = false
            signInSession = session
            if !session.start() {
                // The sheet could not open; the person's browser is better than nothing happening.
                signInSession = nil
                UIApplication.shared.open(url)
            }
        } else {
            UIApplication.shared.open(url)
        }
    }

    /// A file the backend wants shown: a preview of the file, or the Files app for a folder.
    private func openPath(_ url: URL) {
        var isDirectory: ObjCBool = false
        guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDirectory) else { return }
        if isDirectory.boolValue {
            // The Files app opens at a folder inside this app's own space through its "shareddocuments" address.
            var components = URLComponents()
            components.scheme = "shareddocuments"
            components.path = url.path
            if let files = components.url { UIApplication.shared.open(files) }
            return
        }
        preview(url)
    }

    private func preview(_ url: URL) {
        previewItem = url
        let controller = QLPreviewController()
        controller.dataSource = self
        topPresenter().present(controller, animated: true)
    }

    /// While the assistant is working, the screen does not dim and lock (a locked iPhone suspends the app within
    /// seconds, which would cut the reply off). If the person leaves the app anyway, iOS is asked for the short
    /// extra time it allows so the reply in progress can finish or pause cleanly.
    private func setKeepAwake(_ on: Bool) {
        keepAwake = on
        UIApplication.shared.isIdleTimerDisabled = on
        if !on { endBackgroundTask() }
    }

    private func endBackgroundTask() {
        guard backgroundTask != .invalid else { return }
        UIApplication.shared.endBackgroundTask(backgroundTask)
        backgroundTask = .invalid
    }

    /// `cannotReach`: this app knocked on the backend's door and nobody answered, so the backend should reopen it
    /// without checking for itself (remote-server.ts reviveLocalListener `force`).
    private func tellForeground(cannotReach: Bool = false) {
        hostSocket.emit(event: "foreground", params: ["on": UIApplication.shared.applicationState == .active, "cannotReach": cannotReach])
    }

    // MARK: - App on screen / off screen

    @objc private func didBecomeActive() {
        endBackgroundTask()
        Notifier.shared.cancelNeeds()
        // iOS may have closed the app's own listening sockets while it was suspended (see HostSocketServer and the
        // backend's reviveLocalListener): reopen this side, tell the backend the app is visible (which makes it check
        // its side), and a few seconds later make sure the page can actually reach it.
        // Each step below leaves a line in the log (2026-12-04: the first "paused for too long" screen on a real
        // iPhone came with a log that said nothing about this moment, so its cause could not be told).
        BackendRunner.shared.note("app back on screen")
        hostSocket.reopenIfNeeded { BackendRunner.shared.note("the app's own door: \($0)") }
        tellForeground()
        checkBackendAnswers(attemptsLeft: 5)
        // A page whose connection iOS cut while the app slept reconnects itself; this only nudges it to look now.
        webView?.evaluateJavaScript("window.dispatchEvent(new Event('online'));document.dispatchEvent(new Event('visibilitychange'))", completionHandler: nil)
    }

    /// Knock on the backend's door. If nobody answers after it has had time to reopen it, say so plainly rather
    /// than leave a page that looks alive and can do nothing.
    private func checkBackendAnswers(attemptsLeft: Int) {
        guard case .ready(let port, _) = BackendRunner.shared.state, pageShown, failedView == nil else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in
            guard let self, UIApplication.shared.applicationState == .active else { return }
            LoopbackProbe.canConnect(port: port) { answered in
                DispatchQueue.main.async {
                    BackendRunner.shared.note("knocked on the backend's door: \(answered ? "answered" : "no answer") (\(attemptsLeft) tries left)")
                    if answered {
                        // The page reconnects by itself; this only makes it look right away.
                        self.webView?.evaluateJavaScript("window.dispatchEvent(new Event('online'))", completionHandler: nil)
                    } else if attemptsLeft > 1 {
                        // The backend also notices the pause by itself and reopens its door (pause-watch.ts); this
                        // is the second way in, for when its own check found nothing wrong.
                        self.hostSocket.reopenIfNeeded { BackendRunner.shared.note("the app's own door: \($0)") }
                        self.tellForeground(cannotReach: true)
                        self.checkBackendAnswers(attemptsLeft: attemptsLeft - 1)
                    } else {
                        // WHY Try again here (iPhone lifecycle fix): the assistant may well be back a moment later, and the page now keeps
                        // reconnecting by itself; this lifts the cover and looks again (and shows the cover again if there is still no answer).
                        self.show(failure: "iOS paused YouCoded for too long and its assistant could not carry on. Try again, or close YouCoded and open it again; your conversations are saved.", retry: { [weak self] in
                            guard let self else { return }
                            self.dismissFailure()
                            self.hostSocket.reopenIfNeeded { BackendRunner.shared.note("the app's own door: \($0)") }
                            self.tellForeground()
                            self.webView?.evaluateJavaScript("window.dispatchEvent(new Event('online'))", completionHandler: nil)
                            self.checkBackendAnswers(attemptsLeft: 5)
                        })
                    }
                }
            }
        }
    }

    @objc private func willResignActive() {
        hostSocket.emit(event: "foreground", params: ["on": false])
    }

    @objc private func didEnterBackground() {
        guard keepAwake, backgroundTask == .invalid else { return }
        backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "assistant-reply") { [weak self] in
            self?.endBackgroundTask()
        }
    }

    // MARK: - Keyboard

    // The page does not resize for the keyboard; it is told the keyboard's height and lifts its message box itself
    // (desktop/src/renderer/hooks/useVisualViewport.ts, the same path as Android's MainActivity): the FINAL height
    // once as the keyboard starts to slide, and the resting height when the slide ends.
    @objc private func keyboardWillChange(_ note: Notification) { sendIme(note, rest: false) }
    @objc private func keyboardDidChange(_ note: Notification) { sendIme(note, rest: true) }
    @objc private func keyboardWillHide(_ note: Notification) { sendImeOffset(0, rest: false) }

    private func sendIme(_ note: Notification, rest: Bool) {
        guard let frame = (note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue)?.cgRectValue, let window = view.window else { return }
        let keyboardTop = window.convert(frame, from: nil).minY
        let pageBottom = webView.convert(webView.bounds, to: window).maxY
        // Measured from the page's own bottom edge (which already sits above the home bar), like Android's gapPx.
        sendImeOffset(max(0, pageBottom - keyboardTop), rest: rest)
    }

    // WHY (Destin, 2026-12-11: "the overall scaling on iphone is also just a smidge small ... scale it a bit better
    // for various devices so buttons are more tappable and text more legible"): the page was drawn one page-unit to
    // one screen point, so its desktop-sized text and buttons came out smaller than iPhone apps'. The whole page is
    // now drawn 10% larger, but never so large that the page is left narrower than 360 units (the width of a
    // common Android phone, which the phone layout is built for): a small iPhone gets a little less than 10%.
    // iPads keep 100%: they have the room and use the wide layout.
    // The first try with the page's width alone (build 36) left the page not fitting the screen. What works, measured and pictured on Destin's iPhone over the
    // cable on 2026-12-11: the page's width AND its scale set together (applyPageZoom).
    private static let phoneZoom: CGFloat = 1.10
    private static let narrowestPage: CGFloat = 360
    private var pageZoom: CGFloat = 1

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        applyPageZoom()
    }

    // WHY the page's own width and scale, not WKWebView.pageZoom: this is how the phone scales any web page, and it
    // is the way that was seen working on a real phone, glass included. (pageZoom shipped once, in build 34; the
    // see-through drawer blamed on it then was a different fault, so whether pageZoom harms glass is NOT known.)
    // Called again after every page load: a reloaded page starts at 100%.
    private func applyPageZoom() {
        guard traitCollection.userInterfaceIdiom == .phone, let webView, webView.bounds.width > 0 else { return }
        let width = webView.bounds.width
        pageZoom = max(1, min(Self.phoneZoom, width / Self.narrowestPage))
        let units = Int((width / pageZoom).rounded())
        guard pageZoom > 1 else { return }
        let scale = String(format: "%.4f", Double(width) / Double(units))
        let js = "(function(){var m=document.querySelector('meta[name=viewport]');var c='width=\(units), initial-scale=\(scale), minimum-scale=\(scale), maximum-scale=\(scale), user-scalable=no, interactive-widget=resizes-visual';if(m&&m.getAttribute('content')!==c)m.setAttribute('content',c)})()"
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    private func sendImeOffset(_ offset: CGFloat, rest: Bool) {
        // The page counts in its own units, which are `pageZoom` screen points each.
        let rounded = (offset / pageZoom).rounded()
        if !rest && rounded == lastImeOffset { return }
        lastImeOffset = rounded
        webView.evaluateJavaScript("window.__ycImeOffset&&window.__ycImeOffset(\(Int(rounded))\(rest ? ",true" : ""))", completionHandler: nil)
    }

    @objc private func edgeSwipe(_ gesture: UIScreenEdgePanGestureRecognizer) {
        guard gesture.state == .ended, !backStackEmpty, gesture.translation(in: view).x > 60 else { return }
        bridge.pressBack()
    }

    // MARK: - The strips outside the page

    private static let chromeColorScript = """
    (function () {
      var last = '';
      var probe = document.createElement('div');
      probe.style.cssText = 'position:fixed;width:0;height:0;visibility:hidden;pointer-events:none;background:var(--canvas)';
      function send() {
        try {
          if (!probe.isConnected && document.body) document.body.appendChild(probe);
          var c = getComputedStyle(probe).backgroundColor;
          if (c && c !== last) { last = c; window.webkit.messageHandlers.youcodedChrome.postMessage(c); }
        } catch (e) {}
      }
      new MutationObserver(send).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'style', 'class'] });
      window.addEventListener('load', send);
      send();
    })();
    """

    private func applyChromeColor(_ css: String) {
        guard let color = UIColor(cssRGB: css) else { return }
        view.backgroundColor = color
        var white: CGFloat = 0
        color.getWhite(&white, alpha: nil)
        let style: UIStatusBarStyle = white < 0.5 ? .lightContent : .darkContent
        if style != barStyle {
            barStyle = style
            setNeedsStatusBarAppearanceUpdate()
        }
    }

    private func topPresenter() -> UIViewController {
        var top: UIViewController = self
        while let next = top.presentedViewController, !next.isBeingDismissed { top = next }
        return top
    }
}

// MARK: - HostJsBridge.UI

extension RootViewController: HostJsBridge.UI {
    func evaluate(_ js: String) {
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    func scanQr(_ done: @escaping (String?) -> Void) {
        topPresenter().present(QrScannerViewController(done: done), animated: true)
    }

    func setBackStackEmpty(_ empty: Bool) {
        backStackEmpty = empty
    }

    func showToast(_ text: String) {
        let alert = UIAlertController(title: nil, message: text, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default))
        topPresenter().present(alert, animated: true)
    }

    /// The paperclip: photos live in the Photos app and everything else in Files, and iOS has a separate picker
    /// for each, so the person chooses which first.
    func pickFiles(_ done: @escaping ([URL]) -> Void) {
        pickCompletion?([])
        pickCompletion = done
        let sheet = UIAlertController(title: nil, message: nil, preferredStyle: .actionSheet)
        sheet.addAction(UIAlertAction(title: "Photo Library", style: .default) { [weak self] _ in
            var configuration = PHPickerConfiguration()
            configuration.selectionLimit = 0
            let picker = PHPickerViewController(configuration: configuration)
            picker.delegate = self
            self?.topPresenter().present(picker, animated: true)
        })
        sheet.addAction(UIAlertAction(title: "Choose Files", style: .default) { [weak self] _ in
            let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.item], asCopy: true)
            picker.allowsMultipleSelection = true
            picker.delegate = self
            self?.topPresenter().present(picker, animated: true)
        })
        sheet.addAction(UIAlertAction(title: "Cancel", style: .cancel) { [weak self] _ in self?.finishPick([]) })
        // An action sheet on an iPad needs something to point at.
        sheet.popoverPresentationController?.sourceView = view
        sheet.popoverPresentationController?.sourceRect = CGRect(x: view.bounds.midX, y: view.bounds.maxY - 80, width: 1, height: 1)
        topPresenter().present(sheet, animated: true)
    }

    private func finishPick(_ urls: [URL]) {
        let completion = pickCompletion
        pickCompletion = nil
        completion?(urls)
    }
}

extension RootViewController: UIDocumentPickerDelegate, PHPickerViewControllerDelegate {
    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        finishPick(urls)
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        finishPick([])
    }

    func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
        picker.dismiss(animated: true)
        guard !results.isEmpty else { finishPick([]); return }
        // Each photo or video is handed over as a temporary file that disappears when its callback returns, so it
        // is copied aside first; AttachmentStore then makes the lasting copy.
        let staging = AppPaths.tmp.appendingPathComponent("photo-picks/\(UUID().uuidString)", isDirectory: true)
        try? FileManager.default.createDirectory(at: staging, withIntermediateDirectories: true)
        let group = DispatchGroup()
        let lock = NSLock()
        var picked: [(Int, URL)] = []
        for (index, result) in results.enumerated() {
            let provider = result.itemProvider
            // WHY JPEG for a HEIC photo: asking for plain "image" hands over the original, which on an iPhone is usually
            // HEIC, and the assistant cannot read HEIC. iOS converts on request when JPEG is asked for by name. Videos,
            // PNGs, GIFs and every other image stay exactly as they are.
            let isHeic = provider.registeredTypeIdentifiers.contains { $0 == "public.heic" || $0 == "public.heif" }
            let type = provider.hasItemConformingToTypeIdentifier(UTType.movie.identifier) ? UTType.movie.identifier
                : (isHeic ? UTType.jpeg.identifier : UTType.image.identifier)
            group.enter()
            provider.loadFileRepresentation(forTypeIdentifier: type) { url, _ in
                defer { group.leave() }
                guard let url else { return }
                let name = provider.suggestedName.map { "\($0).\(url.pathExtension)" } ?? url.lastPathComponent
                let folder = staging.appendingPathComponent("\(index)", isDirectory: true)
                try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
                let copy = folder.appendingPathComponent(name)
                if (try? FileManager.default.copyItem(at: url, to: copy)) != nil {
                    lock.lock(); picked.append((index, copy)); lock.unlock()
                }
            }
        }
        group.notify(queue: .main) { [weak self] in
            self?.finishPick(picked.sorted { $0.0 < $1.0 }.map(\.1))
            // The lasting copies are made on the bridge's queue right after this; the staging copies go a little later.
            DispatchQueue.global().asyncAfter(deadline: .now() + 120) { try? FileManager.default.removeItem(at: staging) }
        }
    }
}

// MARK: - Links, downloads, permission prompts

extension RootViewController: WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate, UIScrollViewDelegate, QLPreviewControllerDataSource {
    private func isPaired(_ host: String, _ port: Int) -> Bool {
        PairedDevices.matches(devicesJSON: SecretKeyStore.pairedDevicesJSON(), host: host, port: port)
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        let text = url.absoluteString
        let mainFrame = action.targetFrame?.isMainFrame ?? true

        // Content the page itself made (an export, a saved picture): handed to the share sheet as a file.
        if action.shouldPerformDownload, url.scheme == "blob" || url.scheme == "data" {
            decisionHandler(.download)
            return
        }
        // Inner frames (an HTML preview, a Page) load their own content; they can never replace the app's page.
        // Plain http inside them still obeys the Tailscale-only rule.
        if !mainFrame {
            let scheme = url.scheme?.lowercased()
            if scheme == "about" || scheme == "blob" || scheme == "data" || text.hasPrefix(AppWebView.pageOrigin + "/") {
                decisionHandler(.allow)
            } else if scheme == "https" || (scheme == "http" && CleartextPolicy.isAllowedHost(url.host)) {
                decisionHandler(.allow)
            } else {
                decisionHandler(.cancel)
            }
            return
        }

        switch WebViewUrlPolicy.decide(text, isPairedHost: isPaired) {
        case .load:
            decisionHandler(.allow)
        case .download:
            decisionHandler(.cancel)
            saveMintedDownload(url)
        case .openExternally:
            decisionHandler(.cancel)
            // Only a link somebody tapped leaves the app; a page (or an inner frame) cannot send the person to
            // another app on its own.
            if action.navigationType == .linkActivated || action.targetFrame == nil { UIApplication.shared.open(url) }
        case .block:
            decisionHandler(.cancel)
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { applyPageZoom() }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        // window.open / target=_blank: there are no other windows; a tapped web link opens in the browser.
        if let url = action.request.url, action.navigationType == .linkActivated,
           WebViewUrlPolicy.decide(url.absoluteString, isPairedHost: isPaired) == .openExternally {
            UIApplication.shared.open(url)
        }
        return nil
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let folder = AppPaths.tmp.appendingPathComponent("downloads/\(UUID().uuidString)", isDirectory: true)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let destination = folder.appendingPathComponent(WebViewUrlPolicy.cleanFileName(suggestedFilename))
        downloads[ObjectIdentifier(download)] = destination
        completionHandler(destination)
    }

    func downloadDidFinish(_ download: WKDownload) {
        if let file = downloads.removeValue(forKey: ObjectIdentifier(download)) { share(file) }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        downloads.removeValue(forKey: ObjectIdentifier(download))
        showToast("Couldn’t save the file.")
    }

    /// A file from a paired computer (its Download button): fetched, then offered through the share sheet, where
    /// "Save to Files" is the iPhone's Downloads folder.
    private func saveMintedDownload(_ url: URL) {
        let name = WebViewUrlPolicy.downloadFileName(url.absoluteString)
        let task = URLSession.shared.downloadTask(with: url) { [weak self] temporary, response, _ in
            let ok = (response as? HTTPURLResponse).map { (200..<300).contains($0.statusCode) } ?? false
            guard ok, let temporary else {
                DispatchQueue.main.async { self?.showToast("Couldn’t start the download.") }
                return
            }
            let folder = AppPaths.tmp.appendingPathComponent("downloads/\(UUID().uuidString)", isDirectory: true)
            try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            let destination = folder.appendingPathComponent(name)
            guard (try? FileManager.default.moveItem(at: temporary, to: destination)) != nil else {
                DispatchQueue.main.async { self?.showToast("Couldn’t save the file.") }
                return
            }
            DispatchQueue.main.async { self?.share(destination) }
        }
        task.resume()
    }

    private func share(_ file: URL) {
        let sheet = UIActivityViewController(activityItems: [file], applicationActivities: nil)
        sheet.popoverPresentationController?.sourceView = view
        sheet.popoverPresentationController?.sourceRect = CGRect(x: view.bounds.midX, y: view.bounds.midY, width: 1, height: 1)
        topPresenter().present(sheet, animated: true)
    }

    // The page's own camera/microphone use (not voice typing, which the app does itself): allowed for the app's
    // own page only; iOS still asks the person the first time.
    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo,
                 type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        let ownPage = frame.isMainFrame && origin.protocol == AppWebView.pageScheme && origin.host == AppWebView.pageHost
        decisionHandler(ownPage ? .grant : .deny)
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
        topPresenter().present(alert, animated: true)
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(false) })
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(true) })
        topPresenter().present(alert, animated: true)
    }

    /// iOS ended the page's process (memory pressure while the app was off screen): load the page again rather
    /// than leave a blank screen. The backend, and every conversation, is untouched.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        reloadPage()
    }

    /// Load the page again. WHY the cap and the failure handlers below (2026-12-19 iPhone lifecycle fix): a reload that failed
    /// (nothing answered yet) left a white page with no message and no retry, and a page that died every time it loaded would
    /// have reloaded forever. Three reloads in a minute is the limit; then the person is told, in the same screen as other failures.
    private func reloadPage() {
        guard case .ready(let port, let token) = BackendRunner.shared.state, failedView == nil else { return }
        let now = Date()
        reloadTimes = reloadTimes.filter { now.timeIntervalSince($0) < 60 } + [now]
        if reloadTimes.count > 3 {
            // WHY a Try again (2026-12-19 review): the backend can still be waking up when the page fails to load, which hit the
            // cap within seconds and left a screen whose only way out was to force-quit the app. Try again clears the count,
            // lifts the cover and loads the page once more; a page that really keeps dying lands back here after three more.
            show(failure: "The page keeps stopping. Try again, or close YouCoded and open it again; your conversations are saved.",
                 retry: { [weak self] in
                     guard let self else { return }
                     self.reloadTimes = []
                     self.dismissFailure()
                     self.reloadPage()
                 })
            return
        }
        webView.load(URLRequest(url: AppWebView.pageURL(port: port, token: token)))
    }

    /// A load that failed (not one we cancelled ourselves): try again shortly instead of leaving a white page.
    private func pageLoadFailed(_ error: Error) {
        // Only a real load failure (network-style errors). A link we chose not to open in the page (a policy cancel) reports a
        // WebKit-domain "frame load interrupted" error and must not reload the page.
        let e = error as NSError
        if e.domain != NSURLErrorDomain || e.code == NSURLErrorCancelled { return }
        BackendRunner.shared.note("the page failed to load: \((error as NSError).code)")
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in self?.reloadPage() }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { pageLoadFailed(error) }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { pageLoadFailed(error) }

    // The outer scroll view never moves (see AppWebView.make): the page handles the keyboard itself.
    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        if scrollView.contentOffset != .zero { scrollView.contentOffset = .zero }
    }

    func numberOfPreviewItems(in controller: QLPreviewController) -> Int { previewItem == nil ? 0 : 1 }

    func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem {
        (previewItem ?? AppPaths.tmp) as NSURL
    }
}

/// Receives the page's background colour (a small script reports it whenever the theme changes).
private final class ChromeColorReceiver: NSObject, WKScriptMessageHandler {
    private let apply: (String) -> Void
    init(_ apply: @escaping (String) -> Void) { self.apply = apply }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        if message.frameInfo.isMainFrame, let css = message.body as? String { apply(css) }
    }
}

extension UIColor {
    /// "rgb(12, 34, 56)" / "rgba(12, 34, 56, 0.5)" as browsers report computed colours.
    convenience init?(cssRGB css: String) {
        let numbers = css.split(whereSeparator: { !("0"..."9").contains($0) && $0 != "." }).compactMap { Double($0) }
        guard numbers.count >= 3 else { return nil }
        // A fully transparent answer means the page has not painted its theme yet.
        if numbers.count >= 4, numbers[3] == 0 { return nil }
        self.init(red: numbers[0] / 255, green: numbers[1] / 255, blue: numbers[2] / 255, alpha: 1)
    }
}

extension RootViewController: UIGestureRecognizerDelegate {
    /// WHY the edge swipe only begins when there is something for Back to close (Destin, 2026-12-10: "its missing a
    /// lot of my open swipes. open slightly then bounces back closed"): once this gesture is recognised iOS takes the
    /// touch away from the page. In a plain chat there is nothing to go back from, and a rightward swipe is the page's
    /// own (it pulls the session menu open), so a swipe that happened to start near the left edge was cut off.
    func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        guard gestureRecognizer is UIScreenEdgePanGestureRecognizer else { return true }
        return !backStackEmpty
    }
}

extension RootViewController: ASWebAuthenticationPresentationContextProviding {
    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        view.window ?? ASPresentationAnchor()
    }
}
