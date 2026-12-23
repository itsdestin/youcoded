import AVFoundation
import Foundation

// Read aloud with the iPhone's own voice: the iOS half of PhoneVoice.kt, answering the same speech:* calls
// (docs/android-runtime.md, "Device voice host contract").

/// One voice as the engine reports it, before it is shaped for the page.
struct RawVoice {
    let id: String
    let name: String
    let languageName: String
    let languageTag: String
}

/// One reading's bookkeeping, kept apart from the engine so it is tested without speaking. A report for an
/// utterance this reading did not queue (an older reading, or one already stopped) means nothing.
struct PhoneReading {
    let readId: String
    /// The index in the page's sentence list of each queued utterance.
    private var sentences: [ObjectIdentifier: Int] = [:]
    private var last: ObjectIdentifier?

    init(readId: String) { self.readId = readId }

    mutating func queued(_ utterance: AnyObject, sentence: Int) {
        sentences[ObjectIdentifier(utterance)] = sentence
        last = ObjectIdentifier(utterance)
    }
    func sentence(of utterance: AnyObject) -> Int? { sentences[ObjectIdentifier(utterance)] }
    func isLast(_ utterance: AnyObject) -> Bool { last == ObjectIdentifier(utterance) }
}

/// Main thread only.
final class PhoneVoice: NSObject, AVSpeechSynthesizerDelegate {
    static let stoppedSentence = "The phone's voice stopped."

    private let push: ([String: Any]) -> Void
    private let synthesizer = AVSpeechSynthesizer()
    private var reading: PhoneReading?
    /// Held while queued: the reading knows utterances by identity, which holds only while they are alive.
    private var queue: [AVSpeechUtterance] = []
    private var interruption: NSObjectProtocol?

    init(push: @escaping ([String: Any]) -> Void) {
        self.push = push
        super.init()
        synthesizer.delegate = self
        // A phone call takes the speaker. Say the reading is over; never resume it by itself.
        interruption = NotificationCenter.default.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
            guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                  AVAudioSession.InterruptionType(rawValue: raw) == .began else { return }
            self?.fail()
        }
    }

    deinit {
        if let interruption { NotificationCenter.default.removeObserver(interruption) }
    }

    // MARK: - The three calls

    /// {available, reason?, voices}
    func status() -> [String: Any] {
        let installed = AVSpeechSynthesisVoice.speechVoices()
        let language = Self.primaryLanguage(AVSpeechSynthesisVoice.currentLanguageCode())
        let available = installed.contains { Self.primaryLanguage($0.language) == language }
        let voices = Self.choices(installed.map {
            RawVoice(id: $0.identifier, name: $0.name,
                     languageName: Locale.current.localizedString(forIdentifier: $0.language) ?? $0.language,
                     languageTag: $0.language)
        })
        var out: [String: Any] = ["available": available, "voices": voices]
        if !available { out["reason"] = "This phone has no voice for its language installed." }
        return out
    }

    /// nil once queued, else the sentence to show. A new reading replaces the one in progress.
    func speak(readId: String, sentences: [String], from: Int, voice: String?, rate: Double) -> String? {
        halt()
        let start = max(0, from)
        guard start < sentences.count else { letOthersPlay(); return "There is nothing to read." }
        do {
            // Playback, so the ring switch does not silence it (and voice typing leaves the session in `.record`,
            // which makes no sound). Music is turned down while reading and comes back after.
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playback, mode: .spokenAudio, options: [.duckOthers])
            try session.setActive(true)
        } catch {
            // The reading just stopped may have left other audio turned down.
            letOthersPlay()
            return "The phone's voice would not start."
        }
        // A voice that was removed, or none chosen, means the phone's own default.
        let picked = voice.flatMap { AVSpeechSynthesisVoice(identifier: $0) }
            ?? AVSpeechSynthesisVoice(language: AVSpeechSynthesisVoice.currentLanguageCode())
        var next = PhoneReading(readId: readId)
        for index in start..<sentences.count {
            let utterance = AVSpeechUtterance(string: sentences[index])
            utterance.voice = picked
            utterance.rate = Self.utteranceRate(rate)
            next.queued(utterance, sentence: index)
            queue.append(utterance)
        }
        reading = next
        for utterance in queue { synthesizer.speak(utterance) }
        return nil
    }

    /// Stops at once and sends nothing: the page already knows.
    func stop() {
        guard reading != nil else { return }
        halt()
        letOthersPlay()
    }

    // MARK: - Engine reports

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didStart utterance: AVSpeechUtterance) {
        DispatchQueue.main.async {
            guard let reading = self.reading, let sentence = reading.sentence(of: utterance) else { return }
            self.push(["readId": reading.readId, "type": "device-sentence", "sentence": sentence])
        }
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        DispatchQueue.main.async {
            guard let reading = self.reading, reading.isLast(utterance) else { return }
            self.reading = nil
            self.queue = []
            self.letOthersPlay()
            self.push(["readId": reading.readId, "type": "device-done"])
        }
    }

    // Our own stops forget the reading first, so a cancel that still finds it came from the phone.
    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        DispatchQueue.main.async {
            guard self.reading?.sentence(of: utterance) != nil else { return }
            self.fail()
        }
    }

    // MARK: - Private

    private func fail() {
        guard let reading else { return }
        halt()
        letOthersPlay()
        push(["readId": reading.readId, "type": "device-error", "message": Self.stoppedSentence])
    }

    private func halt() {
        reading = nil
        synthesizer.stopSpeaking(at: .immediate)
        queue = []
    }

    private func letOthersPlay() {
        let session = AVAudioSession.sharedInstance()
        // Voice typing may have taken the session since; switching it off then would cut the microphone.
        guard session.category == .playback else { return }
        try? session.setActive(false, options: .notifyOthersOnDeactivation)
    }

    // MARK: - Pure rules

    static func primaryLanguage(_ tag: String) -> String {
        String(tag.prefix { $0 != "-" && $0 != "_" }).lowercased()
    }

    /// The page's voice list: sorted by language then name, no repeats, at most 100 (as on Android).
    static func choices(_ raw: [RawVoice]) -> [[String: String]] {
        var seen = Set<String>()
        return raw.filter { seen.insert($0.id).inserted }
            .sorted { ($0.languageName, $0.name) < ($1.languageName, $1.name) }
            .prefix(100)
            .map { ["id": $0.id, "name": "\($0.languageName) (\($0.name))", "lang": $0.languageTag] }
    }

    /// The page's speed (1 = normal, 0.5 to 3) as AVSpeechUtterance's 0 to 1 scale, whose normal is 0.5.
    /// WHY not speed × 0.5: that scale climbs much faster above its middle, so 2× would be a blur. The steps
    /// are a starting point to be tuned by ear on a real iPhone.
    static func utteranceRate(_ speed: Double) -> Float {
        let s = speed.isFinite ? min(3, max(0.5, speed)) : 1
        let step = s >= 1 ? 0.1 : 0.2
        return AVSpeechUtteranceDefaultSpeechRate + Float((s - 1) * step)
    }
}
