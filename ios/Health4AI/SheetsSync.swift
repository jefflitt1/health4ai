#if H4A_SHEETS
// Compiled only with H4A_SHEETS (on in Debug and Release since 1.0.1; see docs/sheets-build-gate.md).
import Foundation

// The Google Sheets destination's pass sequencing, with no HealthKit, network or UI in it.
// SheetsSink wires the real client and HealthKit builder in; scripts/SheetsSyncTests.swift
// drives the same code with fakes, so the order of "read, build, write, clear, save
// progress" is tested, not just the helpers it calls.

enum SheetsError: LocalizedError {
    /// The spreadsheet is gone: deleted, trashed, or (drive.file) no longer visible to the app.
    case spreadsheetMissing
    case columnsChanged
    /// The Daily tab has another name now (found through our named range).
    case dailyRenamed(to: String)
    case dailyMissing
    /// 1.0.11 or earlier wrote this sheet's dates in the phone's non-Gregorian calendar. Not
    /// converted in place: how Google stored a year like 0008 or 1448 is not documented.
    case wrongCalendar
    /// A first sync found no health data at all. HealthKit reports a DENIED read as an empty
    /// result, so this is usually missing Health access, not an empty history; treating it as
    /// success is how this app once showed a green "Complete" for three months with no data.
    /// `checked` says which days were read, so Sync History carries it for support (2026-10-09).
    case noHealthData(checked: String)
    /// iOS has never been asked for some type the daily summary reads. Unlike a denial this
    /// makes HealthKit throw, so it gets its own fix: ask, then sync.
    case healthNotAsked
    case http(status: Int, detail: String)
    case badResponse

    var errorDescription: String? {
        switch self {
        case .spreadsheetMissing: return "Your health4ai sheet was deleted or moved out of reach."
        case .columnsChanged: return "Sync paused because the Daily nutrition columns moved or their named range is missing. Create a new sheet to resume. The original stays in Drive."
        case .dailyRenamed(let name): return "Sync paused because the Daily tab is now named \"\(name)\". Rename it to Daily in Google Sheets, then check again."
        case .dailyMissing: return "Sync paused because your sheet has no Daily tab. If you renamed it, change it back to Daily and reopen health4ai. If you deleted it, create a new sheet. The original stays in Drive."
        case .wrongCalendar: return "Sync paused because an earlier version of health4ai saved this sheet's dates in the wrong calendar. Create a new sheet with the right dates. The original stays in Drive."
        case .noHealthData(let checked): return "No health data found to add to your sheet. Checked \(checked)."
        case .healthNotAsked: return "health4ai has not yet asked for all the Health data your sheet uses."
        case .http(let status, _): return "Google Sheets returned an error (HTTP \(status))."
        case .badResponse: return "Google Sheets returned an unexpected response."
        }
    }
}

enum SheetTabs {
    static let daily = "Daily"
    static let workouts = "Workouts"
    static let about = "About"
    static let sleepStages = "Sleep stages"
    static let workoutMetrics = "Workout metrics"
    static let bloodPressure = "Blood pressure"

    /// Google treats tab names that differ only in case as the same tab.
    static func same(_ a: String, _ b: String) -> Bool { a.caseInsensitiveCompare(b) == .orderedSame }

    /// "'Sleep stages'!A2:A". A tab name with a space must be quoted in A1 notation; the
    /// quotes are harmless on the others, but they are left bare to keep existing ranges as-is.
    static func range(_ tab: String, _ cells: String) -> String {
        tab.contains(" ") ? "'\(tab)'!\(cells)" : "\(tab)!\(cells)"
    }
}

/// One chunk of Daily rows, and the cells HealthKit refused to read for it (left blank).
struct DailyChunk {
    var rows: [[String]]
    /// Column label ("Steps") -> the day keys whose cell could not be read.
    var unread: [String: [String]] = [:]

    /// Daily tab columns (0 = A) HealthKit refused for the day `key`.
    func refusedColumns(on key: String) -> Set<Int> {
        Set(unread.compactMap { $0.value.contains(key) ? DailyColumn.index[$0.key] : nil })
    }
}

enum DailyColumn {
    /// The Daily column (0 = A, the date) of each label a DailyChunk can report unread.
    static let index: [String: Int] = [
        "Steps": 1, "Distance": 2, "Active energy": 3, "Exercise": 4, "Flights climbed": 6,
        "Resting HR": 7, "Avg HR": 8, "HRV": 9, "Weight": 14, "VO2 max": 15, "Dietary energy": 16,
        "Protein": 17, "Total fat": 18, "Total carbs": 19, "Dietary fiber": 20]

    /// Ranges that rewrite an existing Daily row with `values`, leaving out the `refused`
    /// columns: a refused read is not "no data", so the value already in the sheet is kept
    /// rather than blanked (the same rule as never clearing Workouts on an empty read).
    static func rewrite(row: Int, values: [String], refused: Set<Int>) -> [(range: String, rows: [[String]])] {
        guard !refused.isEmpty else { return [("\(SheetTabs.daily)!A\(row):U\(row)", [values])] }
        var out: [(range: String, rows: [[String]])] = []
        var start: Int?
        for i in 0...values.count {
            if i < values.count, !refused.contains(i) { if start == nil { start = i }; continue }
            if let s = start {
                out.append(("\(SheetTabs.daily)!\(letter(s))\(row):\(letter(i - 1))\(row)", [Array(values[s..<i])]))
                start = nil
            }
        }
        return out
    }

    static func letter(_ i: Int) -> String { String(UnicodeScalar(UInt8(65 + i))) }
}

struct SheetsPassResult {
    var daysWritten: Int
    var workoutsAdded: Int
    var sleepStagesAdded = 0
    var workoutMetricsAdded = 0
    var bloodPressureAdded = 0
    /// Plain-language notices for the Sheets card when an optional tab or column range was skipped
    /// to avoid overwriting a person's own cells.
    var notices: [String] = []
    /// Column label -> day keys HealthKit could not read this pass. Those cells are written
    /// blank, and the About tab says blank means no data, so this must reach the person.
    var unreadCells: [String: [String]] = [:]

    mutating func addUnread(_ more: [String: [String]]) {
        for (label, days) in more { unreadCells[label, default: []] += days }
    }

    /// Every day still carrying a blank HealthKit refused, after this pass (saved as
    /// SheetsProgress.unreadDays), including earlier refusals this pass did not reach.
    var unreadPending: [String] = []

    /// Distinct days still carrying an unread cell.
    var unreadDays: Int { unreadPending.count }

    /// For the Sheets card, e.g. "HealthKit could not read Steps on 1 day (2025-03-05). ...".
    /// Shown on every pass while any day is pending, not only the pass that met it, because
    /// the About tab tells the reader a blank means no data.
    var unreadSummary: String? {
        guard !unreadPending.isEmpty else { return nil }
        let parts = unreadCells.keys.sorted().map { label -> String in
            let days = Set(unreadCells[label]!).sorted()
            let span = days.count == 1 ? days[0] : "\(days.first!) to \(days.last!)"
            return "\(label) on \(days.count) day\(days.count == 1 ? "" : "s") (\(span))"
        }
        let detail = parts.isEmpty ? "" : "HealthKit could not read \(parts.joined(separator: ", ")). "
        let n = unreadPending.count
        return detail + "\(n) day\(n == 1 ? " has" : "s have") cells HealthKit would not read. They stay blank, or keep the value the sheet already held; health4ai asks again on each sync and fills them in when it can."
    }
    /// Every workout was merged, so the person's "catch up" request is done.
    var workoutsCaughtUp = false
    /// A due history rebuild was not run because it would have destroyed rows (Health access
    /// for the older history is off). The incremental work still succeeded.
    var rebuildSkipped = false
}

/// What to save, as the sync core sees it (SheetsSaveChoices without the storage).
struct SaveChoiceFlags {
    var workouts: Bool
    var sleepStages: Bool
    var workoutsCatchUp: Bool
    var workoutMetrics = false
    var bloodPressure = false
}

/// The two fields of the saved sheet state that sequencing reads and advances.
struct SheetsProgress: Equatable {
    var lastWrittenDay: String?
    var historyVersion: Int?
    /// No rebuild attempt before this time (set when one fails or is refused).
    var rebuildNotBefore: Date?
    /// Last night fully written to the Sleep stages tab; nil before its first sweep. Kept
    /// apart from `lastWrittenDay` because the tab can be switched on long after the sheet
    /// was made, and only advances while it is on, so switching it back on fills the gap.
    var sleepStagesThrough: String?
    /// Last day workouts were read for the Workout metrics tab; nil before its first fill. Its
    /// own field for the same reason as `sleepStagesThrough`.
    var workoutMetricsThrough: String?
    /// Version of the Workout metrics tab header written (`WorkoutMetricsLayout.headerVersion`).
    var workoutMetricsHeader: Int?
    /// True when columns I to L hold the person's own cells, so normal passes skip re-reading them.
    var workoutMetricsBlocked = false
    /// Last day blood pressure readings were read for the Blood pressure tab; nil before its
    /// first fill.
    var bloodPressureThrough: String?
    /// Day keys whose Daily row has a cell HealthKit refused to read (RangeSplit). Asked again
    /// on later passes, because the refusal is a stale HealthKit cache that can clear.
    var unreadDays: [String] = []
    /// The Workouts tab was deleted and has been added back, but not every workout is in it yet.
    var workoutsRefill = false
    /// Set (not persisted) when this pass attempted a history rebuild and it threw, so the
    /// caller can tell a failed rebuild from an incremental failure after a refusal.
    var rebuildFailed = false
}

protocol SheetsAPI {
    func reserveNutritionColumns(spreadsheetId: String, allowInsert: Bool) async throws
    func readDateColumn(spreadsheetId: String, range: String) async throws -> [String]
    func readColumn(spreadsheetId: String, range: String) async throws -> [String]
    /// One column as stored (UNFORMATTED), numbers in en_US_POSIX digits (SheetCell.stored),
    /// whatever the sheet's locale displays.
    func readValueColumn(spreadsheetId: String, range: String) async throws -> [String]
    func writeRanges(spreadsheetId: String, _ ranges: [(range: String, rows: [[String]])]) async throws
    func append(spreadsheetId: String, range: String, rows: [[String]]) async throws
    func clear(spreadsheetId: String, ranges: [String]) async throws
    func ensureRows(spreadsheetId: String, tab: String, needed: Int, headroom: Int) async throws -> Int
    func columnCount(spreadsheetId: String, tab: String) async throws -> Int
    func ensureColumns(spreadsheetId: String, tab: String, needed: Int) async throws
    /// Adds the tab (with a frozen header row) if the sheet has none by that name. True when
    /// it was added, so the caller writes the header.
    func ensureTab(spreadsheetId: String, title: String) async throws -> Bool
}

/// Where the rows come from (HealthKit, with the sheet's units already bound).
protocol SheetsHistorySource {
    func earliestDataDay(now: Date) async throws -> Date
    func dailyRows(from: Date, through: Date) async throws -> DailyChunk
    func workoutRows(from: Date, to: Date) async throws -> [[String]]
    /// Workout metrics tab rows for the workouts that started in [from, to).
    func workoutMetricRows(from: Date, to: Date) async throws -> [[String]]
    /// Blood pressure tab rows for readings that started in [from, to).
    func bloodPressureRows(from: Date, to: Date) async throws -> [[String]]
    /// Start of the oldest sleep record, nil when there is none.
    func oldestSleepRecord() async throws -> Date?
    /// Sleep stages tab rows for the nights `from` through `through` (by `SleepMath.night`),
    /// each record once, ordered by start.
    func sleepStageRows(nights from: Date, through: Date) async throws -> [[String]]
}

struct SheetsSyncCore {
    static let chunkDays = 180
    /// Days re-read on every pass, because a watch, ring or scale can reach Health days late.
    static let overlapDays = 7
    /// Only this many of them may turn a filled cell blank. Health answers a read it no longer
    /// allows with nothing, so on the older days a blank never replaces a value.
    static let blankingDays = 2
    /// Spare rows when a tab grows, so the growth is one request, not one per chunk.
    static let gridHeadroom = 500

    let api: SheetsAPI
    let source: SheetsHistorySource
    let calendar: Calendar
    /// Rewritten with a rebuild (the About tab's current text).
    var rebuildExtras: [(range: String, rows: [[String]])] = []
    /// Header cells for columns added after a sheet was made. Written ahead of the first values
    /// of every pass until the sheet is at HistoryVersion.current, so a background pass or a
    /// postponed rebuild never leaves numbers under a blank heading.
    var addedHeader: [(range: String, rows: [[String]])] = []
    /// The phone's calendar, while the sheet may still hold dates 1.0.11 made in it (DayKey.isWrongCalendar).
    var phoneCalendar: Calendar?
    /// Written when the Workouts tab has to be added back.
    var workoutsHeader: [String] = []
    /// What to save (the person's choices). The Daily tab is always written: its column A is
    /// how a pass knows where the sheet is up to.
    var saveNutrition = false
    var previouslyReserved = false
    var saveWorkouts = true
    var saveSleepStages = false
    var saveWorkoutMetrics = false
    var saveRunningDynamics = false
    var saveBloodPressure = false
    /// Workouts were just switched back on: merge every workout, not only the recent days,
    /// so the ones recorded while it was off are not left out.
    var workoutsCatchUp = false
    /// The choices as saved right now, read after the Daily part of the pass.
    var latestChoices: (() -> SaveChoiceFlags)?

    /// One pass. `allowRebuild` is false in the background: a rebuild is ~20 chunks of
    /// HealthKit queries and a single write, which a background window cannot be trusted to
    /// finish, and a failure must not stall the ordinary incremental updates.
    func run(spreadsheetId id: String, progress: inout SheetsProgress, allowRebuild: Bool,
             now: Date, persist: (SheetsProgress) -> Void) async throws -> SheetsPassResult {
        if let day = progress.lastWrittenDay,
           DayKey.isWrongCalendar(day, today: now, calendar: calendar, phone: phoneCalendar) { throw SheetsError.wrongCalendar }
        var result = try await syncDaily(spreadsheetId: id, progress: &progress, allowRebuild: allowRebuild,
                                         now: now, persist: persist)
        let today = calendar.startOfDay(for: now)
        // Re-read now: a choice switched on while the Daily part ran (often a long first sweep)
        // is acted on in this pass, because the switch's own sync is skipped as in-flight.
        let latest = latestChoices?() ?? SaveChoiceFlags(workouts: saveWorkouts, sleepStages: saveSleepStages,
                                                         workoutsCatchUp: workoutsCatchUp,
                                                         workoutMetrics: saveWorkoutMetrics,
                                                         bloodPressure: saveBloodPressure)
        if latest.workouts && latest.workoutsCatchUp {
            result.workoutsAdded += try await addWorkouts(id: id, from: Self.historyFloor(today, calendar: calendar), today: today,
                                                         progress: &progress, persist: persist)
            try await tidyWorkoutNames(id: id)   // a rebuild during the catch-up left them
            result.workoutsCaughtUp = true
        }
        if latest.workoutMetrics {
            result.workoutMetricsAdded = try await syncWorkoutMetrics(id: id, progress: &progress, today: today,
                                                                      notices: &result.notices, persist: persist)
        }
        if latest.bloodPressure {
            result.bloodPressureAdded = try await syncBloodPressure(id: id, progress: &progress, today: today,
                                                                    notices: &result.notices, persist: persist)
        }
        if latest.sleepStages {
            result.sleepStagesAdded = try await syncSleepStages(id: id, progress: &progress, today: today, persist: persist)
        }
        return result
    }

    /// The oldest day any sweep goes back to, so a first sync always finishes.
    static func historyFloor(_ today: Date, calendar: Calendar) -> Date {
        calendar.date(byAdding: .year, value: -10, to: today)!
    }

    /// Workouts switched off: none added. Catching up: `run` merges them all afterwards.
    private var mergeRecentWorkouts: Bool { saveWorkouts && !workoutsCatchUp }

    private func selectedRows(_ chunk: DailyChunk) -> [[String]] {
        saveNutrition ? chunk.rows : chunk.rows.map { Array($0.prefix(16)) }
    }

    /// Rows the sheet already has, without the cells Health refused and, before `blankingFrom`,
    /// without blanks: those cells keep what they hold.
    private func rewrites(_ plan: UpsertPlan, _ chunk: DailyChunk, blankingFrom: String) -> [(range: String, rows: [[String]])] {
        plan.updates.flatMap { update in
            var kept = chunk.refusedColumns(on: update.values[0])
            if update.values[0] < blankingFrom { kept.formUnion(update.values.indices.filter { update.values[$0].isEmpty }) }
            return DailyColumn.rewrite(row: update.row, values: update.values, refused: kept)
        }
    }

    /// The Daily tab (rebuild or incremental) and, unless switched off, recent workouts.
    private func syncDaily(spreadsheetId id: String, progress: inout SheetsProgress, allowRebuild: Bool,
                           now: Date, persist: (SheetsProgress) -> Void) async throws -> SheetsPassResult {
        // Protect even an older sheet that has headers but has never completed its first sync.
        let needsNutrition = (progress.historyVersion ?? 0) < 5
        try await api.reserveNutritionColumns(spreadsheetId: id, allowInsert: needsNutrition && !previouslyReserved)
        let today = calendar.startOfDay(for: now)
        var existing = try await api.readDateColumn(spreadsheetId: id, range: "\(SheetTabs.daily)!A2:A")
        var result = SheetsPassResult(daysWritten: 0, workoutsAdded: 0)
        var rebuildRefused = false

        if allowRebuild, !RebuildBackoff.isBlocked(notBefore: progress.rebuildNotBefore, now: now),
           HistoryVersion.needsRebuild(lastWrittenDay: progress.lastWrittenDay, historyVersion: progress.historyVersion) {
            do {
                var start = try await source.earliestDataDay(now: now)
                // The ten-year floor moves forward every day, so a sheet that began at it holds
                // rows from before today's floor. That is age, not lost Health access: rebuild
                // from the sheet's own first row instead of refusing on every pass.
                if start == Self.historyFloor(today, calendar: calendar),
                   let held = DateKeys.earliestHeld(existing).flatMap({ Self.date(fromKey: $0, calendar: calendar) }),
                   held < start { start = held }
                // A start later than the sheet's first real row means some types came back
                // without their older history (Health access off). Rebuilding would destroy
                // those rows, so the rebuild is skipped, not failed.
                if let firstHeld = DateKeys.earliestHeld(existing), DayKey.string(for: start, calendar: calendar) > firstHeld {
                    rebuildRefused = true
                    progress.rebuildNotBefore = now.addingTimeInterval(RebuildBackoff.interval)
                    persist(progress)
                } else {
                    let rebuilt = try await rebuild(id: id, from: start, today: today, progress: &progress, persist: persist)
                    progress.lastWrittenDay = DayKey.string(for: today, calendar: calendar)
                    progress.historyVersion = HistoryVersion.current
                    progress.rebuildNotBefore = nil
                    progress.unreadDays = rebuilt.unreadPending
                    persist(progress)
                    return rebuilt
                }
            } catch is CancellationError {
                throw CancellationError()   // iOS took the time back: not a failure to back off from
            } catch {
                progress.rebuildNotBefore = now.addingTimeInterval(RebuildBackoff.interval)
                progress.rebuildFailed = true
                persist(progress)
                throw error
            }
        }

        let freshSweep = progress.lastWrittenDay == nil
        // Include older sheets that never completed their first sweep.
        var header = needsNutrition ? addedHeader : []
        let resumeFrom = progress.lastWrittenDay.flatMap { Self.date(fromKey: $0, calendar: calendar) }
        let start: Date
        if let resumeFrom {
            start = min(calendar.date(byAdding: .day, value: -Self.overlapDays, to: resumeFrom)!, today)
        } else {
            start = try await source.earliestDataDay(now: now)
        }

        let firstHeld = freshSweep ? nil : DateKeys.earliestHeld(existing)
        let blankingFrom = resumeFrom.map {
            DayKey.string(for: calendar.date(byAdding: .day, value: -Self.blankingDays, to: $0)!, calendar: calendar)
        } ?? ""

        var pendingFirstWrite = freshSweep
        var firstDay = start
        var gridRows = 0
        var workoutsDone = false
        var chunkStart = start
        while chunkStart <= today {
            try Task.checkCancellation()
            let chunkEnd = min(calendar.date(byAdding: .day, value: Self.chunkDays - 1, to: chunkStart)!, today)
            let chunk = try await source.dailyRows(from: chunkStart, through: chunkEnd)
            // The overlap can reach back past the sheet's first day. Empty days there are left out:
            // they would land below today, and make a later rebuild look like lost history.
            let rows = selectedRows(chunk).filter { row in
                firstHeld.map { row[0] >= $0 } ?? true || Self.hasData([row]) || !chunk.refusedColumns(on: row[0]).isEmpty
            }
            // First connect with nothing to write: do not report success and do not advance
            // lastWrittenDay over it (Reviewboard B, 2026-09-28). An empty chunk with later
            // days still to read is skipped, not failed: the sweep can start well before the
            // first day with data (an oldest sample past the ten-year floor, then a gap), and
            // failing there told someone with years of data they had none (2026-10-09).
            if pendingFirstWrite, !Self.hasData(rows), chunk.unread.isEmpty {
                guard chunkEnd < today else {
                    throw SheetsError.noHealthData(checked: Self.checkedRange(start, today, calendar: calendar))
                }
                chunkStart = calendar.date(byAdding: .day, value: 1, to: chunkEnd)!
                firstDay = chunkStart
                continue
            }
            if pendingFirstWrite {
                // One growth request sized for the whole sweep, instead of one per chunk.
                let days = (calendar.dateComponents([.day], from: firstDay, to: today).day ?? 0) + 1
                gridRows = try await api.ensureRows(spreadsheetId: id, tab: SheetTabs.daily,
                                                    needed: existing.count + 1 + days, headroom: Self.gridHeadroom)
                // Workouts first: a sweep cut short resumes from a recent day and would never
                // come back for older workouts.
                if mergeRecentWorkouts {
                    result.workoutsAdded += try await addWorkouts(id: id, from: firstDay, today: today, progress: &progress, persist: persist)
                }
                workoutsDone = true
            }
            let plan = UpsertPlan.make(existingDates: existing, rows: rows)
            var ranges = rewrites(plan, chunk, blankingFrom: blankingFrom)
            if !plan.appends.isEmpty {
                let firstRow = existing.count + 2
                let lastRow = firstRow + plan.appends.count - 1
                // The height is asked for, never assumed: a person can delete the blank rows.
                if lastRow > gridRows {
                    gridRows = try await api.ensureRows(spreadsheetId: id, tab: SheetTabs.daily,
                                                        needed: lastRow, headroom: Self.gridHeadroom)
                }
                ranges.append((range: "\(SheetTabs.daily)!A\(firstRow):U\(lastRow)", rows: plan.appends))
                existing += plan.appends.map { $0[0] }
            }
            try await api.writeRanges(spreadsheetId: id, header + ranges)
            header = []
            result.daysWritten += rows.count
            result.addUnread(chunk.unread)
            // Saved with the lastWrittenDay that moves past them, so a pass cut short later
            // cannot leave blank days that are neither retried nor reported.
            progress.unreadDays = Set(progress.unreadDays).union(chunk.unread.values.joined()).sorted()
            progress.lastWrittenDay = DayKey.string(for: chunkEnd, calendar: calendar)
            if pendingFirstWrite { progress.historyVersion = HistoryVersion.current }
            pendingFirstWrite = false
            persist(progress)
            chunkStart = calendar.date(byAdding: .day, value: 1, to: chunkEnd)!
        }
        try await retryUnread(id: id, before: start, existing: existing, progress: &progress, result: &result)
        persist(progress)
        if !workoutsDone && mergeRecentWorkouts {
            result.workoutsAdded += try await addWorkouts(id: id, from: start, today: today, progress: &progress, persist: persist)
        }
        // The incremental work above is done and saved; the sheet keeps its old history.
        result.rebuildSkipped = rebuildRefused
        return result
    }

    static let writeChunkRows = 800
    /// Earlier refused days asked again per pass, oldest first, so a type HealthKit refuses for
    /// months cannot turn every pass (background ones too) into hundreds of queries.
    static let unreadRetriesPerPass = 30

    /// Re-reads days refused on an earlier pass that this pass's sweep (from `sweepStart`) did
    /// not cover, rewrites their rows in place, and leaves `progress.unreadDays` as what is
    /// still unread: this pass's refusals, retries refused again, and retries not reached.
    private func retryUnread(id: String, before sweepStart: Date, existing: [String],
                             progress: inout SheetsProgress, result: inout SheetsPassResult) async throws {
        let swept = DayKey.string(for: sweepStart, calendar: calendar)
        let earlier = progress.unreadDays.filter { $0 < swept }.sorted()
        let tried = earlier.prefix(Self.unreadRetriesPerPass)
        var ranges: [(range: String, rows: [[String]])] = []
        for key in tried {
            try Task.checkCancellation()
            guard let day = Self.date(fromKey: key, calendar: calendar) else { continue }
            let chunk = try await source.dailyRows(from: day, through: day)
            result.addUnread(chunk.unread)
            // Only rows the tab still holds are rewritten; a row the person removed is left out.
            ranges += rewrites(UpsertPlan.make(existingDates: existing, rows: selectedRows(chunk)), chunk, blankingFrom: swept)
        }
        if !ranges.isEmpty { try await api.writeRanges(spreadsheetId: id, ranges) }
        result.unreadPending = Set(result.unreadCells.values.joined()).union(earlier.dropFirst(tried.count)).sorted()
        progress.unreadDays = result.unreadPending
    }

    /// Rebuilds the Daily tab from `start` and merges the Workouts tab. Everything
    /// failure-prone (HealthKit queries, grid growth) happens BEFORE the sheet is touched.
    /// Daily is then overwritten in place, `writeChunkRows` rows per request, so there is never
    /// a moment with the tab cleared; correctness does not rely on Google applying several
    /// ranges of one request all-or-nothing (its docs do not promise it): a rebuild cut short
    /// leaves progress unsaved, and the next one overwrites the same rows again. Workouts are
    /// NEVER cleared or overwritten, because a denied or empty HealthKit read returns no
    /// workouts and would otherwise erase the person's history; they are merged by ID, and
    /// raw "HKWorkoutActivityType..." names from builds 54-55 are tidied in place.
    private func rebuild(id: String, from start: Date, today: Date, progress: inout SheetsProgress,
                         persist: (SheetsProgress) -> Void) async throws -> SheetsPassResult {
        var daily: [[String]] = []
        var unread = SheetsPassResult(daysWritten: 0, workoutsAdded: 0)
        var refused: [String: Set<Int>] = [:]
        var chunkStart = start
        while chunkStart <= today {
            try Task.checkCancellation()
            let chunkEnd = min(calendar.date(byAdding: .day, value: Self.chunkDays - 1, to: chunkStart)!, today)
            let chunk = try await source.dailyRows(from: chunkStart, through: chunkEnd)
            // With nutrition off, keep existing food values by date when a rebuild shifts rows.
            daily += saveNutrition ? chunk.rows : chunk.rows.map { Array($0.prefix(16)) + Array(repeating: "", count: 5) }
            unread.addUnread(chunk.unread)
            for row in chunk.rows {
                var cols = chunk.refusedColumns(on: row[0])
                if !saveNutrition { cols.formUnion(16...20) }
                if !cols.isEmpty { refused[row[0]] = cols }
            }
            chunkStart = calendar.date(byAdding: .day, value: 1, to: chunkEnd)!
        }
        guard Self.hasData(daily) else { throw SheetsError.noHealthData(checked: Self.checkedRange(start, today, calendar: calendar)) }
        try await keepHeldValues(id: id, refused: refused, in: &daily)
        try Task.checkCancellation()

        _ = try await api.ensureRows(spreadsheetId: id, tab: SheetTabs.daily, needed: daily.count + 1, headroom: Self.gridHeadroom)
        var header = addedHeader
        var row = 2
        while row - 2 < daily.count {
            try Task.checkCancellation()
            let slice = Array(daily[(row - 2)..<min(row - 2 + Self.writeChunkRows, daily.count)])
            try await api.writeRanges(spreadsheetId: id, header + [("\(SheetTabs.daily)!A\(row):U\(row + slice.count - 1)", slice)])
            header = []
            row += slice.count
        }
        if !rebuildExtras.isEmpty {
            _ = try await api.ensureTab(spreadsheetId: id, title: SheetTabs.about)
            try await api.writeRanges(spreadsheetId: id, rebuildExtras)
        }

        // Rows below the rebuilt table: re-read now (the pass-start snapshot is stale) and clear
        // only rows whose column A is a date key this app wrote. A person's text is left.
        let current = try await api.readDateColumn(spreadsheetId: id, range: "\(SheetTabs.daily)!A2:A")
        let stale = DateKeys.staleRuns(current, keptRows: daily.count + 1)
        if !stale.isEmpty {
            try await api.clear(spreadsheetId: id, ranges: stale.map { "\(SheetTabs.daily)!A\($0.lowerBound):U\($0.upperBound)" })
        }

        var added = 0
        if mergeRecentWorkouts {
            added = try await addWorkouts(id: id, from: start, today: today, progress: &progress, persist: persist)
            try await tidyWorkoutNames(id: id)   // only here: addWorkouts has made sure the tab exists
        }
        var out = SheetsPassResult(daysWritten: daily.count, workoutsAdded: added, unreadCells: unread.unreadCells)
        out.unreadPending = Set(unread.unreadCells.values.joined()).sorted()
        return out
    }

    /// A rebuild rewrites whole rows, and rows can move (an earlier start shifts them down), so
    /// a cell HealthKit refused takes the value the sheet already holds for that date, matched
    /// by date, not position. Read before the sheet is touched: the dates, then one read per
    /// refused column.
    private func keepHeldValues(id: String, refused: [String: Set<Int>],
                                in daily: inout [[String]]) async throws {
        guard !refused.isEmpty else { return }
        // Dates re-read beside the values: the pass-start snapshot predates the HealthKit reads,
        // and a row the person moved meanwhile would pair one day's value with another's date.
        let existing = try await api.readDateColumn(spreadsheetId: id, range: "\(SheetTabs.daily)!A2:A")
        var held: [Int: [String: String]] = [:]
        for col in Set(refused.values.joined()).sorted() {
            let letter = DailyColumn.letter(col)
            // As stored, not as displayed: a German sheet displays 7.5 as "7,5", which would go
            // back as text (review I2, 2026-11-04).
            let values = try await api.readValueColumn(spreadsheetId: id, range: "\(SheetTabs.daily)!\(letter)2:\(letter)")
            var byDay: [String: String] = [:]
            for (i, key) in existing.enumerated() where i < values.count && !values[i].isEmpty { byDay[key] = values[i] }
            held[col] = byDay
        }
        for i in daily.indices {
            guard let cols = refused[daily[i][0]] else { continue }
            for col in cols where col < daily[i].count {
                if let value = held[col]?[daily[i][0]] { daily[i][col] = value }
            }
        }
    }

    /// Rewrites only the Type cell of rows still carrying a raw HealthKit identifier.
    private func tidyWorkoutNames(id: String) async throws {
        let types = try await api.readColumn(spreadsheetId: id, range: "\(SheetTabs.workouts)!C2:C")
        let fixes = types.enumerated().compactMap { i, t -> (range: String, rows: [[String]])? in
            guard t.hasPrefix("HKWorkoutActivityType") else { return nil }
            return ("\(SheetTabs.workouts)!C\(i + 2)", [[WorkoutName.display(fromIdentifier: t)]])
        }
        if !fixes.isEmpty { try await api.writeRanges(spreadsheetId: id, fixes) }
    }

    /// Appends only workout IDs the tab does not hold, so a repeated or interrupted pass
    /// never duplicates a row. Returns how many were added. A tab the person deleted comes back
    /// with its header and every workout, as the Sleep stages tab does; `workoutsRefill` is
    /// saved first, so a refill cut short is finished by a later pass.
    private func addWorkouts(id: String, from start: Date, today: Date, progress: inout SheetsProgress,
                             persist: (SheetsProgress) -> Void) async throws -> Int {
        let tab = SheetTabs.workouts
        let tomorrow = calendar.date(byAdding: .day, value: 1, to: today)!
        let floor = Self.historyFloor(today, calendar: calendar)
        if try await api.ensureTab(spreadsheetId: id, title: tab) {
            progress.workoutsRefill = true
            persist(progress)
        }
        var rows = try await source.workoutRows(from: progress.workoutsRefill ? floor : start, to: tomorrow)
        let ids = try await api.readColumn(spreadsheetId: id, range: "\(tab)!H1:H")
        let known = Set(ids)
        // Skipped on an ordinary pass that finds nothing new.
        let dates = ids.isEmpty || rows.contains { !known.contains($0[7]) }
            ? try await api.readDateColumn(spreadsheetId: id, range: "\(tab)!A1:A") : []
        if ids.isEmpty && dates.isEmpty {   // a pass was cut off right after adding the tab
            if !progress.workoutsRefill {
                progress.workoutsRefill = true
                persist(progress)
                rows = try await source.workoutRows(from: floor, to: tomorrow)
            }
            try await api.writeRanges(spreadsheetId: id, [("\(tab)!A1:H1", [workoutsHeader])])
        }
        var fresh = rows.filter { !known.contains($0[7]) }
        // Rows whose ID the person removed (their own notes may have moved into the column) are
        // matched by when the workout began.
        let withoutID = dates.indices.filter {
            DateKeys.isKey(dates[$0]) && ($0 >= ids.count || UUID(uuidString: ids[$0]) == nil)
        }
        if !fresh.isEmpty && !withoutID.isEmpty {
            let starts = try await api.readValueColumn(spreadsheetId: id, range: "\(tab)!B1:B")
            let held = Set(withoutID.filter { $0 < starts.count }.compactMap { WorkoutStart.key(day: dates[$0], start: starts[$0]) })
            fresh.removeAll { row in WorkoutStart.key(day: row[0], start: row[1]).map(held.contains) ?? false }
        }
        // In pieces: a catch-up after years with the switch off can be thousands of workouts.
        try await appendInPieces(id: id, range: "\(tab)!A:H", rows: fresh, ids: (range: "\(tab)!H2:H", index: 7))
        // Health answers a denied read with nothing, so an empty refill is not a finished one.
        if progress.workoutsRefill && !rows.isEmpty {
            progress.workoutsRefill = false
            persist(progress)
        }
        return fresh.count
    }

    private static let workoutMetricsColumnsBlockedNotice =
        "Running dynamics were not added to new Workout metrics rows because columns I to L already contain your data. Clear those columns and toggle Running dynamics off and on to add them to future rows."
    private static let workoutMetricsColumnsUnavailableNotice =
        "Running dynamics could not be added to new Workout metrics rows because columns I to L could not be expanded. Other tabs continued syncing."
    private static let bloodPressureForeignTabNotice =
        "Blood pressure readings were not written because your Blood pressure tab does not match health4ai's columns. Rename or delete that tab and sync again."

    /// Appends a Workout metrics row for each workout the tab does not hold yet. Never clears or
    /// overwrites a row, like Workouts. The tab can be switched on long after the sheet was
    /// made, so its first fill reads every workout, not only the recent days.
    private func syncWorkoutMetrics(id: String, progress: inout SheetsProgress, today: Date,
                                    notices: inout [String], persist: (SheetsProgress) -> Void) async throws -> Int {
        let tab = SheetTabs.workoutMetrics
        let created = try await api.ensureTab(spreadsheetId: id, title: tab)
        // New tab, or a person deleted it: start it from the beginning. Saved first, so a fill
        // cut short starts over on the next pass.
        if created {
            progress.workoutMetricsThrough = nil
            progress.workoutMetricsHeader = nil
            progress.workoutMetricsBlocked = false
            persist(progress)
        }
        var appendRange = SheetTabs.range(tab, "A:L")
        var truncateToCoreColumns = false
        if created {
            if !rebuildExtras.isEmpty { _ = try await api.ensureTab(spreadsheetId: id, title: SheetTabs.about) }
            let header = [(range: SheetTabs.range(tab, "A1:L1"), rows: [WorkoutMetricsLayout.header])]
            try await api.writeRanges(spreadsheetId: id, header + rebuildExtras)
            progress.workoutMetricsHeader = WorkoutMetricsLayout.headerVersion
            persist(progress)
        } else if progress.workoutMetricsBlocked {
            // Skip re-reading I:L on every sync; clear and re-enable Running dynamics to retry.
            appendRange = SheetTabs.range(tab, "A:H")
            truncateToCoreColumns = true
            if saveRunningDynamics { notices.append(Self.workoutMetricsColumnsBlockedNotice) }
        } else if (progress.workoutMetricsHeader ?? 0) < WorkoutMetricsLayout.headerVersion {
            var expanded = true
            do {
                try await api.ensureColumns(spreadsheetId: id, tab: tab, needed: WorkoutMetricsLayout.header.count)
            } catch SheetsError.http(let status, _) where status == 400 {
                // Only fall back when Google rejects column expansion as a bad request;
                // cancellation, auth, rate limits, 5xx and network drops must rethrow to retry.
                expanded = false
                appendRange = SheetTabs.range(tab, "A:H")
                truncateToCoreColumns = true
                if saveRunningDynamics { notices.append(Self.workoutMetricsColumnsUnavailableNotice) }
            }
            if expanded {
                let cols = try await ["I", "J", "K", "L"].asyncMap {
                    try await api.readColumn(spreadsheetId: id, range: SheetTabs.range(tab, "\($0)1:\($0)"))
                }
                let expected = Array(WorkoutMetricsLayout.header[8...])
                let row1 = cols.map { ($0.first ?? "").trimmingCharacters(in: .whitespaces) }
                let allEmpty = cols.allSatisfy { col in col.allSatisfy { $0.trimmingCharacters(in: .whitespaces).isEmpty } }
                if allEmpty {
                    let coreRow1 = try await ["A", "B", "C", "D", "E", "F", "G", "H"].asyncMap {
                        try await api.readColumn(spreadsheetId: id, range: SheetTabs.range(tab, "\($0)1:\($0)"))
                    }.map { ($0.first ?? "").trimmingCharacters(in: .whitespaces) }
                    if !rebuildExtras.isEmpty { _ = try await api.ensureTab(spreadsheetId: id, title: SheetTabs.about) }
                    let headerRange = coreRow1.allSatisfy(\.isEmpty)
                        ? (range: SheetTabs.range(tab, "A1:L1"), rows: [WorkoutMetricsLayout.header])
                        : (range: SheetTabs.range(tab, "I1:L1"), rows: [expected])
                    try await api.writeRanges(spreadsheetId: id, [headerRange] + rebuildExtras)
                    progress.workoutMetricsHeader = WorkoutMetricsLayout.headerVersion
                    persist(progress)
                } else if row1 == expected {
                    if !rebuildExtras.isEmpty {
                        _ = try await api.ensureTab(spreadsheetId: id, title: SheetTabs.about)
                        try await api.writeRanges(spreadsheetId: id, rebuildExtras)
                    }
                    progress.workoutMetricsHeader = WorkoutMetricsLayout.headerVersion
                    persist(progress)
                } else {
                    progress.workoutMetricsBlocked = true
                    persist(progress)
                    appendRange = SheetTabs.range(tab, "A:H")
                    truncateToCoreColumns = true
                    if saveRunningDynamics { notices.append(Self.workoutMetricsColumnsBlockedNotice) }
                }
            }
        }
        let start: Date
        if let through = progress.workoutMetricsThrough.flatMap({ Self.date(fromKey: $0, calendar: calendar) }) {
            start = min(calendar.date(byAdding: .day, value: -Self.overlapDays, to: through)!, today)
        } else {
            start = Self.historyFloor(today, calendar: calendar)
        }
        let tomorrow = calendar.date(byAdding: .day, value: 1, to: today)!
        let rows = try await source.workoutMetricRows(from: start, to: tomorrow)
        // Health answers a denied read with nothing, so an empty read marks nothing done.
        guard !rows.isEmpty else { return 0 }
        let idColumn = WorkoutMetricsLayout.idColumn
        let ids = (range: SheetTabs.range(tab, "\(idColumn)2:\(idColumn)"), index: WorkoutMetricsLayout.idIndex)
        let known = Set(try await api.readColumn(spreadsheetId: id, range: ids.range))
        let fresh = rows.filter { !known.contains($0[ids.index]) }
        let toAppend = truncateToCoreColumns ? fresh.map { Array($0.prefix(8)) } : fresh
        try await appendInPieces(id: id, range: appendRange, rows: toAppend, ids: ids)
        progress.workoutMetricsThrough = DayKey.string(for: today, calendar: calendar)
        persist(progress)
        return fresh.count
    }

    /// Appends a Blood pressure row for each reading the tab does not hold yet. Never clears or
    /// overwrites a row, like Workouts and Workout metrics.
    private func syncBloodPressure(id: String, progress: inout SheetsProgress, today: Date,
                                   notices: inout [String], persist: (SheetsProgress) -> Void) async throws -> Int {
        let tab = SheetTabs.bloodPressure
        let created = try await api.ensureTab(spreadsheetId: id, title: tab)
        if created {
            progress.bloodPressureThrough = nil
            persist(progress)
        }
        let start: Date
        if let through = progress.bloodPressureThrough.flatMap({ Self.date(fromKey: $0, calendar: calendar) }) {
            start = min(calendar.date(byAdding: .day, value: -Self.overlapDays, to: through)!, today)
        } else {
            if !created {
                let colCount = try await api.columnCount(spreadsheetId: id, tab: tab)
                let letters = ["A", "B", "C", "D", "E", "F"]
                let toRead = Array(letters.prefix(min(colCount, letters.count)))
                let cols = try await toRead.asyncMap {
                    try await api.readColumn(spreadsheetId: id, range: SheetTabs.range(tab, "\($0)1:\($0)"))
                }
                let allEmpty = cols.allSatisfy { col in col.allSatisfy { $0.trimmingCharacters(in: .whitespaces).isEmpty } }
                if allEmpty {
                    if colCount < letters.count {
                        try await api.ensureColumns(spreadsheetId: id, tab: tab, needed: letters.count)
                    }
                    if !rebuildExtras.isEmpty { _ = try await api.ensureTab(spreadsheetId: id, title: SheetTabs.about) }
                    let header = [(range: SheetTabs.range(tab, "A1:F1"), rows: [BloodPressureLayout.header])]
                    try await api.writeRanges(spreadsheetId: id, header + rebuildExtras)
                } else if colCount < letters.count {
                    notices.append(Self.bloodPressureForeignTabNotice)
                    return 0
                } else {
                    let row1 = cols.map { ($0.first ?? "").trimmingCharacters(in: .whitespaces) }
                    let idValues = cols[BloodPressureLayout.idIndex].dropFirst().map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
                    let matchesOwnIDs = !idValues.isEmpty && idValues.allSatisfy { UUID(uuidString: $0) != nil }
                    if row1 != BloodPressureLayout.header && !matchesOwnIDs {
                        notices.append(Self.bloodPressureForeignTabNotice)
                        return 0
                    }
                    if !rebuildExtras.isEmpty {
                        _ = try await api.ensureTab(spreadsheetId: id, title: SheetTabs.about)
                        try await api.writeRanges(spreadsheetId: id, rebuildExtras)
                    }
                }
            } else {
                if !rebuildExtras.isEmpty { _ = try await api.ensureTab(spreadsheetId: id, title: SheetTabs.about) }
                let header = [(range: SheetTabs.range(tab, "A1:F1"), rows: [BloodPressureLayout.header])]
                try await api.writeRanges(spreadsheetId: id, header + rebuildExtras)
            }
            start = Self.historyFloor(today, calendar: calendar)
        }
        let tomorrow = calendar.date(byAdding: .day, value: 1, to: today)!
        let rows = try await source.bloodPressureRows(from: start, to: tomorrow)
        // Health answers a denied read with nothing, so an empty read marks nothing done.
        guard !rows.isEmpty else { return 0 }
        let idColumn = BloodPressureLayout.idColumn
        let ids = (range: SheetTabs.range(tab, "\(idColumn)2:\(idColumn)"), index: BloodPressureLayout.idIndex)
        let known = Set(try await api.readColumn(spreadsheetId: id, range: ids.range))
        let fresh = rows.filter { !known.contains($0[ids.index]) }
        try await appendInPieces(id: id, range: SheetTabs.range(tab, "A:F"), rows: fresh, ids: ids)
        progress.bloodPressureThrough = DayKey.string(for: today, calendar: calendar)
        persist(progress)
        return fresh.count
    }

    static func checkedRange(_ start: Date, _ end: Date, calendar: Calendar) -> String {
        let days = (calendar.dateComponents([.day], from: start, to: end).day ?? 0) + 1
        return "\(DayKey.string(for: start, calendar: calendar)) through \(DayKey.string(for: end, calendar: calendar)) (\(days) days)"
    }

    private static func hasData(_ rows: [[String]]) -> Bool {
        rows.contains { $0.dropFirst().contains { !$0.isEmpty } }
    }

    static func date(fromKey key: String, calendar: Calendar) -> Date? {
        let parts = key.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3 else { return nil }
        return calendar.date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2]))
    }
}

private extension Array {
    func asyncMap<T>(_ transform: (Element) async throws -> T) async rethrows -> [T] {
        var result: [T] = []
        result.reserveCapacity(count)
        for element in self { result.append(try await transform(element)) }
        return result
    }
}
#endif
