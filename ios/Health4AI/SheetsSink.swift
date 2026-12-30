#if H4A_SHEETS
// Compiled only with H4A_SHEETS (on in Debug and Release since 1.0.1; see docs/sheets-build-gate.md).
import Foundation
import HealthKit
import os

// The Google Sheets destination's sync pass. In Sheets mode SyncEngine.runFullPass calls
// this instead of the Supabase upload, so it inherits the same triggers (launch, foreground,
// HKObserverQuery background delivery, BGAppRefreshTask) and the same in-flight guard.

/// Persisted state for the person's sheet. UserDefaults, not Keychain: none of it is a
/// secret (the sheet is only reachable with their Google sign-in).
struct SheetsDestinationState: Codable, Equatable {
    var spreadsheetId: String
    var spreadsheetURL: String
    var units: SheetUnits
    /// Last day fully written to the Daily tab. The next pass re-reads from a week before
    /// it (SheetsSyncCore.overlapDays), because a Watch or ring can reach Health days late.
    var lastWrittenDay: String?
    /// `HistoryVersion.current` once a full-history sweep of both tabs has started on this
    /// sheet. nil on a sheet from builds 54-55, which `HistoryVersion.needsRebuild` rebuilds.
    var historyVersion: Int?
    var nutritionEnabled: Bool?
    var nutritionReserved: Bool?
    var bloodPressureEnabled: Bool?
    var runningDynamicsEnabled: Bool?
    /// Set when a history rebuild fails or is skipped: no new attempt before this time.
    var rebuildNotBefore: Date?
    /// iOS 27 limited-history cutoff ("YYYY-MM-DD") seen on the last pass, nil for full access.
    var accessLimitDay: String?
    /// Last night written to the Sleep stages tab (SheetsProgress.sleepStagesThrough).
    var sleepStagesThrough: String?
    /// Last day workouts were read for the Workout metrics tab (SheetsProgress.workoutMetricsThrough).
    var workoutMetricsThrough: String?
    /// Version of the Workout metrics tab header written (SheetsProgress.workoutMetricsHeader).
    var workoutMetricsHeader: Int?
    /// True when columns I to L hold the person's own cells (SheetsProgress.workoutMetricsBlocked).
    var workoutMetricsBlocked: Bool?
    /// Last day readings were read for the Blood pressure tab (SheetsProgress.bloodPressureThrough).
    var bloodPressureThrough: String?
    /// Day keys with Daily cells HealthKit refused to read (SheetsProgress.unreadDays).
    var unreadDays: [String]?
    /// The Workouts tab is being filled again (SheetsProgress.workoutsRefill).
    var workoutsRefill: Bool?
    /// A 1.0.12 or later pass has written to this sheet, so its dates are Gregorian.
    var gregorianDates: Bool?

    private static let key = "hkb.sheetsDestination"
    private static let keepNutritionKey = "hkb.sheetsKeepNutrition"
    private static let keepBloodPressureKey = "hkb.sheetsKeepBloodPressure"
    private static let keepRunningDynamicsKey = "hkb.sheetsKeepRunningDynamics"

    static func load() -> SheetsDestinationState? {
        guard let data = UserDefaults.standard.data(forKey: key) else { return nil }
        return try? JSONDecoder().decode(SheetsDestinationState.self, from: data)
    }

    func save() {
        UserDefaults.standard.set(try? JSONEncoder().encode(self), forKey: Self.key)
    }

    static func clear() {
        UserDefaults.standard.removeObject(forKey: key)
        UserDefaults.standard.removeObject(forKey: keepNutritionKey)
        UserDefaults.standard.removeObject(forKey: keepBloodPressureKey)
        UserDefaults.standard.removeObject(forKey: keepRunningDynamicsKey)
    }

    /// Forgets the sheet so the next pass makes a new one, which keeps optional data choices.
    static func clearForNewSheet() {
        let nutrition = load().map { $0.nutritionEnabled == true } ?? keepsNutrition
        let bloodPressure = load().map { $0.bloodPressureEnabled == true } ?? keepsBloodPressure
        let runningDynamics = load().map { $0.runningDynamicsEnabled == true } ?? keepsRunningDynamics
        clear()
        if nutrition { UserDefaults.standard.set(true, forKey: keepNutritionKey) }
        if bloodPressure { UserDefaults.standard.set(true, forKey: keepBloodPressureKey) }
        if runningDynamics { UserDefaults.standard.set(true, forKey: keepRunningDynamicsKey) }
    }
    static var keepsNutrition: Bool { UserDefaults.standard.bool(forKey: keepNutritionKey) }
    static var keepsBloodPressure: Bool { UserDefaults.standard.bool(forKey: keepBloodPressureKey) }
    static var keepsRunningDynamics: Bool { UserDefaults.standard.bool(forKey: keepRunningDynamicsKey) }

    var progress: SheetsProgress {
        SheetsProgress(lastWrittenDay: lastWrittenDay, historyVersion: historyVersion, rebuildNotBefore: rebuildNotBefore,
                       sleepStagesThrough: sleepStagesThrough, workoutMetricsThrough: workoutMetricsThrough,
                       workoutMetricsHeader: workoutMetricsHeader,
                       workoutMetricsBlocked: workoutMetricsBlocked == true,
                       bloodPressureThrough: bloodPressureThrough,
                       unreadDays: unreadDays ?? [], workoutsRefill: workoutsRefill == true)
    }

    mutating func record(_ saved: SheetsProgress) {
        lastWrittenDay = saved.lastWrittenDay
        historyVersion = saved.historyVersion
        if saved.historyVersion == HistoryVersion.current { nutritionReserved = true }
        rebuildNotBefore = saved.rebuildNotBefore
        sleepStagesThrough = saved.sleepStagesThrough
        workoutMetricsThrough = saved.workoutMetricsThrough
        workoutMetricsHeader = saved.workoutMetricsHeader
        workoutMetricsBlocked = saved.workoutMetricsBlocked ? true : nil
        bloodPressureThrough = saved.bloodPressureThrough
        unreadDays = saved.unreadDays.isEmpty ? nil : saved.unreadDays
        workoutsRefill = saved.workoutsRefill ? true : nil
        gregorianDates = true
    }
}

/// What the person chose to save ("What to save" on the Connection tab). Kept apart from
/// SheetsDestinationState, which a running pass rewrites whole: a choice made mid-pass would
/// otherwise be lost. Survives Disconnect (it is a preference, not sheet state); Erase Local
/// Data removes it with the other `hkb.` keys. The Daily summary is not a choice.
struct SheetsSaveChoices: Codable, Equatable {
    var workouts = true
    var sleepStages = false
    var workoutMetrics = false
    var bloodPressure = false
    /// Set when Workouts is switched back on; cleared after a pass merges every workout.
    var workoutsCatchUp = false

    init() {}
    /// Missing keys keep their defaults, so a choice added later does not reset the others.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        workouts = try c.decodeIfPresent(Bool.self, forKey: .workouts) ?? true
        sleepStages = try c.decodeIfPresent(Bool.self, forKey: .sleepStages) ?? false
        workoutMetrics = try c.decodeIfPresent(Bool.self, forKey: .workoutMetrics) ?? false
        bloodPressure = try c.decodeIfPresent(Bool.self, forKey: .bloodPressure) ?? false
        workoutsCatchUp = try c.decodeIfPresent(Bool.self, forKey: .workoutsCatchUp) ?? false
    }

    private static let key = "hkb.sheetsSaveChoices"
    static func load() -> SheetsSaveChoices {
        guard let data = UserDefaults.standard.data(forKey: key),
              let choices = try? JSONDecoder().decode(SheetsSaveChoices.self, from: data) else { return SheetsSaveChoices() }
        return choices
    }
    func save() { UserDefaults.standard.set(try? JSONEncoder().encode(self), forKey: Self.key) }
}

/// Something only the person can fix. Each kind carries its own message and action so the
/// UI never promises a fix it does not perform (Sasha, 2026-09-28).
enum SheetsAttention: Equatable {
    /// Google access removed or expired. Reconnecting keeps writing to the SAME sheet.
    case reconnectGoogle
    /// The sheet was deleted or is out of reach. The fix makes a new one.
    case sheetMissing
    case columnsChanged
    /// Fixed by the person renaming the tab back, so its action only checks again.
    case dailyRenamed(String)
    case dailyMissing
    case wrongCalendar
    /// A first sync found nothing: almost always Health read access.
    case healthAccess
    /// iOS has not been asked for every type the sheet reads. The fix shows the Health prompt.
    case healthPermission

    var message: String {
        switch self {
        case .reconnectGoogle: return "Google access was removed or expired. Reconnect Google to keep your sheet updated."
        case .sheetMissing: return "Your health4ai sheet was deleted or moved. Create a new one to keep saving your data."
        case .columnsChanged: return SheetsError.columnsChanged.localizedDescription
        case .dailyRenamed(let name): return SheetsError.dailyRenamed(to: name).localizedDescription
        case .dailyMissing: return SheetsError.dailyMissing.localizedDescription
        case .wrongCalendar: return SheetsError.wrongCalendar.localizedDescription
        case .healthAccess: return "No health data found. In the Health app, tap your profile picture, then Apps > health4ai, and turn on the data you want saved. Then check again."
        case .healthPermission: return "Your sheet now includes Health data health4ai cannot read yet. Allow access to keep your sheet updated."
        }
    }

    var actionTitle: String {
        switch self {
        case .reconnectGoogle: return "Reconnect Google"
        case .sheetMissing, .columnsChanged, .dailyMissing, .wrongCalendar: return "Create a new sheet"
        case .healthAccess, .dailyRenamed: return "Check again"
        case .healthPermission: return "Allow Health access"
        }
    }

    static func from(_ error: Error) -> SheetsAttention? {
        switch error {
        case GoogleAuthError.accessRevoked, GoogleAuthError.notSignedIn: return .reconnectGoogle
        case SheetsError.spreadsheetMissing: return .sheetMissing
        case SheetsError.columnsChanged: return .columnsChanged
        case SheetsError.dailyRenamed(let name): return .dailyRenamed(name)
        case SheetsError.dailyMissing: return .dailyMissing
        case SheetsError.wrongCalendar: return .wrongCalendar
        case SheetsError.noHealthData: return .healthAccess
        case SheetsError.healthNotAsked: return .healthPermission
        default: return nil
        }
    }
}

final class SheetsSink: @unchecked Sendable {
    private static let logger = Logger(subsystem: "com.jglittell.health4ai", category: "SheetsSink")
    private static let unreadFilled = "HealthKit has now answered for the days it refused; they are filled in."
    /// Days per write on a first sync. Bounds memory for decade-long histories and saves
    /// progress between chunks, so a pass iOS cuts short resumes where it stopped.

    private let builder: DailySummaryBuilder
    private let client: SheetsClient
    private let store: HKHealthStore
    private let calendar: Calendar

    init(store: HKHealthStore, client: SheetsClient = .shared, calendar: Calendar = DayKey.sheetCalendar) {
        self.store = store
        self.client = client
        self.calendar = calendar
        self.builder = DailySummaryBuilder(store: store, calendar: calendar)
    }

    /// Creates the sheet if there is none, then brings it up to date through today.
    /// `allowRebuild` is true only for a foreground pass (see SheetsSyncCore.run).
    func run(now: Date = Date(), allowRebuild: Bool = false) async throws -> SheetsPassResult {
        guard GoogleTokenStore.shared.isSignedIn else { throw GoogleAuthError.notSignedIn }
        // A background pass cannot show the Health prompt, so an unasked type becomes an
        // attention state with an "Allow" action rather than HealthKit's raw error.
        let status = try await store.statusForAuthorizationRequest(toShare: [], read: DailySummaryBuilder.readTypes)
        if status == .shouldRequest { throw SheetsError.healthNotAsked }
        var state: SheetsDestinationState
        if let saved = SheetsDestinationState.load() {
            state = saved
        } else {
            state = try await createSheet()
        }

        do {
            let limit = try await HealthKitManager.shared.historyAccessLimit(for: Set<HKObjectType>(DailySummaryBuilder.readTypes))
            let limitDay = limit.map { DayKey.string(for: $0, calendar: calendar) }
            let widened = AccessLimit.widened(previous: state.accessLimitDay, current: limitDay)
            if widened {
                // A limited read does not come back on its own: rebuild from the wider history.
                Self.logger.notice("history access widened from \(state.accessLimitDay ?? "", privacy: .public) to \(limitDay ?? "all", privacy: .public): rebuilding")
                state.historyVersion = nil
                state.rebuildNotBefore = nil
                // The Sleep stages and Workout metrics tabs were filled under the old cutoff too:
                // fill them again from the oldest record (the ID checks keep what is already there).
                state.sleepStagesThrough = nil
                state.workoutMetricsThrough = nil
                state.bloodPressureThrough = nil
            }
            if widened || state.accessLimitDay != limitDay {
                state.accessLimitDay = limitDay
                state.save()
            }
        } catch {
            // Unknown, not "full": nothing is recorded or changed, the pass goes on as before.
            Self.logger.error("history access limit check failed: \(error.localizedDescription, privacy: .public)")
        }

        var core = SheetsSyncCore(api: client, source: BoundHistorySource(builder: builder, units: state.units),
                                  calendar: calendar)
        let about = SheetLayout.about(state.units)
        core.rebuildExtras = [("\(SheetLayout.aboutTab)!A1:B\(about.count)", about)]
        // Only the food headings (Q to U): older sheets have the rest, perhaps renamed.
        core.addedHeader = [("\(SheetLayout.dailyTab)!Q1:U1", [Array(SheetLayout.dailyHeader(state.units)[16...])])]
        core.workoutsHeader = SheetLayout.workoutsHeader(state.units)
        let choices = SheetsSaveChoices.load()
        core.saveNutrition = state.nutritionEnabled == true
        core.previouslyReserved = state.nutritionReserved == true
        core.saveWorkouts = choices.workouts
        core.saveSleepStages = choices.sleepStages
        core.saveWorkoutMetrics = choices.workoutMetrics
        core.saveRunningDynamics = state.runningDynamicsEnabled == true
        core.saveBloodPressure = choices.bloodPressure && state.bloodPressureEnabled == true
        core.workoutsCatchUp = choices.workoutsCatchUp
        core.latestChoices = {
            let c = SheetsSaveChoices.load()
            let bpAllowed = SheetsDestinationState.load()?.bloodPressureEnabled == true
            return SaveChoiceFlags(workouts: c.workouts, sleepStages: c.sleepStages, workoutsCatchUp: c.workoutsCatchUp,
                                   workoutMetrics: c.workoutMetrics, bloodPressure: c.bloodPressure && bpAllowed)
        }
        core.phoneCalendar = state.gregorianDates == true ? nil : .current
        var progress = state.progress
        Self.logger.info("pass start lastWrittenDay \(progress.lastWrittenDay ?? "nil", privacy: .public) rebuildAllowed \(allowRebuild, privacy: .public)")
        let rebuildDue = allowRebuild && HistoryVersion.needsRebuild(lastWrittenDay: progress.lastWrittenDay,
                                                                     historyVersion: progress.historyVersion)
        let backedOff = RebuildBackoff.isBlocked(notBefore: progress.rebuildNotBefore, now: now)
        let wasFirstSweep = progress.lastWrittenDay == nil
        let hadUnread = !progress.unreadDays.isEmpty
        do {
            let result = try await core.run(spreadsheetId: state.spreadsheetId, progress: &progress,
                                      allowRebuild: allowRebuild, now: now) { saved in
                // Replaced the moment the refused days are filled, not at the end of the pass:
                // a later step (workouts, sleep stages) that throws would leave the old notice.
                if state.unreadDays != nil && saved.unreadDays.isEmpty { HistoryFound.recordOutcome(Self.unreadFilled) }
                state.record(saved)
                state.save()
                Self.logger.info("progress saved through \(saved.lastWrittenDay ?? "", privacy: .private)")
            }
            if result.workoutsCaughtUp {
                // Re-read: the person may have changed another choice while the pass ran.
                var latest = SheetsSaveChoices.load()
                latest.workoutsCatchUp = false
                latest.save()
            }
            var outcome: String?
            if result.rebuildSkipped {
                // Deliberately not an error or attention state (no new UI): the incremental
                // update succeeded. Logged so a stuck old history can be diagnosed.
                Self.logger.notice("history rebuild skipped: the sweep start is later than the sheet's first row")
                outcome = "Rebuild skipped: the history found starts later than the sheet's first row. Retry after \(Self.shortTime(progress.rebuildNotBefore))."
            } else if wasFirstSweep {
                outcome = "First sync wrote \(result.daysWritten) days."
            } else if rebuildDue && !backedOff {
                outcome = "Rebuilt \(result.daysWritten) days."
            } else if rebuildDue && backedOff {
                outcome = "Rebuild waiting until \(Self.shortTime(progress.rebuildNotBefore)) after an earlier failure."
            }
            if let unread = result.unreadSummary {
                outcome = [outcome, unread].compactMap { $0 }.joined(separator: " ")
            } else if hadUnread {
                // Replace the earlier notice, or it would outlive the blanks it described.
                outcome = [outcome, Self.unreadFilled].compactMap { $0 }.joined(separator: " ")
            }
            if !result.notices.isEmpty {
                outcome = ([outcome] + result.notices).compactMap { $0 }.joined(separator: " ")
            }
            if let outcome { HistoryFound.recordOutcome(outcome) }
            return result
        } catch is CancellationError {
            throw CancellationError()
        } catch SheetsError.spreadsheetMissing {
            // Forget the dead sheet; Home offers "Create a new sheet". Not recreated silently:
            // someone who deleted it on purpose should not find a new one appear.
            SheetsDestinationState.clearForNewSheet()
            throw SheetsError.spreadsheetMissing
        } catch let error where progress.rebuildFailed {
            HistoryFound.recordOutcome("Rebuild failed: \(error.localizedDescription) Retry after \(Self.shortTime(progress.rebuildNotBefore)).")
            throw error
        }
    }

    private static func shortTime(_ date: Date?) -> String {
        date?.formatted(date: .abbreviated, time: .shortened) ?? "the next open"
    }

    /// Makes the spreadsheet, writes the headers and the About tab in one request, and saves
    /// the new state before any data is written.
    func createSheet() async throws -> SheetsDestinationState {
        let units = await SheetUnits.preferred(from: store)
        let created = try await client.createSpreadsheet(
            title: "health4ai", tabs: [SheetLayout.dailyTab, SheetLayout.workoutsTab, SheetLayout.aboutTab])
        // Reserve Q:U in the first sync after saving state, so a retry uses the same file.
        try await client.writeRanges(spreadsheetId: created.spreadsheetId, [
            ("\(SheetLayout.dailyTab)!A1:P1", [Array(SheetLayout.dailyHeader(units).prefix(16))]),
            ("\(SheetLayout.workoutsTab)!A1:H1", [SheetLayout.workoutsHeader(units)]),
            ("\(SheetLayout.aboutTab)!A1:B\(SheetLayout.about(units).count)", SheetLayout.about(units)),
        ])
        let state = SheetsDestinationState(spreadsheetId: created.spreadsheetId,
                                           spreadsheetURL: created.spreadsheetUrl,
                                           units: units, lastWrittenDay: nil, historyVersion: nil,
                                           nutritionEnabled: SheetsDestinationState.keepsNutrition ? true : nil,
                                           bloodPressureEnabled: SheetsDestinationState.keepsBloodPressure ? true : nil,
                                           runningDynamicsEnabled: SheetsDestinationState.keepsRunningDynamics ? true : nil)
        state.save()
        Self.logger.info("Created health4ai sheet")
        return state
    }
}

/// The HealthKit builder with the sheet's units bound, as the sweep sees it.
private struct BoundHistorySource: SheetsHistorySource {
    let builder: DailySummaryBuilder
    let units: SheetUnits
    func earliestDataDay(now: Date) async throws -> Date { try await builder.earliestDataDay(now: now) }
    func dailyRows(from: Date, through: Date) async throws -> DailyChunk {
        try await builder.dailyRows(from: from, through: through, units: units)
    }
    func workoutRows(from: Date, to: Date) async throws -> [[String]] {
        try await builder.workoutRows(from: from, to: to, units: units)
    }
    func workoutMetricRows(from: Date, to: Date) async throws -> [[String]] {
        try await builder.workoutMetricRows(from: from, to: to)
    }
    func bloodPressureRows(from: Date, to: Date) async throws -> [[String]] {
        try await builder.bloodPressureRows(from: from, to: to)
    }
    func oldestSleepRecord() async throws -> Date? { try await builder.oldestSleepRecord() }
    func sleepStageRows(nights from: Date, through: Date) async throws -> [[String]] {
        try await builder.sleepStageRows(nights: from, through: through)
    }
}
#endif
