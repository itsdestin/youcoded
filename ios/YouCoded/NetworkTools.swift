import Foundation
import Network

/// Ping, network sweep and device discovery for ios/runtime/shell/net-commands.ts: Node cannot ping,
/// and only NWBrowser hears announcements.
enum NetworkTools {
    struct Failure: LocalizedError {
        let message: String
        var errorDescription: String? { message }
    }

    private static let work = DispatchQueue(label: "com.youcoded.network-tools", qos: .userInitiated, attributes: .concurrent)

    // MARK: - Ping

    /// One echo request per second-ish to one address. Each entry is the reply time in milliseconds, or NSNull.
    static func ping(address: String, count: Int, timeoutMs: Int, done: @escaping (Result<[String: Any], Error>) -> Void) {
        work.async {
            let fd = openSocket()
            guard fd >= 0 else { done(.failure(Failure(message: "This phone refused to open a ping socket."))); return }
            defer { close(fd) }
            var replies: [Any] = []
            for seq in 0..<max(1, min(count, 20)) {
                let started = DispatchTime.now().uptimeNanoseconds
                guard send(fd, echoRequest(seq: UInt16(seq)), to: address) else { replies.append(NSNull()); continue }
                var answer: Double?
                while answer == nil {
                    let spent = Int((DispatchTime.now().uptimeNanoseconds - started) / 1_000_000)
                    if spent >= timeoutMs { break }
                    guard let got = receive(fd, waitMs: Int32(timeoutMs - spent)) else { break }
                    if got.from == address && got.seq == UInt16(seq) {
                        answer = Double(DispatchTime.now().uptimeNanoseconds - started) / 1_000_000
                    }
                }
                if let answer { replies.append((answer * 10).rounded() / 10) } else { replies.append(NSNull()) }
                // Like the real ping: a short pause between requests, but not after the last one.
                if seq < count - 1, answer != nil { usleep(200_000) }
            }
            done(.success(["replies": replies]))
        }
    }

    /// Pings the 254 addresses of `base` ("192.168.1") at once and lists the ones that answered.
    static func sweep(base: String, timeoutMs: Int, done: @escaping (Result<[String: Any], Error>) -> Void) {
        work.async {
            let fd = openSocket()
            guard fd >= 0 else { done(.failure(Failure(message: "This phone refused to open a ping socket."))); return }
            defer { close(fd) }
            let started = DispatchTime.now().uptimeNanoseconds
            var found: [String: Double] = [:]
            let collect: (Int) -> Void = { untilMs in
                while true {
                    let spent = Int((DispatchTime.now().uptimeNanoseconds - started) / 1_000_000)
                    if spent >= untilMs { return }
                    guard let got = receive(fd, waitMs: Int32(untilMs - spent)) else { return }
                    if got.from.hasPrefix(base + "."), found[got.from] == nil {
                        found[got.from] = Double(DispatchTime.now().uptimeNanoseconds - started) / 1_000_000
                    }
                }
            }
            // Asked twice: a sleeping device often misses the first request and answers the second.
            let limit = max(500, min(timeoutMs, 5000))
            for round in 0..<2 {
                for host in 1...254 { _ = send(fd, echoRequest(seq: UInt16(host)), to: "\(base).\(host)") }
                collect(round == 0 ? limit / 3 : limit)
            }
            let alive: [[String: Any]] = found.map { ["address": $0.key, "ms": ($0.value * 10).rounded() / 10] }
            done(.success(["alive": alive]))
        }
    }

    private static func openSocket() -> Int32 {
        // A datagram ICMP socket: the kind of ping an ordinary app is allowed to send.
        let fd = socket(AF_INET, SOCK_DGRAM, IPPROTO_ICMP)
        if fd >= 0 {
            let flags = fcntl(fd, F_GETFL, 0)
            _ = fcntl(fd, F_SETFL, flags | O_NONBLOCK)
        }
        return fd
    }

    private static func echoRequest(seq: UInt16) -> [UInt8] {
        let id: UInt16 = 0x5943 // "YC"
        var packet: [UInt8] = [8, 0, 0, 0, UInt8(id >> 8), UInt8(id & 0xff), UInt8(seq >> 8), UInt8(seq & 0xff)]
        packet += Array("youcoded-ping!!!".utf8) // 16 bytes: an even length keeps the checksum simple
        var sum: UInt32 = 0
        var index = 0
        while index + 1 < packet.count {
            sum += (UInt32(packet[index]) << 8) | UInt32(packet[index + 1])
            index += 2
        }
        while (sum >> 16) != 0 { sum = (sum & 0xffff) + (sum >> 16) }
        let checksum = ~UInt16(truncatingIfNeeded: sum)
        packet[2] = UInt8(checksum >> 8)
        packet[3] = UInt8(checksum & 0xff)
        return packet
    }

    private static func send(_ fd: Int32, _ packet: [UInt8], to address: String) -> Bool {
        var target = sockaddr_in()
        target.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        target.sin_family = sa_family_t(AF_INET)
        guard inet_pton(AF_INET, address, &target.sin_addr) == 1 else { return false }
        let sent = withUnsafePointer(to: &target) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { generic in
                sendto(fd, packet, packet.count, 0, generic, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        return sent == packet.count
    }

    /// Waits up to `waitMs` for one packet. nil: nothing came. A packet that is not an echo reply comes back with
    /// an empty `from`, so the caller keeps waiting for its own.
    private static func receive(_ fd: Int32, waitMs: Int32) -> (from: String, seq: UInt16)? {
        var descriptor = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
        guard poll(&descriptor, 1, max(0, waitMs)) > 0 else { return nil }
        var buffer = [UInt8](repeating: 0, count: 1024)
        var source = sockaddr_in()
        var sourceLength = socklen_t(MemoryLayout<sockaddr_in>.size)
        let count = withUnsafeMutablePointer(to: &source) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { generic in
                recvfrom(fd, &buffer, buffer.count, 0, generic, &sourceLength)
            }
        }
        guard count >= 8 else { return ("", 0) }
        // The reply arrives with its IPv4 header in front on Apple's systems; step over it when it is there.
        var offset = 0
        if buffer[0] >> 4 == 4 { offset = Int(buffer[0] & 0x0f) * 4 }
        guard count >= offset + 8, buffer[offset] == 0 else { return ("", 0) }
        let seq = (UInt16(buffer[offset + 6]) << 8) | UInt16(buffer[offset + 7])
        var text = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
        var address = source.sin_addr
        guard inet_ntop(AF_INET, &address, &text, socklen_t(INET_ADDRSTRLEN)) != nil else { return ("", 0) }
        return (String(cString: text), seq)
    }

    // MARK: - "I am here"

    /// Asks the home network for a service nobody offers. The person's computers hear the question and call this
    /// phone back (desktop mesh/direct/knock.ts). Nothing of this phone's name or identity is in it.
    static func knock() {
        let browser = NWBrowser(for: .bonjour(type: "_ycmesh._tcp", domain: nil), using: NWParameters())
        browser.start(queue: .global(qos: .userInitiated))
        // WHY kept a few seconds: the system repeats the question, which covers one lost on the wifi
        DispatchQueue.global().asyncAfter(deadline: .now() + 5) { browser.cancel() }
    }

    // MARK: - Devices that announce themselves (Bonjour)

    /// Listens for `seconds` for the given service types and returns what announced itself, with addresses where
    /// they could be read. The types must also be in the app's NSBonjourServices list (ios/project.yml), or iOS
    /// reports nothing for them.
    static func discover(types: [String], seconds: Double, done: @escaping (Result<[String: Any], Error>) -> Void) {
        let search = Discovery(types: types)
        search.run(seconds: max(1, min(seconds, 10))) { done(.success(["services": $0])) }
    }

    private final class Discovery {
        private let queue = DispatchQueue(label: "com.youcoded.network-discovery")
        private let types: [String]
        private var browsers: [NWBrowser] = []
        private var connections: [NWConnection] = []
        private var seen = Set<String>()
        private var found: [String: [String: Any]] = [:]

        init(types: [String]) {
            // Only well-formed type names reach iOS ("_name._tcp" or "_name._udp").
            self.types = types.filter { $0.range(of: "^_[A-Za-z0-9-]+\\._(tcp|udp)$", options: .regularExpression) != nil }
        }

        func run(seconds: Double, done: @escaping ([[String: Any]]) -> Void) {
            queue.async {
                for type in self.types {
                    let browser = NWBrowser(for: .bonjour(type: type, domain: nil), using: NWParameters())
                    browser.browseResultsChangedHandler = { [weak self] results, _ in
                        for result in results { self?.noticed(result.endpoint, type: type) }
                    }
                    browser.start(queue: self.queue)
                    self.browsers.append(browser)
                }
            }
            queue.asyncAfter(deadline: .now() + seconds) {
                for browser in self.browsers { browser.cancel() }
                for connection in self.connections { connection.cancel() }
                done(Array(self.found.values))
            }
        }

        private func noticed(_ endpoint: NWEndpoint, type: String) {
            guard case let .service(name, _, _, _) = endpoint else { return }
            let key = "\(type)/\(name)"
            guard !seen.contains(key) else { return }
            seen.insert(key)
            found[key] = ["name": name, "type": type, "addresses": [String]()]
            // WHY a connection: iOS gives a service's address only to something that connects to it. It is
            // opened, read for its address, and closed at once; nothing is sent.
            let parameters: NWParameters = type.hasSuffix("._udp") ? .udp : .tcp
            // IPv4 only: the scan's list is by IPv4 address, and a device's IPv6 address would not match its row.
            if let ip = parameters.defaultProtocolStack.internetProtocol as? NWProtocolIP.Options { ip.version = .v4 }
            let connection = NWConnection(to: endpoint, using: parameters)
            connection.stateUpdateHandler = { [weak self, weak connection] state in
                guard let self, let connection else { return }
                switch state {
                case .ready:
                    if case let .hostPort(host, port)? = connection.currentPath?.remoteEndpoint {
                        var text: String
                        switch host {
                        case .ipv4(let address): text = "\(address)"
                        case .ipv6(let address): text = "\(address)"
                        case .name(let hostName, _): text = hostName
                        @unknown default: text = ""
                        }
                        // "192.168.1.20%en0": the part after % names the phone's own network adapter.
                        if let percent = text.firstIndex(of: "%") { text = String(text[..<percent]) }
                        if !text.isEmpty {
                            self.found[key]?["addresses"] = [text]
                            self.found[key]?["port"] = Int(port.rawValue)
                        }
                    }
                    connection.cancel()
                case .failed, .waiting:
                    connection.cancel()
                default:
                    break
                }
            }
            connection.start(queue: queue)
            connections.append(connection)
        }
    }
}
