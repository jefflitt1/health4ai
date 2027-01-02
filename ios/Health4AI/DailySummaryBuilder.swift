#if H4A_SHEETS
// Compiled only with H4A_SHEETS (on in Debug and Release since 1.0.1; see docs/sheets-build-gate.md).
import Foundation
import HealthKit
import os

// Builds the Google Sheets destination's rows on device. Daily totals come from
// HKStatisticsCollectionQuery, which dedupes overlapping sources (iPhone + Watch steps)
// the same way the Health app does; sleep uses SleepMath's union for the same reason.

/// The person's preferred units, fixed when their sheet is created so a column never
/// changes meaning half way down.
struct SheetUnits: Codable, Equatable {
    var miles: Bool
    var pounds: Bool

    var distanceUnit: HKUnit { miles ? .mile() : .meterUnit(with: .kilo) }
    var massUnit: HKUnit { pounds ? .pound() : .gramUnit(with: .kilo) }
    var distanceLabel: String { miles ? "mi" : "km" }
    var massLabel: String { pounds ? "lb" : "kg" }

    static func preferred(from store: HKHealthStore) async -> SheetUnits {
        let distance = HKQuantityType(.distanceWalkingRunning)
        let mass = HKQuantityType(.bodyMass)
        let prefs = (try? await store.preferredUnits(for: [distance, mass])) ?? [:]
        return SheetUnits(miles: prefs[distance] == .mile(), pounds: prefs[mass] == .pound())
    }
}

enum SheetLayout {
    static let dailyTab = SheetTabs.daily
    static let workoutsTab = SheetTabs.workouts
    static let aboutTab = SheetTabs.about

    static func dailyHeader(_ u: SheetUnits) -> [String] {
        ["Date", "Steps", "Distance (\(u.distanceLabel))", "Active energy (kcal)", "Exercise (min)",
         "Stand hours", "Flights climbed", "Resting HR (bpm)", "Avg HR (bpm)", "HRV (ms)",
         "Sleep (h)", "In bed (h)", "Workouts", "Workout time (min)",
         "Weight (\(u.massLabel))", "VO2 max (mL/kg/min)", "Dietary energy (kcal)",
         "Protein (g)", "Total fat (g)", "Total carbs (g)", "Dietary fiber (g)"]
    }

    static func workoutsHeader(_ u: SheetUnits) -> [String] {
        ["Date", "Start", "Type", "Duration (min)", "Active energy (kcal)",
         "Distance (\(u.distanceLabel))", "Source", "Workout ID"]
    }

    /// A column dictionary for whoever reads the sheet, person or AI connector.
    static func about(_ u: SheetUnits) -> [[String]] {
        [["Column", "Meaning"],
         ["Daily tab", "One row per day in your device's time zone, from the Health app. The last few days are refreshed on every sync as late data arrives."],
         ["Steps / Distance / Active energy / Exercise / Flights", "Totals for the day, with overlapping devices counted once."],
         ["Stand hours", "Hours in the day with a stand recorded (Apple Watch)."],
         ["Resting HR / Avg HR / HRV", "Averages of the day's readings. HRV is SDNN in milliseconds."],
         ["Sleep / In bed", "The night ending on this date (noon to noon), with overlapping devices counted once."],
         ["Weight / VO2 max", "Most recent reading that day."],
         ["Dietary energy / Protein / Total fat / Total carbs / Dietary fiber", "Totals of the food logged that day, from any app that shares it with Health."],
         ["Blank cell", "No data that day. Blank never means zero."],
         ["Workouts tab", "One row per workout. Workout ID is how health4ai avoids duplicates; please leave it."],
         ["Workout metrics tab", "Added when you choose it in the app. One row per workout. Avg cadence is calculated: the steps recorded with the workout divided by its active minutes, so it can differ from the Fitness app. Running power, stride length, ground contact time and vertical oscillation are filled when Running dynamics is turned on. A blank cell means health4ai found no value for that workout when it wrote the row. Either none were recorded, they had not reached Health yet, or Health access for them was off. Rows are not updated later. To fill the tab again, check Health access, delete this tab, and sync. Workout ID matches the Workouts tab and is how health4ai avoids duplicates; please leave it."],
         ["Blood pressure tab", "Added when you choose it in the app. One row per blood pressure reading in mmHg (systolic and diastolic). Multiple readings on the same day are all kept. Record ID is how health4ai avoids duplicates; please leave it."],
         ["Sleep stages tab", "Added when you choose it in the app. One row per sleep record: each stretch of in bed, awake, core, deep or REM, with its start and end. Night is the date you woke up, the same night as the Daily tab's Sleep column. Records from every device are listed, so a night tracked by a Watch and a ring appears twice; the Daily tab counts it once. \"Asleep (no stage)\" is sleep recorded before stages existed. Record ID is how health4ai avoids duplicates; please leave it."],
         ["Units", "Distance in \(u.distanceLabel), weight in \(u.massLabel), energy in kcal, nutrients in grams."],
         ["Rebuilds", "After some updates health4ai rebuilds the Daily tab from your Health data: it rewrites the data rows in columns A to U, so anything typed into them is replaced, and dated rows left below the rebuilt table are removed. Keep your own notes in another tab or to the right of column U. The Workouts tab is never cleared; workouts are only added, and their type names tidied."],
         ["Privacy", "Written straight from your device to your Google Drive. It never passes through a health4ai server."]]
    }
}

/// What the last first-connect or rebuild found as each type's oldest sample, shown on the
/// Sheets Home card so a sheet that starts later than expected says which type set the start.
struct HistoryFound: Codable, Equatable {
    struct Entry: Codable, Equatable {
        let label: String
        /// "YYYY-MM-DD", nil when HealthKit returned no samples (or the query failed).
        let oldest: String?
        let failed: Bool
    }
    let checked: Date
    let entries: [Entry]
    /// What the last foreground pass did with the history: rebuilt, skipped, failed (with the
    /// error and retry time). Without it, dates found from 2014 next to a sheet still starting
    /// later would not say why (code review 2026-10-02).
    var outcome: String?
    /// Notices from the latest successful pass (separate from `outcome` so clearing them never
    /// wipes rebuild/first-sync outcomes).
    var notices: [String]?

    private static let key = "hkb.sheetsHistoryFound"
    static func record(checked: Date, entries: [Entry]) {
        let existing = load()
        HistoryFound(checked: checked, entries: entries, outcome: existing?.outcome, notices: existing?.notices).save()
    }
    static func recordOutcome(_ text: String) {
        var found = load() ?? HistoryFound(checked: Date(), entries: [], outcome: nil)
        found.outcome = text
        found.save()
    }
    static func recordNotices(_ list: [String]) {
        var found = load() ?? HistoryFound(checked: Date(), entries: [], outcome: nil)
        found.notices = list.isEmpty ? nil : list
        found.save()
    }
    static func clearNotices() {
        guard var found = load(), found.notices != nil else { return }
        found.notices = nil
        found.save()
    }
    static func load() -> HistoryFound? {
        guard let data = UserDefaults.standard.data(forKey: key) else { return nil }
        return try? JSONDecoder().decode(HistoryFound.self, from: data)
    }
    func save() { UserDefaults.standard.set(try? JSONEncoder().encode(self), forKey: Self.key) }
    static func clear() { UserDefaults.standard.removeObject(forKey: key) }
}

final class DailySummaryBuilder {
    private static let logger = Logger(subsystem: "com.jglittell.health4ai", category: "SheetsSink")
    /// Every type this builder queries. HealthKit THROWS "Authorization not determined" for a
    /// type the app never asked about (it only hides a DENIED read as empty), so the Sheets
    /// connect flow requests this set on top of the chosen scope, and SheetsSink checks it
    /// before a pass. Stand hours are in neither scope, which is how build 54 failed.
    static var readTypes: Set<HKSampleType> {
        var types: Set<HKSampleType> = [
            HKQuantityType(.stepCount), HKQuantityType(.distanceWalkingRunning),
            HKQuantityType(.activeEnergyBurned), HKQuantityType(.appleExerciseTime),
            HKQuantityType(.flightsClimbed), HKQuantityType(.restingHeartRate),
            HKQuantityType(.heartRate), HKQuantityType(.heartRateVariabilitySDNN),
            HKQuantityType(.bodyMass), HKQuantityType(.vo2Max),
            HKCategoryType(.appleStandHour), HKCategoryType(.sleepAnalysis),
            HKWorkoutType.workoutType()
        ]
        let state = SheetsDestinationState.load()
        if state?.nutritionEnabled == true { types.formUnion(nutritionTypes) }
        if state?.bloodPressureEnabled == true { types.formUnion(bloodPressureTypes) }
        if state?.runningDynamicsEnabled == true { types.formUnion(runningDynamicsTypes) }
        return types
    }

    static var nutritionTypes: Set<HKSampleType> {
        Set(nutrition.map { HKQuantityType($0.id) as HKSampleType })
    }

    /// HealthKit forbids passing HKCorrelationType(.bloodPressure) to requestAuthorization;
    /// request the constituent systolic and diastolic quantity types instead.
    static var bloodPressureTypes: Set<HKSampleType> {
        [HKQuantityType(.bloodPressureSystolic), HKQuantityType(.bloodPressureDiastolic)]
    }

    static var runningDynamicsTypes: Set<HKSampleType> {
        [HKQuantityType(.runningPower), HKQuantityType(.runningStrideLength),
         HKQuantityType(.runningGroundContactTime), HKQuantityType(.runningVerticalOscillation)]
    }

    /// The food columns, in sheet order (Q to U). Labels match DailyColumn.index.
    private static let nutrition: [(label: String, id: HKQuantityTypeIdentifier, unit: HKUnit, decimals: Int)] = [
        ("Dietary energy", .dietaryEnergyConsumed, .kilocalorie(), 0),
        ("Protein", .dietaryProtein, .gram(), 1),
        ("Total fat", .dietaryFatTotal, .gram(), 1),
        ("Total carbs", .dietaryCarbohydrates, .gram(), 1),
        ("Dietary fiber", .dietaryFiber, .gram(), 1)]

    private let store: HKHealthStore
    private let calendar: Calendar

    init(store: HKHealthStore, calendar: Calendar = DayKey.sheetCalendar) {
        self.store = store
        self.calendar = calendar
    }

    /// The four types the Sheets card names in "History found from"; every other read type is
    /// summarised as one "Other types" line (weight, HRV, resting HR, VO2 max, ...).
    private static let namedHistoryTypes: [(HKSampleType, String)] = [
        (HKQuantityType(.stepCount), "Steps"), (HKQuantityType(.heartRate), "Heart rate"),
        (HKCategoryType(.sleepAnalysis), "Sleep"), (HKWorkoutType.workoutType(), "Workouts")]

    /// Earliest day worth sweeping on a first connect: the oldest sample of ANY type the Daily
    /// tab reads, capped at ten years back so a first sync always finishes. Until 1.0.3 only steps,
    /// heart rate, sleep and workouts were asked, so someone whose data came from a scale or an
    /// HRV app started at today and was told "No health data found". THROWS if any type's
    /// query fails (locked device, cancelled background task): starting from the other types'
    /// oldest day would silently leave the earlier history out of the sheet.
    func earliestDataDay(now: Date = Date()) async throws -> Date {
        let today = calendar.startOfDay(for: now)
        let floor = calendar.date(byAdding: .year, value: -10, to: today)!
        let named = Self.namedHistoryTypes
        // Blood pressure and running dynamics have no Daily column, so they must not add blank days.
        // Another optional tab without Daily columns needs the same subtraction here.
        let others = Self.readTypes.subtracting(named.map(\.0))
            .subtracting(Self.bloodPressureTypes).subtracting(Self.runningDynamicsTypes)
            .sorted { $0.identifier < $1.identifier }
        var results: [SweepStart.TypeResult] = []
        var found: [HistoryFound.Entry] = []
        // A cancelled or locked-device pass fails every type; keep the last good record then.
        defer { if found.contains(where: { !$0.failed }) { HistoryFound.record(checked: now, entries: found) } }
        for (type, label) in named {
            let result = await oldestSample(of: type)
            results.append(result)
            found.append(entry(label: label, [result]))
        }
        var otherResults: [SweepStart.TypeResult] = []
        for type in others { otherResults.append(await oldestSample(of: type)) }
        results += otherResults
        found.append(entry(label: "Other types", otherResults))
        return try SweepStart.resolve(results, today: today, floor: floor, calendar: calendar)
    }

    private func oldestSample(of type: HKSampleType) async -> SweepStart.TypeResult {
        let d = HKSampleQueryDescriptor(predicates: [.sample(type: type)],
                                        sortDescriptors: [SortDescriptor(\.startDate, order: .forward)], limit: 1)
        do {
            let first = try await d.result(for: store).first
            Self.logger.info("earliest \(type.identifier, privacy: .public): \(first?.startDate.description ?? "none", privacy: .public)")
            return .success(first?.startDate)
        } catch {
            Self.logger.error("earliest \(type.identifier, privacy: .public) query failed: \(error.localizedDescription, privacy: .public)")
            return .failure(error)
        }
    }

    /// One card line for a group of types: the oldest date found, or failed if any query failed.
    private func entry(label: String, _ results: [SweepStart.TypeResult]) -> HistoryFound.Entry {
        var oldest: Date?
        var failed = false
        for r in results {
            switch r {
            case .success(let date): if let date, oldest.map({ date < $0 }) ?? true { oldest = date }
            case .failure: failed = true
            }
        }
        return .init(label: label, oldest: oldest.map { DayKey.string(for: $0, calendar: calendar) }, failed: failed)
    }

    /// One Daily row per day in [start, end], each beginning with its date key, and the cells
    /// HealthKit refused to read (see RangeSplit), which are left blank.
    func dailyRows(from start: Date, through end: Date, units: SheetUnits) async throws -> DailyChunk {
        let days = DayKey.days(from: start, through: end, calendar: calendar)
        guard let first = days.first, let last = days.last else { return DailyChunk(rows: []) }
        let rangeEnd = calendar.date(byAdding: .day, value: 1, to: last)!

        async let steps = collection(.stepCount, .cumulativeSum, days)
        async let distance = collection(.distanceWalkingRunning, .cumulativeSum, days)
        async let energy = collection(.activeEnergyBurned, .cumulativeSum, days)
        async let exercise = collection(.appleExerciseTime, .cumulativeSum, days)
        async let flights = collection(.flightsClimbed, .cumulativeSum, days)
        async let resting = collection(.restingHeartRate, .discreteAverage, days)
        async let heart = collection(.heartRate, .discreteAverage, days)
        async let hrv = collection(.heartRateVariabilitySDNN, .discreteAverage, days)
        async let weight = collection(.bodyMass, .mostRecent, days)
        async let vo2 = collection(.vo2Max, .mostRecent, days)
        async let nutrition = nutritionStatistics(days)
        async let stand = standHours(first, rangeEnd)
        async let sleep = sleepByDay(days)
        async let workouts = workouts(from: first, to: rangeEnd)

        let (s, di, en, ex, fl, rhr, hr, hv, wt, vo) =
            try await (steps, distance, energy, exercise, flights, resting, heart, hrv, weight, vo2)
        let (st, sl, wk) = try await (stand, sleep, workouts)
        let food = try await nutrition

        var unread: [String: [String]] = [:]
        let columns: [(String, DayStatistics)] = [("Steps", s), ("Distance", di), ("Active energy", en), ("Exercise", ex),
                               ("Flights climbed", fl), ("Resting HR", rhr), ("Avg HR", hr), ("HRV", hv),
                               ("Weight", wt), ("VO2 max", vo)] + zip(Self.nutrition, food).map { ($0.label, $1) }
        for (label, stats) in columns where !stats.failedDays.isEmpty {
            assert(DailyColumn.index[label] != nil, "\(label) missing from DailyColumn.index")
            unread[label] = stats.failedDays.map { DayKey.string(for: $0, calendar: calendar) }
        }

        let bpm = HKUnit.count().unitDivided(by: .minute())
        let vo2Unit = HKUnit.literUnit(with: .milli).unitDivided(by: HKUnit.gramUnit(with: .kilo).unitMultiplied(by: .minute()))
        var workoutsByDay: [String: (count: Int, minutes: Double)] = [:]
        for w in wk {
            let key = DayKey.string(for: w.startDate, calendar: calendar)
            let prev = workoutsByDay[key] ?? (0, 0)
            workoutsByDay[key] = (prev.count + 1, prev.minutes + w.duration / 60)
        }

        let rows = days.map { day -> [String] in
            let key = DayKey.string(for: day, calendar: calendar)
            let workoutsToday = workoutsByDay[key]
            var row: [String] = [
                key,
                SheetCell.number(s.statistics(for: day)?.sumQuantity()?.doubleValue(for: .count()), decimals: 0),
                SheetCell.number(di.statistics(for: day)?.sumQuantity()?.doubleValue(for: units.distanceUnit), decimals: 2),
                SheetCell.number(en.statistics(for: day)?.sumQuantity()?.doubleValue(for: .kilocalorie()), decimals: 0),
                SheetCell.number(ex.statistics(for: day)?.sumQuantity()?.doubleValue(for: .minute()), decimals: 0),
                SheetCell.number(st[key].map(Double.init), decimals: 0),
                SheetCell.number(fl.statistics(for: day)?.sumQuantity()?.doubleValue(for: .count()), decimals: 0),
                SheetCell.number(rhr.statistics(for: day)?.averageQuantity()?.doubleValue(for: bpm), decimals: 0),
                SheetCell.number(hr.statistics(for: day)?.averageQuantity()?.doubleValue(for: bpm), decimals: 0),
                SheetCell.number(hv.statistics(for: day)?.averageQuantity()?.doubleValue(for: .secondUnit(with: .milli)), decimals: 0),
                SheetCell.number(sl[key].map { $0.asleep / 3600 }, decimals: 2),
                SheetCell.number(sl[key].map { $0.inBed / 3600 }, decimals: 2),
                SheetCell.number(workoutsToday.map { Double($0.count) }, decimals: 0),
                SheetCell.number(workoutsToday?.minutes, decimals: 0),
                SheetCell.number(wt.statistics(for: day)?.mostRecentQuantity()?.doubleValue(for: units.massUnit), decimals: 1),
                SheetCell.number(vo.statistics(for: day)?.mostRecentQuantity()?.doubleValue(for: vo2Unit), decimals: 1),
            ]
            for (column, stats) in zip(Self.nutrition, food) {
                row.append(SheetCell.number(stats.statistics(for: day)?.sumQuantity()?.doubleValue(for: column.unit), decimals: column.decimals))
            }
            return row
        }
        return DailyChunk(rows: rows, unread: unread)
    }

    /// Workouts tab rows for workouts that started in [start, end).
    func workoutRows(from start: Date, to end: Date, units: SheetUnits) async throws -> [[String]] {
        let time = timeFormatter("HH:mm")
        // Derived from the canonical double-counted list so a new distance type added there is
        // picked up here too, instead of a second hand-kept copy drifting (Reviewboard C).
        let distanceTypes: [HKQuantityType] = HealthKitManager.doubleCountedActivityIdentifiers
            .filter { $0.hasPrefix("HKQuantityTypeIdentifierDistance") }
            .sorted()
            .map { HKQuantityType(HKQuantityTypeIdentifier(rawValue: $0)) }
        return try await workouts(from: start, to: end).map { w in
            let energy = w.statistics(for: HKQuantityType(.activeEnergyBurned))?.sumQuantity()?.doubleValue(for: .kilocalorie())
            let distance = distanceTypes.lazy
                .compactMap { w.statistics(for: $0)?.sumQuantity()?.doubleValue(for: units.distanceUnit) }
                .first
            return [DayKey.string(for: w.startDate, calendar: calendar), time.string(from: w.startDate),
                    SheetCell.text(WorkoutName.display(fromIdentifier: w.workoutActivityType.name)), SheetCell.number(w.duration / 60, decimals: 0),
                    SheetCell.number(energy, decimals: 0), SheetCell.number(distance, decimals: 2),
                    SheetCell.text(w.sourceRevision.source.name), w.uuid.uuidString]
        }
    }

    /// Workout metrics tab rows for workouts that started in [start, end). `duration` leaves out
    /// pauses, so a run paused at a crossing does not get a lower cadence.
    func workoutMetricRows(from start: Date, to end: Date) async throws -> [[String]] {
        let time = timeFormatter("HH:mm")
        let bpm = HKUnit.count().unitDivided(by: .minute())
        let includeDynamics = SheetsDestinationState.load()?.runningDynamicsEnabled == true
        let ms = HKUnit.secondUnit(with: .milli)
        let cm = HKUnit.meterUnit(with: .centi)
        return try await workouts(from: start, to: end).map { w in
            let steps = w.statistics(for: HKQuantityType(.stepCount))?.sumQuantity()?.doubleValue(for: .count())
            let heart = w.statistics(for: HKQuantityType(.heartRate))
            let power = includeDynamics ? w.statistics(for: HKQuantityType(.runningPower))?.averageQuantity()?.doubleValue(for: .watt()) : nil
            let stride = includeDynamics ? w.statistics(for: HKQuantityType(.runningStrideLength))?.averageQuantity()?.doubleValue(for: .meter()) : nil
            let gct = includeDynamics ? w.statistics(for: HKQuantityType(.runningGroundContactTime))?.averageQuantity()?.doubleValue(for: ms) : nil
            let vertOsc = includeDynamics ? w.statistics(for: HKQuantityType(.runningVerticalOscillation))?.averageQuantity()?.doubleValue(for: cm) : nil
            return [DayKey.string(for: w.startDate, calendar: calendar), time.string(from: w.startDate),
                    SheetCell.text(WorkoutName.display(fromIdentifier: w.workoutActivityType.name)),
                    SheetCell.text(w.sourceRevision.source.name), w.uuid.uuidString,
                    SheetCell.number(WorkoutMetricsLayout.cadence(steps: steps, duration: w.duration), decimals: 0),
                    SheetCell.number(heart?.averageQuantity()?.doubleValue(for: bpm), decimals: 0),
                    SheetCell.number(heart?.maximumQuantity()?.doubleValue(for: bpm), decimals: 0),
                    SheetCell.number(power, decimals: 0),
                    SheetCell.number(stride, decimals: 2),
                    SheetCell.number(gct, decimals: 0),
                    SheetCell.number(vertOsc, decimals: 1)]
        }
    }

    /// Blood pressure tab rows for readings that started in [start, end).
    func bloodPressureRows(from start: Date, to end: Date) async throws -> [[String]] {
        let time = timeFormatter("HH:mm")
        let systolicType = HKQuantityType(.bloodPressureSystolic)
        let diastolicType = HKQuantityType(.bloodPressureDiastolic)
        let predicate = HKQuery.predicateForSamples(withStart: start, end: end, options: .strictStartDate)
        let d = HKSampleQueryDescriptor(
            predicates: [.correlation(type: HKCorrelationType(.bloodPressure), predicate: predicate)],
            sortDescriptors: [SortDescriptor(\.startDate, order: .forward)]
        )
        return try await d.result(for: store).compactMap { c in
            let systolic = (c.objects(for: systolicType).first as? HKQuantitySample)?.quantity.doubleValue(for: .millimeterOfMercury())
            let diastolic = (c.objects(for: diastolicType).first as? HKQuantitySample)?.quantity.doubleValue(for: .millimeterOfMercury())
            return BloodPressureLayout.row(date: DayKey.string(for: c.startDate, calendar: calendar),
                                           time: time.string(from: c.startDate),
                                           systolic: systolic, diastolic: diastolic,
                                           source: c.sourceRevision.source.name, id: c.uuid.uuidString)
        }
    }

    /// Clock times as the sheet stores them, whatever the phone's own date settings.
    private func timeFormatter(_ format: String) -> DateFormatter {
        let time = DateFormatter()
        time.calendar = calendar
        time.timeZone = calendar.timeZone
        time.locale = Locale(identifier: "en_US_POSIX")
        time.dateFormat = format
        return time
    }

    /// Start of the oldest sleep record, nil when there is none.
    func oldestSleepRecord() async throws -> Date? {
        let d = HKSampleQueryDescriptor(predicates: [.categorySample(type: HKCategoryType(.sleepAnalysis))],
                                        sortDescriptors: [SortDescriptor(\.startDate, order: .forward)], limit: 1)
        return try await d.result(for: store).first?.startDate
    }

    /// Sleep stages tab rows: every sleep record that STARTS in the nights `from` through
    /// `through`. Strict start, so a record on a chunk boundary is in exactly one chunk.
    /// Records are not merged: a Watch and a ring logging the same night both appear, with
    /// their Source, because a person comparing devices wants exactly that.
    func sleepStageRows(nights from: Date, through: Date) async throws -> [[String]] {
        let start = SleepMath.window(for: from, calendar: calendar).start
        let end = SleepMath.window(for: through, calendar: calendar).end
        let predicate = HKQuery.predicateForSamples(withStart: start, end: end, options: .strictStartDate)
        let d = HKSampleQueryDescriptor(predicates: [.categorySample(type: HKCategoryType(.sleepAnalysis), predicate: predicate)],
                                        sortDescriptors: [SortDescriptor(\.startDate)])
        let time = timeFormatter("yyyy-MM-dd HH:mm")   // USER_ENTERED reads this as a date-time
        return try await d.result(for: store).map { s in
            [SleepMath.night(for: s.startDate, calendar: calendar), SleepStageLayout.stage(rawValue: s.value),
             time.string(from: s.startDate), time.string(from: s.endDate),
             SheetCell.number(max(0, s.endDate.timeIntervalSince(s.startDate)) / 60, decimals: 1),
             SheetCell.text(s.sourceRevision.source.name), s.uuid.uuidString]
        }
    }

    // MARK: Queries

    /// One result per `nutrition` column, in order.
    private func nutritionStatistics(_ days: [Date]) async throws -> [DayStatistics] {
        guard SheetsDestinationState.load()?.nutritionEnabled == true else { return [] }
        var out: [DayStatistics] = []
        for column in Self.nutrition { out.append(try await collection(column.id, .cumulativeSum, days)) }
        return out
    }

    /// Daily statistics for `days`, split around days HealthKit refuses (RangeSplit). The
    /// pieces share the same midnight anchor and day boundaries, so each day's value is the
    /// same as an unsplit query's.
    private func collection(_ id: HKQuantityTypeIdentifier, _ options: HKStatisticsOptions,
                            _ days: [Date]) async throws -> DayStatistics {
        assert(Self.readTypes.contains(HKQuantityType(id)), "\(id.rawValue) missing from readTypes")
        let outcome = try await RangeSplit.run(days, splittable: HealthKitManager.isRangeRefusal) { piece in
            let end = calendar.date(byAdding: .day, value: 1, to: piece.last!)!
            let predicate = HKQuery.predicateForSamples(withStart: piece[0], end: end)
            let descriptor = HKStatisticsCollectionQueryDescriptor(
                predicate: .quantitySample(type: HKQuantityType(id), predicate: predicate),
                options: options,
                anchorDate: calendar.startOfDay(for: piece[0]),
                intervalComponents: DateComponents(day: 1))
            return try await descriptor.result(for: store)
        }
        for day in outcome.failedDays {
            let key = DayKey.string(for: day, calendar: calendar)
            Self.logger.error("statistics \(id.rawValue, privacy: .public) unreadable for \(key, privacy: .public): left blank")
        }
        return DayStatistics(parts: outcome.parts, failedDays: outcome.failedDays)
    }

    private func workouts(from start: Date, to end: Date) async throws -> [HKWorkout] {
        let predicate = HKQuery.predicateForSamples(withStart: start, end: end)
        let d = HKSampleQueryDescriptor(predicates: [.workout(predicate)],
                                        sortDescriptors: [SortDescriptor(\.startDate)])
        return try await d.result(for: store)
    }

    private func standHours(_ start: Date, _ end: Date) async throws -> [String: Int] {
        assert(Self.readTypes.contains(HKCategoryType(.appleStandHour)), "appleStandHour missing from readTypes")
        let predicate = HKQuery.predicateForSamples(withStart: start, end: end)
        let d = HKSampleQueryDescriptor(predicates: [.categorySample(type: HKCategoryType(.appleStandHour), predicate: predicate)],
                                        sortDescriptors: [])
        var out: [String: Int] = [:]
        for s in try await d.result(for: store) where s.value == HKCategoryValueAppleStandHour.stood.rawValue {
            out[DayKey.string(for: s.startDate, calendar: calendar), default: 0] += 1
        }
        return out
    }

    private func sleepByDay(_ days: [Date]) async throws -> [String: (asleep: TimeInterval, inBed: TimeInterval)] {
        guard let first = days.first, let last = days.last else { return [:] }
        let span = DateInterval(start: SleepMath.window(for: first, calendar: calendar).start,
                                end: SleepMath.window(for: last, calendar: calendar).end)
        let predicate = HKQuery.predicateForSamples(withStart: span.start, end: span.end)
        let d = HKSampleQueryDescriptor(predicates: [.categorySample(type: HKCategoryType(.sleepAnalysis), predicate: predicate)],
                                        sortDescriptors: [])
        let samples = try await d.result(for: store)
        let asleepValues = Set(HKCategoryValueSleepAnalysis.allAsleepValues.map(\.rawValue))
        let asleep = samples.filter { asleepValues.contains($0.value) }
            .map { DateInterval(start: $0.startDate, end: max($0.startDate, $0.endDate)) }
        // "In bed" covers asleep time too: someone whose tracker records only stages still
        // has an in-bed figure rather than a blank.
        let inBed = asleep + samples.filter { $0.value == HKCategoryValueSleepAnalysis.inBed.rawValue }
            .map { DateInterval(start: $0.startDate, end: max($0.startDate, $0.endDate)) }

        var out: [String: (asleep: TimeInterval, inBed: TimeInterval)] = [:]
        for day in days {
            let window = SleepMath.window(for: day, calendar: calendar)
            let a = SleepMath.unionDuration(asleep, clippedTo: window)
            let b = SleepMath.unionDuration(inBed, clippedTo: window)
            if a > 0 || b > 0 { out[DayKey.string(for: day, calendar: calendar)] = (a, b) }
        }
        return out
    }
}

/// One type's daily statistics, possibly read in pieces, and the days no piece could read.
private struct DayStatistics {
    let parts: [(days: [Date], value: HKStatisticsCollection)]
    let failedDays: [Date]

    func statistics(for day: Date) -> HKStatistics? {
        parts.first { $0.days[0] <= day && day <= $0.days[$0.days.count - 1] }?.value.statistics(for: day)
    }
}
#endif
