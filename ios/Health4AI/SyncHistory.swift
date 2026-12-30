import Foundation
import os

// MARK: - SyncTrigger

/// What started one sync or import run. Distinguishing `backgroundDelivery` from the rest is
/// the whole point of this file: it is the only on-screen proof that HKObserverQuery +
/// background delivery actually work while the app is closed (register D335).
enum SyncTrigger: String, Codable, CaseIterable {
    case launch
    case foreground
    case backgroundDelivery
    case backgroundTask
    case manual
    case importHistory
    /// The person switched on a tab in "What to save", which fills it straight away.
    case saveChoice

    var displayName: String {
        switch self {
        case .launch:             return "When you opened the app"
        case .foreground:         return "When you opened the app"
        case .backgroundDelivery: return "Automatic, app closed"
        case .backgroundTask:     return "Scheduled, app closed"
        case .manual:             return "You tapped Sync Now"
        case .importHistory:     return "History import"
        case .saveChoice:         return "You chose what to save"
        }
    }

    var systemImage: String {
        switch self {
        case .launch:             return "power"
        case .foreground:         return "iphone"
        case .backgroundDelivery: return "antenna.radiowaves.left.and.right"
        case .backgroundTask:     return "clock.arrow.circlepath"
        case .manual:             return "hand.tap"
        case .importHistory:     return "tray.and.arrow.down"
        case .saveChoice:         return "checklist"
        }
    }
}

// MARK: - SyncHistoryEntry

/// One recorded sync or import run.
///
/// `counts` is keyed by a human-readable metric name, not an HK identifier string, and only
/// includes types that actually sent something this run — a routine incremental sync touches
/// at most a handful of the ~120 possible types, and listing zeroes for the rest would make
/// every row unreadable.
struct SyncHistoryEntry: Codable, Identifiable, Equatable {
    let id: UUID
    let date: Date
    let trigger: SyncTrigger
    let counts: [String: Int]
    let success: Bool
    let errorText: String?

    init(id: UUID = UUID(), date: Date = Date(), trigger: SyncTrigger,
         counts: [String: Int], success: Bool, errorText: String? = nil) {
        self.id = id
        self.date = date
        self.trigger = trigger
        self.counts = counts
        self.success = success
        self.errorText = errorText
    }

    var totalCount: Int { counts.values.reduce(0, +) }

    fileprivate var isEmptyObserverCheck: Bool {
        trigger == .backgroundDelivery && success && counts.isEmpty && errorText == nil
    }
}

// MARK: - SyncHistoryStore

/// Persisted, bounded log of sync runs, most-recent-first.
///
/// A lock-guarded class, not an actor or a `@MainActor` type like `SyncState`. Callers span
/// the HKObserverQuery callback queue, `SyncEngine`'s serialized-but-not-MainActor sync tasks,
/// and the BGTask expiration/completion handlers — none of those call sites can `await` a
/// cross-actor hop just to append one row. Same pattern as `BGTaskCompletion` above: the
/// append-and-persist happens synchronously under an `NSLock`.
final class SyncHistoryStore: @unchecked Sendable {
    static let shared = SyncHistoryStore()

    /// Last 50 entries only, per spec. Anything older is dropped, not archived: this is a
    /// diagnostic tail, not an audit log.
    static let cap = 50

    private static let logger = Logger(subsystem: "com.jglittell.health4ai", category: "SyncHistoryStore")

    private let lock = NSLock()
    private var entries: [SyncHistoryEntry]
    private let fileURL: URL

    init(fileURL: URL? = nil) {
        self.fileURL = fileURL ?? Self.applicationSupportDirectory().appendingPathComponent("sync-history.json")
        self.entries = Self.load(from: self.fileURL)
    }

    static func applicationSupportDirectory() -> URL {
        let fm = FileManager.default
        let base = (try? fm.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                 appropriateFor: nil, create: true)) ?? fm.temporaryDirectory
        let dir = base.appendingPathComponent("health4ai", isDirectory: true)
        try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    /// A missing file (first launch, nothing ever written) is normal and logs nothing.
    /// A PRESENT file that fails to decode is corruption, and silently resetting to an
    /// empty log without a trace was a real gap — nothing pointed at why history had
    /// vanished. Logged via os.Logger, not print(): print output is not retrievable from
    /// a device after the fact, and this is exactly the kind of report-worthy state a
    /// field diagnosis needs.
    private static func load(from url: URL) -> [SyncHistoryEntry] {
        guard let data = try? Data(contentsOf: url) else { return [] }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        do {
            return try decoder.decode([SyncHistoryEntry].self, from: data)
        } catch {
            logger.error("Corrupt sync-history.json, resetting to empty: \(error.localizedDescription, privacy: .public)")
            return []
        }
    }

    /// Called only while `lock` is held.
    private func save() {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        guard let data = try? encoder.encode(entries) else { return }
        try? data.write(to: fileURL, options: .atomic)
    }

    /// Keep the latest consecutive empty observer check without letting a burst of callbacks
    /// evict uploads or failures. Full passes and meaningful observer results stay separate.
    /// Most-recent-first, trimmed to `cap`. Safe from any thread.
    func record(_ entry: SyncHistoryEntry) {
        lock.lock()
        defer { lock.unlock() }
        if entry.isEmptyObserverCheck, entries.first?.isEmptyObserverCheck == true {
            entries.removeFirst()
        }
        entries.insert(entry, at: 0)
        if entries.count > Self.cap {
            entries.removeLast(entries.count - Self.cap)
        }
        save()
    }

    /// Drops every run. Used when the destination those runs belonged to no longer exists.
    func removeAll() {
        lock.lock()
        defer { lock.unlock() }
        entries.removeAll()
        save()
    }

    /// A snapshot of the log, most-recent-first.
    func all() -> [SyncHistoryEntry] {
        lock.lock()
        defer { lock.unlock() }
        return entries
    }

    var mostRecent: SyncHistoryEntry? {
        lock.lock()
        defer { lock.unlock() }
        return entries.first
    }

    /// Whether the history shows someone for whom the app is plainly working, which is the
    /// only moment worth asking for an App Store rating: at least 5 successful runs that
    /// actually sent data, spread over at least 3 calendar days, and the latest run not a
    /// failure. Asking right after setup, or while something is broken, invites a bad review.
    func showsSustainedSuccess(calendar: Calendar = .current) -> Bool {
        let snapshot = all()
        guard let latest = snapshot.first, latest.success else { return false }
        let good = snapshot.filter { $0.success && $0.totalCount > 0 }
        let days = Set(good.map { calendar.startOfDay(for: $0.date) })
        return good.count >= 5 && days.count >= 3
    }

    #if DEBUG
    /// Screenshot fixture only. Launch-argument gated and DEBUG-only, matching the pattern in
    /// `SyncState.init` — Xcode Cloud archives Release, which never compiles this.
    func seedForScreenshotsIfNeeded() {
        guard ProcessInfo.processInfo.arguments.contains("-h4aiScreenshotSyncHistory") else { return }
        let now = Date()
        lock.lock()
        defer { lock.unlock() }
        entries = [
            SyncHistoryEntry(date: now.addingTimeInterval(-120), trigger: .backgroundDelivery,
                              counts: ["Steps": 42, "Heart Rate": 18, "Active Energy": 6], success: true),
            SyncHistoryEntry(date: now.addingTimeInterval(-3_600), trigger: .foreground,
                              counts: ["Sleep Analysis": 6], success: true),
            SyncHistoryEntry(date: now.addingTimeInterval(-5_400), trigger: .saveChoice,
                              counts: [SheetsCountLines.days: 3, SheetsCountLines.workouts: 2,
                                       SheetsCountLines.sleepRecords: 54_213], success: true),
            SyncHistoryEntry(date: now.addingTimeInterval(-7_300), trigger: .manual,
                              counts: [:], success: true),
            SyncHistoryEntry(date: now.addingTimeInterval(-20_000), trigger: .backgroundDelivery,
                              counts: [SheetsCountLines.days: 1], success: true),
            SyncHistoryEntry(date: now.addingTimeInterval(-30_000), trigger: .backgroundDelivery,
                              counts: ["Steps": 210], success: true),
            SyncHistoryEntry(date: now.addingTimeInterval(-90_000), trigger: .backgroundTask,
                              counts: [:], success: false,
                              errorText: "Sync failed for all 4 data types. The request timed out."),
            SyncHistoryEntry(date: now.addingTimeInterval(-190_000), trigger: .importHistory,
                              counts: ["History import": 48_213], success: true),
        ]
        save()
    }
    #endif
}

/// The count keys a Google Sheets pass records, and how Sync History shows them. Kept outside
/// H4A_SHEETS so an entry already on the device still reads correctly in a build without it.
enum SheetsCountLines {
    static let days = "Days written to your sheet"
    static let workouts = "Workouts added"
    static let workoutMetrics = "Workout metrics rows added"
    static let bloodPressure = "Blood pressure readings added"
    static let sleepRecords = "Sleep records added"
    /// Days with a cell HealthKit refused to read (written blank); the Sheets card names them.
    static let unreadDays = "Days with cells HealthKit could not read"

    /// One line per count, in a fixed order; nil for an entry that is not from a Sheets pass.
    static func lines(_ counts: [String: Int]) -> [String]? {
        guard let days = counts[Self.days] else { return nil }
        func line(_ n: Int, _ one: String, _ many: String) -> String { "\(n.formatted()) \(n == 1 ? one : many)" }
        var out = [line(days, "day written", "days written")]
        if let n = counts[workouts], n > 0 { out.append(line(n, "workout added", "workouts added")) }
        if let n = counts[workoutMetrics], n > 0 {
            out.append(line(n, "workout metrics row added", "workout metrics rows added"))
        }
        if let n = counts[bloodPressure], n > 0 {
            out.append(line(n, "blood pressure reading added", "blood pressure readings added"))
        }
        if let n = counts[sleepRecords], n > 0 { out.append(line(n, "sleep record added", "sleep records added")) }
        if let n = counts[unreadDays], n > 0 {
            out.append(line(n, "day with cells HealthKit could not read (left blank)", "days with cells HealthKit could not read (left blank)"))
        }
        return out
    }
}
