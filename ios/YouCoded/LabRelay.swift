import Foundation
import Network

/// Carries the Linux box's internet connections for the hidden lab (LabRunner.swift, stage 4; card #89).
///
/// WHY this exists (2026-12-08): the box runs inside a web page, and a page cannot open a plain internet connection
/// (only web requests and WebSockets). So the box hands each connection it wants to the app, and the app opens the
/// real one. What passes through is still encrypted between the box and the far end (the box does its own TLS), so
/// the app carries bytes it cannot read, and no outside relay service is involved.
///
/// How the page talks to it: one WebSocket per connection, to a port on the phone itself.
///   page → app   text "open <token> <host> <port>"   then binary = bytes to send, text "end" = done sending,
///                text "ack" = one received piece was handed to the box
///   app → page   text "open" once connected, binary = bytes received, text "end", text "error:<why>"
///
/// WHY the token: other apps on a phone can reach a loopback port. The page learns the token from the app when it is
/// loaded; a connection that does not open with it is dropped.
/// WHY "ack": a WebSocket in a page cannot say "slow down", so without it a fast download piles up in the page's
/// memory while the box is busy. The app reads on only while fewer than `window` pieces are waiting in the page.
final class LabRelay {
    private let queue = DispatchQueue(label: "com.youcoded.lab.relay")
    private var listener: NWListener?
    private var pairs: [Int: Pair] = [:]
    private var nextId = 1
    let token = UUID().uuidString.replacingOccurrences(of: "-", with: "")
    /// What the run reports at its end. Read on the relay's own queue through `stats`.
    private var opened = 0
    private var bytesIn = 0
    private var bytesOut = 0

    private static let window = 16
    private static let piece = 65536

    private final class Pair {
        let web: NWConnection
        var net: NWConnection?
        var waiting = 0      // pieces sent to the page that it has not acknowledged
        var stalled = false  // reading from the internet side stopped until an "ack" arrives
        var netDone = false
        var closed = false
        init(web: NWConnection) { self.web = web }
    }

    /// The port the relay was given at `start`, kept so `reopen` can listen on the same one.
    private var port: UInt16?

    /// Starts listening and answers with the port, or nil when the phone refused.
    func start(_ ready: @escaping (UInt16?) -> Void) {
        listen(on: .any) { [weak self] port in
            self?.queue.async { self?.port = port }
            ready(port)
        }
    }

    /// Listens again on the SAME port. WHY: iOS may take a listening port away while the app is off screen. The
    /// box's page outlives that (it is only paused) and keeps dialling the port it was given at the start, so the
    /// page asks for this when its dial goes unanswered (BoxHost: "relayDead").
    func reopen(_ done: @escaping (Bool) -> Void) {
        queue.async {
            guard let number = self.port, let port = NWEndpoint.Port(rawValue: number) else { done(false); return }
            self.listener?.cancel()
            self.listener = nil
            self.listen(on: port) { done($0 != nil) }
        }
    }

    private func listen(on port: NWEndpoint.Port, _ ready: @escaping (UInt16?) -> Void) {
        let parameters = NWParameters.tcp
        let options = NWProtocolWebSocket.Options()
        options.autoReplyPing = true
        parameters.defaultProtocolStack.applicationProtocols.insert(options, at: 0)
        parameters.requiredLocalEndpoint = NWEndpoint.hostPort(host: "127.0.0.1", port: port)
        // The same port again right after the old listener let it go.
        parameters.allowLocalEndpointReuse = true
        guard let listener = try? NWListener(using: parameters) else { ready(nil); return }
        self.listener = listener
        var answered = false
        listener.stateUpdateHandler = { state in
            guard !answered else { return }
            switch state {
            case .ready: answered = true; ready(listener.port?.rawValue)
            case .failed, .cancelled: answered = true; ready(nil)
            default: break
            }
        }
        listener.newConnectionHandler = { [weak self] connection in self?.accept(connection) }
        listener.start(queue: queue)
    }

    func stop() {
        queue.async {
            self.listener?.cancel()
            self.listener = nil
            for id in Array(self.pairs.keys) { self.close(id) }
        }
    }

    func stats(_ answer: @escaping ([String: Any]) -> Void) {
        queue.async { answer(["relayConnections": self.opened, "relayMBIn": self.bytesIn / 1_048_576, "relayMBOut": self.bytesOut / 1_048_576]) }
    }

    // MARK: The page's side

    private func accept(_ web: NWConnection) {
        let id = nextId; nextId += 1
        pairs[id] = Pair(web: web)
        web.stateUpdateHandler = { [weak self] state in
            switch state {
            case .failed, .cancelled: self?.close(id)
            default: break
            }
        }
        web.start(queue: queue)
        listen(id)
    }

    private func listen(_ id: Int) {
        guard let pair = pairs[id], !pair.closed else { return }
        pair.web.receiveMessage { [weak self] data, context, _, error in
            guard let self, let pair = self.pairs[id], !pair.closed else { return }
            guard error == nil, let context,
                  let meta = context.protocolMetadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata else {
                self.close(id); return
            }
            switch meta.opcode {
            case .text:
                self.command(id, String(data: data ?? Data(), encoding: .utf8) ?? "")
                self.listen(id)
            case .binary:
                guard let net = pair.net, let data, !data.isEmpty else { self.listen(id); return }
                self.bytesOut += data.count
                // The next piece from the page is read only once this one is on its way: the page cannot outrun the far end.
                net.send(content: data, completion: .contentProcessed { [weak self] failure in
                    if failure != nil { self?.fail(id, "send failed") } else { self?.listen(id) }
                })
            case .close:
                self.close(id)
            default:
                self.listen(id)
            }
        }
    }

    private func command(_ id: Int, _ text: String) {
        guard let pair = pairs[id] else { return }
        if text == "ack" {
            pair.waiting = max(0, pair.waiting - 1)
            if pair.stalled { pair.stalled = false; read(id) }
            return
        }
        if text == "end" {
            // The box finished sending; the far end may still answer.
            pair.net?.send(content: nil, contentContext: .finalMessage, isComplete: true, completion: .idempotent)
            return
        }
        let parts = text.split(separator: " ").map(String.init)
        guard pair.net == nil, parts.count == 4, parts[0] == "open", parts[1] == token,
              let number = UInt16(parts[3]), let port = NWEndpoint.Port(rawValue: number) else {
            close(id); return
        }
        opened += 1
        let net = NWConnection(host: NWEndpoint.Host(parts[2]), port: port, using: .tcp)
        pair.net = net
        net.stateUpdateHandler = { [weak self] state in
            guard let self else { return }
            switch state {
            case .ready:
                self.say(id, "open")
                self.read(id)
            case .waiting(let error):
                // "Waiting" means no route right now (offline, refused). For the box that is a failed connection.
                self.fail(id, error.localizedDescription)
            case .failed(let error):
                self.fail(id, error.localizedDescription)
            default: break
            }
        }
        net.start(queue: queue)
    }

    // MARK: The internet's side

    private func read(_ id: Int) {
        guard let pair = pairs[id], !pair.closed, !pair.netDone, let net = pair.net else { return }
        if pair.waiting >= Self.window { pair.stalled = true; return }
        net.receive(minimumIncompleteLength: 1, maximumLength: Self.piece) { [weak self] data, _, complete, error in
            guard let self, let pair = self.pairs[id], !pair.closed else { return }
            if let data, !data.isEmpty {
                self.bytesIn += data.count
                pair.waiting += 1
                self.send(id, data, opcode: .binary) { [weak self] in
                    guard let self else { return }
                    if complete { pair.netDone = true; self.say(id, "end") }
                    else if error == nil { self.read(id) }
                }
            } else if complete {
                pair.netDone = true
                self.say(id, "end")
            }
            if let error, !complete { self.fail(id, error.localizedDescription) }
        }
    }

    private func say(_ id: Int, _ text: String) {
        send(id, Data(text.utf8), opcode: .text, then: nil)
    }

    private func send(_ id: Int, _ data: Data, opcode: NWProtocolWebSocket.Opcode, then: (() -> Void)?) {
        guard let pair = pairs[id], !pair.closed else { return }
        let meta = NWProtocolWebSocket.Metadata(opcode: opcode)
        let context = NWConnection.ContentContext(identifier: "lab", metadata: [meta])
        pair.web.send(content: data, contentContext: context, isComplete: true, completion: .contentProcessed { [weak self] failure in
            if failure != nil { self?.close(id) } else { then?() }
        })
    }

    private func fail(_ id: Int, _ why: String) {
        guard let pair = pairs[id], !pair.closed else { return }
        let meta = NWProtocolWebSocket.Metadata(opcode: .text)
        let context = NWConnection.ContentContext(identifier: "lab", metadata: [meta])
        // The reason is sent first and the connection closed only after it has gone, or the page would never read it.
        pair.web.send(content: Data("error:\(why)".utf8), contentContext: context, isComplete: true, completion: .contentProcessed { [weak self] _ in
            self?.close(id)
        })
    }

    private func close(_ id: Int) {
        guard let pair = pairs.removeValue(forKey: id), !pair.closed else { return }
        pair.closed = true
        pair.net?.cancel()
        pair.web.cancel()
    }

    // MARK: Names

    /// The IPv4 addresses of a name, as the phone's own resolver gives them. Blocking: call off the main thread.
    static func lookup(_ name: String) -> [String] {
        var hints = addrinfo()
        hints.ai_family = AF_INET
        hints.ai_socktype = SOCK_STREAM
        var found: UnsafeMutablePointer<addrinfo>?
        guard getaddrinfo(name, nil, &hints, &found) == 0, let first = found else { return [] }
        defer { freeaddrinfo(first) }
        var out: [String] = []
        var next: UnsafeMutablePointer<addrinfo>? = first
        while let entry = next {
            if entry.pointee.ai_family == AF_INET, let address = entry.pointee.ai_addr {
                var text = [CChar](repeating: 0, count: Int(NI_MAXHOST))
                if getnameinfo(address, entry.pointee.ai_addrlen, &text, socklen_t(text.count), nil, 0, NI_NUMERICHOST) == 0 {
                    let ip = String(cString: text)
                    if !out.contains(ip) { out.append(ip) }
                }
            }
            next = entry.pointee.ai_next
        }
        return out
    }
}
