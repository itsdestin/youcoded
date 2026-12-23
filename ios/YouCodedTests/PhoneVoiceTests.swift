import XCTest
@testable import YouCoded

/// Read aloud's rules that need no speaker (PhoneVoiceTest.kt is the Android twin).
final class PhoneVoiceTests: XCTestCase {
    private final class Utterance {}

    func testAReadingKnowsOnlyWhatItQueuedAndWhichIsLast() {
        let first = Utterance(), second = Utterance(), other = Utterance()
        var reading = PhoneReading(readId: "r1")
        reading.queued(first, sentence: 2)
        reading.queued(second, sentence: 3)
        XCTAssertEqual(reading.sentence(of: first), 2)
        XCTAssertEqual(reading.sentence(of: second), 3)
        XCTAssertNil(reading.sentence(of: other))
        XCTAssertFalse(reading.isLast(first))
        XCTAssertTrue(reading.isLast(second))
    }

    func testTheVoiceListIsSortedHasNoRepeatsAndCarriesTheIdThePageSendsBack() {
        let daniel = RawVoice(id: "v.daniel", name: "Daniel", languageName: "English (United Kingdom)", languageTag: "en-GB")
        let anna = RawVoice(id: "v.anna", name: "Anna", languageName: "German (Germany)", languageTag: "de-DE")
        let out = PhoneVoice.choices([anna, daniel, daniel])
        XCTAssertEqual(out.map { $0["id"] }, ["v.daniel", "v.anna"])
        XCTAssertEqual(out[0]["name"], "English (United Kingdom) (Daniel)")
        XCTAssertEqual(out[0]["lang"], "en-GB")
    }

    func testAVeryLongVoiceListIsCutAtAHundred() {
        let many = (1...300).map { RawVoice(id: "v\($0)", name: "v\($0)", languageName: "Language", languageTag: "xx") }
        XCTAssertEqual(PhoneVoice.choices(many).count, 100)
    }

    func testNormalSpeedIsThePhonesNormalAndTheEndsStayInRange() {
        XCTAssertEqual(PhoneVoice.utteranceRate(1), 0.5, accuracy: 0.001)
        XCTAssertEqual(PhoneVoice.utteranceRate(2), 0.6, accuracy: 0.001)
        XCTAssertEqual(PhoneVoice.utteranceRate(0.5), 0.4, accuracy: 0.001)
        XCTAssertEqual(PhoneVoice.utteranceRate(99), 0.7, accuracy: 0.001)
        XCTAssertEqual(PhoneVoice.utteranceRate(Double.nan), 0.5, accuracy: 0.001)
    }

    func testALanguageTagIsMatchedByItsLanguage() {
        XCTAssertEqual(PhoneVoice.primaryLanguage("en-GB"), "en")
        XCTAssertEqual(PhoneVoice.primaryLanguage("zh_Hant"), "zh")
    }
}
