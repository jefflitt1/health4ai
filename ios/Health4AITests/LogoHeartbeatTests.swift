import SwiftUI
import XCTest
@testable import Health4AI

final class LogoHeartbeatTests: XCTestCase {
    /// SwiftUI starts a repeat beat from the value the last one ended on. Without a reset the
    /// segment stays at the end of the line and only the first tap draws it.
    func testRepeatBeatTravelsTheWholeLineAgain() {
        let first = KeyframeTimeline(initialValue: BeatPhase()) { LogoHeartbeat.keyframes() }
        let ended = first.value(time: first.duration)
        XCTAssertEqual(ended.travel, 1, accuracy: 0.001)
        XCTAssertEqual(ended.swell, 0, accuracy: 0.001)

        let second = KeyframeTimeline(initialValue: ended) { LogoHeartbeat.keyframes() }
        XCTAssertEqual(second.duration, LogoHeartbeat.duration, accuracy: 0.001)
        XCTAssertEqual(second.value(time: LogoHeartbeat.duration / 2).travel, 0.5, accuracy: 0.01)
        XCTAssertEqual(second.value(time: LogoHeartbeat.peakTime).swell, 1, accuracy: 0.01)
    }
}
