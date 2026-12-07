import Foundation
import Network

/// The backend's line to the app: what only the phone can do (open a link, keep awake, notify, show status).
///
/// The same protocol as Android's HostSocketServer.kt — one JSON object per line, `{id, method, params}` in,
/// `{id, result}` or `{id, error}` out, and `{event, params}` pushed by the app — over a loopback TCP port instead
/// of a Linux abstract socket (iOS has none; see desktop/src/main/headless/host-bridge.ts for why not a socket file).
/// Any app on the phone can reach a loopback port, so a connection must open with `{hello: <token>}`; one that
/// does not is dropped.
final class HostSocketServer {
    typealias Reply = (Result<Any?, Error>) -> Void
    /// Called on the main queue for each backend request.
    var handler: ((_ method: String, _ params: [String: Any], _ reply: @escaping Reply) -> Void)?
    /// Called on the main queue each time the backend (re)connects and has proved who it is: the moment to tell it
    /// the things it may have missed while no line was open (is the app on screen?).
    var onBackendConnected: (() -> Void)?

    private let token: String
    private let queue = DispatchQueue(label: "com.youcoded.host-socket")
    private var listener: NWListener?
    private var port: UInt16 = 0
    private var listenerDead = false
    private var clients: [ObjectIdentifier: Client] = [:]

    private final class Client {
        let connection: NWConnection
        var buffer = Data()
        var authenticated = false
        init(_ connection: NWConnection) { self.connection = connection }
    }

    struct HostError: LocalizedError {
        let message: String
        var errorDescription: String? { message }
    }

    init(token: String) {
        self.token = token
    }

    /// Starts listening on 127.0.0.1 and returns the port, or nil when the phone refused.
    func start() -> UInt16? {
        guard let found = listen(on: .any) else { return nil }
        port = found
        return found
    }

    /// The app is back on screen. iOS can take a suspended app's listening socket away; the backend was told this
    /// port once, at launch, so the listener is reopened on the SAME port and the backend's next call finds it.
    /// `done` hears what was found, for the log.
    ///
    /// WHY it knocks on its own door instead of trusting `listenerDead` (2026-12-04, first overnight on a real
    /// iPhone): the app ended on "paused for too long" and nothing shows that iOS ever told this listener it had
    /// died. Whether it did is NOT known. A knock that goes unanswered is proof either way.
    func reopenIfNeeded(_ done: @escaping (String) -> Void = { _ in }) {
        var dead = false
        queue.sync { dead = listenerDead }
        guard port != 0, let wanted = NWEndpoint.Port(rawValue: port) else { done("never opened"); return }
        let reopen: (String) -> Void = { [weak self] why in
            guard let self else { return }
            self.listener?.cancel()
            let ok = self.listen(on: wanted) != nil
            done("\(why); reopened: \(ok ? "yes" : "NO")")
        }
        if dead { reopen("iOS reported it closed"); return }
        LoopbackProbe.canConnect(port: Int(port)) { answered in
            DispatchQueue.main.async { answered ? done("answers") : reopen("did not answer") }
        }
    }

    private func listen(on wanted: NWEndpoint.Port) -> UInt16? {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: wanted)
        parameters.allowLocalEndpointReuse = true
        guard let listener = try? NWListener(using: parameters) else { return nil }
        self.listener = listener
        queue.sync { listenerDead = false }

        let ready = DispatchSemaphore(value: 0)
        var port: UInt16?
        listener.stateUpdateHandler = { [weak self, weak listener] state in
            switch state {
            case .ready:
                port = listener?.port?.rawValue
                ready.signal()
            case .failed, .cancelled:
                // Only the CURRENT listener's death counts (cancelling the old one during a reopen must not).
                if let self, let listener, self.listener === listener { self.listenerDead = true }
                ready.signal()
            default:
                break
            }
        }
        listener.newConnectionHandler = { [weak self] connection in self?.accept(connection) }
        listener.start(queue: queue)
        // Binding a loopback port takes milliseconds; the wait only guards against a listener that never reports.
        _ = ready.wait(timeout: .now() + 5)
        return port
    }

    /// Push an event to the backend (for example `foreground`, `{on: true}`).
    func emit(event: String, params: [String: Any]) {
        queue.async {
            for client in self.clients.values where client.authenticated {
                self.send(["event": event, "params": params], to: client)
            }
        }
    }

    // MARK: - Connections

    private func accept(_ connection: NWConnection) {
        let client = Client(connection)
        clients[ObjectIdentifier(client)] = client
        connection.stateUpdateHandler = { [weak self, weak client] state in
            guard let self, let client else { return }
            switch state {
            case .failed, .cancelled:
                self.clients.removeValue(forKey: ObjectIdentifier(client))
            default:
                break
            }
        }
        connection.start(queue: queue)
        receive(client)
    }

    private func receive(_ client: Client) {
        client.connection.receive(minimumIncompleteLength: 1, maximumLength: 64 * 1024) { [weak self, weak client] data, _, isComplete, error in
            guard let self, let client else { return }
            if let data, !data.isEmpty {
                client.buffer.append(data)
                // A line this long is not something the backend sends; stop reading rather than hold it.
                // 64 MB: a Python job carries the working folder's files (python-command.ts caps them at 24 MB,
                // which is 32 MB once written as text). Anything longer is not something the backend sends.
                if client.buffer.count > 64_000_000 { client.connection.cancel(); return }
                while let newline = client.buffer.firstIndex(of: 0x0A) {
                    let line = client.buffer[client.buffer.startIndex..<newline]
                    client.buffer.removeSubrange(client.buffer.startIndex...newline)
                    self.handleLine(Data(line), from: client)
                }
            }
            if isComplete || error != nil {
                client.connection.cancel()
                return
            }
            self.receive(client)
        }
    }

    private func handleLine(_ line: Data, from client: Client) {
        guard !line.isEmpty,
              let object = try? JSONSerialization.jsonObject(with: line) as? [String: Any] else { return }

        if !client.authenticated {
            let hello = object["hello"] as? String ?? ""
            // Constant-time: a neighbouring app must learn nothing from how fast a wrong token is refused.
            if Self.constantTimeEquals(hello, token) {
                client.authenticated = true
                DispatchQueue.main.async { [weak self] in self?.onBackendConnected?() }
            } else {
                client.connection.cancel()
            }
            return
        }

        guard let method = object["method"] as? String else { return }
        let id = object["id"]
        let params = object["params"] as? [String: Any] ?? [:]
        DispatchQueue.main.async { [weak self, weak client] in
            let reply: Reply = { result in
                guard let self, let client, let id else { return }
                self.queue.async {
                    switch result {
                    case .success(let value):
                        // A value that cannot be written as JSON must still be answered, or the backend waits a minute for nothing.
                        let reply: [String: Any] = ["id": id, "result": value ?? NSNull()]
                        if JSONSerialization.isValidJSONObject(reply) { self.send(reply, to: client) }
                        else { self.send(["id": id, "error": "The phone's answer could not be sent."], to: client) }
                    case .failure(let error):
                        self.send(["id": id, "error": error.localizedDescription], to: client)
                    }
                }
            }
            guard let handler = self?.handler else {
                reply(.failure(HostError(message: "The phone has no '\(method)'.")))
                return
            }
            handler(method, params, reply)
        }
    }

    private func send(_ object: [String: Any], to client: Client) {
        guard JSONSerialization.isValidJSONObject(object),
              var data = try? JSONSerialization.data(withJSONObject: object) else { return }
        data.append(0x0A)
        client.connection.send(content: data, completion: .contentProcessed { _ in })
    }

    static func constantTimeEquals(_ a: String, _ b: String) -> Bool {
        let x = Array(a.utf8), y = Array(b.utf8)
        guard x.count == y.count, !x.isEmpty else { return false }
        var difference: UInt8 = 0
        for index in 0..<x.count { difference |= x[index] ^ y[index] }
        return difference == 0
    }
}

/// Knocks on a port of this phone and says whether anyone answered within two seconds.
enum LoopbackProbe {
    static func canConnect(port: Int, _ done: @escaping (Bool) -> Void) {
        guard let nwPort = NWEndpoint.Port(rawValue: UInt16(port)) else { done(false); return }
        let connection = NWConnection(host: .ipv4(.loopback), port: nwPort, using: .tcp)
        let queue = DispatchQueue(label: "com.youcoded.loopback-probe")
        var finished = false
        let finish: (Bool) -> Void = { ok in
            guard !finished else { return }
            finished = true
            connection.cancel()
            done(ok)
        }
        connection.stateUpdateHandler = { state in
            switch state {
            case .ready: finish(true)
            case .failed, .cancelled: finish(false)
            case .waiting: finish(false)
            default: break
            }
        }
        connection.start(queue: queue)
        queue.asyncAfter(deadline: .now() + 2) { finish(false) }
    }
}
