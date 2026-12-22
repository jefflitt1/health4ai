import Foundation

// Runs the shipped SheetsClient and SheetsSyncCore against an in-memory Google Sheets
// (FakeGoogle.swift) over URLSession, so the code that reads Google's replies is tested too,
// not only the sequencing the FakeSheet tests drive. Called from SheetsLogicTests.swift.
// The replies follow Google's documentation; this is not a check against a live sheet.

func runServerTests(_ check: (Bool, String) -> Void, calendar greg: Calendar, at: (String) -> Date) async {
    URLProtocol.registerClass(FakeHTTP.self)
    defer { URLProtocol.unregisterClass(FakeHTTP.self) }
    let day1 = at("2026-12-22T12:00:00-05:00")
    func plus(_ n: Int) -> Date { greg.date(byAdding: .day, value: n, to: day1)! }
    func midnight(_ n: Int) -> Date { greg.startOfDay(for: plus(n)) }
    let workoutsHeader = ["Date", "Start", "Type", "Duration (min)", "Active energy (kcal)", "Distance (km)", "Source", "Workout ID"]

    /// One person's sheet, Health data and saved progress, synced as SheetsSink does it.
    final class Person {
        let google = FakeGoogle()
        var progress = SheetsProgress()
        var source: FakeSource
        var nutrition = false, reserved = false, sleep = false, workouts = true
        var phone: Calendar?
        let header: [String]
        init(source: FakeSource, header: [String]) {
            self.source = source; self.header = header
            google.tab("Workouts")!.cells = [header]
            google.tab("Daily")!.cells = [["Date", "Steps"]]
        }
        func sync(_ now: Date, rebuild: Bool = true) async -> Error? {
            FakeGoogle.current = google
            var core = SheetsSyncCore(api: SheetsClient(), source: source, calendar: source.calendar)
            core.rebuildExtras = [("About!A1:B1", [["Column", "Meaning"]])]
            core.addedHeader = [("Daily!Q1:U1", [["Dietary energy (kcal)", "Protein (g)", "Total fat (g)", "Total carbs (g)", "Dietary fiber (g)"]])]
            core.workoutsHeader = header; core.phoneCalendar = phone
            core.saveNutrition = nutrition; core.previouslyReserved = reserved
            core.saveSleepStages = sleep; core.saveWorkouts = workouts
            var live = progress   // as in the app: the next pass starts from what was saved, not from this
            do {
                _ = try await core.run(spreadsheetId: "s", progress: &live, allowRebuild: rebuild, now: now) {
                    self.progress = $0
                    if $0.historyVersion == HistoryVersion.current { self.reserved = true }
                }
                return nil
            } catch { return error }
        }
        func dates(_ tab: String = "Daily") -> [String] {
            (google.tab(tab)?.column(0) ?? []).dropFirst().compactMap { cell in
                (cell as? NSNumber).flatMap { DayKey.string(fromSheetsSerial: $0.doubleValue) } ?? (cell as? String)
            }.filter { !$0.isEmpty }
        }
        func ids() -> [String] { (google.tab("Workouts")?.column(7) ?? []).dropFirst().map { "\($0)" } }
        func steps(_ key: String) -> String? { dates().firstIndex(of: key).map { "\(google.tab("Daily")!.cells[$0 + 1][1])" } }
        var complete: Bool { Set(dates()).count == dates().count }
    }
    func person(days: Int = 60, calendar: Calendar? = nil) -> Person {
        var src = FakeSource(earliest: midnight(-days), calendar: calendar ?? greg)
        src.workoutDays = [midnight(-40), midnight(-5)]
        return Person(source: src, header: workoutsHeader)
    }

    // The ordinary path, with Google returning row limits on the nutrition range (1.0.11).
    let plain = person()
    let p1 = await plain.sync(day1), p2 = await plain.sync(day1), p3 = await plain.sync(plus(1))
    check(p1 == nil && p2 == nil && p3 == nil && plain.dates().count == 62 && plain.complete && plain.ids().count == 2, "server_sync_repeat_and_next_day")
    plain.nutrition = true; plain.progress.historyVersion = nil
    let p4 = await plain.sync(plus(2))
    check(p4 == nil && plain.complete && "\(plain.google.tab("Daily")!.cells[1][16])" == "2000", "server_nutrition_turned_on")

    // A chart moved to its own tab: Google sends no gridProperties for it.
    for days in [60, 1100] {
        let p = person(days: days)
        _ = await p.sync(day1)
        let chart = FakeGoogle.Tab(77, "Chart1"); chart.isGrid = false; p.google.tabs.append(chart)
        let next = await p.sync(plus(1), rebuild: false)
        p.nutrition = true; p.progress.historyVersion = nil
        let rebuilt = await p.sync(plus(2))
        check(next == nil && rebuilt == nil && p.complete && p.dates().count == days + 3, "server_chart_tab_\(days)_days")
    }

    // The blank rows under Daily deleted: the tab grows instead of failing on every pass.
    let trimmed = person()
    _ = await trimmed.sync(day1)
    trimmed.google.tab("Daily")!.rows = trimmed.google.tab("Daily")!.lastUsed()
    let t1 = await trimmed.sync(plus(1), rebuild: false), t2 = await trimmed.sync(plus(2), rebuild: false)
    check(t1 == nil && t2 == nil && trimmed.dates().last == "2026-12-24" && trimmed.complete, "server_deleted_blank_rows")

    // A sheet 1.0.11 wrote in the phone's own calendar: stopped before anything is touched.
    for (id, name) in [(Calendar.Identifier.buddhist, "buddhist"), (.japanese, "japanese"), (.islamicUmmAlQura, "islamic"),
                       (.vikram, "vikram"), (.ethiopicAmeteMihret, "ethiopic")] {
        var phone = Calendar(identifier: id); phone.timeZone = greg.timeZone
        let p = person()
        p.phone = phone
        p.progress.lastWrittenDay = DayKey.string(for: day1, calendar: phone)
        let before = p.google.requests
        let error = await p.sync(plus(1))
        check({ if case SheetsError.wrongCalendar? = error { return true }; return false }() && p.google.requests == before, "server_\(name)_sheet_stopped")
    }
    check(DayKey.sheetCalendar.identifier == .gregorian && DayKey.sheetCalendar.timeZone == TimeZone.current, "sheet_calendar_is_gregorian_local")
    // Not stopped: an unfinished first sweep, a phone clock that was a little ahead, and a
    // Gregorian sheet on a phone that uses another calendar.
    var thai = Calendar(identifier: .buddhist), ethiopic = Calendar(identifier: .ethiopicAmeteMihret)
    thai.timeZone = greg.timeZone; ethiopic.timeZone = greg.timeZone
    let fine: [(String, Calendar?)] = [("2017-03-01", nil), ("2017-03-01", greg), ("2027-01-02", greg), ("2026-12-21", thai), ("2026-12-21", ethiopic)]
    check(fine.allSatisfy { !DayKey.isWrongCalendar($0.0, today: day1, calendar: greg, phone: $0.1) }
          && DayKey.isWrongCalendar("", today: day1, calendar: greg, phone: nil), "right_calendar_not_stopped")

    // Daily renamed: the error names the tab, nothing is written, and renaming it back resumes.
    let renamed = person()
    _ = await renamed.sync(day1)
    renamed.google.tabs[0].title = "My days"
    let r1 = await renamed.sync(plus(1))
    check({ if case SheetsError.dailyRenamed("My days")? = r1 { return true }; return false }() && renamed.google.tab("Daily") == nil, "server_daily_renamed_named_in_error")
    renamed.google.tabs[0].title = "daily"
    let r2 = await renamed.sync(plus(1))
    check(r2 == nil && renamed.dates().last == "2026-12-23" && renamed.complete, "server_daily_renamed_back_resumes")
    renamed.google.tabs.removeFirst(); renamed.google.named = []
    let r3 = await renamed.sync(plus(2))
    check({ if case SheetsError.dailyMissing? = r3 { return true }; return false }(), "server_daily_deleted")
    // A named range with no range left (its cells were deleted) is not a decoding failure.
    let ranges = person()
    _ = await ranges.sync(day1)
    ranges.google.named.append(["namedRangeId": "theirs", "name": "theirs"])
    let n1 = await ranges.sync(plus(1))
    check(n1 == nil, "server_named_range_without_range")

    // Workouts deleted: it comes back with its header and every workout, and Sleep stages runs.
    let deleted = person()
    _ = await deleted.sync(day1)
    deleted.google.tabs.removeAll { $0.title == "Workouts" }
    deleted.source.workoutDays.append(midnight(1)); deleted.source.sleepNights = [midnight(-1)]; deleted.sleep = true
    let d1 = await deleted.sync(plus(1))
    check(d1 == nil && deleted.google.tab("Workouts")?.cells.first?.map { "\($0)" } == workoutsHeader
          && deleted.ids().count == 3 && deleted.google.tab("Sleep stages") != nil && !deleted.progress.workoutsRefill, "server_workouts_tab_refilled")
    let d2 = await deleted.sync(plus(2))
    check(d2 == nil && deleted.ids().count == 3, "server_workouts_refill_happens_once")

    // Cut off at each step of that refill: a later pass still ends with the header and every workout.
    for failing in ["addSheet-after", "Workouts!A1:H1", "Workouts!A:H"] {
        let p = person()
        _ = await p.sync(day1)
        p.google.tabs.removeAll { $0.title == "Workouts" }
        p.google.failOnce = failing
        let cut = await p.sync(plus(1))
        let resumed = await p.sync(plus(1))
        check(cut != nil && resumed == nil && p.ids().count == 2
              && p.google.tab("Workouts")?.cells.first?.map { "\($0)" } == workoutsHeader, "server_workouts_refill_resumes_\(failing)")
    }
    // Google added the tab but its answer was lost, and Health has no recent workout.
    let lost = person()
    lost.source.workoutDays = [midnight(-40)]
    _ = await lost.sync(day1)
    lost.google.tab("Workouts")!.cells = []
    _ = await lost.sync(plus(1))
    check(lost.ids().count == 1, "server_workouts_empty_tab_noticed_without_recent_workouts")
    // Health access off during the refill: not finished until workouts come back.
    let denied = person()
    _ = await denied.sync(day1)
    denied.google.tabs.removeAll { $0.title == "Workouts" }
    let held = denied.source.workoutDays
    denied.source.workoutDays = []
    _ = await denied.sync(plus(1))
    denied.source.workoutDays = held
    _ = await denied.sync(plus(2))
    check(denied.ids().count == 2 && !denied.progress.workoutsRefill, "server_workouts_refill_waits_for_health_access")

    // The person removed only the ID column: no workout is written twice, new ones still arrive.
    let noIDs = person()
    _ = await noIDs.sync(day1)
    let theirs = noIDs.google.tab("Workouts")!
    theirs.cells = theirs.cells.map { Array($0.prefix(7)) }
    theirs.cells[0][2] = "Kind"   // a heading they renamed
    noIDs.source.workoutDays.append(midnight(1))
    for d in 1...3 { _ = await noIDs.sync(plus(d)) }
    check(noIDs.dates("Workouts") == ["2026-11-12", "2026-12-17", "2026-12-23"]
          && "\(theirs.cells[0][2])" == "Kind", "server_removed_id_column_no_duplicates")

    // The ID column deleted with their notes to its right, which move into its place.
    let notes = person()
    _ = await notes.sync(day1)
    let noted = notes.google.tab("Workouts")!
    noted.cells = noted.cells.map { Array($0.prefix(7)) + ["felt good"] }
    notes.source.workoutDays.append(midnight(1))
    for d in 1...3 { _ = await notes.sync(plus(d)) }
    check(notes.dates("Workouts") == ["2026-11-12", "2026-12-17", "2026-12-23"], "server_notes_in_id_column_no_duplicates")

    // Only the IDs cleared, heading kept; then one ID at the bottom; with a second workout that day.
    for clearedRows in [1...2, 2...2] {
        let p = person()
        _ = await p.sync(day1)
        for row in clearedRows { p.google.tab("Workouts")!.cells[row][7] = "" }
        p.source.workoutDays.append(greg.date(byAdding: .hour, value: 10, to: midnight(-5))!)
        for d in 1...3 { _ = await p.sync(plus(d)) }
        check(p.dates("Workouts") == ["2026-11-12", "2026-12-17", "2026-12-17"], "server_cleared_ids_no_duplicates_\(clearedRows.count)")
    }
    check(WorkoutStart.key(day: "2026-12-22", start: "07:05") == WorkoutStart.key(day: "2026-12-22", start: "0.2951388889")
          && WorkoutStart.key(day: "Date", start: "Start") == nil && ["", "nan", "inf", "1e300", "-1", "25:00", "07:75", "9223372036854775807:00"].allSatisfy { WorkoutStart.key(day: "2026-12-22", start: $0) == nil }, "workout_start_matches_stored_time")

    // Workouts off and its tab deleted, About deleted: a rebuild needs neither.
    let bare = person()
    _ = await bare.sync(day1)
    bare.google.tabs.removeAll { $0.title != "Daily" }
    bare.workouts = false; bare.progress.historyVersion = nil
    let b1 = await bare.sync(plus(1))
    check(b1 == nil && bare.google.tab("About") != nil && bare.google.tab("Workouts") == nil, "server_rebuild_without_other_tabs")
    bare.google.tabs.removeAll { $0.title == "About" }
    bare.source.sleepNights = [midnight(-1)]; bare.sleep = true
    let b2 = await bare.sync(plus(2))
    check(b2 == nil && bare.google.tab("About") != nil && bare.google.tab("Sleep stages")?.lastUsed() == 4, "server_sleep_stages_without_about")

    // Data that reaches Health a week late still fills its day.
    for late in [2, 5, 8] {   // 8: the last pass before it was 7 days after that day
        let p = person()
        p.source.emptyDay = midnight(0)
        for d in 0..<late { _ = await p.sync(plus(d)) }
        let blank = p.steps("2026-12-22")
        p.source.emptyDay = nil
        _ = await p.sync(plus(late))
        check(blank == "" && p.steps("2026-12-22") == "100", "server_data_\(late)_days_late")
    }
    // The other way round, a day that reads empty: cleared while recent, kept once older.
    for (later, expected) in [(1, ""), (4, "100")] {
        let p = person()
        for d in 0..<later { _ = await p.sync(plus(d)) }
        p.source.emptyDay = midnight(0)
        _ = await p.sync(plus(later))
        check(p.steps("2026-12-22") == expected, "server_day_empty_after_\(later)_days")
    }

    // A refused day asked again weeks later, when Health has nothing for it: its value stays.
    let retried = person()
    _ = await retried.sync(day1)
    retried.progress.unreadDays = ["2026-11-30"]; retried.source.emptyDay = midnight(-22)
    _ = await retried.sync(plus(1))
    check(retried.steps("2026-11-30") == "100" && retried.progress.unreadDays.isEmpty, "server_retry_keeps_old_value")

    // Health data only three days old: the overlap adds no blank days below today, which would
    // also make the rebuild that fills food history look like lost Health access.
    let young = person(days: 3)
    young.source.emptyBefore = midnight(-3); young.source.workoutDays = []
    _ = await young.sync(day1); _ = await young.sync(plus(1))
    let youngDates = young.dates()
    young.nutrition = true; young.progress.historyVersion = nil
    _ = await young.sync(plus(1))
    check(youngDates == ["2026-12-19", "2026-12-20", "2026-12-21", "2026-12-22", "2026-12-23"]
          && young.progress.historyVersion == HistoryVersion.current, "server_new_health_user_keeps_date_order")
}
